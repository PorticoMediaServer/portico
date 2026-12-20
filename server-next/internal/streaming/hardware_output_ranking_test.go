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

// Wave 4 P0-1: When h264_vaapi is available (and HEVC/AV1 only have software encoders),
// 10-bit SDR HEVC (Chrome), 4K HDR10 AV1 (Roku), and 10-bit HEVC 1600p/720p (Android TV)
// conversions must ALL select hardware h264_vaapi instead of software libsvtav1 or libx265.
// When software fallback is genuinely needed, Chrome must pick libx264 over libsvtav1.
func TestWave4HardwareH264VAAPIPreferredOverSoftwareAV1AndHEVC(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("VA-API hardware backend is Linux-only")
	}
	facts := plannerToolchain()
	facts.Identity = "wave4-vaapi-identity"
	facts.Encoders["libsvtav1"] = true
	facts.Encoders["libx265"] = true
	facts.Encoders["libx264"] = true
	facts.Decoders["av1"] = true
	vaapiH264 := decoder.HardwareProbe{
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
	loadProfile := func(name string) CapabilityDocument {
		t.Helper()
		var d CapabilityDocument
		if err := json.Unmarshal(profileDocument(t, name), &d); err != nil {
			t.Fatal(err)
		}
		return d
	}
	aac := SourceAudio{Index: 1, Codec: "aac", Channels: 2, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000, BitRate: 192000}}
	cases := []struct {
		name        string
		profile     string
		stripCodecs []string
		source      *DeliverySource
		target      QualityTarget
		wantToneMap bool
	}{
		{
			name:    "chrome-4k-10bit-sdr-hevc",
			profile: "chromium",
			source: videoSource("mkv", "hevc", mediafacts.StreamDetail{
				Profile: "Main 10", Level: 150, Width: 3840, Height: 2160, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
			}, aac),
			target: QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
		},
		{
			name:        "roku-4k-hdr10-av1",
			profile:     "roku_4k",
			stripCodecs: []string{"av1"},
			source: videoSource("mkv", "av1", mediafacts.StreamDetail{
				Profile: "Main", Width: 3840, Height: 2160, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeHDR10,
			}, aac),
			target:      QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			wantToneMap: true,
		},
		{
			name:    "androidtv-1600p-10bit-hevc-downscale",
			profile: "androidtv",
			source: videoSource("mkv", "hevc", mediafacts.StreamDetail{
				Profile: "Main 10", Level: 150, Width: 3840, Height: 1600, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
			}, aac),
			target: QualityTarget{RungID: "1080p-high", MaxVideoHeight: 1080, MaxVideoBitrateBPS: 8_000_000, AllowHDR: true},
		},
		{
			name:    "androidtv-720p-10bit-hevc",
			profile: "androidtv",
			source: videoSource("mkv", "hevc", mediafacts.StreamDetail{
				Profile: "Main 10", Level: 120, Width: 1280, Height: 720, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
			}, aac),
			target: QualityTarget{RungID: "720p-low", MaxVideoHeight: 720, MaxVideoBitrateBPS: 1_500_000, AllowHDR: true},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := loadProfile(tc.profile)
			if len(tc.stripCodecs) > 0 && doc.Engines.Native != nil {
				filtered := doc.Engines.Native.Video[:0]
				for _, vc := range doc.Engines.Native.Video {
					if !containsString(tc.stripCodecs, vc.Codec) {
						filtered = append(filtered, vc)
					}
				}
				doc.Engines.Native.Video = filtered
			}
			p, err := planDelivery(DeliveryInput{
				Source:             tc.source,
				Device:             &doc,
				Server:             facts,
				Hardware:           vaapiH264,
				FMP4Output:         true,
				Policy:             openPolicy(),
				Target:             tc.target,
				Config:             DefaultDeliveryConfiguration(),
				TranscodingEnabled: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			if p.VideoAction != "convert" || p.OutputVideoCodec != "h264" || p.OutputBitDepth != 8 || p.HardwareBackend != string(decoder.BackendVAAPI) {
				t.Fatalf("expected hardware h264_vaapi 8-bit, got action=%s codec=%s depth=%d backend=%s reasons=%v",
					p.VideoAction, p.OutputVideoCodec, p.OutputBitDepth, p.HardwareBackend, p.ReasonCodes)
			}
			if p.ToneMap != tc.wantToneMap {
				t.Fatalf("ToneMap=%v want %v", p.ToneMap, tc.wantToneMap)
			}
			graph, err := p.conversionGraph(nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			videoArgs := strings.Join(graph.Video, " ")
			if graph.Backend != decoder.BackendVAAPI || !strings.Contains(videoArgs, "-c:v h264_vaapi") {
				t.Fatalf("expected h264_vaapi graph, got backend=%s video=%v", graph.Backend, graph.Video)
			}
		})
	}
	t.Run("software-fallback-chrome-prefers-libx264-over-libsvtav1", func(t *testing.T) {
		doc := loadProfile("chromium")
		source := videoSource("mkv", "hevc", mediafacts.StreamDetail{
			Profile: "Main 10", Level: 150, Width: 1920, Height: 1080, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
		}, aac)
		p, err := planDelivery(DeliveryInput{
			Source:             source,
			Device:             &doc,
			Server:             facts,
			Hardware:           decoder.HardwareProbe{},
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if p.OutputVideoCodec != "h264" || p.HardwareBackend != string(decoder.BackendSoftware) {
			t.Fatalf("expected software h264 (libx264), got codec=%s backend=%s", p.OutputVideoCodec, p.HardwareBackend)
		}
	})
}
