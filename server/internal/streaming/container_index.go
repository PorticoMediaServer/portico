package streaming

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"sort"
)

// A Matroska or MP4 file says where its keyframes are in one table of its own. Reading that
// table is a handful of reads wherever the file is. Asking FFmpeg about each grid line is a
// seek per six seconds of title instead, more than a thousand for a film: on remote storage
// each is a request against its provider's allowance, and the film was converted in full
// because its index could not be had in time.
//
// FFmpeg seeks by the same table, so both ways name the same keyframes. A file this cannot
// read (no table, a fragmented MP4, an edit list with cuts in it) is asked about line by line.

var errNoContainerIndex = errors.New("this file has no keyframe table that can be read by itself")

const (
	// indexTableLimit is the most one table may take in memory. A three-hour film's is a few
	// megabytes in either container.
	indexTableLimit = 64 << 20
	// indexReadAhead is how much is read at a time while looking for the table.
	indexReadAhead = 64 << 10
	// indexElementLimit bounds the elements passed over on the way to the table.
	indexElementLimit = 4096
)

// containerKeyframes returns the times, in seconds on the file's own clock, of the keyframes
// the first video track's table lists, in order.
func containerKeyframes(ctx context.Context, file io.ReaderAt, size int64) ([]float64, error) {
	r := &indexReader{ctx: ctx, file: file, size: size}
	head, err := r.at(0, 8)
	if err != nil {
		return nil, err
	}
	var times []float64
	switch {
	case binary.BigEndian.Uint32(head) == ebmlHeader:
		times, err = matroskaKeyframes(r)
	case string(head[4:8]) == "ftyp":
		times, err = mp4Keyframes(r)
	default:
		return nil, errNoContainerIndex
	}
	if err != nil {
		return nil, err
	}
	if len(times) == 0 {
		return nil, errNoContainerIndex
	}
	sort.Float64s(times)
	return times, nil
}

// tableTimeline makes a cut list from the file's own table. The one thing it still asks
// ffprobe is where the file's clock starts, which it answers from the head of the file.
func tableTimeline(ctx context.Context, file io.ReaderAt, size int64, probe timelineProbe, duration float64) (*copyTimeline, error) {
	ctx, cancel := context.WithTimeout(ctx, copyTimelineTimeout)
	defer cancel()
	keyframes, err := containerKeyframes(ctx, file, size)
	if err != nil {
		return nil, err
	}
	start, err := probeFormatStart(ctx, probe)
	if err != nil {
		return nil, err
	}
	return timelineFromKeyframes(duration, start, keyframes)
}

// timelineFromKeyframes answers each grid line with the keyframe at or before it.
func timelineFromKeyframes(duration, start float64, keyframes []float64) (*copyTimeline, error) {
	if !hlsDurationSupported(duration) {
		return nil, errCopyTimeline
	}
	lines := max(0, int(math.Ceil(duration/HLSSegmentSeconds))-1)
	times, ok := make([]float64, lines), make([]bool, lines)
	next := 0
	for k := range lines {
		line := start + float64(k+1)*HLSSegmentSeconds
		for next < len(keyframes) && keyframes[next] <= line+1e-6 {
			next++
		}
		if next > 0 {
			times[k], ok[k] = keyframes[next-1]-start, true
		}
	}
	return buildCopyTimeline(duration, times, ok)
}

// indexReader reads small pieces of a file through one buffer, so walking a header costs one
// request and not one per field.
type indexReader struct {
	ctx  context.Context
	file io.ReaderAt
	size int64
	buf  []byte
	from int64
}

func (r *indexReader) at(offset int64, length int) ([]byte, error) {
	if offset < 0 || length < 0 || length > indexTableLimit || offset+int64(length) > r.size {
		return nil, errNoContainerIndex
	}
	if offset < r.from || offset+int64(length) > r.from+int64(len(r.buf)) {
		if err := r.ctx.Err(); err != nil {
			return nil, err
		}
		buf := make([]byte, min(int64(max(length, indexReadAhead)), r.size-offset))
		if n, err := r.file.ReadAt(buf, offset); n < len(buf) {
			if err == nil || errors.Is(err, io.EOF) {
				err = io.ErrUnexpectedEOF
			}
			return nil, err
		}
		r.buf, r.from = buf, offset
	}
	return r.buf[offset-r.from:][:length], nil
}

const (
	ebmlHeader        = 0x1A45DFA3
	mkvSegment        = 0x18538067
	mkvSeekHead       = 0x114D9B74
	mkvSeek           = 0x4DBB
	mkvSeekID         = 0x53AB
	mkvSeekPosition   = 0x53AC
	mkvInfo           = 0x1549A966
	mkvTimestampScale = 0x2AD7B1
	mkvTracks         = 0x1654AE6B
	mkvTrackEntry     = 0xAE
	mkvTrackNumber    = 0xD7
	mkvTrackType      = 0x83
	mkvCluster        = 0x1F43B675
	mkvCues           = 0x1C53BB6B
	mkvCuePoint       = 0xBB
	mkvCueTime        = 0xB3
	mkvCuePositions   = 0xB7
	mkvCueTrack       = 0xF7
)

// ebmlNumber reads a variable-length number from b. An element's id keeps its length marker;
// a size does not, and all ones means it is not known.
func ebmlNumber(b []byte, keepMarker bool) (value uint64, length int, unknown bool) {
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false
	}
	length = 1
	for mask := byte(0x80); b[0]&mask == 0; mask >>= 1 {
		length++
	}
	if length > len(b) {
		return 0, 0, false
	}
	value = uint64(b[0])
	if !keepMarker {
		value &= 1<<(8-length) - 1
	}
	ones := value == 1<<(8-length)-1
	for _, next := range b[1:length] {
		value = value<<8 | uint64(next)
		ones = ones && next == 0xff
	}
	return value, length, !keepMarker && ones
}

// ebmlChildren calls each for every element in b.
func ebmlChildren(b []byte, each func(id uint64, body []byte)) error {
	for len(b) > 0 {
		id, idLength, _ := ebmlNumber(b, true)
		if idLength == 0 {
			return errNoContainerIndex
		}
		size, sizeLength, unknown := ebmlNumber(b[idLength:], false)
		head := idLength + sizeLength
		if sizeLength == 0 || unknown || size > uint64(len(b)-head) {
			return errNoContainerIndex
		}
		each(id, b[head:head+int(size)])
		b = b[head+int(size):]
	}
	return nil
}

func ebmlUint(b []byte) (value uint64) {
	for _, next := range b[:min(len(b), 8)] {
		value = value<<8 | uint64(next)
	}
	return value
}

// element reads the head of the element at offset: its id, and where its body is.
func (r *indexReader) element(offset int64) (id uint64, body, size int64, unknown bool, err error) {
	b, err := r.at(offset, int(min(12, r.size-offset)))
	if err != nil {
		return 0, 0, 0, false, err
	}
	id, idLength, _ := ebmlNumber(b, true)
	if idLength == 0 || idLength > 4 {
		return 0, 0, 0, false, errNoContainerIndex
	}
	length, sizeLength, unknown := ebmlNumber(b[idLength:], false)
	if sizeLength == 0 || !unknown && length > uint64(r.size) {
		return 0, 0, 0, false, errNoContainerIndex
	}
	return id, offset + int64(idLength+sizeLength), int64(length), unknown, nil
}

func matroskaKeyframes(r *indexReader) ([]float64, error) {
	_, body, size, _, err := r.element(0)
	if err != nil {
		return nil, err
	}
	id, segment, _, _, err := r.element(body + size)
	if err != nil {
		return nil, err
	}
	if id != mkvSegment {
		return nil, errNoContainerIndex
	}
	scale, video := uint64(1_000_000), uint64(0)
	var cues int64
	var heads []int64 // seek heads named by another one
	seekHead := func(b []byte) error {
		return ebmlChildren(b, func(id uint64, entry []byte) {
			if id != mkvSeek {
				return
			}
			var target, position uint64
			_ = ebmlChildren(entry, func(id uint64, value []byte) {
				switch id {
				case mkvSeekID:
					target = ebmlUint(value)
				case mkvSeekPosition:
					position = ebmlUint(value)
				}
			})
			if position == 0 || position > uint64(r.size) {
				return
			}
			switch target {
			case mkvCues:
				cues = segment + int64(position)
			case mkvSeekHead:
				heads = append(heads, segment+int64(position))
			}
		})
	}
	// The description comes before the first picture: it is walked to there.
	at := segment
	for n := 0; at < r.size && n < indexElementLimit; n++ {
		id, body, size, unknown, err := r.element(at)
		if err != nil {
			return nil, err
		}
		if id == mkvCluster || unknown {
			break
		}
		if id == mkvCues {
			cues = at
		}
		if id == mkvSeekHead || id == mkvInfo || id == mkvTracks {
			if size > indexTableLimit {
				return nil, errNoContainerIndex
			}
			b, err := r.at(body, int(size))
			if err != nil {
				return nil, err
			}
			switch id {
			case mkvSeekHead:
				err = seekHead(b)
			case mkvInfo:
				err = ebmlChildren(b, func(id uint64, value []byte) {
					if id == mkvTimestampScale && ebmlUint(value) > 0 {
						scale = ebmlUint(value)
					}
				})
			case mkvTracks:
				err = ebmlChildren(b, func(id uint64, entry []byte) {
					if id != mkvTrackEntry || video != 0 {
						return
					}
					var number, kind uint64
					_ = ebmlChildren(entry, func(id uint64, value []byte) {
						switch id {
						case mkvTrackNumber:
							number = ebmlUint(value)
						case mkvTrackType:
							kind = ebmlUint(value)
						}
					})
					if kind == 1 {
						video = number
					}
				})
			}
			if err != nil {
				return nil, err
			}
		}
		at = body + size
	}
	for n := 0; cues == 0 && n < len(heads) && n < 4; n++ {
		id, body, size, unknown, err := r.element(heads[n])
		if err != nil || id != mkvSeekHead || unknown || size > indexTableLimit {
			continue
		}
		b, err := r.at(body, int(size))
		if err != nil {
			return nil, err
		}
		if err = seekHead(b); err != nil {
			return nil, err
		}
	}
	if cues == 0 || video == 0 {
		return nil, errNoContainerIndex
	}
	id, body, size, unknown, err := r.element(cues)
	if err != nil {
		return nil, err
	}
	if id != mkvCues || unknown || size > indexTableLimit {
		return nil, errNoContainerIndex
	}
	table, err := r.at(body, int(size))
	if err != nil {
		return nil, err
	}
	var times []float64
	err = ebmlChildren(table, func(id uint64, point []byte) {
		if id != mkvCuePoint {
			return
		}
		var at uint64
		ours := false
		_ = ebmlChildren(point, func(id uint64, value []byte) {
			switch id {
			case mkvCueTime:
				at = ebmlUint(value)
			case mkvCuePositions:
				_ = ebmlChildren(value, func(id uint64, value []byte) {
					ours = ours || id == mkvCueTrack && ebmlUint(value) == video
				})
			}
		})
		if ours {
			times = append(times, float64(at)*float64(scale)/1e9)
		}
	})
	return times, err
}

// eachMP4Box calls each for every box in b.
func eachMP4Box(b []byte, each func(kind string, body []byte) error) error {
	boxes, err := mp4Boxes(b, 0, len(b))
	if err != nil {
		return errNoContainerIndex
	}
	for _, box := range boxes {
		if err := each(box.kind, b[box.body:box.end]); err != nil {
			return err
		}
	}
	return nil
}

func mp4Keyframes(r *indexReader) ([]float64, error) {
	at := int64(0)
	for n := 0; at+8 <= r.size && n < indexElementLimit; n++ {
		b, err := r.at(at, int(min(16, r.size-at)))
		if err != nil {
			return nil, err
		}
		size, head := int64(binary.BigEndian.Uint32(b)), int64(8)
		if size == 1 && len(b) == 16 {
			size, head = int64(binary.BigEndian.Uint64(b[8:])), 16
		} else if size == 0 {
			size = r.size - at
		}
		if size < head || size > r.size-at {
			return nil, errNoContainerIndex
		}
		if string(b[4:8]) == "moov" {
			if size > indexTableLimit {
				return nil, errNoContainerIndex
			}
			moov, err := r.at(at+head, int(size-head))
			if err != nil {
				return nil, err
			}
			return mp4MovieKeyframes(moov)
		}
		at += size
	}
	return nil, errNoContainerIndex
}

func mp4MovieKeyframes(moov []byte) (times []float64, err error) {
	movieScale := uint32(0)
	found := false
	err = eachMP4Box(moov, func(kind string, body []byte) error {
		switch kind {
		case "mvex":
			// The pictures are in fragments, which this table does not list.
			return errNoContainerIndex
		case "mvhd":
			movieScale = mp4Timescale(body)
		case "trak":
			if found {
				return nil
			}
			track := mp4Track{}
			if err := track.read(body); err != nil {
				return err
			}
			if track.handler == "vide" {
				found = true
				times, err = track.keyframes(movieScale)
				return err
			}
		}
		return nil
	})
	return times, err
}

// mp4Timescale is the units per second an mvhd or mdhd box declares.
func mp4Timescale(body []byte) uint32 {
	at := 12
	if len(body) > 0 && body[0] == 1 {
		at = 20
	}
	if len(body) < at+4 {
		return 0
	}
	return binary.BigEndian.Uint32(body[at:])
}

type mp4Track struct {
	handler                            string
	timescale                          uint32
	edits, durations, offsets, syncing []byte
}

func (t *mp4Track) read(b []byte) error {
	return eachMP4Box(b, func(kind string, body []byte) error {
		switch kind {
		case "mdia", "minf", "stbl", "edts":
			return t.read(body)
		case "hdlr":
			// Under minf QuickTime names the kind of data reference; the track's own is first.
			if t.handler == "" && len(body) >= 12 {
				t.handler = string(body[8:12])
			}
		case "mdhd":
			t.timescale = mp4Timescale(body)
		case "elst":
			t.edits = body
		case "stts":
			t.durations = body
		case "ctts":
			t.offsets = body
		case "stss":
			t.syncing = body
		}
		return nil
	})
}

// mp4Table is the entries of a table of fixed-size rows, after its version and count.
func mp4Table(b []byte, row int) ([]byte, int, error) {
	if len(b) < 8 {
		return nil, 0, errNoContainerIndex
	}
	count := int64(binary.BigEndian.Uint32(b[4:]))
	if count*int64(row) > int64(len(b)-8) {
		return nil, 0, errNoContainerIndex
	}
	return b[8:], int(count), nil
}

// shift is what the edit list adds to every time of the track, in seconds: a pause before it
// starts, less the part of it that is skipped. A list that cuts or repeats has no one answer.
func (t *mp4Track) shift(movieScale uint32) (float64, error) {
	if t.edits == nil {
		return 0, nil
	}
	row := 12
	if len(t.edits) > 0 && t.edits[0] == 1 {
		row = 20
	}
	rows, count, err := mp4Table(t.edits, row)
	if err != nil {
		return 0, err
	}
	shift, placed := 0.0, false
	for n := range count {
		entry := rows[n*row:]
		var length uint64
		var from int64
		if row == 20 {
			length, from = binary.BigEndian.Uint64(entry), int64(binary.BigEndian.Uint64(entry[8:]))
		} else {
			length, from = uint64(binary.BigEndian.Uint32(entry)), int64(int32(binary.BigEndian.Uint32(entry[4:])))
		}
		switch {
		case placed:
			return 0, errNoContainerIndex
		case from >= 0:
			shift, placed = shift-float64(from)/float64(t.timescale), true
		case movieScale == 0:
			return 0, errNoContainerIndex
		default:
			shift += float64(length) / float64(movieScale)
		}
	}
	return shift, nil
}

func (t *mp4Track) keyframes(movieScale uint32) ([]float64, error) {
	if t.timescale == 0 {
		return nil, errNoContainerIndex
	}
	shift, err := t.shift(movieScale)
	if err != nil {
		return nil, err
	}
	durations, runs, err := mp4Table(t.durations, 8)
	if err != nil {
		return nil, err
	}
	var offsets, syncing []byte
	offsetRuns, syncs := 0, 0
	if t.offsets != nil {
		if offsets, offsetRuns, err = mp4Table(t.offsets, 8); err != nil {
			return nil, err
		}
	}
	// Without a list of them every picture is a keyframe.
	every := t.syncing == nil
	if !every {
		if syncing, syncs, err = mp4Table(t.syncing, 4); err != nil {
			return nil, err
		}
	}
	var times []float64
	sample, decoded := int64(1), int64(0) // sync samples are numbered from one
	sync, offsetRun, offsetLeft := 0, -1, int64(0)
	offset := int64(0)
	for run := range runs {
		count, step := int64(binary.BigEndian.Uint32(durations[run*8:])), int64(binary.BigEndian.Uint32(durations[run*8+4:]))
		for range count {
			if !every && sync >= syncs {
				return times, nil
			}
			if sample > 20_000_000 {
				return nil, errNoContainerIndex
			}
			for offsetLeft == 0 && offsetRun+1 < offsetRuns {
				offsetRun++
				offsetLeft = int64(binary.BigEndian.Uint32(offsets[offsetRun*8:]))
				offset = int64(int32(binary.BigEndian.Uint32(offsets[offsetRun*8+4:])))
			}
			if every || int64(binary.BigEndian.Uint32(syncing[sync*4:])) == sample {
				times = append(times, float64(decoded+offset)/float64(t.timescale)+shift)
				sync++
			}
			if offsetLeft > 0 {
				if offsetLeft--; offsetLeft == 0 {
					offset = 0
				}
			}
			decoded += step
			sample++
		}
	}
	return times, nil
}
