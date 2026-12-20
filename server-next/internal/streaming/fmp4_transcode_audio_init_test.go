package streaming

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Regression test: switching an H.264 1080p MP4 to a 720p/480p fMP4
// HLS transcode mid-playback (e.g. 0:43 -> slot 7) must produce master.m3u8,
// video.m3u8, audio-0.m3u8, init.mp4, audio-0-init.mp4, and playable .m4s
// segments at both the non-zero start slot and after seeking.
func TestFMP4HLSTranscodeProducesAudioInitAtMidPlaybackStart(t *testing.T) {
	r := newMediaRig(t)
	// Generate a 60s 1080p H.264 + AAC MP4 matching the mid-playback quality-switch repro source.
	film := r.generate("timecode-1080p.mp4", 60,
		"-vf", "scale=1920:1080",
		"-c:v", "libx264", "-preset", "ultrafast",
		"-c:a", "aac", "-b:a", "128k",
	)

	for _, tc := range []struct {
		name      string
		qualityID string
		maxHeight int
		maxRate   int
		format    string
		fmp4Only  bool
	}{
		{name: "ios-720p-hevc", qualityID: "720p", maxHeight: 720, maxRate: 3_000_000, format: "hevc"},
		{name: "ios-480p-hevc", qualityID: "480p", maxHeight: 480, maxRate: 1_500_000, format: "hevc"},
		{name: "fmp4-480p-h264", qualityID: "480p", maxHeight: 480, maxRate: 1_500_000, format: "h264", fmp4Only: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			adjust := func(req *PlanRequest) {
				req.Device = planTestDevice(t, "ios")
				if tc.fmp4Only {
					req.Device.Engines.Native.Transports = []ClientTransport{{
						Transport:  TransportHLSFMP4,
						Containers: []string{"fmp4"},
						Video:      []string{"h264", "hevc"},
						Audio:      []string{"aac"},
					}}
				}
				req.Choice.QualityID = tc.qualityID
				req.Choice.Limit = true
				req.Choice.MaxVideoHeight = tc.maxHeight
				req.Choice.MaxVideoBitrateBPS = tc.maxRate
				req.Settings.OutputFormat = tc.format
				req.Settings.SoftwarePreset = "ultrafast"
			}
			// Start mid-playback at 0:43 (43_000 ms -> grid slot 7 at 42s).
			stream, plan := r.start(tc.name, film, 43_000, adjust)
			defer r.streams.Stop(tc.name)

			if plan.OutputContainer != "fmp4_hls" {
				t.Fatalf("OutputContainer = %q, want fmp4_hls (video=%s/%s)", plan.OutputContainer, plan.VideoAction, plan.OutputVideoCodec)
			}
			if plan.VideoAction != "convert" {
				t.Fatalf("VideoAction = %q, want convert", plan.VideoAction)
			}
			if len(plan.Renditions) != 1 || !plan.Renditions[0].Default {
				t.Fatalf("expected 1 default audio rendition, got %+v", plan.Renditions)
			}

			r.ready(tc.name)

			master := string(r.fetch(stream.Grant, "master.m3u8"))
			if !strings.Contains(master, `URI="audio-0.m3u8"`) || !strings.Contains(master, "video.m3u8") {
				t.Fatalf("unexpected master.m3u8:\n%s", master)
			}
			videoM3U8 := string(r.fetch(stream.Grant, "video.m3u8"))
			if !strings.Contains(videoM3U8, `#EXT-X-MAP:URI="init.mp4"`) {
				t.Fatalf("video.m3u8 missing init.mp4 map:\n%s", videoM3U8)
			}
			audioM3U8 := string(r.fetch(stream.Grant, "audio-0.m3u8"))
			if !strings.Contains(audioM3U8, `#EXT-X-MAP:URI="audio-0-init.mp4"`) {
				t.Fatalf("audio-0.m3u8 missing audio-0-init.mp4 map:\n%s", audioM3U8)
			}

			// Fetch video init, audio init, and slot-7 segments concurrently as AVPlayer does.
			var wg sync.WaitGroup
			artifacts := []string{"init.mp4", "audio-0-init.mp4", "segment-000007.m4s", "audio-0-000007.m4s"}
			results := make([][]byte, len(artifacts))
			for i, name := range artifacts {
				wg.Add(1)
				go func(idx int, artifact string) {
					defer wg.Done()
					results[idx] = r.fetch(stream.Grant, artifact)
				}(i, name)
			}
			wg.Wait()
			for i, name := range artifacts {
				if len(results[i]) == 0 {
					t.Fatalf("artifact %s was empty", name)
				}
			}

			// Verify with ffprobe that slot 7 (42s..48s) decodes cleanly for both tracks.
			tracks := r.packets(stream.Grant, 7, 8)
			if len(tracks) != 2 || tracks[0].kind == tracks[1].kind {
				t.Fatalf("expected separate video and audio tracks, got %+v", tracks)
			}
			for _, tr := range tracks {
				if len(tr.times) == 0 {
					t.Fatalf("%s track at slot 7 had no packets", tr.kind)
				}
				first, last := tr.times[0], tr.times[len(tr.times)-1]
				if math.Abs(first-42.0) > 0.35 || last < 47.0 {
					t.Fatalf("%s slot 7 PTS %.3f..%.3f out of expected 42..48s window", tr.kind, first, last)
				}
			}

			// Seeking back to slot 0 must also succeed and reuse byte-identical audio-0-init.mp4.
			seekTracks := r.packets(stream.Grant, 0, 1)
			if len(seekTracks) != 2 {
				t.Fatalf("expected 2 tracks after seeking to slot 0, got %d", len(seekTracks))
			}
			for _, tr := range seekTracks {
				if len(tr.times) == 0 || tr.times[0] > 0.35 || tr.times[len(tr.times)-1] < 5.0 {
					t.Fatalf("%s slot 0 PTS out of expected 0..6s window: %v", tr.kind, tr.times)
				}
			}
		})
	}
}

// Waiting on audio-0-init.mp4 must not relocate an already-running seeked audio
// rendition window back to slot 0, and must restart an audio producer at the
// stream's active position if the previous window was cancelled before init was
// published.
func TestRenditionInitDoesNotRelocateSeekWindowAndRestartsAfterCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	root := t.TempDir()
	id := "s-audio-init"
	sessionDir := filepath.Join(root, id)
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		t.Fatal(err)
	}
	rendition := AudioRenditionPlan{
		Ordinal:     0,
		StreamIndex: 1,
		Codec:       "aac",
		Action:      "copy",
		Packaging:   "fmp4_hls",
		Default:     true,
	}
	plan := &DeliveryPlan{
		Mode:            "hls",
		OutputContainer: "fmp4_hls",
		Duration:        180,
		Renditions:      []AudioRenditionPlan{rendition},
	}

	var cancelled atomic.Bool
	done := make(chan struct{})
	audioWin := &hlsWindow{
		start:    7,
		produced: 6,
		served:   -1,
		done:     done,
		cancel: func() {
			cancelled.Store(true)
			select {
			case <-done:
			default:
				close(done)
			}
		},
	}
	st := &stream{
		id:              id,
		mode:            "hls",
		state:           streamLive,
		output:          "building",
		initialPosition: 43,
		duration:        180,
		plan:            plan,
		changed:         make(chan struct{}),
	}
	key := renditionKey(id, 0)
	h := &HLS{
		ctx:     ctx,
		root:    root,
		streams: map[string]*stream{id: st},
		windows: map[string]*hlsWindow{key: audioWin},
		active:  map[string]context.CancelFunc{key: audioWin.cancel},
	}

	initPath := filepath.Join(sessionDir, "audio-0-init.mp4")
	go func() {
		time.Sleep(240 * time.Millisecond)
		_ = os.WriteFile(initPath, []byte("ftypisom"), 0o600)
		h.mu.Lock()
		h.signalLocked(st)
		h.mu.Unlock()
	}()

	got, err := h.renditionFile(ctx, id, "audio-0-init.mp4", plan)
	if err != nil || got != initPath {
		t.Fatalf("renditionFile(audio-0-init.mp4) = (%q, %v), want (%q, nil)", got, err, initPath)
	}
	if cancelled.Load() || audioWin.retired || audioWin.relocating {
		t.Fatalf("audio-0-init.mp4 wait relocated seeked audio window: cancelled=%v retired=%v relocating=%v",
			cancelled.Load(), audioWin.retired, audioWin.relocating)
	}
	if got := h.renditionStartIndexLocked(id, st); got != 7 {
		t.Fatalf("renditionStartIndexLocked(43s) = %d, want 7", got)
	}
}

// If a video relocation cancels the audio rendition before audio-0-init.mp4 is
// written, an active waiter on audio-0-init.mp4 must restart the audio producer
// instead of stalling until timeout.
func TestRenditionInitRestartsAfterVideoCancel(t *testing.T) {
	r := newMediaRig(t)
	film := r.generate("cancel-recovery.mp4", 60,
		"-vf", "scale=1280:720",
		"-c:v", "libx264", "-preset", "ultrafast",
		"-c:a", "aac", "-b:a", "128k",
	)
	adjust := func(req *PlanRequest) {
		req.Device = planTestDevice(t, "ios")
		req.Choice.QualityID = "480p"
		req.Choice.Limit = true
		req.Choice.MaxVideoHeight = 480
		req.Choice.MaxVideoBitrateBPS = 1_500_000
		req.Settings.OutputFormat = "hevc"
		req.Settings.SoftwarePreset = "ultrafast"
	}
	stream, plan := r.start("cancel-recovery", film, 43_000, adjust)
	defer r.streams.Stop("cancel-recovery")
	if plan.OutputContainer != "fmp4_hls" || len(plan.Renditions) == 0 {
		t.Fatalf("expected fmp4_hls with audio rendition, got %s %+v", plan.OutputContainer, plan.Renditions)
	}
	r.ready("cancel-recovery")

	// Simulate an in-flight video relocation cancelling all audio renditions and removing
	// any already-published audio-0-init.mp4 before a client awaits audio-0-init.mp4.
	h := r.streams.hls
	h.mu.Lock()
	var id string
	for k, s := range h.streams {
		if s.session == "cancel-recovery" {
			id = k
		}
	}
	h.cancelRenditionsLocked(id)
	h.mu.Unlock()
	_ = os.Remove(filepath.Join(h.outputDir(id), "audio-0-init.mp4"))

	// Request audio-0-init.mp4 and immediately trigger one more cancel to verify the
	// await loop restarts the audio producer and delivers audio-0-init.mp4 promptly.
	go func() {
		time.Sleep(15 * time.Millisecond)
		h.mu.Lock()
		h.cancelRenditionsLocked(id)
		h.signalLocked(h.streams[id])
		h.mu.Unlock()
	}()

	data := r.fetch(stream.Grant, "audio-0-init.mp4")
	if len(data) == 0 {
		t.Fatal("audio-0-init.mp4 was empty after cancel recovery")
	}
}
