package streaming

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

// Wave 4 P0-2: When an H.264 MOV initially plans as copy_remux / mpegts_hls / video copy h264
// on Fire TV Vega and copy-timeline indexing fails at produce time, downgradeCopyPlan must
// preserve the server's hardware probe (selecting h264_vaapi rather than software libx265)
// and update the live stream plan so Status() matches the actual converter & master playlist.
func TestVegaH264MOVCopyDowngradeKeepsHardwareAndUpdatesLivePlan(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("VA-API hardware backend is Linux-only")
	}
	var vega CapabilityDocument
	if err := json.Unmarshal(profileDocument(t, "vega"), &vega); err != nil {
		t.Fatal(err)
	}
	facts := plannerToolchain()
	facts.Identity = "wave4-p0-2-vaapi"
	facts.Encoders["libx265"] = true
	facts.Encoders["libx264"] = true
	probe := decoder.HardwareProbe{
		Backend:        decoder.BackendVAAPI,
		Available:      true,
		Identity:       facts.Identity,
		Device:         "/dev/dri/renderD128",
		ScaleFilters:   true,
		OutputEncoders: map[string]bool{"h264:8": true},
		OutputQuality:  map[string]bool{"h264:8": true},
		OutputCQPOnly:  map[string]bool{"h264:8": true},
		DecodeCodecs:   map[string]bool{"h264:8": true},
	}
	req := PlanRequest{
		File: FileFacts{
			ID:         "phantom-mov",
			Container:  "mov",
			VideoCodec: "h264",
			AudioCodec: "aac",
			Duration:   120,
			Width:      1920,
			Height:     1080,
		},
		Measured: videoSource("mov", "h264",
			mediafacts.StreamDetail{
				Profile: "High", Level: 41, Width: 1920, Height: 1080, FrameRate: 23.976, BitDepth: 8, DynamicRange: mediafacts.RangeSDR, BitRate: 10_000_000,
			},
			SourceAudio{Index: 1, Codec: "aac", Channels: 2, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000, BitRate: 192000}},
		),
		Device:             &vega,
		RouteFailures:      map[string]map[DeliveryStrategy]RouteRejection{EngineNative: {DeliveryOriginal: {Code: RejectContainer, Detail: "mov"}}},
		Settings:           DefaultDeliveryConfiguration(),
		Hardware:           probe,
		Toolchain:          facts,
		TranscodingEnabled: true,
		FragmentedOutput:   true,
	}
	initial, err := Plan(req)
	if err != nil {
		t.Fatal(err)
	}
	if initial.Strategy != DeliveryCopyRemux || initial.OutputContainer != "mpegts_hls" || initial.VideoAction != "copy" || initial.OutputVideoCodec != "h264" {
		t.Fatalf("expected initial copy_remux mpegts_hls copy h264, got strategy=%s container=%s action=%s codec=%s",
			initial.Strategy, initial.OutputContainer, initial.VideoAction, initial.OutputVideoCodec)
	}

	root := t.TempDir()
	h, err := NewHLS(context.Background(), root, "ffmpeg")
	if err != nil {
		t.Fatal(err)
	}
	h.ffprobe = "" // force copyTimelineFor failure -> downgradeCopyPlan
	h.streams["s1"] = &stream{
		id:       "s1",
		session:  "sess-1",
		mode:     "hls",
		state:    streamLive,
		plan:     &initial,
		request:  &req,
		duration: initial.Duration,
		changed:  make(chan struct{}),
	}
	downgraded, err := h.downgradeCopyPlan(context.Background(), "s1", &initial)
	if err != nil {
		t.Fatalf("downgradeCopyPlan: %v", err)
	}
	if downgraded.Strategy != DeliveryVideoConversion || downgraded.VideoAction != "convert" {
		t.Fatalf("expected video_conversion/convert, got strategy=%s action=%s", downgraded.Strategy, downgraded.VideoAction)
	}
	if downgraded.OutputVideoCodec != "h264" || downgraded.HardwareBackend != string(decoder.BackendVAAPI) {
		t.Fatalf("downgradeCopyPlan must preserve hardware h264_vaapi instead of software libx265, got codec=%s backend=%s",
			downgraded.OutputVideoCodec, downgraded.HardwareBackend)
	}
	if !containsString(downgraded.ReasonCodes, ReasonCopyTimelineUnavailable) {
		t.Fatalf("expected %s reason code, got %v", ReasonCopyTimelineUnavailable, downgraded.ReasonCodes)
	}
	live := h.planCopy("s1")
	if live == nil || live.Strategy != downgraded.Strategy || live.OutputContainer != downgraded.OutputContainer ||
		live.OutputVideoCodec != downgraded.OutputVideoCodec || live.VideoAction != downgraded.VideoAction {
		t.Fatalf("live stream plan diverged from downgraded plan: live=%+v downgraded=%+v", live, downgraded)
	}
	// Verify published master playlist matches the live plan's container & codec.
	outDir := filepath.Join(root, "out")
	if err := os.MkdirAll(outDir, 0700); err != nil {
		t.Fatal(err)
	}
	manifest := hlsTimelineManifest(live.Duration)
	if live.OutputContainer == "fmp4_hls" {
		manifest = fragmentedManifest(manifest)
	}
	if err := publishRenditionManifests(outDir, live, manifest); err != nil {
		t.Fatal(err)
	}
	masterBytes, err := os.ReadFile(filepath.Join(outDir, "master.m3u8"))
	if err != nil {
		t.Fatal(err)
	}
	master := string(masterBytes)
	if strings.Contains(master, "hvc1") {
		t.Fatalf("master playlist advertised HEVC for h264 plan: %s", master)
	}
}
