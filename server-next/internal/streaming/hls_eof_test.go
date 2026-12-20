package streaming

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
)

func TestClampStartIndexNearEOF(t *testing.T) {
	// 121.6s -> 21 slots (0..20); slot 20 has only 1.6s (< 2s) -> clamp back to slot 19.
	if got := clampStartIndex(20, 121.6, nil); got != 19 {
		t.Fatalf("tiny tail slot clamped to %d, want 19", got)
	}
	// Past-EOF index clamps to 19 as well.
	if got := clampStartIndex(25, 121.6, nil); got != 19 {
		t.Fatalf("past-EOF slot clamped to %d, want 19", got)
	}
	// Normal mid-stream slot is untouched.
	if got := clampStartIndex(10, 121.6, nil); got != 10 {
		t.Fatalf("mid-stream slot=%d, want 10", got)
	}
	// Last slot with >= 2s remaining (124s -> 21 slots, slot 20 has 4s) stays at 20.
	if got := clampStartIndex(20, 124.0, nil); got != 20 {
		t.Fatalf("4s tail slot=%d, want 20", got)
	}
	// Slot 0 of a short 1.2s clip stays at 0.
	if got := clampStartIndex(0, 1.2, nil); got != 0 {
		t.Fatalf("short clip slot 0=%d, want 0", got)
	}
}

// Wave 4 P1-4: Seeking to the near-EOF slot of a converted stream where FFmpeg exits
// with no segments (either exit 0 or silent non-zero exit) must truncate the playlist
// cleanly without failing the stream (500/410) or invoking failedHook (which records
// a 6-hour playback_route_failures ban).
func TestNearEOFSeekDoesNotFailStreamOrPoisonRouteFailures(t *testing.T) {
	for _, tc := range []struct {
		name       string
		execErr    error
		diagnostic string
		wantFail   bool
		seekSlot   int
		wantCount  int
	}{
		{name: "near-eof-silent-exit-error", execErr: errors.New("exit status 1"), wantFail: false, seekSlot: 20, wantCount: 20},
		{name: "near-eof-empty-clean-exit", execErr: nil, wantFail: false, seekSlot: 20, wantCount: 20},
		{name: "near-eof-real-diagnostic-still-fails", execErr: errors.New("exit status 1"), diagnostic: "Error while decoding stream #0:0: Invalid data found", wantFail: true, seekSlot: 20, wantCount: 21},
		{name: "mid-stream-error-still-fails", execErr: errors.New("exit status 1"), wantFail: true, seekSlot: 5, wantCount: 21},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			srcPath := filepath.Join(root, "film.mkv")
			if err := os.WriteFile(srcPath, []byte("dummy"), 0600); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(srcPath)
			if err != nil {
				t.Fatal(err)
			}
			h, err := NewHLS(context.Background(), filepath.Join(root, "out"), "ffmpeg")
			if err != nil {
				t.Fatal(err)
			}
			var execCalls atomic.Int32
			h.execute = func(ctx context.Context, job mediaexec.Job) (error, string) {
				execCalls.Add(1)
				return tc.execErr, tc.diagnostic
			}
			var failedCalls atomic.Int32
			target, err := (decoder.ConversionTarget{
				VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr",
				Width: 1280, Height: 720, VideoBitrateBPS: 3_000_000, RateControl: "bitrate",
				AudioCodec: "aac", AudioChannels: 2, AudioSampleRate: 48000, Packaging: "fmp4_hls",
			}).Normalized()
			if err != nil {
				t.Fatal(err)
			}
			plan := DeliveryPlan{
				Profile:          DeliveryProfileLegacy,
				Mode:             "hls",
				Strategy:         DeliveryVideoConversion,
				OutputContainer:  "fmp4_hls",
				VideoAction:      "convert",
				OutputVideoCodec: "h264",
				OutputBitDepth:   8,
				OutputRange:      "sdr",
				AudioAction:      "copy",
				OutputAudioCodec: "aac",
				HardwareBackend:  "software",
				Duration:         123.0, // 21 slots (0..20)
				ConversionTarget: &target,
			}
			st := &stream{
				id:       "eof-stream",
				session:  "sess-eof",
				grant:    "grant-eof",
				mode:     "hls",
				state:    streamLive,
				duration: plan.Duration,
				plan:     &plan,
				source:   libraryFile{path: srcPath, size: info.Size(), modified: info.ModTime(), roots: func() []string { return []string{root} }},
				changed:  make(chan struct{}),
				failedHook: func(Stream) {
					failedCalls.Add(1)
				},
			}
			h.mu.Lock()
			h.streams[st.id] = st
			h.mu.Unlock()

			// Publish initial manifest & generation stamp as if segments 0..19 already played.
			dir, err := h.createStreamingOutput(context.Background(), st.id, &plan)
			if err != nil {
				t.Fatal(err)
			}
			manifest := fragmentedManifest(hlsTimelineManifest(plan.Duration))
			if err := publishRenditionManifests(dir, &plan, manifest); err != nil {
				t.Fatal(err)
			}
			if err := writeNamedManifest(dir, "generation", []byte(outputStamp)); err != nil {
				t.Fatal(err)
			}

			// Simulate a client requesting the seekSlot (20 = near-EOF, 5 = mid-stream).
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, fileErr := h.FileContext(ctx, st.id, "segment-"+formatSixDigits(tc.seekSlot)+".m4s")
			// Wait briefly for any async failedHook goroutine if triggered.
			time.Sleep(50 * time.Millisecond)

			h.mu.Lock()
			state := st.state
			gotCount := hlsSegmentCount(st.duration)
			h.mu.Unlock()
			if execCalls.Load() == 0 {
				t.Fatal("expected converter execute hook to run")
			}

			if tc.wantFail {
				if state != streamFailed {
					t.Fatalf("mid-stream failure: state=%v, want streamFailed", state)
				}
				if failedCalls.Load() == 0 {
					t.Fatal("mid-stream failure: expected failedHook to fire")
				}
				return
			}
			if !errors.Is(fileErr, ErrGrantEnded) {
				t.Fatalf("near-EOF FileContext err=%v, want ErrGrantEnded (not 500)", fileErr)
			}
			if state != streamLive {
				t.Fatalf("near-EOF seek killed stream: state=%v, want streamLive", state)
			}
			if failedCalls.Load() != 0 {
				t.Fatalf("near-EOF seek fired failedHook %d times (would poison playback_route_failures)", failedCalls.Load())
			}
			if gotCount != tc.wantCount {
				t.Fatalf("truncated segment count=%d, want %d", gotCount, tc.wantCount)
			}
		})
	}
}

func formatSixDigits(n int) string {
	s := "000000"
	digits := ""
	if n == 0 {
		return s
	}
	for v := n; v > 0; v /= 10 {
		digits = string(rune('0'+v%10)) + digits
	}
	if len(digits) >= 6 {
		return digits
	}
	return s[:6-len(digits)] + digits
}
