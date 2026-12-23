package streaming

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/decodertest"
)

// readCounter counts the reads a keyframe table costs; on remote storage each is a request.
type readCounter struct {
	io.ReaderAt
	reads int
}

func (r *readCounter) ReadAt(p []byte, off int64) (int, error) {
	r.reads++
	return r.ReaderAt.ReadAt(p, off)
}

// The table in the file gives the cuts a reading of the whole file gives, in the two kinds of
// file nearly every film is, with the table in front of the pictures and behind them.
func TestTheContainersOwnTableGivesTheSourcesCuts(t *testing.T) {
	ffmpeg, ffprobe := decodertest.QualifiedFFmpeg(t), decodertest.QualifiedFFprobe(t)
	dir := t.TempDir()
	for name, args := range map[string][]string{
		"film.mkv":       nil,
		"cues-first.mkv": {"-cues_to_front", "1"},
		"film.mp4":       nil,
		"faststart.mp4":  {"-movflags", "+faststart"},
		"film.mov":       nil,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			path := filepath.Join(dir, name)
			// Uneven keyframes, reordered pictures, and sound that starts before the picture.
			full := []string{"-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=25:duration=70", "-f", "lavfi", "-i", "sine=duration=70",
				"-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "1000", "-force_key_frames", "expr:gte(t,n_forced*4.4)", "-c:a", "aac"}
			if out, err := exec.Command(ffmpeg, append(append(full, args...), path)...).CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, out)
			}
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			probe := func(ctx context.Context, args ...string) ([]byte, error) {
				return exec.CommandContext(ctx, ffprobe, append(append([]string{"-v", "error"}, args...), path)...).Output()
			}
			want := sourceCutList(t, path)
			reader := &readCounter{ReaderAt: file}
			timeline, err := tableTimeline(context.Background(), reader, info.Size(), probe, want[len(want)-1])
			if err != nil {
				t.Fatal(err)
			}
			if len(timeline.Boundaries) != len(want) {
				t.Fatalf("cuts %v, want %v", timeline.Boundaries, want)
			}
			for i := range want {
				if math.Abs(timeline.Boundaries[i]-want[i]) > 0.002 {
					t.Fatalf("cuts %v, want %v", timeline.Boundaries, want)
				}
			}
			if reader.reads > 6 {
				t.Fatalf("the table took %d reads", reader.reads)
			}
		})
	}
}

// A file with no table of its own, a cut-off one and one that lies about its sizes are left to
// the grid line by grid line reading.
func TestAFileWithNoUsableTableIsRefused(t *testing.T) {
	box := func(kind string, body ...byte) []byte {
		return append([]byte{0, 0, 0, byte(8 + len(body)), kind[0], kind[1], kind[2], kind[3]}, body...)
	}
	for name, raw := range map[string][]byte{
		"empty":               {},
		"mpeg-ts":             bytes.Repeat([]byte{0x47}, 188*4),
		"matroska head only":  {0x1A, 0x45, 0xDF, 0xA3, 0x80},
		"matroska no cues":    {0x1A, 0x45, 0xDF, 0xA3, 0x80, 0x18, 0x53, 0x80, 0x67, 0x85, 0x1F, 0x43, 0xB6, 0x75, 0x80},
		"matroska zero bytes": append([]byte{0x1A, 0x45, 0xDF, 0xA3, 0x80}, make([]byte, 64)...),
		"mp4 no moov":         append(box("ftyp", 0, 0, 0, 0), box("mdat")...),
		"mp4 empty moov":      append(box("ftyp", 0, 0, 0, 0), box("moov")...),
		"mp4 fragmented":      append(box("ftyp", 0, 0, 0, 0), box("moov", box("mvex")...)...),
		"mp4 box past end":    append(box("ftyp", 0, 0, 0, 0), 0x7f, 0, 0, 0, 'm', 'o', 'o', 'v'),
	} {
		if times, err := containerKeyframes(context.Background(), bytes.NewReader(raw), int64(len(raw))); !errors.Is(err, errNoContainerIndex) {
			t.Errorf("%s: %v, %v", name, times, err)
		}
	}
}

// A remote file that answers too slowly for its cuts to be had in time says so after a few
// questions, so the title is converted at once and not after a minute of asking.
func TestASlowRemoteIndexGivesUpEarly(t *testing.T) {
	asked := 0
	probe := func(ctx context.Context, args ...string) ([]byte, error) {
		if !strings.Contains(strings.Join(args, " "), "read_intervals") {
			return []byte("0.000000\n"), nil
		}
		lines := strings.Count(args[len(args)-1], ",") + 1
		asked += lines
		if err := waitFor(ctx, remoteTimelineTimeout/1200*20); err != nil {
			return nil, err
		}
		return []byte(strings.Repeat("0.000000,K__\n", lines)), nil
	}
	if _, err := probeCopyTimeline(context.Background(), probe, nil, 2*3600); !errors.Is(err, errCopyTimeline) {
		t.Fatal(err)
	}
	if asked != remoteTimelineSample {
		t.Fatalf("asked about %d lines", asked)
	}
}

func waitFor(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}
