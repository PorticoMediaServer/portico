package streaming

import (
	"encoding/json"
	"runtime"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func TestPlannerRanksOnlyMeasuredHardwareOutputsAheadOfSoftware(t *testing.T) {
	facts := plannerToolchain()
	probe := decoder.HardwareProbe{
		Available:      true,
		Identity:       "unit-selected-device",
		Device:         "unit-device",
		OutputEncoders: map[string]bool{"h264:8": true},
		OutputQuality:  map[string]bool{"h264:8": true},
	}
	facts.Identity = probe.Identity
	found := false
	for _, backend := range decoder.HardwareBackends {
		probe.Backend = backend
		for _, output := range decoder.AvailableConversionOutputsForHardware(facts, probe).Video {
			found = found || output.Hardware
		}
		if found {
			break
		}
	}
	if !found {
		t.Skip("no compiled hardware backend on this platform")
	}
	client := allOutputClient()
	client.Video = []ClientVideoCodec{client.Video[0], client.Video[len(client.Video)-1]}
	source := videoSource("mkv", "vc1", mediafacts.StreamDetail{Width: 1280, Height: 720, BitDepth: 8, FrameRate: 24, DynamicRange: mediafacts.RangeSDR}, SourceAudio{Codec: "aac", Channels: 2})
	plan := func(selected decoder.HardwareProbe, format string) DeliveryPlan {
		t.Helper()
		cfg := DefaultDeliveryConfiguration()
		cfg.OutputFormat = format
		p, err := planDelivery(
			DeliveryInput{
				Source:             source,
				Client:             client,
				Server:             facts,
				Hardware:           selected,
				FMP4Output:         true,
				Policy:             openPolicy(),
				Target:             QualityTarget{RungID: "720p-high", MaxVideoHeight: 720, MaxVideoBitrateBPS: 3_000_000, AllowHDR: true},
				Config:             cfg,
				TranscodingEnabled: true,
			},
		)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	if p := plan(probe, "auto"); p.OutputVideoCodec != "h264" || p.HardwareDevice != probe.Device || p.HardwareBackend != string(probe.Backend) {
		t.Fatalf("measured hardware H264 was not chosen: %+v", p)
	}
	for _, unqualified := range []decoder.HardwareProbe{{}, {Backend: probe.Backend, Available: true, OutputEncoders: probe.OutputEncoders}, {Backend: probe.Backend, Available: true,
		Identity: probe.Identity}} {
		if p := plan(unqualified, "auto"); p.OutputVideoCodec != "h264" || p.HardwareBackend != string(decoder.BackendSoftware) || p.HardwareNative ||
			containsString(p.ReasonCodes, ReasonHardwareBackend) ||
			!containsString(p.ReasonCodes, ReasonSoftwareFallback) {
			t.Fatalf("unmeasured hardware changed codec ranking or execution explanation: %+v", p)
		}
	}
	mismatched := probe
	mismatched.Identity = "different-selected-toolchain"
	if p := plan(mismatched, "auto"); p.OutputVideoCodec != "h264" || p.HardwareBackend != string(decoder.BackendSoftware) || p.HardwareNative || containsString(p.ReasonCodes, ReasonHardwareBackend) {
		t.Fatalf("another toolchain's measured output changed ranking or execution explanation: %+v", p)
	}
	wrongCell := probe
	wrongCell.NativeFilters, wrongCell.ScaleFilters = true, true
	wrongCell.OutputEncoders = map[string]bool{"hevc:10": true, "h264:10": true}
	if p := plan(wrongCell, "h264"); p.HardwareBackend != string(decoder.BackendSoftware) || p.HardwareNative || containsString(p.ReasonCodes, ReasonHardwareBackend) || p.ConversionProbe != nil {
		t.Fatalf("unmeasured H2648 retained hardware execution: %+v", p)
	}
	unknownBundle := probe
	facts.Identity = ""
	if p := plan(unknownBundle, "h264"); p.HardwareBackend != string(decoder.BackendSoftware) || p.HardwareNative || p.ConversionProbe != nil {
		t.Fatalf("unknown toolchain inherited hardware: %+v", p)
	}
	facts.Identity = probe.Identity
	if p := plan(decoder.HardwareProbe{}, "h264"); p.OutputVideoCodec != "h264" {
		t.Fatal("owner H264-only conversion format lost", p)
	}
}

// On a CQP-only VA-API host (such as Intel UHD 630 FOSS driver) that encodes
// H.264 in hardware but not HEVC, Roku 720p transcodes with conversionFormat="auto"
// must select hardware h264_vaapi in CQP mode rather than software libx265.
func TestRokuAutoPrefersHardwareH264VAAPICQPOverSoftwareHEVC(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("VA-API hardware backend is Linux-only")
	}
	var roku CapabilityDocument
	if err := json.Unmarshal(profileDocument(t, "roku_4k"), &roku); err != nil {
		t.Fatal(err)
	}
	facts := plannerToolchain()
	facts.Identity = "vaapi-cqp-runtime-identity"
	probe := decoder.HardwareProbe{
		Backend:        decoder.BackendVAAPI,
		Available:      true,
		Identity:       facts.Identity,
		Device:         "/dev/dri/renderD128",
		ScaleFilters:   true,
		OutputEncoders: map[string]bool{"h264:8": true},
		OutputQuality:  map[string]bool{"h264:8": true},
		OutputCQPOnly:  map[string]bool{"h264:8": true},
		DecodeCodecs:   map[string]bool{"h264:8": true, "hevc:8": true, "hevc:10": true},
	}
	cfg := DefaultDeliveryConfiguration()
	cfg.OutputFormat = "auto"

	for _, sourceCodec := range []string{"h264", "hevc"} {
		t.Run(sourceCodec+"-to-720p", func(t *testing.T) {
			source := videoSource(
				"mkv",
				sourceCodec,
				mediafacts.StreamDetail{Width: 1920, Height: 1080, BitDepth: 8, FrameRate: 24, DynamicRange: mediafacts.RangeSDR},
				SourceAudio{Codec: "aac", Channels: 2},
			)
			doc := roku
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
				t.Fatal(err)
			}
			if p.OutputVideoCodec != "h264" || p.HardwareBackend != string(decoder.BackendVAAPI) {
				t.Fatalf("expected hardware h264 on vaapi, got codec=%s backend=%s reasons=%v", p.OutputVideoCodec, p.HardwareBackend, p.ReasonCodes)
			}
			if !containsString(p.ReasonCodes, ReasonHardwareBackend) || containsString(p.ReasonCodes, ReasonSoftwareFallback) {
				t.Fatalf("unexpected reason codes: %v", p.ReasonCodes)
			}
			graph, err := p.conversionGraph(nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			videoArgs := strings.Join(graph.Video, " ")
			if graph.Backend != decoder.BackendVAAPI || !strings.Contains(videoArgs, "-c:v h264_vaapi") || !strings.Contains(videoArgs, "-rc_mode CQP") || !strings.Contains(videoArgs, "-b:v 0") {
				t.Fatalf("expected CQP h264_vaapi graph, got backend=%s video=%v", graph.Backend, graph.Video)
			}
			if strings.Contains(videoArgs, "-maxrate") {
				t.Fatalf("CQP-only VA-API graph must omit -maxrate: %v", graph.Video)
			}
		})
	}
}
