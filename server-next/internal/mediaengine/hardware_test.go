//go:build linux

package mediaengine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/decodertest"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/settings"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

// Two cards of one backend must remain two choices. Reads use only completed probes;
// a missing or failing chosen card falls through to another, and Processor only stays off.
func TestHardwareReadAndSelectionUseTheSamePhysicalProbes(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	docs, _, err := settings.Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}
	native, err := exec.LookPath("true")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(native)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(path, raw, 0700); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int64
	var failFirst atomic.Bool
	detector := &decoder.HardwareDetector{Run: func(_ context.Context, cmd *exec.Cmd) error {
		calls.Add(1)
		if failFirst.Load() && strings.Contains(strings.Join(cmd.Args, " "), "first-card") {
			return errors.New("first card unavailable")
		}
		return nil
	}}
	devices := []decoder.HardwareDevice{
		{ID: "gpu-first", Name: "First GPU", Path: "first-card", Backends: []decoder.HardwareBackend{decoder.BackendNVENC}},
		{ID: "gpu-second", Name: "Second GPU", Path: "second-card", Backends: []decoder.HardwareBackend{decoder.BackendNVENC}},
	}
	first := detector.Probe(ctx, path, decoder.BackendNVENC, devices[0].Path)
	if !first.Available {
		t.Fatalf("fixture probe: %+v", first)
	}
	detector.CachedRuntimeIdentity = func(context.Context, string) (string, bool) { return first.Identity, true }
	if p := detector.Probe(ctx, path, decoder.BackendNVENC, devices[1].Path); !p.Available {
		t.Fatalf("second probe: %+v", p)
	}
	ready := make(chan struct{})
	close(ready)
	tools := &toolset{asked: ready, converter: true, ffmpeg: path, hardware: detector, devices: devices}
	e := &Engine{ctx: ctx, settings: docs, asking: tools}
	set := func(choice string) {
		t.Helper()
		raw, _ := json.Marshal(map[string]string{"graphicsDevice": choice})
		if _, err := docs.Write(ctx, 0, "streaming", raw, -1, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	set("gpu-second")
	before := calls.Load()
	state := e.HardwareState(ctx)
	if len(state.Devices) != 2 || !state.Devices[1].InUse || state.Devices[0].InUse || state.LastTest == nil || state.LastError != nil || calls.Load() != before {
		t.Fatalf("physical device read (probe calls %d -> %d): %+v", before, calls.Load(), state)
	}
	if p := e.hardwareCandidates(ctx, tools, false)[0]; p.Device != "second-card" {
		t.Fatalf("planning chose %+v", p)
	}
	set("gpu-removed")
	if p := e.hardwareCandidates(ctx, tools, false)[0]; p.Device != "first-card" {
		t.Fatalf("missing device did not fall through: %+v", p)
	}
	set("gpu-first")
	failFirst.Store(true)
	detector.Reprobe(ctx, path, decoder.BackendNVENC, "first-card")
	if p := e.hardwareCandidates(ctx, tools, false)[0]; p.Device != "second-card" {
		t.Fatalf("failed device did not fall through: %+v", p)
	}
	set("processor")
	if candidates := e.hardwareCandidates(ctx, tools, false); len(candidates) != 1 || candidates[0].Backend != decoder.BackendSoftware {
		t.Fatalf("processor only: %+v", candidates)
	}

	// Test hardware returns while discovery is held; another tap does not start another test.
	entered, release := make(chan struct{}), make(chan struct{})
	var discoveries atomic.Int64
	detector.Devices = func(ctx context.Context) []decoder.HardwareDevice {
		if discoveries.Add(1) == 1 {
			close(entered)
		}
		select {
		case <-release:
		case <-ctx.Done():
		}
		// One adapter moved to a new selector; the other was removed.
		current := devices[0]
		current.Path = "first-card-new-path"
		return []decoder.HardwareDevice{current}
	}
	if p, _ := decoder.LastProbeObservation(decoder.BackendNVENC, "second-card"); p.Stopped {
		t.Fatal("fixture must lose a working card before any conversion failure")
	}
	e.TestHardware()
	<-entered
	e.TestHardware()
	if !e.HardwareState(ctx).Checking || discoveries.Load() != 1 {
		t.Fatal("hardware test blocked or was duplicated")
	}
	close(release)
	wait := func() {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for e.HardwareState(ctx).Checking {
			if time.Now().After(deadline) {
				t.Fatal("hardware re-test did not finish")
			}
			time.Sleep(time.Millisecond)
		}
	}
	wait()
	if calls.Load() <= before {
		t.Fatal("Test hardware reused the previous verdicts")
	}
	if p, ok := decoder.LastProbeObservation(decoder.BackendNVENC, "first-card"); ok || p.Stopped {
		t.Fatalf("moved selector kept a duplicate alert: %+v", p)
	}
	if p, _ := decoder.LastProbeObservation(decoder.BackendNVENC, "first-card-new-path"); p.Stopped {
		t.Fatal("new selector inherited the old alert")
	}
	if p, ok := decoder.LastProbeObservation(decoder.BackendNVENC, "second-card"); !ok || !p.Stopped {
		t.Fatalf("a working card lost from discovery did not alert: %+v", p)
	}
	// A second Test hardware must not clear the warning while that card is gone.
	e.TestHardware()
	wait()
	if p, ok := decoder.LastProbeObservation(decoder.BackendNVENC, "second-card"); !ok || !p.Stopped {
		t.Fatalf("Test hardware cleared the still-missing card's alert: %+v", p)
	}
}

// Default-selector adapters (macOS VideoToolbox, Windows QSV/AMF, or DRM-only NVIDIA
// fallback without nvidia-smi) have Path == "" and real Backends. HardwareState and
// hardwareCandidates must match them to default probes with accurate Method, InUse,
// Formats, zero bogus Problem, and selectable IDs.
func TestHardwareStateMatchesDefaultSelectorDevices(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	docs, _, err := settings.Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}
	native, err := exec.LookPath("true")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(native)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(path, raw, 0700); err != nil {
		t.Fatal(err)
	}
	detector := &decoder.HardwareDetector{Run: func(context.Context, *exec.Cmd) error { return nil }}
	// Probe the default NVENC selector (empty device string), as testHardware does.
	defaultProbe := detector.Probe(ctx, path, decoder.BackendNVENC, "")
	if !defaultProbe.Available {
		t.Fatalf("default probe: %+v", defaultProbe)
	}
	detector.CachedRuntimeIdentity = func(context.Context, string) (string, bool) { return defaultProbe.Identity, true }

	devices := []decoder.HardwareDevice{
		{ID: "drm-nvidia-fallback", Name: "NVIDIA RTX 4070", Vendor: "0x10de", Driver: "nvidia", Path: "", Backends: []decoder.HardwareBackend{decoder.BackendNVENC}},
	}
	ready := make(chan struct{})
	close(ready)
	tools := &toolset{asked: ready, converter: true, ffmpeg: path, hardware: detector, devices: devices}
	e := &Engine{ctx: ctx, settings: docs, asking: tools}

	state := e.HardwareState(ctx)
	if len(state.Devices) != 1 {
		t.Fatalf("expected 1 device, got %+v", state.Devices)
	}
	dev := state.Devices[0]
	if dev.Method != "nvenc" || !dev.InUse || dev.Problem != "" || len(dev.Formats) == 0 {
		t.Fatalf("default-selector GPU reported inaccurately: %+v", dev)
	}

	// Selecting the device by its ID must resolve to that probe.
	rawChoice, _ := json.Marshal(map[string]string{"graphicsDevice": "drm-nvidia-fallback"})
	if _, err := docs.Write(ctx, 0, "streaming", rawChoice, -1, time.Now()); err != nil {
		t.Fatal(err)
	}
	cand := e.hardwareCandidates(ctx, tools, false)
	if len(cand) == 0 || cand[0].SelectedDeviceID != "drm-nvidia-fallback" || cand[0].Backend != decoder.BackendNVENC {
		t.Fatalf("selecting default-selector device by ID failed: %+v", cand)
	}
}

// If the installed toolchain identity ever drifts from the live hardware
// detector's runtime identity (for example after an upgrade or environment
// change), TestHardware must refresh the toolchain and kept abilities file so
// live playback stops hitting software_encode_fallback.
func TestTestHardwareReconcilesDriftedToolchainIdentity(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	previous := decoder.CurrentToolchain()
	defer decoder.RestoreToolchain(previous)

	ffmpeg := decodertest.QualifiedFFmpeg(t)
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	docs, _, err := settings.Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}
	keptFile := filepath.Join(t.TempDir(), "ffmpeg-abilities.json")

	// Seed a stale toolchain identity that does NOT match ffmpeg's live runtime identity.
	decoder.RestoreToolchain(&decoder.ToolchainFacts{
		Identity: "stale-drifted-identity",
		Version:  "stale",
		Encoders: map[string]bool{"libx264": true, "libx265": true, "aac": true},
		Decoders: map[string]bool{"h264": true, "hevc": true, "aac": true},
		Filters:  map[string]bool{"zscale": true, "tonemap": true},
		Muxers:   map[string]bool{"hls": true, "mp4": true, "mpegts": true},
	})

	detector := &decoder.HardwareDetector{
		Devices: func(context.Context) []decoder.HardwareDevice {
			return []decoder.HardwareDevice{
				{ID: "drm-vaapi-0", Name: "Intel UHD 630", Path: "/dev/dri/renderD128", Backends: []decoder.HardwareBackend{decoder.BackendVAAPI}},
			}
		},
		Run: func(_ context.Context, cmd *exec.Cmd) error {
			args := strings.Join(cmd.Args, " ")
			if strings.Contains(args, "h264_vaapi") {
				return nil
			}
			return errors.New("unsupported in fixture")
		},
	}
	ready := make(chan struct{})
	close(ready)
	tools := &toolset{asked: ready, converter: true, fragmented: true, ffmpeg: ffmpeg, hardware: detector}
	e := &Engine{ctx: ctx, settings: docs, asking: tools, kept: keptFile}

	e.TestHardware()
	deadline := time.Now().Add(30 * time.Second)
	for e.HardwareState(ctx).Checking {
		if time.Now().After(deadline) {
			t.Fatal("TestHardware did not finish")
		}
		time.Sleep(10 * time.Millisecond)
	}

	candidates := e.hardwareCandidates(ctx, tools, false)
	if len(candidates) == 0 || candidates[0].Backend != decoder.BackendVAAPI || !candidates[0].Available {
		t.Fatalf("expected VA-API hardware candidate after TestHardware, got %+v", candidates)
	}
	current := decoder.CurrentToolchain()
	if current == nil || current.Identity != candidates[0].Identity {
		t.Fatalf("installed toolchain identity not reconciled: toolchain=%v probe=%q", current, candidates[0].Identity)
	}
	if _, err := os.Stat(keptFile); err != nil {
		t.Fatalf("kept ffmpeg-abilities.json was not rewritten after drift reconciliation: %v", err)
	}

	req := streaming.PlanRequest{
		File: streaming.FileFacts{
			ID: "test-1080p", Container: "mkv", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080,
			DetailVersion: mediafacts.StreamDetailVersion, StreamsCurrent: true,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: mediafacts.StreamDetail{Width: 1920, Height: 1080, BitDepth: 8, FrameRate: 24, DynamicRange: mediafacts.RangeSDR}},
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Detail: mediafacts.StreamDetail{SampleRate: 48000, BitRate: 192000}},
			},
		},
		Settings:           streaming.DefaultDeliveryConfiguration(),
		TranscodingEnabled: true,
		FragmentedOutput:   true,
		Choice:             streaming.Choice{AssetID: "test-1080p", QualityID: "720p-high", Limit: true, MaxVideoHeight: 720, MaxVideoBitrateBPS: 3_000_000},
	}
	plan, err := e.planWithHardware(ctx, tools, &req)
	if err != nil {
		t.Fatalf("planWithHardware failed: %v", err)
	}
	if plan.HardwareBackend != string(decoder.BackendVAAPI) || plan.OutputVideoCodec != "h264" {
		t.Fatalf("expected live plan on vaapi/h264 after reconciliation, got backend=%s codec=%s reasons=%v", plan.HardwareBackend, plan.OutputVideoCodec, plan.ReasonCodes)
	}
}
