package streaming

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// HLSSegmentSeconds is the fixed conversion grid. Every session, every window
// and every restart cuts on the same source-relative boundaries, which is what
// lets a seek jump the producer forward without renumbering anything.
const HLSSegmentSeconds = 6

// HLSMaxSegments bounds manifests to seven days (about 5 MiB per rendition).
// Longer items are explicitly refused before publication, never truncated.
const HLSMaxSegments = 100800

func hlsDurationSupported(duration float64) bool {
	return duration > 0 && !math.IsNaN(duration) && !math.IsInf(duration, 0) && duration <= HLSMaxSegments*HLSSegmentSeconds
}

var hlsSegmentName = regexp.MustCompile(`^segment-([0-9]{6})\.(?:ts|m4s)$`)

// hlsSegmentIndex returns the grid index of a segment file name.
func hlsSegmentIndex(name string) (int, bool) {
	m := hlsSegmentName.FindStringSubmatch(name)
	if m == nil {
		return 0, false
	}
	n, err := strconv.Atoi(m[1])
	if err != nil || n < 0 || n >= HLSMaxSegments {
		return 0, false
	}
	return n, true
}

func hlsSegmentFile(index int) string { return fmt.Sprintf("segment-%06d.ts", index) }

// hlsShortestTail is the shortest last slot the grid lists. A shorter remainder (a film
// of 12.021 s has 0.021 s after its second slot) belongs to the slot before it: a
// converter started that close to the end may write nothing at all, and a listed slot
// that never comes stalls the player. That slot is then up to 7 s, which the manifests'
// target duration of 7 allows.
const hlsShortestTail = 1.0

// hlsSegmentCount is the number of grid slots one duration occupies.
func hlsSegmentCount(duration float64) int {
	if !hlsDurationSupported(duration) {
		return 0
	}
	n := int(math.Ceil(duration / HLSSegmentSeconds))
	if n > 1 && duration-float64((n-1)*HLSSegmentSeconds) < hlsShortestTail {
		n--
	}
	if n < 1 {
		n = 1
	}
	return n
}

// hlsWrittenSlots is how many files a converter cuts for a duration: one more than the grid
// lists when a short tail was folded into the last listed slot.
func hlsWrittenSlots(duration float64) int {
	if !hlsDurationSupported(duration) {
		return 0
	}
	return max(1, int(math.Ceil(duration/HLSSegmentSeconds)))
}

// gridSlotHeld is the last listed slot of a duration whose tail was folded into it: it is
// not ready until the converter's tail file has been carried into it (carryTail).
func gridSlotHeld(duration float64, index int) bool {
	count := hlsSegmentCount(duration)
	return count > 0 && index == count-1 && hlsWrittenSlots(duration) > count
}

// gridSlotReady is a grid slot a player may be given: written, and, if it is the held last
// slot, whole. A player never reads a last slot that is missing its tail.
func gridSlotReady(path string, index int, duration float64) bool {
	return segmentReady(path) && (!gridSlotHeld(duration, index) || slotWhole(path))
}

// slotWhole reports the mark carryTail leaves on a held slot it has completed. The mark
// names the slot's size, so a slot a later converter writes again is held again.
func slotWhole(path string) bool {
	mark, err := os.ReadFile(path + ".whole")
	info, statErr := os.Stat(path)
	return err == nil && statErr == nil && string(mark) == strconv.FormatInt(info.Size(), 10)
}

// carryTail completes the held last slot of a stream's folder: once the converter has cut
// the folded tail into a file of its own, those bytes are added to the end of the last slot
// (MPEG-TS and fragmented MP4 both join that way) and the tail file goes. A converter that
// finished the title (exited cleanly) without cutting a tail leaves the slot whole as it is:
// the picture ended before the last mark. Any other end leaves it held for the next run.
//
// The mark is written before the joined slot takes the old one's place, and the tail goes
// last, so a stop at any point never adds the tail twice: a joined slot always has its mark,
// and a tail left beside a whole slot is only removed.
func carryTail(dir string, nameAt func(int) string, duration float64, finished bool) error {
	count := hlsSegmentCount(duration)
	if count == 0 || hlsWrittenSlots(duration) <= count {
		return nil
	}
	last, tail := filepath.Join(dir, nameAt(count-1)), filepath.Join(dir, nameAt(count))
	if !segmentReady(last) {
		return nil
	}
	if slotWhole(last) {
		_ = os.Remove(tail)
		return nil
	}
	if segmentReady(tail) {
		head, err := os.ReadFile(last)
		if err != nil {
			return err
		}
		rest, err := os.ReadFile(tail)
		if err != nil {
			return err
		}
		joined := append(head, rest...)
		if err := os.WriteFile(last+".tmp", joined, 0600); err != nil {
			return err
		}
		if err := os.WriteFile(last+".whole", []byte(strconv.Itoa(len(joined))), 0600); err != nil {
			return err
		}
		if err := os.Rename(last+".tmp", last); err != nil {
			return err
		}
		_ = os.Remove(tail)
		return nil
	}
	if !finished {
		return nil
	}
	info, err := os.Stat(last)
	if err != nil {
		return err
	}
	return os.WriteFile(last+".whole", []byte(strconv.FormatInt(info.Size(), 10)), 0600)
}

// hlsTimelineManifest writes the whole title up front, on the fixed grid.
//
// The manifest is authored by the server rather than by the converter, because
// the converter only knows the window it is producing. Publishing the complete
// timeline is what makes a seek a plain segment request: the player asks for the
// slot it wants, and the server decides whether that slot already exists or the
// producer has to be moved. No discontinuity tag is needed, and none is emitted:
// every window writes absolute source timestamps, so all segments share one
// continuous presentation clock however many times conversion restarted.
func hlsTimelineManifest(duration float64) []byte {
	count := hlsSegmentCount(duration)
	var b strings.Builder
	b.WriteString(
		"#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:" + strconv.Itoa(
			HLSSegmentSeconds+1,
		) + "\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n",
	)
	remaining := duration
	for i := 0; i < count; i++ {
		length := float64(HLSSegmentSeconds)
		if remaining < length || i == count-1 {
			// The last slot holds whatever is left, a short tail included.
			length = remaining
		}
		if length <= 0 {
			length = float64(HLSSegmentSeconds)
		}
		fmt.Fprintf(&b, "#EXTINF:%.6f,\n%s\n", length, hlsSegmentFile(i))
		remaining -= HLSSegmentSeconds
	}
	b.WriteString("#EXT-X-ENDLIST\n")
	return []byte(b.String())
}

// manifestStartingAt tells the player to open the playlist at a stream's own start
// position. The converter starts there too. A playlist that names the source origin
// instead makes a player load the opening first: that request moves the converter back
// to slot zero, the opening is what the viewer sees, and the seek that follows waits for
// a second conversion. When conversion runs near real time a player may also hold that
// seek back until it has buffered many slots nobody will watch.
//
// A position outside the title keeps the source origin.
func manifestStartingAt(manifest []byte, position, duration float64) []byte {
	if !(position > 0 && position < duration) {
		return manifest
	}
	start := "#EXT-X-START:TIME-OFFSET=" + strconv.FormatFloat(position, 'f', -1, 64) + ",PRECISE=YES"
	return bytes.Replace(manifest, []byte(hlsStartAtSourceOrigin), []byte(start), 1)
}

// writeTimelineManifest publishes the index atomically. The manifest is a pure
// function of the duration, so a re-publication with identical bytes is a no-op
// and a changed duration is a changed session, never a rewritten one.
func writeTimelineManifest(dir string, duration float64) error {
	if !hlsDurationSupported(duration) {
		return errors.New("hls_duration_unsupported")
	}
	path := filepath.Join(dir, "master.m3u8")
	manifest := hlsTimelineManifest(duration)
	if existing, err := os.ReadFile(path); err == nil {
		if string(existing) == string(manifest) {
			return nil
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := os.WriteFile(path+".tmp", manifest, 0600); err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}

// highestProducedSegment reports the last contiguous slot produced from start.
// Contiguity matters: a player that is handed slot N must be able to read every
// slot between the window start and N without another restart.
func highestProducedSegment(dir string, start int) int {
	highest := start - 1
	for i := start; i < HLSMaxSegments; i++ {
		info, err := os.Stat(filepath.Join(dir, hlsSegmentFile(i)))
		if err != nil || info.Size() == 0 {
			if !segmentReady(filepath.Join(dir, fmt.Sprintf("segment-%06d.m4s", i))) {
				break
			}
		}
		highest = i
	}
	return highest
}

// prunePlayedSegments frees slots the viewer has passed. Retention is counted
// backwards from the slot actually served, so a viewer who steps back a little
// still finds the bytes; a viewer who steps back past the retention window pays
// for a restart, which is the trade the setting exists to make.
// from is the floor already freed, so a long title does not re-walk every
// played slot on every segment request; the work per request stays proportional
// to how far the viewer advanced, not to how far they have come.
func prunePlayedSegments(dir string, from, served, retentionSeconds int) (int, int) {
	if retentionSeconds < 0 || served <= 0 {
		return 0, from
	}
	keep := (retentionSeconds + HLSSegmentSeconds - 1) / HLSSegmentSeconds
	before := served - keep
	if before <= from {
		return 0, from
	}
	var audioPrefixes []string
	if entries, err := os.ReadDir(dir); err == nil {
		seen := map[string]bool{}
		for _, entry := range entries {
			if m := renditionSegmentName.FindStringSubmatch(entry.Name()); m != nil {
				prefix := "audio-" + m[1] + "-"
				if !seen[prefix] {
					seen[prefix] = true
					audioPrefixes = append(audioPrefixes, prefix)
				}
			}
		}
	}
	removed := 0
	for i := from; i < before; i++ {
		_ = os.Remove(filepath.Join(dir, fmt.Sprintf("segment-%06d.m4s", i)))
		if err := os.Remove(filepath.Join(dir, hlsSegmentFile(i))); err == nil {
			removed++
		}
		for _, prefix := range audioPrefixes {
			_ = os.Remove(filepath.Join(dir, fmt.Sprintf("%s%06d.m4s", prefix, i)))
			_ = os.Remove(filepath.Join(dir, fmt.Sprintf("%s%06d.ts", prefix, i)))
		}
	}
	return removed, before
}

func fragmentedManifest(media []byte) []byte {
	s := strings.ReplaceAll(string(media), "#EXT-X-VERSION:3", "#EXT-X-VERSION:7\n#EXT-X-MAP:URI=\"init.mp4\"")
	return []byte(strings.ReplaceAll(s, ".ts\n", ".m4s\n"))
}
func publishRenditionInit(dir string, ordinal int, data []byte) error {
	target := filepath.Join(dir, renditionInitFile(ordinal))
	if old, err := readConversionInit(target); err == nil {
		if string(old) != string(data) {
			return errMP4InitChanged
		}
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	return writeNamedManifest(dir, renditionInitFile(ordinal), data)
}

// Init files are only read after a closed media segment proves the muxer has
// finished writing them. Bound reads separately from the owner storage budget.
func readConversionInit(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, (4<<20)+1))
	if err != nil {
		return nil, err
	}
	if len(data) > 4<<20 {
		return nil, errMP4Box
	}
	if _, err = mp4Timescales(data); err != nil {
		return nil, err
	}
	return data, nil
}
