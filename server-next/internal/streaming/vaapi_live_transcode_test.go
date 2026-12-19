package streaming

import (
	"context"
	"encoding/json"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func TestVAAPILiveTranscodeOnRealRenderNode(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("VA-API hardware backend is Linux-only")
	}
	if _, err := os.Stat("/dev/dri/renderD128"); err != nil {
		t.Skip("no /dev/dri/renderD128 render node on this host")
	}
	rig := newMediaRig(t)
	detector := &decoder.HardwareDetector{Timeout: 25 * time.Second}
	probe := detector.Probe(context.Background(), rig.ffmpeg, decoder.BackendVAAPI, "/dev/dri/renderD128")
	if !probe.Available {
		t.Skipf("VA-API unavailable on /dev/dri/renderD128: reason=%s", probe.Reason)
	}

	path := filepath.Join(rig.library, "timecode-1080p.mp4")
	genArgs := []string{
		"-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=24",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-t", "6", "-pix_fmt", "yuv420p", "-g", "48", "-ac", "2",
		"-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-movflags", "+faststart",
		path,
	}
	if out, err := exec.Command(rig.ffmpeg, genArgs...).CombinedOutput(); err != nil {
		t.Fatalf("generate 1080p clip: %v\n%s", err, out)
	}

	cases := []struct {
		name      string
		profile   string
		forceFMP4 bool
	}{
		{name: "chromium-720p", profile: "chromium"},
		{name: "ios-720p-fmp4", profile: "ios", forceFMP4: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sessionID := "vaapi-" + tc.name
			stream, plan := rig.start(sessionID, path, 0, func(req *PlanRequest) {
				req.Device = planTestDevice(t, tc.profile)
				req.Hardware = probe
				req.Choice = Choice{
					QualityID:          "720p-high",
					Limit:              true,
					MaxVideoHeight:     720,
					MaxVideoBitrateBPS: 3_000_000,
				}
				if tc.forceFMP4 {
					// Keep only hls_fmp4 among HLS transports to exercise the
					// real fragmented MP4 muxer path on /dev/dri/renderD128.
					doc := *req.Device
					native := *doc.Engines.Native
					filtered := make([]ClientTransport, 0, len(native.Transports))
					for _, tr := range native.Transports {
						if tr.Transport != "hls_ts" {
							filtered = append(filtered, tr)
						}
					}
					native.Transports = filtered
					doc.Engines.Native = &native
					req.Device = &doc
				}
			})
			defer rig.streams.Stop(sessionID)

			if plan.OutputVideoCodec != "h264" || plan.HardwareBackend != string(decoder.BackendVAAPI) {
				t.Fatalf("expected vaapi h264 plan, got codec=%s backend=%s reasons=%v", plan.OutputVideoCodec, plan.HardwareBackend, plan.ReasonCodes)
			}
			if tc.forceFMP4 && plan.OutputContainer != "fmp4_hls" {
				t.Fatalf("expected fmp4_hls container, got %s", plan.OutputContainer)
			}

			if err := rig.streams.Ready(context.Background(), sessionID); err != nil {
				t.Fatalf("Ready: %v", err)
			}
			_ = rig.fetch(stream.Grant, "master.m3u8")
			if plan.OutputContainer == "fmp4_hls" {
				_ = rig.fetch(stream.Grant, "init.mp4")
				_ = rig.fetch(stream.Grant, "segment-000000.m4s")
			} else {
				_ = rig.fetch(stream.Grant, "segment-000000.ts")
			}

			status, ok := rig.streams.Status(sessionID)
			if !ok {
				t.Fatal("missing stream status")
			}
			if status.Execution.FallbackCount != 0 {
				diag := ""
				if status.Failure != nil {
					diag = status.Failure.Diagnostic
				}
				t.Fatalf("VA-API fell back to software: fallbackCount=%d encoder=%+v decoder=%+v diagnostic=%q",
					status.Execution.FallbackCount, status.Execution.LastLaunch.Encoder, status.Execution.LastLaunch.Decoder, diag)
			}
			if status.Execution.LaunchCount != 1 {
				t.Fatalf("expected exactly 1 hardware launch, got %+v", status.Execution)
			}
			if status.Execution.LastLaunch.Encoder.Name != "h264_vaapi" || status.Execution.LastLaunch.Encoder.Execution != "hardware" {
				t.Fatalf("expected hardware h264_vaapi encode, got %+v", status.Execution.LastLaunch)
			}
			if status.Execution.LastLaunch.RenderNode != "/dev/dri/renderD128" {
				t.Fatalf("expected /dev/dri/renderD128 render node, got %+v", status.Execution.LastLaunch)
			}
			if status.Plan.HardwareBackend != string(decoder.BackendVAAPI) {
				t.Fatalf("expected plan backend to remain vaapi, got %s", status.Plan.HardwareBackend)
			}
		})
	}
}

func TestAppleHEVCClientsPreferHardwareH264VAAPIOverSoftwareHEVC(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("VA-API hardware backend is Linux-only")
	}
	facts := plannerToolchain()
	facts.Identity = "vaapi-cqp-no-vpp-identity"
	probe := decoder.HardwareProbe{
		Backend:        decoder.BackendVAAPI,
		Available:      true,
		Identity:       facts.Identity,
		Device:         "/dev/dri/renderD128",
		ScaleFilters:   false,
		NativeFilters:  false,
		OutputEncoders: map[string]bool{"h264:8": true},
		OutputQuality:  map[string]bool{"h264:8": true},
		OutputCQPOnly:  map[string]bool{"h264:8": true},
		DecodeCodecs:   map[string]bool{"h264:8": true, "hevc:8": true, "hevc:10": true},
	}
	source := videoSource(
		"mp4",
		"h264",
		mediafacts.StreamDetail{Width: 1920, Height: 1080, BitDepth: 8, FrameRate: 24, DynamicRange: mediafacts.RangeSDR},
		SourceAudio{Codec: "aac", Channels: 2},
	)
	cfg := DefaultDeliveryConfiguration()
	cfg.OutputFormat = "auto"

	for _, profile := range []string{"ios", "tvos", "appletv_dv", "appletv_mpv", "safari_hdr"} {
		t.Run(profile, func(t *testing.T) {
			var doc CapabilityDocument
			if err := json.Unmarshal(profileDocument(t, profile), &doc); err != nil {
				t.Fatal(err)
			}
			p, err := planDelivery(DeliveryInput{
				Source:             source,
				Device:             &doc,
				Server:             facts,
				Hardware:           probe,
				FMP4Output:         true,
				Policy:             openPolicy(),
				Target:             QualityTarget{RungID: "720p-high", MaxVideoHeight: 720, MaxVideoBitrateBPS: 3_000_000, AllowHDR: true},
				Config:             cfg,
				TranscodingEnabled: true,
			})
			if err != nil {
				t.Fatalf("planDelivery: %v", err)
			}
			if p.OutputVideoCodec != "h264" || p.HardwareBackend != string(decoder.BackendVAAPI) || p.HardwareNative {
				t.Fatalf("expected non-native vaapi h264 plan, got codec=%s backend=%s native=%v reasons=%v",
					p.OutputVideoCodec, p.HardwareBackend, p.HardwareNative, p.ReasonCodes)
			}
			graph, err := p.conversionGraph(nil, 0)
			if err != nil {
				t.Fatalf("conversionGraph: %v", err)
			}
			videoArgs := strings.Join(graph.Video, " ")
			if graph.Backend != decoder.BackendVAAPI || !strings.Contains(videoArgs, "-c:v h264_vaapi") || !strings.Contains(videoArgs, "-rc_mode CQP") {
				t.Fatalf("expected CQP h264_vaapi graph, got backend=%s video=%v", graph.Backend, graph.Video)
			}
			if strings.Contains(videoArgs, "scale_vaapi") || strings.Contains(videoArgs, "libx265") {
				t.Fatalf("graph must avoid scale_vaapi and libx265 on CQP-only no-VPP VA-API host: %v", graph.Video)
			}
			if !strings.Contains(videoArgs, "hwdownload,format=nv12,scale=") || !strings.Contains(videoArgs, "hwupload") {
				t.Fatalf("expected hwdownload -> software scale -> hwupload chain: %v", graph.Video)
			}
		})
	}
}

func TestRecordSoftwareFallbackLogsSanitizedDiagnostic(t *testing.T) {
	said := &lockedLog{}
	log.SetOutput(said)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	root := "/secret/conversions/root"
	h := &HLS{
		root: root,
		streams: map[string]*stream{
			"stream-1": {
				id: "stream-1",
				plan: &DeliveryPlan{
					Strategy:         DeliveryVideoConversion,
					HardwareBackend:  string(decoder.BackendVAAPI),
					HardwareNative:   true,
					HardwareDevice:   "/dev/dri/renderD128",
					SourceVideoCodec: "h264",
					SourceAudioCodec: "aac",
				},
			},
		},
	}

	rawDiag := "[Parsed_scale_vaapi_0] Failed to create processing pipeline config: 12\x00\nopening " + root + "/window-0/segment.ts failed\n" + strings.Repeat("x", 600)
	h.recordSoftwareFallback(context.Background(), "stream-1", "vaapi", rawDiag)

	logged := said.String()
	if !strings.Contains(logged, "Conversion stream-1: hardware backend vaapi failed, retrying in software:") {
		t.Fatalf("expected fallback log entry, got:\n%s", logged)
	}
	if !strings.Contains(logged, "Failed to create processing pipeline config: 12") {
		t.Fatalf("expected failure reason in log entry, got:\n%s", logged)
	}
	if strings.Contains(logged, root) || strings.Contains(logged, "\x00") {
		t.Fatalf("log entry leaked root path or control characters:\n%s", logged)
	}
	if !strings.Contains(logged, "[path]") || !strings.Contains(logged, "...") {
		t.Fatalf("expected redacted path and bounded truncation in log entry:\n%s", logged)
	}
	if h.streams["stream-1"].plan.HardwareBackend != string(decoder.BackendSoftware) {
		t.Fatalf("expected plan backend switched to software, got %s", h.streams["stream-1"].plan.HardwareBackend)
	}
}
