package mediaengine

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

func TestNeedsPrePlanFrameHDRAndCadenceInspection(t *testing.T) {
	dv7Unknown := &streaming.SourceVideo{}
	dv7Unknown.DynamicRange = mediafacts.RangeDolbyVision
	dv7Unknown.DolbyVisionProfile = 7
	if !needsPrePlanFrameHDR(dv7Unknown) {
		t.Fatal("expected DV profile 7 without observed metadata to require pre-plan frame HDR inspection")
	}

	dv7Known := &streaming.SourceVideo{}
	dv7Known.DynamicRange = mediafacts.RangeDolbyVision
	dv7Known.DolbyVisionProfile = 7
	dv7Known.DolbyVisionMetadataKnown = true
	if needsPrePlanFrameHDR(dv7Known) {
		t.Fatal("expected DV profile 7 with observed metadata not to require pre-plan inspection")
	}

	hdr10Unchecked := &streaming.SourceVideo{}
	hdr10Unchecked.DynamicRange = mediafacts.RangeHDR10
	if !needsPrePlanFrameHDR(hdr10Unchecked) {
		t.Fatal("expected HDR10 without HDR10Plus flag to require pre-plan frame HDR inspection")
	}

	sdr := &streaming.SourceVideo{}
	sdr.DynamicRange = mediafacts.RangeSDR
	if needsPrePlanFrameHDR(sdr) {
		t.Fatal("expected SDR not to require pre-plan frame HDR inspection")
	}

	if !needsFrameCadenceInspection(&streaming.SourceVideo{Codec: "h264"}) {
		t.Fatal("expected unknown interlace analysis to require frame cadence inspection")
	}
	vfrCandidate := &streaming.SourceVideo{Codec: "h264"}
	vfrCandidate.InterlaceAnalysis = "progressive"
	vfrCandidate.AverageFrameRate = "24000/1001"
	vfrCandidate.DeclaredFrameRate = "30/1"
	if !needsFrameCadenceInspection(vfrCandidate) {
		t.Fatal("expected mismatched avg/declared frame rate with unknown mode to require cadence inspection")
	}
	knownCFR := &streaming.SourceVideo{Codec: "h264"}
	knownCFR.InterlaceAnalysis = "progressive"
	knownCFR.FrameRateMode = "constant"
	if needsFrameCadenceInspection(knownCFR) {
		t.Fatal("expected known progressive constant-rate video not to require cadence inspection")
	}
}

func TestPlanWithHardwarePreservesGPUForBurnInReplan(t *testing.T) {
	ctx := context.Background()
	native, err := exec.LookPath("true")
	if err != nil {
		t.Skip("no /usr/bin/true available")
	}
	raw, err := os.ReadFile(native)
	if err != nil {
		t.Fatal(err)
	}
	ffmpegPath := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(ffmpegPath, raw, 0700); err != nil {
		t.Fatal(err)
	}
	detector := &decoder.HardwareDetector{
		Run: func(context.Context, *exec.Cmd) error { return nil },
	}
	probe := detector.Probe(ctx, ffmpegPath, decoder.BackendNVENC, "card-0")
	if !probe.Available {
		t.Skipf("NVENC backend not supported on this platform: %+v", probe)
	}
	detector.CachedRuntimeIdentity = func(context.Context, string) (string, bool) { return probe.Identity, true }

	ready := make(chan struct{})
	close(ready)
	tools := &toolset{
		asked:     ready,
		converter: true,
		ffmpeg:    ffmpegPath,
		hardware:  detector,
		devices:   []decoder.HardwareDevice{{ID: "gpu-0", Path: "card-0", Backends: []decoder.HardwareBackend{decoder.BackendNVENC}}},
	}
	e := &Engine{ctx: ctx, asking: tools}
	videoStream := mediafacts.Stream{
		Index: 0, Type: "video", Codec: "h264",
		Detail: mediafacts.StreamDetail{
			Width: 1920, Height: 1080, BitDepth: 8, FrameRate: 24, DynamicRange: mediafacts.RangeSDR,
		},
	}
	videoStream.Detail.ChromaSubsampling = "4:2:0"
	videoStream.Detail.FrameRateMode = "constant"
	cfg := streaming.DefaultDeliveryConfiguration()
	cfg.ConversionMode = "all"
	req := streaming.PlanRequest{
		File: streaming.FileFacts{
			Container:  "matroska",
			VideoCodec: "h264",
			AudioCodec: "aac",
			Width:      1920,
			Height:     1080,
			Duration:   120,
			Streams: []mediafacts.Stream{
				videoStream,
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2},
				{Index: 2, Type: "subtitle", Codec: "hdmv_pgs_subtitle", Language: "eng"},
			},
		},
		Settings:           cfg,
		TranscodingEnabled: true,
		Toolchain: &decoder.ToolchainFacts{
			Identity: probe.Identity,
			Encoders: map[string]bool{"h264_nvenc": true, "libx264": true, "aac": true},
			Decoders: map[string]bool{"h264": true, "aac": true, "pgssub": true},
			Filters:  map[string]bool{"scale_cuda": true, "overlay": true, "scale": true, "format": true, "setsar": true},
			Muxers:   map[string]bool{"hls": true, "mpegts": true, "mp4": true},
		},
		BurnIn: &streaming.BurnInSpec{ResourceID: "sub-2", Revision: 1, Format: "pgs"},
	}
	plan, err := e.planWithHardware(ctx, tools, &req)
	if err != nil {
		t.Fatalf("planWithHardware failed: %v", err)
	}
	if plan.BurnIn == nil {
		t.Fatal("expected BurnIn to remain set")
	}
	if plan.HardwareBackend != string(decoder.BackendNVENC) {
		t.Fatalf("expected burn-in replan to keep NVENC GPU backend, got %q (probe=%+v candidates=%+v plan=%+v)", plan.HardwareBackend, probe, e.hardwareCandidates(ctx, tools, false), plan)
	}
}
