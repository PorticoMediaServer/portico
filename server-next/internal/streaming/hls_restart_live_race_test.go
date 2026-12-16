package streaming

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
)

// HLS.restart must reserve h.cleaning[id] BEFORE cancelling windows, wait for active windows
// and active outputBusy readers to drain, and never delete files while a reader or producer owns them.
func TestHLSRestartWaitsForProducerAndReadersBeforeCleaning(t *testing.T) {
	dir := t.TempDir()
	sessionDir := filepath.Join(dir, "s1")
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		t.Fatal(err)
	}
	genPath := filepath.Join(sessionDir, "generation")
	segPath := filepath.Join(sessionDir, "segment-000000.ts")
	if err := os.WriteFile(genPath, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(segPath, []byte("mpegts"), 0o600); err != nil {
		t.Fatal(err)
	}

	winDone := make(chan struct{})
	winCancelled := make(chan struct{})
	var cancelOnce sync.Once
	cancelFn := func() {
		cancelOnce.Do(func() { close(winCancelled) })
	}
	w := &hlsWindow{
		start:  0,
		done:   winDone,
		cancel: cancelFn,
	}

	st := &stream{id: "s1", state: streamLive, output: "failed", changed: make(chan struct{})}
	h := &HLS{
		root:       dir,
		ctx:        context.Background(),
		streams:    map[string]*stream{"s1": st},
		windows:    map[string]*hlsWindow{"s1": w},
		active:     map[string]context.CancelFunc{"s1": cancelFn},
		cleaning:   map[string]bool{},
		moving:     map[string]chan struct{}{},
		outputBusy: map[string]int{"s1": 1}, // simulate an active reader holding outputBusy
	}

	restartDone := make(chan struct{})
	go func() {
		defer close(restartDone)
		h.restart(context.Background(), "s1", 0)
	}()

	// Window must be cancelled and marked retired while cleaning[id] is already reserved.
	select {
	case <-winCancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("restart did not cancel active window")
	}
	h.mu.Lock()
	retired := w.retired
	cleaning := h.cleaning["s1"]
	h.mu.Unlock()
	if !retired {
		t.Fatal("restart did not mark active window retired before cancel")
	}
	if !cleaning {
		t.Fatal("restart did not reserve cleaning[id] before waiting on window exit")
	}
	// While cleaning is reserved, concurrent startWindow must be blocked.
	h.mu.Lock()
	st.output = ""
	h.mu.Unlock()
	if err := h.startWindow(context.Background(), "s1", 0, false); err == nil {
		t.Fatal("startWindow admitted a producer while cleaning[id] was reserved")
	}
	h.mu.Lock()
	st.output = "failed"
	h.mu.Unlock()

	// Complete the window, but keep outputBusy == 1: files MUST still be intact!
	h.mu.Lock()
	delete(h.windows, "s1")
	delete(h.active, "s1")
	h.mu.Unlock()
	close(winDone)
	time.Sleep(40 * time.Millisecond)

	select {
	case <-restartDone:
		t.Fatal("restart finished early while outputBusy=1")
	default:
	}
	if _, err := os.Stat(segPath); err != nil {
		t.Fatalf("segment was deleted while outputBusy=1: %v", err)
	}
	if _, err := os.Stat(genPath); err != nil {
		t.Fatalf("generation stamp was deleted while outputBusy=1: %v", err)
	}

	// Release the active reader -> restart must now complete and remove old artifacts.
	h.releaseOutput("s1")
	select {
	case <-restartDone:
	case <-time.After(2 * time.Second):
		t.Fatal("restart did not finish after reader released outputBusy")
	}

	if _, err := os.Stat(segPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("segment remained after restart cleanup: %v", err)
	}
	h.mu.Lock()
	stillCleaning := h.cleaning["s1"]
	h.mu.Unlock()
	if stillCleaning {
		t.Fatal("cleaning[id] remained true after restart finished")
	}
}

// Routine window cancellations (cancelSession, restart, cancelled pre-FFmpeg helpers) must
// never transition a live stream to streamFailed.
func TestRoutineWindowCancellationNeverMarksStreamFailed(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	w := &hlsWindow{start: 0, done: make(chan struct{}), cancel: cancel}
	st := &stream{id: "s1", state: streamLive, changed: make(chan struct{})}
	h := &HLS{
		root:    t.TempDir(),
		ctx:     context.Background(),
		streams: map[string]*stream{"s1": st},
		windows: map[string]*hlsWindow{"s1": w},
		active:  map[string]context.CancelFunc{"s1": cancel},
	}

	h.cancelSession("s1")
	h.mu.Lock()
	retired := w.retired
	h.mu.Unlock()
	if !retired {
		t.Fatal("cancelSession did not set w.retired")
	}
	if ctx.Err() == nil {
		t.Fatal("cancelSession did not cancel window context")
	}

	// Even if a pre-FFmpeg helper sees ctx.Err() and calls fail(), the stream must stay live.
	w2 := &hlsWindow{start: 0, done: make(chan struct{})}
	h.mu.Lock()
	h.windows["s1"] = w2
	h.mu.Unlock()
	if failed := h.fail(ctx, "s1", FailureConverterStopped, ""); failed {
		t.Fatal("fail() marked stream failed for a cancelled context")
	}
	h.mu.Lock()
	state := st.state
	h.mu.Unlock()
	if state != streamLive {
		t.Fatalf("stream state = %v, want streamLive", state)
	}
}

// ensureProducer (startWindow with relocate=false, from=-1) must NOT kill or relocate an
// already-running throttled seeked producer back to slot 0 (initialPosition).
func TestEnsureProducerKeepsThrottledSeekedWindow(t *testing.T) {
	cancelled := false
	w := &hlsWindow{
		start:     50,
		produced:  58,
		throttled: true,
		paused:    true,
		done:      make(chan struct{}),
		cancel:    func() { cancelled = true },
	}
	st := &stream{
		id:              "s1",
		state:           streamLive,
		initialPosition: 0,
		plan:            &DeliveryPlan{Mode: "hls", OutputContainer: "fmp4_hls"},
		changed:         make(chan struct{}),
	}
	h := &HLS{
		root:    t.TempDir(),
		ctx:     context.Background(),
		streams: map[string]*stream{"s1": st},
		windows: map[string]*hlsWindow{"s1": w},
		active:  map[string]context.CancelFunc{"s1": w.cancel},
	}

	if err := h.ensureProducer(context.Background(), "s1"); err != nil {
		t.Fatalf("ensureProducer returned error: %v", err)
	}
	if cancelled || w.relocating {
		t.Fatalf("ensureProducer relocated throttled seeked window (cancelled=%v relocating=%v)", cancelled, w.relocating)
	}
	if h.windows["s1"] != w || w.start != 50 {
		t.Fatalf("window was replaced or moved from slot 50: %+v", h.windows["s1"])
	}
}

type fakeLiveInput struct {
	mu      sync.Mutex
	started time.Time
}

func (f *fakeLiveInput) ReadFrom(ctx context.Context, at time.Time, _ io.Writer, began func(time.Time)) error {
	f.mu.Lock()
	start := f.started
	f.mu.Unlock()
	if !at.IsZero() && at.After(start) {
		start = at
	}
	if began != nil {
		began(start)
	}
	<-ctx.Done()
	return ctx.Err()
}

func (f *fakeLiveInput) Window() (time.Time, time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.started, time.Now()
}

func (f *fakeLiveInput) Stopped() error { return nil }

// Rapid ?at= seek storms must run at most 1 FFmpeg at a time per liveConversion, clean up
// l.dir completely after StopLive + Shutdown, and preserve hardware l.plan across transient
// hardware-permit contention.
func TestLiveSeekStormSerializesFFmpegAndKeepsHardwarePlan(t *testing.T) {
	root := t.TempDir()
	fakeBin := filepath.Join(t.TempDir(), "fake-ffmpeg")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	runCtx, cancelRun := context.WithCancel(context.Background())
	streams, err := New(runCtx, Options{Folder: root, FFmpeg: fakeBin})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancelRun()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		streams.Shutdown(ctx)
	})

	var (
		inFlight      atomic.Int32
		maxInFlight   atomic.Int32
		totalExecs    atomic.Int32
		sawSoftware   atomic.Bool
		permitOnce    atomic.Bool
		execStartedCh = make(chan struct{}, 32)
	)

	// Use the host platform's supported hardware backend so liveArgs plans hardware encoding
	// on Linux, macOS (VideoToolbox), and Windows (NVENC), with a non-empty device id so
	// PermitCell.Valid() accepts the ceiling.
	backend := decoder.BackendVAAPI
	device := "/dev/dri/renderD128"
	switch runtime.GOOS {
	case "darwin":
		backend = decoder.BackendVideoToolbox
		device = "videotoolbox-default"
	case "windows":
		backend = decoder.BackendNVENC
		device = "0"
	}

	// Configure a 1-permit hardware cell and hold it during the first attempt to simulate
	// transient errHardwarePermitUnavailable, verifying l.plan stays hardware.
	cell := decoder.PermitCell{
		Identity: decoder.PermitIdentity(fakeBin),
		Backend:  backend,
		Device:   device,
	}
	if !decoder.HardwarePermits().RecordCeiling(cell, 1) {
		t.Fatalf("failed to record test hardware permit ceiling for %+v", cell)
	}
	t.Cleanup(func() { decoder.HardwarePermits().Retire(cell.Identity, cell.Backend, cell.Device) })
	releaseHeldPermit, ok := decoder.HardwarePermits().Reserve(cell)
	if !ok {
		t.Fatal("failed to reserve test hardware permit")
	}

	streams.hls.execute = func(ctx context.Context, job mediaexec.Job) (error, string) {
		cur := inFlight.Add(1)
		defer inFlight.Add(-1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		totalExecs.Add(1)
		if !job.Hardware {
			sawSoftware.Store(true)
			if permitOnce.CompareAndSwap(false, true) {
				releaseHeldPermit()
			}
		}
		select {
		case execStartedCh <- struct{}{}:
		default:
		}
		// Write a fake segment + playlist so ServeLive can observe progress if not cancelled.
		if len(job.WriteDirs) > 0 && len(job.Args) > 0 {
			m3u8 := job.Args[len(job.Args)-1]
			base := filepath.Base(m3u8)
			var run int
			fmt.Sscanf(base, "run-%d.m3u8", &run)
			seg := fmt.Sprintf("segment-%d-000000.ts", run)
			_ = os.WriteFile(filepath.Join(job.WriteDirs[0], seg), []byte("tsdata"), 0o600)
			_ = os.WriteFile(m3u8, []byte("#EXTM3U\n#EXTINF:2.0,\n"+seg+"\n"), 0o600)
		}
		// Stay alive until cancelled so overlapping seeks MUST wait for exit before spawning next.
		<-ctx.Done()
		time.Sleep(5 * time.Millisecond)
		return ctx.Err(), ""
	}

	input := &fakeLiveInput{started: time.Now().Add(-5 * time.Minute)}
	plan := DeliveryPlan{
		Profile:          DeliveryProfileLegacy,
		Mode:             "hls",
		VideoAction:      "convert",
		AudioAction:      "convert",
		OutputVideoCodec: "h264",
		OutputBitDepth:   8,
		OutputRange:      "sdr",
		OutputAudioCodec: "aac",
		AudioChannels:    2,
		OutputContainer:  "mpegts_hls",
		HardwareBackend:  string(backend),
		HardwareDevice:   device,
	}
	if _, stages, err := liveArgs(&plan, 1, root, 2, 10); err != nil || !hardwareEncodeStage(stages) {
		t.Fatalf("liveArgs precondition failed: err=%v stages=%+v", err, stages)
	}
	if err := streams.StartLive(context.Background(), LiveRequest{
		SessionID: "live-storm",
		Plan:      plan,
		Input:     input,
	}); err != nil {
		t.Fatal(err)
	}

	// Wait for the initial attempt to fall back transiently to software and release the permit.
	select {
	case <-execStartedCh:
	case <-time.After(3 * time.Second):
		st, _ := streams.LiveStatusOf("live-storm")
		t.Fatalf("initial live conversion did not start (status=%+v)", st)
	}
	if !sawSoftware.Load() {
		t.Fatal("expected initial run to use transient software attempt while permit was held")
	}
	status, exists := streams.LiveStatusOf("live-storm")
	if !exists {
		t.Fatal("live session missing")
	}
	if status.Plan.HardwareBackend != string(backend) {
		t.Fatalf("transient permit exhaustion permanently downgraded l.plan to %q", status.Plan.HardwareBackend)
	}

	streams.hls.mu.Lock()
	liveDir := streams.live["live-storm"].dir
	streams.hls.mu.Unlock()

	// Fire a burst of 15 concurrent ?at= seek requests with distinct timestamps.
	var wg sync.WaitGroup
	baseTime := time.Now().Add(-4 * time.Minute).UTC()
	for i := range 15 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			reqCtx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
			defer cancel()
			ts := baseTime.Add(time.Duration(idx) * 10 * time.Second).Format(time.RFC3339Nano)
			req := httptest.NewRequest(http.MethodGet, "/v1/live/streams/x/index.m3u8?at="+ts, nil).WithContext(reqCtx)
			rec := httptest.NewRecorder()
			streams.ServeLive(rec, req, "live-storm", LivePlaylist)
		}(i)
	}
	wg.Wait()

	// StopLive and Shutdown must drain all workers and remove liveDir cleanly.
	streams.StopLive("live-storm")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	streams.Shutdown(shutdownCtx)

	if maxCon := maxInFlight.Load(); maxCon > 1 {
		t.Fatalf("seek storm spawned %d concurrent converters (want <= 1)", maxCon)
	}
	if _, err := os.Stat(liveDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("live conversion dir %s survived StopLive+Shutdown: %v", liveDir, err)
	}
	if totalExecs.Load() == 0 {
		t.Fatal("expected at least one converter execution")
	}
}
