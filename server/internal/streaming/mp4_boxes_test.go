package streaming

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/decodertest"
	"io"
	"sort"
)

func TestCopyFMP4SegmentsAreSelfConsistentAfterRestart(t *testing.T) {
	for _, codec := range []string{"hevc", "av1"} {
		t.Run(codec, func(t *testing.T) { testCopyFMP4Restart(t, codec) })
	}
}
func testCopyFMP4Restart(t *testing.T, codec string) {
	binary := decodertest.QualifiedFFmpeg(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	root := t.TempDir()
	source := filepath.Join(root, "hdr.mkv")
	args := []string{
		"-v",
		"error",
		"-y",
		"-f",
		"lavfi",
		"-i",
		"testsrc2=size=160x90:rate=24",
		"-t",
		"25",
		"-c:v",
		"libx265",
		"-preset",
		"ultrafast",
		"-pix_fmt",
		"yuv420p10le",
		"-x265-params",
		"keyint=96:min-keyint=96:scenecut=0:log-level=error",
		"-color_primaries",
		"bt2020",
		"-color_trc",
		"smpte2084",
		"-colorspace",
		"bt2020nc",
		source,
	}
	if codec == "av1" {
		encoders, err := exec.CommandContext(ctx, binary, "-hide_banner", "-encoders").CombinedOutput()
		if err != nil || !strings.Contains(string(encoders), "libsvtav1") {
			decodertest.Unavailable(t, "libsvtav1 required")
		}
		args = []string{
			"-v",
			"error",
			"-y",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=size=160x96:rate=24",
			"-t",
			"25",
			"-c:v",
			"libsvtav1",
			"-preset",
			"12",
			"-g",
			"96",
			"-svtav1-params",
			"scd=0:lp=2",
			"-pix_fmt",
			"yuv420p10le",
			source,
		}
	}
	if out, e := exec.CommandContext(ctx, binary, args...).CombinedOutput(); e != nil {
		t.Fatalf("fixture: %v %s", e, out)
	}
	timeline := &copyTimeline{Boundaries: []float64{0, 4, 12, 16, 24, 25}}
	var reference []byte
	window0PTS := map[int]float64{}
	for _, from := range []int{0, 3} {
		stage := filepath.Join(root, fmt.Sprint(from))
		outdir := stage + "-out"
		os.MkdirAll(stage, 0700)
		os.MkdirAll(outdir, 0700)
		args = []string{
			"-v",
			"error",
			"-y",
			"-ss",
			fmt.Sprintf("%.3f", timeline.Boundaries[from]+.002),
			"-i",
			source,
			"-map",
			"0:v:0",
			"-an",
			"-c:v",
			"copy",
			"-tag:v",
			"hvc1",
			"-map_metadata",
			"-1",
			"-fflags",
			"+bitexact",
			"-muxdelay",
			"0",
			"-muxpreload",
			"0",
		}
		if codec == "av1" {
			for i := range args {
				if args[i] == "hvc1" {
					args[i] = "av01"
				}
			}
		}
		args = append(args, copySegmentArgs(timeline, from, stage, true)...)
		if out, e := exec.CommandContext(ctx, binary, args...).CombinedOutput(); e != nil {
			t.Fatalf("segments: %v %s", e, out)
		}
		_, e := promoteFMP4Segments(stage, outdir, timeline, from, true, nil)
		if e != nil {
			t.Fatal(e)
		}
		init, e := os.ReadFile(filepath.Join(outdir, "init.mp4"))
		if e != nil {
			t.Fatal(e)
		}
		if bytes.Contains(init, []byte("elst")) {
			t.Fatalf("window %d init.mp4 must not contain an elst edit list box", from)
		}
		if reference == nil {
			reference = init
		} else if !bytes.Equal(reference, init) {
			t.Fatal("restart changed initialization")
		}
		for index := from; index < timeline.count(); index++ {
			media, e := os.ReadFile(filepath.Join(outdir, fmt.Sprintf("segment-%06d.m4s", index)))
			if e != nil {
				t.Fatal(e)
			}
			if index == 0 {
				if tfdt, ok := firstTFDT(media); !ok || tfdt != 0 {
					t.Fatalf("segment 0 tfdt=%d (ok=%v), want 0", tfdt, ok)
				}
			}
			combined := filepath.Join(root, "joined.mp4")
			os.WriteFile(combined, append(append([]byte{}, init...), media...), 0600)
			data, e := exec.CommandContext(ctx, decodertest.QualifiedFFprobe(t), "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "json", combined).Output()
			if e != nil {
				t.Fatal(e)
			}
			var parsed struct {
				Packets []struct {
					PTS string `json:"pts_time"`
				} `json:"packets"`
			}
			if json.Unmarshal(data, &parsed) != nil || len(parsed.Packets) == 0 {
				t.Fatal(string(data))
			}
			first := math.Inf(1)
			for _, p := range parsed.Packets {
				v, _ := strconv.ParseFloat(p.PTS, 64)
				first = math.Min(first, v)
			}
			if pts, ok := keyframePresentationSeconds(init, media); !ok || math.Abs(pts-timeline.Boundaries[index]) > .001 {
				t.Fatalf("window %d segment %d box PTS %f (ok=%v) want %f", from, index, pts, ok, timeline.Boundaries[index])
			}
			// Without an elst edit list, AV1 starts at exact boundary (0ms); B-frame
			// HEVC with trun v1 signed CTS is reported by ffprobe with its <=2-frame
			// reorder dts_shift (~83ms), never a 1.0s gap.
			tol := 0.001
			if codec == "hevc" {
				tol = 0.15
			}
			if math.Abs(first-timeline.Boundaries[index]) > tol {
				t.Fatalf("window %d segment %d ffprobe PTS %f want %f (tol %.3f)", from, index, first, timeline.Boundaries[index], tol)
			}
			if from == 0 {
				window0PTS[index] = first
			} else if prev, ok := window0PTS[index]; ok && math.Abs(first-prev) > tol {
				t.Fatalf("window %d segment %d ffprobe PTS %f diverged from window 0 PTS %f", from, index, first, prev)
			}
			if out, e := exec.CommandContext(ctx, binary, "-v", "error", "-i", combined, "-f", "null", "-").CombinedOutput(); e != nil {
				t.Fatalf("decode: %v %s", e, out)
			}
		}
	}
}
func TestMP4BoxBounds(t *testing.T) {
	for _, v := range [][]byte{{}, {0, 0, 0, 1, 'm', 'o', 'o', 'f'}, {0, 0, 0, 100, 'm', 'o', 'o', 'f'}} {
		if len(v) == 0 {
			continue
		}
		if _, e := mp4Boxes(v, 0, len(v)); e == nil {
			t.Fatal("accepted truncated box")
		}
	}
}

// A copied picture with converted sound: across the segments of one run the
// sound has no gap and no overlap, though its frames never end on a cut.
func TestCopiedPictureKeepsItsConvertedSoundUnbroken(t *testing.T) {
	binary := decodertest.QualifiedFFmpeg(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	root := t.TempDir()
	source, stage, outdir := filepath.Join(root, "film.mkv"), filepath.Join(root, "stage"), filepath.Join(root, "out")
	os.MkdirAll(stage, 0700)
	os.MkdirAll(outdir, 0700)
	if out, e := exec.CommandContext(ctx, binary, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "13", "-c:v", "libx264", "-preset", "ultrafast",
		"-g", "48", "-c:a", "ac3", source).CombinedOutput(); e != nil {
		t.Fatalf("fixture: %v %s", e, out)
	}
	timeline := &copyTimeline{Boundaries: []float64{0, 4, 10, 13}}
	args := append([]string{"-v", "error", "-y", "-i", source, "-map", "0:v:0", "-map", "0:a:0", "-c:v", "copy", "-c:a", "flac",
		"-strict", "-2", "-map_metadata", "-1", "-fflags", "+bitexact", "-muxdelay", "0", "-muxpreload", "0"},
		copySegmentArgs(timeline, 0, stage, true)...)
	if out, e := exec.CommandContext(ctx, binary, args...).CombinedOutput(); e != nil {
		t.Fatalf("segments: %v %s", e, out)
	}
	if _, e := promoteFMP4Segments(stage, outdir, timeline, 0, true, &soundClock{}); e != nil {
		t.Fatal(e)
	}
	joined, e := os.ReadFile(filepath.Join(outdir, "init.mp4"))
	if e != nil {
		t.Fatal(e)
	}
	for index := 0; index < timeline.count(); index++ {
		media, e := os.ReadFile(filepath.Join(outdir, fmt.Sprintf("segment-%06d.m4s", index)))
		if e != nil {
			t.Fatal(e)
		}
		joined = append(joined, media...)
	}
	combined := filepath.Join(root, "joined.mp4")
	os.WriteFile(combined, joined, 0600)
	// Sound frames all have one length, so each starts one frame after the one before.
	out, e := exec.CommandContext(ctx, decodertest.QualifiedFFprobe(t), "-v", "error", "-select_streams", "a:0",
		"-show_entries", "packet=pts_time", "-of", "csv=p=0", combined).Output()
	if e != nil {
		t.Fatal(e)
	}
	var starts []float64
	for _, row := range strings.Fields(string(out)) {
		at, e := strconv.ParseFloat(strings.TrimSuffix(row, ","), 64)
		if e != nil {
			t.Fatalf("sound packet time %q", row)
		}
		starts = append(starts, at)
	}
	if len(starts) < 100 || starts[len(starts)-1] < 12.8 {
		t.Fatalf("%d sound packets, the last at %v", len(starts), starts[len(starts)-1:])
	}
	frame := starts[1] - starts[0]
	for i := 2; i < len(starts); i++ {
		if math.Abs(starts[i]-starts[i-1]-frame) > .001 {
			t.Fatalf("sound packet %d starts at %f, %f after the one before; a frame is %f", i, starts[i], starts[i]-starts[i-1], frame)
		}
	}
}

// A keyframe of an open group of pictures is stored before frames that are shown before it, so
// a cut there has frames of the segment before at its head. Every picture still belongs where
// the file shows it: one frame after another across the cuts, whichever segment a run began at.
func TestCopiedOpenGroupsOfPicturesLeaveNoGapAtACut(t *testing.T) {
	binary, ffprobe := decodertest.QualifiedFFmpeg(t), decodertest.QualifiedFFprobe(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	const frame = 1.0 / 30
	for _, codec := range []struct {
		name, tag string
		args      []string
	}{
		{"hevc", "hvc1", []string{"-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le", "-x265-params",
			"keyint=60:min-keyint=60:scenecut=0:open-gop=1:bframes=4:b-adapt=0:log-level=error"}},
		{"h264", "avc1", []string{"-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-x264-params",
			"keyint=60:min-keyint=60:scenecut=0:open-gop=1:bframes=3:b-adapt=0"}},
	} {
		root := t.TempDir()
		source := filepath.Join(root, "film.mkv")
		make := append([]string{"-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=30", "-t", "14"}, codec.args...)
		if out, e := exec.CommandContext(ctx, binary, append(make, source)...).CombinedOutput(); e != nil {
			t.Fatalf("%s fixture: %v %s", codec.name, e, out)
		}
		probe := func(args ...string) ([]byte, error) {
			return exec.CommandContext(ctx, ffprobe, append(append([]string{"-v", "error"}, args...), source)...).Output()
		}
		timeline, e := probeCopyTimeline(ctx, func(_ context.Context, args ...string) ([]byte, error) { return probe(args...) },
			func(context.Context, io.Writer) error { return errCopyTimeline }, 14)
		if e != nil || timeline.count() != 3 {
			t.Fatalf("%s timeline %+v %v", codec.name, timeline, e)
		}
		for from := range 2 {
			stage, outdir := filepath.Join(root, fmt.Sprint("stage", from)), filepath.Join(root, fmt.Sprint("out", from))
			os.MkdirAll(stage, 0700)
			os.MkdirAll(outdir, 0700)
			args := []string{"-v", "error", "-y"}
			if from > 0 {
				args = append(args, "-ss", strconv.FormatFloat(timeline.Boundaries[from]+.002, 'f', 6, 64))
			}
			args = append(args, "-i", source, "-map", "0:v:0", "-c:v", "copy", "-tag:v", codec.tag, "-map_metadata", "-1", "-fflags", "+bitexact")
			if from > 0 {
				args = applyCopySeekDropBSF(args, &DeliveryPlan{VideoAction: "copy", AudioAction: "none"})
			}
			args = append(append(args, "-muxdelay", "0", "-muxpreload", "0"), copySegmentArgs(timeline, from, stage, true)...)
			if out, e := exec.CommandContext(ctx, binary, args...).CombinedOutput(); e != nil {
				t.Fatalf("%s segments: %v %s", codec.name, e, out)
			}
			if _, e := promoteFMP4Segments(stage, outdir, timeline, from, true, &soundClock{}); e != nil {
				t.Fatal(codec.name, e)
			}
			joined, e := os.ReadFile(filepath.Join(outdir, "init.mp4"))
			if e != nil {
				t.Fatal(e)
			}
			for index := from; index < timeline.count(); index++ {
				media, e := os.ReadFile(filepath.Join(outdir, fmt.Sprintf("segment-%06d.m4s", index)))
				if e != nil {
					t.Fatal(e)
				}
				if at, ok := keyframePresentationSeconds(joined, media); !ok || math.Abs(at-timeline.Boundaries[index]) > .001 {
					t.Errorf("%s from %d: segment %d shows its keyframe at %f, not at the cut %f", codec.name, from, index, at, timeline.Boundaries[index])
				}
				joined = append(joined, media...)
			}
			combined := filepath.Join(root, "joined.mp4")
			os.WriteFile(combined, joined, 0600)
			out, e := exec.CommandContext(ctx, ffprobe, "-v", "error", "-show_entries", "packet=pts_time,dts_time", "-of", "csv=p=0", combined).Output()
			if e != nil {
				t.Fatal(e)
			}
			var shown, decoded []float64
			for _, row := range strings.Fields(string(out)) {
				fields := strings.Split(row, ",")
				pts, e := strconv.ParseFloat(fields[0], 64)
				dts, e2 := strconv.ParseFloat(fields[1], 64)
				if e != nil || e2 != nil {
					t.Fatalf("packet %q", row)
				}
				shown, decoded = append(shown, pts), append(decoded, dts)
			}
			for i := 1; i < len(decoded); i++ {
				if decoded[i] <= decoded[i-1] {
					t.Errorf("%s from %d: packet %d decodes at %f, not after %f", codec.name, from, i, decoded[i], decoded[i-1])
				}
			}
			sort.Float64s(shown)
			for i := 1; i < len(shown); i++ {
				if math.Abs(shown[i]-shown[i-1]-frame) > .003 {
					t.Errorf("%s from %d: a picture at %f follows the one at %f", codec.name, from, shown[i], shown[i-1])
				}
			}
			if want := 14 - timeline.Boundaries[from]; math.Abs(shown[len(shown)-1]+frame-shown[0]-want) > .05 {
				t.Errorf("%s from %d: pictures run from %f to %f", codec.name, from, shown[0], shown[len(shown)-1])
			}
		}
	}
}

func firstTFDT(media []byte) (uint64, bool) {
	boxes, err := mp4Boxes(media, 0, len(media))
	if err != nil {
		return 0, false
	}
	for _, b := range boxes {
		if b.kind != "moof" {
			continue
		}
		trafs, err := mp4Boxes(media, b.body, b.end)
		if err != nil {
			return 0, false
		}
		for _, traf := range trafs {
			if traf.kind != "traf" {
				continue
			}
			dt, err := mp4Child(media, traf, "tfdt")
			if err != nil || dt.end-dt.body < 8 {
				return 0, false
			}
			if media[dt.body] == 1 {
				if dt.body+12 > dt.end {
					return 0, false
				}
				return binary.BigEndian.Uint64(media[dt.body+4:]), true
			}
			return uint64(binary.BigEndian.Uint32(media[dt.body+4:])), true
		}
	}
	return 0, false
}

// keyframePresentationSeconds is when the first sample of media, the keyframe it was cut at, is
// shown by the ISO BMFF / MSE clock: (tfdt + cts) / timescale.
func keyframePresentationSeconds(init, media []byte) (float64, bool) {
	scales, err := mp4Timescales(init)
	if err != nil {
		return 0, false
	}
	boxes, err := mp4Boxes(media, 0, len(media))
	if err != nil {
		return 0, false
	}
	for _, b := range boxes {
		if b.kind != "moof" {
			continue
		}
		trafs, err := mp4Boxes(media, b.body, b.end)
		if err != nil {
			return 0, false
		}
		for _, traf := range trafs {
			if traf.kind != "traf" {
				continue
			}
			hd, err := mp4Child(media, traf, "tfhd")
			if err != nil {
				return 0, false
			}
			trackID := binary.BigEndian.Uint32(media[hd.body+4:])
			scale := scales[trackID]
			if scale == 0 {
				return 0, false
			}
			dt, err := mp4Child(media, traf, "tfdt")
			if err != nil {
				return 0, false
			}
			var tfdt uint64
			if media[dt.body] == 1 {
				tfdt = binary.BigEndian.Uint64(media[dt.body+4:])
			} else {
				tfdt = uint64(binary.BigEndian.Uint32(media[dt.body+4:]))
			}
			run, err := mp4Child(media, traf, "trun")
			if err != nil {
				return 0, false
			}
			flags := binary.BigEndian.Uint32(media[run.body:]) & 0xffffff
			at := run.body + 8
			for _, field := range []uint32{1, 4, 0x100, 0x200, 0x400} {
				if flags&field != 0 {
					at += 4
				}
			}
			cts := int64(0)
			if flags&0x800 != 0 {
				cts = int64(binary.BigEndian.Uint32(media[at:]))
				if media[run.body] == 1 {
					cts = int64(int32(cts))
				}
			}
			return float64(int64(tfdt)+cts) / float64(scale), true
		}
	}
	return 0, false
}

// MKV copy-remux into fMP4 with a non-zero initial video PTS offset (1.0s)
// or B-frame negative DTS must produce init.mp4 without a 1.0s elst edit list and
// segment-000000.m4s with tfdt=0 so Chrome MSE does not stall with a [1.0, ...] buffer gap.
func TestWave4CopyFMP4ZeroOriginNoEditListWithOffsetMKV(t *testing.T) {
	binary := decodertest.QualifiedFFmpeg(t)
	ffprobe := decodertest.QualifiedFFprobe(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	encodersOut, _ := exec.CommandContext(ctx, binary, "-hide_banner", "-encoders").CombinedOutput()
	hasSVT := strings.Contains(string(encodersOut), "libsvtav1")

	for _, tc := range []struct {
		name  string
		vArgs []string
		tag   string
		tol   float64
	}{
		{
			name:  "h264-bframes-1s-offset",
			vArgs: []string{"-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "48"},
			tag:   "avc1",
			tol:   0.15,
		},
		{
			name:  "hevc-bframes-1s-offset",
			vArgs: []string{"-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "keyint=48:min-keyint=48:scenecut=0:log-level=error"},
			tag:   "hvc1",
			tol:   0.15,
		},
		{
			name:  "av1-1s-offset",
			vArgs: []string{"-c:v", "libsvtav1", "-preset", "12", "-g", "48", "-svtav1-params", "scd=0:lp=2"},
			tag:   "av01",
			tol:   0.001,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.tag == "av01" && !hasSVT {
				t.Skip("libsvtav1 unavailable")
			}
			root := t.TempDir()
			source := filepath.Join(root, "offset.mkv")
			stage := filepath.Join(root, "stage")
			outdir := filepath.Join(root, "out")
			_ = os.MkdirAll(stage, 0700)
			_ = os.MkdirAll(outdir, 0700)
			// Shift video stream by +1.0s relative to audio in the source MKV.
			makeArgs := []string{
				"-v", "error", "-y",
				"-itsoffset", "1.0", "-f", "lavfi", "-i", "testsrc2=size=160x96:rate=24",
				"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
				"-t", "9",
			}
			makeArgs = append(makeArgs, tc.vArgs...)
			makeArgs = append(makeArgs, "-c:a", "aac", "-b:a", "128k", source)
			if out, err := exec.CommandContext(ctx, binary, makeArgs...).CombinedOutput(); err != nil {
				t.Fatalf("make fixture: %v %s", err, out)
			}
			timeline := &copyTimeline{Boundaries: []float64{0, 4, 8, 9}}
			remuxArgs := []string{
				"-v", "error", "-y", "-i", source,
				"-map", "0:v:0", "-map", "0:a:0",
				"-c:v", "copy", "-c:a", "copy",
				"-tag:v", tc.tag,
				"-map_metadata", "-1", "-fflags", "+bitexact",
				"-muxdelay", "0", "-muxpreload", "0",
			}
			remuxArgs = append(remuxArgs, copySegmentArgs(timeline, 0, stage, true)...)
			if out, err := exec.CommandContext(ctx, binary, remuxArgs...).CombinedOutput(); err != nil {
				t.Fatalf("remux: %v %s", err, out)
			}
			if _, err := promoteFMP4Segments(stage, outdir, timeline, 0, true, &soundClock{}); err != nil {
				t.Fatalf("promote: %v", err)
			}
			init, err := os.ReadFile(filepath.Join(outdir, "init.mp4"))
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(init, []byte("elst")) {
				t.Fatal("init.mp4 must not contain an elst box")
			}
			media, err := os.ReadFile(filepath.Join(outdir, "segment-000000.m4s"))
			if err != nil {
				t.Fatal(err)
			}
			if tfdt, ok := firstTFDT(media); !ok || tfdt != 0 {
				t.Fatalf("segment-000000.m4s tfdt=%d (ok=%v), want 0", tfdt, ok)
			}
			combined := filepath.Join(root, "seg0.mp4")
			if err := os.WriteFile(combined, append(append([]byte{}, init...), media...), 0600); err != nil {
				t.Fatal(err)
			}
			for _, sel := range []string{"v:0", "a:0"} {
				out, err := exec.CommandContext(ctx, ffprobe, "-v", "error", "-select_streams", sel, "-show_entries", "packet=pts_time", "-of", "csv=p=0", combined).Output()
				if err != nil {
					t.Fatalf("ffprobe %s: %v", sel, err)
				}
				first := math.Inf(1)
				for _, line := range strings.Fields(string(out)) {
					v, parseErr := strconv.ParseFloat(strings.TrimSuffix(line, ","), 64)
					if parseErr == nil {
						first = math.Min(first, v)
					}
				}
				if math.IsInf(first, 0) || first < -0.05 || first > tc.tol {
					t.Fatalf("stream %s first PTS=%f, want near 0 (<= %.3f, no 1.0s startup gap)", sel, first, tc.tol)
				}
			}
		})
	}
}
