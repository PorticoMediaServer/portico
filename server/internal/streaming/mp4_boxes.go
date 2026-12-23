package streaming

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
)

var errMP4InitChanged = errors.New("fragmented MP4 initialization changed")
var errMP4Box = errors.New("invalid fragmented MP4 boxes")

type mp4Box struct {
	kind             string
	start, body, end int
}

func mp4Boxes(data []byte, from, to int) ([]mp4Box, error) {
	out := []mp4Box{}
	for at := from; at < to; {
		if to-at < 8 {
			return nil, errMP4Box
		}
		size := uint64(binary.BigEndian.Uint32(data[at:]))
		header := 8
		if size == 1 {
			if to-at < 16 {
				return nil, errMP4Box
			}
			size = binary.BigEndian.Uint64(data[at+8:])
			header = 16
		}
		if size == 0 {
			size = uint64(to - at)
		}
		if size < uint64(header) || size > uint64(to-at) || len(out) > 100000 {
			return nil, errMP4Box
		}
		end := at + int(size)
		out = append(out, mp4Box{string(data[at+4 : at+8]), at, at + header, end})
		at = end
	}
	return out, nil
}
func mp4Child(data []byte, parent mp4Box, kind string) (mp4Box, error) {
	boxes, e := mp4Boxes(data, parent.body, parent.end)
	if e != nil {
		return mp4Box{}, e
	}
	for _, b := range boxes {
		if b.kind == kind {
			return b, nil
		}
	}
	return mp4Box{}, errMP4Box
}
func mp4Timescales(init []byte) (map[uint32]uint32, error) {
	boxes, e := mp4Boxes(init, 0, len(init))
	if e != nil {
		return nil, e
	}
	out := map[uint32]uint32{}
	for _, b := range boxes {
		if b.kind != "moov" {
			continue
		}
		tracks, e := mp4Boxes(init, b.body, b.end)
		if e != nil {
			return nil, e
		}
		for _, t := range tracks {
			if t.kind != "trak" {
				continue
			}
			tk, e := mp4Child(init, t, "tkhd")
			if e != nil {
				return nil, e
			}
			md, e := mp4Child(init, t, "mdia")
			if e != nil {
				return nil, e
			}
			hd, e := mp4Child(init, md, "mdhd")
			if e != nil {
				return nil, e
			}
			ti, mi := tk.body+12, hd.body+12
			if tk.end-tk.body < 4 || hd.end-hd.body < 4 || init[tk.body] > 1 || init[hd.body] > 1 {
				return nil, errMP4Box
			}
			if init[tk.body] == 1 {
				ti = tk.body + 20
			}
			if init[hd.body] == 1 {
				mi = hd.body + 20
			}
			if ti+4 > tk.end || mi+4 > hd.end {
				return nil, errMP4Box
			}
			id, scale := binary.BigEndian.Uint32(init[ti:]), binary.BigEndian.Uint32(init[mi:])
			if scale == 0 {
				return nil, errMP4Box
			}
			out[id] = scale
		}
	}
	if len(out) == 0 {
		return nil, errMP4Box
	}
	return out, nil
}

// mp4SoundTracks names the tracks of an init segment that carry sound.
func mp4SoundTracks(init []byte) map[uint32]bool {
	out := map[uint32]bool{}
	boxes, _ := mp4Boxes(init, 0, len(init))
	for _, b := range boxes {
		if b.kind != "moov" {
			continue
		}
		tracks, _ := mp4Boxes(init, b.body, b.end)
		for _, t := range tracks {
			if t.kind != "trak" {
				continue
			}
			tk, e := mp4Child(init, t, "tkhd")
			md, e2 := mp4Child(init, t, "mdia")
			if e != nil || e2 != nil {
				continue
			}
			hd, e := mp4Child(init, md, "hdlr")
			at := tk.body + 12
			if init[tk.body] == 1 {
				at = tk.body + 20
			}
			if e == nil && at+4 <= tk.end && hd.body+12 <= hd.end && string(init[hd.body+8:hd.body+12]) == "soun" {
				out[binary.BigEndian.Uint32(init[at:])] = true
			}
		}
	}
	return out
}

// soundClock carries where each track ended in the segment before, in the
// track's own units, through one converter run. The MP4 segment muxer starts
// every track of every segment at zero, so where a segment's sound really began
// is not in the file: but within one run the sound is one unbroken series of
// frames, so it begins where the segment before ended. Stamping it at the cut
// point instead, as the picture is, moved it by up to one audio frame at every
// segment and left a gap or an overlap there.
type soundClock struct {
	// offset keeps the first copied audio packet's sub-frame place on the grid.
	offset float64
	next   int
	end    map[uint32]uint64
}

// rebaseFragments restores the absolute clock the MP4 segment muxer discards.
// Each track is shifted as a unit; composition offsets and inter-fragment decode
// distances are preserved. No packet bytes or sample offsets change. A sound
// track continues from clock when the segment before, index-1, came from the
// same run.
//
// A picture is anchored by its first sample, the keyframe the segment was cut at:
// that is the one shown at position. In an open group of pictures the frames
// stored right after the keyframe are shown before it and belong to the end of
// the segment before; anchoring the earliest frame instead showed the whole
// segment late by their length and left a gap at every cut.
func rebaseFragments(init, media []byte, position float64, index int, clock *soundClock) error {
	scales, e := mp4Timescales(init)
	if e != nil {
		return e
	}
	boxes, e := mp4Boxes(media, 0, len(media))
	if e != nil {
		return e
	}
	type stamp struct {
		at      int
		version byte
		value   uint64
		track   uint32
	}
	stamps := []stamp{}
	first := map[uint32]uint64{}
	// length is how far each track runs in this segment, from its first sample.
	length := map[uint32]uint64{}
	type composition struct {
		at, versionAt int
		value         int64
		track         uint32
	}
	compositions := []composition{}
	minimum := map[uint32]int64{}
	// leading is how long before a track's first sample its earliest one is shown.
	leading := map[uint32]int64{}
	for _, box := range boxes {
		if box.kind != "moof" {
			continue
		}
		trafs, e := mp4Boxes(media, box.body, box.end)
		if e != nil {
			return e
		}
		for _, traf := range trafs {
			if traf.kind != "traf" {
				continue
			}
			hd, e := mp4Child(media, traf, "tfhd")
			if e != nil || hd.end-hd.body < 8 {
				return errMP4Box
			}
			id := binary.BigEndian.Uint32(media[hd.body+4:])
			dt, e := mp4Child(media, traf, "tfdt")
			if e != nil || dt.end-dt.body < 8 {
				return errMP4Box
			}
			v := media[dt.body]
			at := dt.body + 4
			value := uint64(binary.BigEndian.Uint32(media[at:]))
			if v == 1 {
				if at+8 > dt.end {
					return errMP4Box
				}
				value = binary.BigEndian.Uint64(media[at:])
			} else if v != 0 {
				return errMP4Box
			}
			if _, ok := scales[id]; !ok {
				return errMP4Box
			}
			if _, ok := first[id]; !ok {
				first[id] = value
			}
			stamps = append(stamps, stamp{at, v, value, id})
			children, err := mp4Boxes(media, traf.body, traf.end)
			if err != nil {
				return err
			}
			flags := binary.BigEndian.Uint32(media[hd.body:]) & 0xffffff
			cursor := hd.body + 8
			if flags&1 != 0 {
				cursor += 8
			}
			if flags&2 != 0 {
				cursor += 4
			}
			var defaultDuration uint32
			if flags&8 != 0 {
				if cursor+4 > hd.end {
					return errMP4Box
				}
				defaultDuration = binary.BigEndian.Uint32(media[cursor:])
			}
			decode := int64(value - first[id])
			for _, run := range children {
				if run.kind != "trun" {
					continue
				}
				if run.end-run.body < 8 {
					return errMP4Box
				}
				flags := binary.BigEndian.Uint32(media[run.body:]) & 0xffffff
				n := binary.BigEndian.Uint32(media[run.body+4:])
				if n > 1000000 {
					return errMP4Box
				}
				cursor := run.body + 8
				if flags&1 != 0 {
					cursor += 4
				}
				if flags&4 != 0 {
					cursor += 4
				}
				for j := uint32(0); j < n; j++ {
					duration := defaultDuration
					if flags&0x100 != 0 {
						if cursor+4 > run.end {
							return errMP4Box
						}
						duration = binary.BigEndian.Uint32(media[cursor:])
						cursor += 4
					}
					if flags&0x200 != 0 {
						cursor += 4
					}
					if flags&0x400 != 0 {
						cursor += 4
					}
					offset := int64(0)
					if flags&0x800 != 0 {
						if cursor+4 > run.end {
							return errMP4Box
						}
						offset = int64(binary.BigEndian.Uint32(media[cursor:]))
						if media[run.body] == 1 {
							offset = int64(int32(offset))
						}
						compositions = append(compositions, composition{cursor, run.body, offset, id})
						cursor += 4
					}
					if cursor > run.end {
						return errMP4Box
					}
					presentation := decode + offset
					if old, ok := minimum[id]; !ok {
						minimum[id] = presentation
					} else if presentation < old {
						leading[id] += old - presentation
						minimum[id] = presentation
					}
					decode += int64(duration)
				}
			}
			length[id] = max(length[id], uint64(decode))
		}
	}
	if len(stamps) == 0 {
		return errMP4Box
	}

	// MP4 shifts negative initial DTS forward and stores the reorder delay in
	// composition offsets. Normalize the presentation origin to zero using
	// standard ISO BMFF / CMAF trun version 1 signed composition offsets when
	// needed, without adding a synthetic edit list that MSE players ignore.
	sound := map[uint32]bool{}
	if clock != nil {
		sound = mp4SoundTracks(init)
	}
	bases := map[uint32]uint64{}
	for track := range first {
		at := position
		if clock != nil && sound[track] {
			at += clock.offset
		}
		base := int64(math.Round(at * float64(scales[track])))
		end, continues := clock.continued(index, track)
		switch {
		case sound[track]:
			if continues {
				base = int64(end)
			}
		case leading[track] > 0 || minimum[track] > 0:
			// Decoding starts early enough for those frames, but never before zero or inside the
			// segment before: composition offsets give back what that adds, so no picture moves.
			base = max(base-leading[track], 0)
			if over := int64(end) - base; over > 0 {
				base += over
				minimum[track] += over
			}
		}
		bases[track] = uint64(base)
	}
	trunSigned := map[int]bool{}
	for _, c := range compositions {
		value := c.value - minimum[c.track]
		if value < math.MinInt32 || value > math.MaxInt32 {
			return errMP4Box
		}
		if value < 0 {
			trunSigned[c.versionAt] = true
		}
	}
	for _, c := range compositions {
		value := c.value - minimum[c.track]
		if trunSigned[c.versionAt] {
			media[c.versionAt] = 1
		} else {
			media[c.versionAt] = 0
		}
		binary.BigEndian.PutUint32(media[c.at:], uint32(int32(value)))
	}
	for _, s := range stamps {
		base := bases[s.track]
		if s.value < first[s.track] {
			return errMP4Box
		}
		value := base + s.value - first[s.track]
		if s.version == 0 {
			if value > math.MaxUint32 {
				return errMP4Box
			}
			binary.BigEndian.PutUint32(media[s.at:], uint32(value))
		} else {
			binary.BigEndian.PutUint64(media[s.at:], value)
		}
	}
	if clock != nil {
		clock.next, clock.end = index+1, map[uint32]uint64{}
		for track, start := range bases {
			clock.end[track] = start + length[track]
		}
	}
	return nil
}

// continued is where a track ended in the segment before this one, if
// that segment came from the same run.
func (c *soundClock) continued(index int, track uint32) (uint64, bool) {
	if c == nil || c.next != index {
		return 0, false
	}
	end, ok := c.end[track]
	return end, ok
}

// splitFragmentedMP4 bounds memory even for malformed converter output.
func splitFragmentedMP4(path string) ([]byte, []byte, error) {
	f, e := os.Open(path)
	if e != nil {
		return nil, nil, e
	}
	defer f.Close()
	data, e := io.ReadAll(io.LimitReader(f, 128<<20+1))
	if e != nil || len(data) > 128<<20 {
		return nil, nil, errMP4Box
	}
	boxes, e := mp4Boxes(data, 0, len(data))
	if e != nil {
		return nil, nil, e
	}
	for _, b := range boxes {
		if b.kind == "moof" {
			if b.start > 4<<20 {
				return nil, nil, errMP4Box
			}
			return data[:b.start], data[b.start:], nil
		}
	}
	return nil, nil, errMP4Box
}
func publishMP4Init(dir string, init []byte) error {
	target := filepath.Join(dir, "init.mp4")
	if old, e := os.ReadFile(target); e == nil {
		if !bytes.Equal(old, init) {
			return errMP4InitChanged
		}
		return nil
	} else if !os.IsNotExist(e) {
		return e
	}
	if e := os.WriteFile(target+".tmp", init, 0600); e != nil {
		return e
	}
	return os.Rename(target+".tmp", target)
}
func promoteFMP4Segments(staging, dir string, t *copyTimeline, from int, final bool, clock *soundClock) (int, error) {
	highest := from - 1
	for i := from; i < t.count(); i++ {
		name := fmt.Sprintf("segment-%06d.m4s", i)
		source := filepath.Join(staging, fmt.Sprintf("segment-%06d.mp4", i))
		if _, e := os.Stat(source); e != nil {
			if segmentReady(filepath.Join(dir, name)) {
				highest = i
				continue
			}
			break
		}
		if !final {
			if _, e := os.Stat(filepath.Join(staging, fmt.Sprintf("segment-%06d.mp4", i+1))); e != nil {
				break
			}
		}
		init, media, e := splitFragmentedMP4(source)
		if e != nil {
			return highest, e
		}
		init, e = presentationOriginInit(init)
		if e != nil {
			return highest, e
		}
		if e = publishMP4Init(dir, init); e != nil {
			return highest, e
		}
		if e = rebaseFragments(init, media, t.Boundaries[i], i, clock); e != nil {
			return highest, e
		}
		path := filepath.Join(dir, name)
		if e = os.WriteFile(path+".tmp", media, 0600); e != nil {
			return highest, e
		}
		if e = os.Rename(path+".tmp", path); e != nil {
			return highest, e
		}
		_ = os.Remove(source)
		highest = i
	}
	return highest, nil
}

// presentationOriginInit normalizes a fragmented MP4 init segment so it is
// byte-identical across seek windows and starts cleanly at zero without edit
// lists (which Chrome MSE ignores in fMP4, causing a 1.0s video startup gap).
// It also strips per-frame HEVC SEI arrays from hvcC.
func presentationOriginInit(init []byte) ([]byte, error) {
	if _, e := mp4Timescales(init); e != nil {
		return nil, e
	}
	box := func(kind string, body []byte) []byte {
		out := make([]byte, 8+len(body))
		binary.BigEndian.PutUint32(out, uint32(len(out)))
		copy(out[4:], kind)
		copy(out[8:], body)
		return out
	}
	var rewrite func([]byte, string) ([]byte, error)
	rewrite = func(data []byte, parent string) ([]byte, error) {
		parts, e := mp4Boxes(data, 0, len(data))
		if e != nil {
			return nil, e
		}
		out := []byte{}
		for _, part := range parts {
			body := data[part.body:part.end]
			switch {
			case part.kind == "moov" || part.kind == "trak" || part.kind == "mdia" || part.kind == "minf" || part.kind == "stbl":
				body, e = rewrite(body, part.kind)
				if e != nil {
					return nil, e
				}
			case part.kind == "stsd" && len(body) >= 8:
				children, walkErr := rewrite(body[8:], "stsd")
				if walkErr != nil {
					return nil, walkErr
				}
				body = append(append([]byte(nil), body[:8]...), children...)
			case parent == "stsd" && (part.kind == "hvc1" || part.kind == "hev1" || part.kind == "dvh1" || part.kind == "dvhe") && len(body) >= 78:
				children, walkErr := rewrite(body[78:], part.kind)
				if walkErr != nil {
					return nil, walkErr
				}
				body = append(append([]byte(nil), body[:78]...), children...)
			case (parent == "hvc1" || parent == "hev1" || parent == "dvh1" || parent == "dvhe") && part.kind == "hvcC":
				body = stripHVCCSEIArrays(body)
			}
			if parent == "trak" && part.kind == "edts" {
				continue
			}
			out = append(out, box(part.kind, body)...)
		}
		return out, nil
	}
	return rewrite(init, "")
}

// stripHVCCSEIArrays removes HEVC PREFIX_SEI (39) and SUFFIX_SEI (40) arrays
// from an hvcC configuration record while preserving parameter sets (VPS/SPS/PPS).
// In-band hev1 sources with per-frame SEI (e.g. HDR10+, picture-timing, or hash SEI)
// otherwise cause movenc to embed each segment's first keyframe SEI into hvcC,
// changing init.mp4 across segments and failing publishMP4Init with errMP4InitChanged.
func stripHVCCSEIArrays(body []byte) []byte {
	if len(body) < 23 {
		return body
	}
	numArrays := int(body[22])
	if numArrays == 0 {
		return body
	}
	out := make([]byte, 0, len(body))
	out = append(out, body[:23]...)
	kept := 0
	stripped := false
	pos := 23
	for i := 0; i < numArrays; i++ {
		if pos+3 > len(body) {
			return body
		}
		arrayStart := pos
		nalType := body[pos] & 0x3f
		numNalus := int(binary.BigEndian.Uint16(body[pos+1 : pos+3]))
		pos += 3
		for j := 0; j < numNalus; j++ {
			if pos+2 > len(body) {
				return body
			}
			nalLen := int(binary.BigEndian.Uint16(body[pos : pos+2]))
			pos += 2
			if pos+nalLen > len(body) {
				return body
			}
			pos += nalLen
		}
		if nalType == 39 || nalType == 40 {
			stripped = true
			continue
		}
		out = append(out, body[arrayStart:pos]...)
		kept++
	}
	if !stripped {
		return body
	}
	if pos < len(body) {
		out = append(out, body[pos:]...)
	}
	out[22] = byte(kept)
	return out
}
