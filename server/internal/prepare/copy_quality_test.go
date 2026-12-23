package prepare

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/mediafacts"
)

func dolbyVision(profile, compatibility int) mediafacts.Facts {
	return mediafacts.Facts{Streams: []mediafacts.Stream{{Type: "audio"}, {Type: "video", Detail: mediafacts.StreamDetail{
		DynamicRange: mediafacts.RangeDolbyVision, DolbyVisionProfile: profile, DolbyVisionCompatibility: compatibility}}}}
}

// What lies under a Dolby Vision film's own layer depends on its profile. With nothing there
// that stands alone, no copy is made rather than one in false colours.
func TestADolbyVisionCopyIsMadeFromItsRealBaseLayer(t *testing.T) {
	for _, c := range []struct {
		profile, compatibility int
		want                   string
	}{{7, 6, "hdr10"}, {8, 1, "hdr10"}, {8, 2, "sdr"}, {8, 4, "hlg"}} {
		if got, err := dolbyVisionBase(dolbyVision(c.profile, c.compatibility)); err != nil || got != c.want {
			t.Errorf("profile %d.%d: %q, %v", c.profile, c.compatibility, got, err)
		}
	}
	if got, err := dolbyVisionBase(dolbyVision(5, 0)); !errors.Is(err, ErrCannot) {
		t.Errorf("profile 5: %q, %v", got, err)
	}
}

func TestACopyCutShortIsNotTakenForTheTitle(t *testing.T) {
	for _, c := range []struct {
		got, want time.Duration
		short     bool
	}{
		{2 * time.Hour, 2 * time.Hour, false},
		{2*time.Hour - 5*time.Minute, 2 * time.Hour, false},
		{time.Hour, 2 * time.Hour, true},
		{3*time.Minute - 8*time.Second, 3 * time.Minute, false},
		{2*time.Minute + 40*time.Second, 3 * time.Minute, true},
	} {
		if got := tooShort(c.got, c.want); got != c.short {
			t.Errorf("%v of %v: %v", c.got, c.want, got)
		}
	}
	length := int64(200_000)
	if got := partLength(db.Part{DurationMS: &length}, decoder.PreparedRecipe{MusicStart: 30, MusicEnd: 90}); got != time.Minute {
		t.Errorf("one song of an album file: %v", got)
	}
}

// A recording with a damaged place is copied to its end, and an interlaced one is
// deinterlaced: the copy has no combing a player could no longer remove.
func TestADamagedInterlacedRecordingIsCopiedWhole(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg is not installed")
	}
	dir := t.TempDir()
	run := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(ffmpeg, append([]string{"-hide_banner", "-nostdin", "-y"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return string(out)
	}
	recording := filepath.Join(dir, "recording.ts")
	run("-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=50:duration=8", "-f", "lavfi", "-i", "sine=duration=8", "-vf", "tinterlace=interleave_top,setfield=tff",
		"-c:v", "mpeg2video", "-flags", "+ilme+ildct", "-b:v", "12M", "-c:a", "mp2", recording)
	raw, err := os.ReadFile(recording)
	if err != nil {
		t.Fatal(err)
	}
	for n := len(raw) / 2; n < len(raw)/2+4000; n += 7 {
		raw[n] ^= 0x5a
	}
	if err := os.WriteFile(recording, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	args, err := decoder.PreparedArgs(recording, decoder.PreparedRecipe{Width: 1280, Height: 720, VideoKbps: 4000, AudioKbps: 192, DropChapters: true})
	if err != nil {
		t.Fatal(err)
	}
	for n := range args {
		if args[n] == "http,tcp" {
			args[n] = "file,pipe"
		}
	}
	copied := filepath.Join(dir, "copy.mp4")
	args[len(args)-1] = copied
	run(args...)
	stats := run("-i", copied, "-vf", "idet", "-an", "-f", "null", "-")
	line := stats[strings.LastIndex(stats, "Multi frame detection"):]
	if fields := strings.Fields(line); len(fields) < 9 || fields[4] != "0" || fields[6] != "0" {
		t.Errorf("the copy is still interlaced: %s", line)
	}
	if !strings.Contains(stats, "Duration: 00:00:0"+"8") && !strings.Contains(stats, "Duration: 00:00:07.9") {
		t.Errorf("the copy is not whole: %s", stats)
	}
}
