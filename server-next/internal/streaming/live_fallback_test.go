package streaming

import (
	"context"
	"errors"
	"io"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
)

func testLiveToolchain() *decoder.ToolchainFacts {
	return &decoder.ToolchainFacts{
		Encoders: map[string]bool{"libx264": true, "aac": true},
		Decoders: map[string]bool{"h264": true, "ac3": true, "aac": true},
		Muxers:   map[string]bool{"hls": true, "mpegts": true, "mp4": true},
	}
}

type stubLiveInput struct {
	mu      sync.Mutex
	stopped error
}

func (s *stubLiveInput) ReadFrom(ctx context.Context, _ time.Time, _ io.Writer, began func(time.Time)) error {
	if began != nil {
		began(time.Now())
	}
	<-ctx.Done()
	return ctx.Err()
}

func (s *stubLiveInput) Window() (time.Time, time.Time) {
	now := time.Now()
	return now.Add(-time.Minute), now
}

func (s *stubLiveInput) Stopped() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stopped
}

func TestLiveLoopDowngradesCopyRemuxToSafeH264AAC(t *testing.T) {
	t.Parallel()
	streams, err := New(context.Background(), Options{
		Folder:   filepath.Join(t.TempDir(), "work"),
		Settings: staticSettings(DeliveryConfiguration{ConversionMode: "all"}),
	})
	if err != nil {
		t.Fatal(err)
	}
	streams.hls.binary = "/usr/bin/ffmpeg"
	t.Cleanup(func() { _ = streams.Shutdown(context.Background()) })

	var mu sync.Mutex
	var calls [][]string
	secondStarted := make(chan struct{})
	streams.hls.execute = func(ctx context.Context, job mediaexec.Job) (error, string) {
		mu.Lock()
		calls = append(calls, append([]string(nil), job.Args...))
		n := len(calls)
		mu.Unlock()
		if n == 1 {
			return errors.New("exit status 1"), "[mpegts @ 0x1] non monotonically increasing dts to muxer"
		}
		if n == 2 {
			close(secondStarted)
			<-ctx.Done()
			return ctx.Err(), ""
		}
		return errors.New("unexpected third call"), ""
	}

	copyPlan := DeliveryPlan{
		Profile:             DeliveryProfileLegacy,
		Mode:                "hls",
		Strategy:            DeliveryCopyRemux,
		OutputContainer:     "mpegts_hls",
		VideoAction:         "copy",
		AudioAction:         "copy",
		SourceVideoCodec:    "h264",
		OutputVideoCodec:    "h264",
		SourceAudioCodec:    "ac3",
		OutputAudioCodec:    "ac3",
		AudioStream:         1,
		ConversionToolchain: testLiveToolchain(),
	}
	if err := streams.StartLive(context.Background(), LiveRequest{
		SessionID: "lvs_downgrade",
		Plan:      copyPlan,
		Input:     &stubLiveInput{},
	}); err != nil {
		t.Fatalf("StartLive: %v", err)
	}

	select {
	case <-secondStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for live copy-remux to downgrade to safe H.264/AAC conversion")
	}

	status, ok := streams.LiveStatusOf("lvs_downgrade")
	if !ok {
		t.Fatal("expected live session status")
	}
	if status.Failure != nil {
		t.Fatalf("unexpected failure after copy->convert downgrade: %+v", status.Failure)
	}
	if status.Plan.Strategy != DeliverySafeFallback || status.Plan.VideoAction != "convert" ||
		status.Plan.OutputVideoCodec != "h264" || status.Plan.AudioAction != "convert" || status.Plan.OutputAudioCodec != "aac" {
		t.Fatalf("unexpected downgraded plan: %+v", status.Plan)
	}
	mu.Lock()
	secondArgs := append([]string(nil), calls[1]...)
	mu.Unlock()
	if !slices.Contains(secondArgs, "libx264") || !slices.Contains(secondArgs, "aac") {
		t.Fatalf("expected libx264 and aac in downgraded ffmpeg args, got %v", secondArgs)
	}
}

func TestLiveLoopDoesNotDowngradeWhenTranscodingDisabled(t *testing.T) {
	t.Parallel()
	streams, err := New(context.Background(), Options{
		Folder:   filepath.Join(t.TempDir(), "work"),
		Settings: staticSettings(DeliveryConfiguration{ConversionMode: "never"}),
	})
	if err != nil {
		t.Fatal(err)
	}
	streams.hls.binary = "/usr/bin/ffmpeg"
	t.Cleanup(func() { _ = streams.Shutdown(context.Background()) })

	var mu sync.Mutex
	runs := 0
	streams.hls.execute = func(context.Context, mediaexec.Job) (error, string) {
		mu.Lock()
		runs++
		mu.Unlock()
		return errors.New("exit status 1"), "muxer failed"
	}

	copyPlan := DeliveryPlan{
		Profile: DeliveryProfileLegacy, Mode: "hls", Strategy: DeliveryCopyRemux, OutputContainer: "mpegts_hls",
		VideoAction: "copy", AudioAction: "copy", SourceVideoCodec: "h264", OutputVideoCodec: "h264",
		SourceAudioCodec: "aac", OutputAudioCodec: "aac", ConversionToolchain: testLiveToolchain(),
	}
	if err := streams.StartLive(context.Background(), LiveRequest{
		SessionID: "lvs_no_transcode", Plan: copyPlan, Input: &stubLiveInput{},
	}); err != nil {
		t.Fatalf("StartLive: %v", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if st, ok := streams.LiveStatusOf("lvs_no_transcode"); ok && st.Failure != nil {
			mu.Lock()
			gotRuns := runs
			mu.Unlock()
			if gotRuns != 1 {
				t.Fatalf("expected 1 run when transcoding disabled, got %d", gotRuns)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("timed out waiting for live failure with transcoding disabled")
}

func TestLiveLoopDoesNotDowngradeOnStorageFull(t *testing.T) {
	t.Parallel()
	streams, err := New(context.Background(), Options{
		Folder:   filepath.Join(t.TempDir(), "work"),
		Settings: staticSettings(DeliveryConfiguration{ConversionMode: "all"}),
	})
	if err != nil {
		t.Fatal(err)
	}
	streams.hls.binary = "/usr/bin/ffmpeg"
	t.Cleanup(func() { _ = streams.Shutdown(context.Background()) })

	var mu sync.Mutex
	runs := 0
	streams.hls.execute = func(context.Context, mediaexec.Job) (error, string) {
		mu.Lock()
		runs++
		mu.Unlock()
		return errors.New("exit status 1"), "No space left on device"
	}

	copyPlan := DeliveryPlan{
		Profile: DeliveryProfileLegacy, Mode: "hls", Strategy: DeliveryCopyRemux, OutputContainer: "mpegts_hls",
		VideoAction: "copy", AudioAction: "copy", SourceVideoCodec: "h264", OutputVideoCodec: "h264",
		SourceAudioCodec: "aac", OutputAudioCodec: "aac", ConversionToolchain: testLiveToolchain(),
	}
	if err := streams.StartLive(context.Background(), LiveRequest{
		SessionID: "lvs_disk_full", Plan: copyPlan, Input: &stubLiveInput{},
	}); err != nil {
		t.Fatalf("StartLive: %v", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if st, ok := streams.LiveStatusOf("lvs_disk_full"); ok && st.Failure != nil {
			if st.Failure.Code != FailureOutOfSpace {
				t.Fatalf("failure = %+v, want code %q", st.Failure, FailureOutOfSpace)
			}
			mu.Lock()
			gotRuns := runs
			mu.Unlock()
			if gotRuns != 1 {
				t.Fatalf("storage full should not retry/downgrade, got %d runs", gotRuns)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("timed out waiting for live storage-full failure")
}
