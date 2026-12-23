package streaming

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
)

// The converter making a separate sound track is started again when the system kills it, as
// the one making the picture is.
func TestAKilledAudioConverterIsStartedAgain(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("finds the converter through /proc")
	}
	rig := newMediaRig(t)
	path := rig.generate("two-sounds.avi", 240, "-map", "0:v", "-map", "1:a", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "5", "-c:a", "mp3")
	stream, _ := rig.start("s1", path, 0, nil)
	rig.ready("s1")
	var sound playlist
	for _, list := range rig.playlists(stream.Grant) {
		if len(list.name) > 6 && list.name[:6] == "audio-" {
			sound = list
			break
		}
	}
	if len(sound.segments) < 30 {
		t.Fatalf("the sound track lists %d segments", len(sound.segments))
	}
	rig.fetch(stream.Grant, sound.segments[0])
	killed := 0
	for _, pid := range converterProcesses() {
		line, _ := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "cmdline"))
		if !bytes.Contains(line, []byte("\x00-vn\x00")) {
			continue
		}
		if process, err := os.FindProcess(pid); err == nil && process.Kill() == nil {
			killed++
		}
	}
	if killed == 0 {
		t.Skip("the sound was finished before its converter could be stopped")
	}
	for n := 20; n < 24; n++ {
		if len(rig.fetch(stream.Grant, sound.segments[n])) == 0 {
			t.Fatalf("segment %d is empty", n)
		}
	}
	if status, _ := rig.streams.Status("s1"); status.State != "playing" {
		t.Fatalf("stream is %s: %+v", status.State, status.Failure)
	}
	rig.streams.Stop("s1")
	rig.streams.hls.mu.Lock()
	defer rig.streams.hls.mu.Unlock()
	if len(rig.streams.genByID) != 0 {
		t.Fatalf("a stopped stream leaves its count behind: %v", rig.streams.genByID)
	}
}
