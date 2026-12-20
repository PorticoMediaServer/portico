package streaming

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func TestProfile7MKVRejectedOnOriginalForNonDVNativeEngine(t *testing.T) {
	p7 := hdr10Detail
	p7.DynamicRange = mediafacts.RangeDolbyVision
	p7.DolbyVisionProfile = 7
	p7.DolbyVisionCompatibility = 6
	p7.CodecTag = "" // MKV has no MP4 sample entry tag
	source := videoSource("mkv", "hevc", p7, SourceAudio{Codec: "aac", Channels: 2})

	// Non-DV native HDR10 engine that accepts MKV direct play must still reject
	// DeliveryOriginal on Profile 7 MKV and route through copy-remux with base stripping.
	client := appleTVProfile()
	client.Engine = EngineNative
	for i := range client.Video {
		client.Video[i].DolbyVisionProfiles = nil
		client.Video[i].DynamicRanges = []string{"sdr", "hdr10", "hlg"}
	}
	client.Display.DynamicRanges = []string{"sdr", "hdr10", "hlg"}
	client.Transports = append(client.Transports, ClientTransport{Transport: TransportDirect, Containers: []string{"mkv"}, Video: []string{"hevc"}, Audio: []string{"aac"}})

	facts := matrixToolchain()
	p := decide(t, source, client, func(in *DeliveryInput) { in.Server = facts; in.FMP4Output = true })
	if p.Strategy != DeliveryCopyRemux || p.VideoAction != "copy" || p.OutputRange != mediafacts.RangeHDR10 {
		t.Fatalf("expected copy_remux HDR10 strip for non-DV native P7 MKV, got %+v", p)
	}
	_, args, _, err := p.CodecArgs()
	if err != nil || !strings.Contains(strings.Join(args, " "), "dovi_rpu=strip=1,filter_units=remove_types=63") {
		t.Fatalf("expected base stripping BSF on copy_remux, got %v err=%v", args, err)
	}
}

func TestToneMapOffKeepsBaseLayerDVAndRefusesDV5WithoutReshaping(t *testing.T) {
	noVulkan := &decoder.ToolchainFacts{
		Identity: "unit",
		Encoders: map[string]bool{"libx264": true, "aac": true},
		Decoders: map[string]bool{"hevc": true, "av1": true, "h264": true, "aac": true},
		Filters:  map[string]bool{"zscale": true, "tonemap": true},
		Muxers:   map[string]bool{"mpegts": true, "hls": true, "mp4": true},
	}
	// Profile 10.1 (AV1 DV with HDR10 base) and Profile 4/9 (SDR base) succeed with tone mapping off.
	for _, tc := range []struct {
		codec           string
		profile, compat int
	}{
		{"hevc", 4, 2},
		{"h264", 9, 2},
		{"av1", 10, 1},
	} {
		d := hdr10Detail
		d.DynamicRange = mediafacts.RangeDolbyVision
		d.DolbyVisionProfile = tc.profile
		d.DolbyVisionCompatibility = tc.compat
		p := decide(t, videoSource("mkv", tc.codec, d, SourceAudio{Codec: "aac", Channels: 2}), chromeProfile(), func(in *DeliveryInput) {
			in.Server = noVulkan
			in.Config.ToneMapping = false
		})
		if p.Strategy != DeliveryVideoConversion {
			t.Fatalf("profile %d.%d with tone-map off failed: %+v", tc.profile, tc.compat, p)
		}
	}

	// Profile 5 & Profile 10.0 without Vulkan return honest dolby_vision_reshaping_unavailable.
	for _, tc := range []struct {
		codec   string
		profile int
	}{{"hevc", 5}, {"av1", 10}} {
		d := hdr10Detail
		d.DynamicRange = mediafacts.RangeDolbyVision
		d.DolbyVisionProfile = tc.profile
		d.DolbyVisionCompatibility = 0
		in := DeliveryInput{
			Source:             videoSource("mkv", tc.codec, d, SourceAudio{Codec: "aac", Channels: 2}),
			Client:             chromeProfile(),
			Server:             noVulkan,
			TranscodingEnabled: true,
			Config:             DeliveryConfiguration{RemuxEnabled: true, ToneMapping: false},
			Policy:             ResolvedDeliveryPolicy{DirectPlay: "allow", DirectStream: "allow", Transcode: "allow"},
		}
		_, err := planDelivery(in)
		var refused ErrDeliveryRefused
		if !errors.As(err, &refused) || refused.Code != "dolby_vision_reshaping_unavailable" {
			t.Fatalf("profile %d.0 without Vulkan: want dolby_vision_reshaping_unavailable, got %v", tc.profile, err)
		}
	}
}

func TestHEVCCodecStringOmissionTierAndQualityBandwidthCap(t *testing.T) {
	// Unknown copied HEVC level must omit CODECS rather than fabricating L120.
	unknownLevel := &DeliveryPlan{
		Mode: "hls", OutputContainer: "fmp4_hls", VideoAction: "copy", OutputVideoCodec: "hevc",
		AudioAction: "copy", OutputAudioCodec: "aac",
		Trace: &DecisionTrace{Video: &TraceVideo{Codec: "hevc", BitDepth: 10, Level: 0}},
	}
	if got := videoCodecString(unknownLevel); got != "" {
		t.Fatalf("unknown copied HEVC level produced %q, want empty", got)
	}
	if strings.Contains(string(hlsMasterManifest(unknownLevel)), "CODECS=") {
		t.Fatalf("master manifest emitted CODECS with unknown HEVC level")
	}

	// High-tier copied HEVC emits H instead of L.
	highTier := &DeliveryPlan{
		Mode: "hls", OutputContainer: "fmp4_hls", VideoAction: "copy", OutputVideoCodec: "hevc",
		Trace: &DecisionTrace{BitRate: 65_000_000, Video: &TraceVideo{Codec: "hevc", BitDepth: 10, Level: 153, BitRate: 65_000_000}},
	}
	if got := videoCodecString(highTier); got != "hvc1.2.4.H153.B0" {
		t.Fatalf("high-tier HEVC codec string = %q, want hvc1.2.4.H153.B0", got)
	}

	// Quality-mode BANDWIDTH must be realistic, never 200 Mbps.
	quality := &DeliveryPlan{
		Mode: "hls", OutputContainer: "fmp4_hls", VideoAction: "convert", OutputVideoCodec: "h264",
		AudioAction: "convert", OutputAudioCodec: "aac", AudioBitrateBPS: 192_000, TargetHeight: 1080, TargetWidth: 1920,
		ConversionTarget: &decoder.ConversionTarget{VideoCodec: "h264", RateControl: "quality", VideoBitrateBPS: 0},
		Trace:            &DecisionTrace{BitRate: 8_000_000, Video: &TraceVideo{Width: 1920, Height: 1080, FrameRate: 24}},
	}
	manifest := string(hlsMasterManifest(quality))
	if strings.Contains(manifest, "BANDWIDTH=200") {
		t.Fatalf("quality-mode BANDWIDTH still emitted 200 Mbps: %s", manifest)
	}
}

func TestTruncatePublishedManifestAndPlanVideoMap(t *testing.T) {
	dir := t.TempDir()
	plan := &DeliveryPlan{OutputContainer: "fmp4_hls", Duration: 60}
	if err := publishRenditionManifests(dir, plan, fragmentedManifest(hlsTimelineManifest(60))); err != nil {
		t.Fatal(err)
	}
	// Clean EOF after segment 4 (5 segments instead of 10).
	_, truncDur, err := truncatePublishedManifest(dir, plan, nil, 4)
	if err != nil {
		t.Fatal(err)
	}
	if truncDur != 30 {
		t.Fatalf("truncDur = %v, want 30", truncDur)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "video.m3u8"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "segment-000004.m4s") || strings.Contains(string(raw), "segment-000005.m4s") {
		t.Fatalf("unexpected truncated playlist:\n%s", raw)
	}

	if got := planVideoMap(nil); got != "0:V:0" {
		t.Fatalf("nil plan videoMap = %q, want 0:V:0", got)
	}
	idx := 3
	if got := planVideoMap(&DeliveryPlan{VideoStream: &idx}); got != "0:3" {
		t.Fatalf("explicit videoMap = %q, want 0:3", got)
	}
}

func TestConversionGraphPropagatesSourceDecodeFactsAndVideoStream(t *testing.T) {
	idx := 2
	plan := DeliveryPlan{
		Profile:          DeliveryProfileLegacy,
		Mode:             "hls",
		VideoAction:      "convert",
		OutputVideoCodec: "h264",
		AudioAction:      "none",
		SourceVideoCodec: "h264",
		VideoStream:      &idx,
		HardwareBackend:  string(decoder.BackendVAAPI),
		ConversionProbe: &decoder.HardwareProbe{
			Backend:      decoder.BackendVAAPI,
			Available:    true,
			Device:       "/dev/dri/renderD128",
			DecodeCodecs: map[string]bool{"h264:8:420:4096x2304": true, "h264:8": true},
		},
		Trace: &DecisionTrace{
			Video: &TraceVideo{
				Codec:             "h264",
				BitDepth:          8,
				ChromaSubsampling: "4:2:2",
				Width:             1920,
				Height:            1080,
			},
		},
	}
	graph, err := plan.conversionGraph(&decoder.BurnIn{File: filepath.Join(t.TempDir(), "sub.sup"), Format: "pgs", Width: 1920, Height: 1080}, 0)
	if err != nil {
		t.Fatalf("conversionGraph: %v", err)
	}
	for _, st := range graph.Stages {
		if st.Operation == decoder.StageDecode && st.Execution == decoder.ExecutionHardware {
			t.Fatalf("4:2:2 source must fall back to software decode, got stages=%+v", graph.Stages)
		}
	}
	if !strings.Contains(strings.Join(graph.Video, " "), "[0:2]") {
		t.Fatalf("expected filter graph to reference explicit video stream [0:2], got %v", graph.Video)
	}
}

func TestRestartBudgetAllowsRapidScrubBurstAndRefills(t *testing.T) {
	h := &HLS{}
	for i := 0; i < hlsRestartBudget; i++ {
		if !h.restartAllowedLocked("s1") {
			t.Fatalf("restart %d unexpectedly refused", i)
		}
	}
	if h.restartAllowedLocked("s1") {
		t.Fatal("expected budget exhaustion after hlsRestartBudget restarts")
	}
	h.restarts["s1"].window = time.Now().Add(-hlsRestartWindow - time.Second)
	if !h.restartAllowedLocked("s1") {
		t.Fatal("expected restart budget to refill after window")
	}
}

func TestExtractBurnFontsDoesNotWriteReadyMarkerOnFailure(t *testing.T) {
	dir := t.TempDir()
	h := &HLS{binary: filepath.Join(dir, "missing-ffmpeg")}
	fontsDir, err := h.extractBurnFonts(context.Background(), &PlaybackInput{Argument: filepath.Join(dir, "missing.mkv")}, nil, dir)
	if err != nil {
		// If sandbox command creation fails before execution, no ready marker exists either.
		if _, statErr := os.Stat(filepath.Join(dir, "burn-fonts", "ready")); !os.IsNotExist(statErr) {
			t.Fatalf("ready marker written despite command error: %v", statErr)
		}
		return
	}
	if _, statErr := os.Stat(filepath.Join(fontsDir, "ready")); !os.IsNotExist(statErr) {
		t.Fatalf("ready marker must not be written when extraction failed: %v", statErr)
	}
}
