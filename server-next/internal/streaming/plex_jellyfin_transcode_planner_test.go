package streaming

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func plannerProfileDoc(t *testing.T, name string) CapabilityDocument {
	t.Helper()
	var d CapabilityDocument
	if err := json.Unmarshal(profileDocument(t, name), &d); err != nil {
		t.Fatal(err)
	}
	return d
}

func stripNativeVideoCodecs(doc *CapabilityDocument, codecs ...string) {
	if doc.Engines.Native == nil {
		return
	}
	filtered := make([]ClientVideoCodec, 0, len(doc.Engines.Native.Video))
	for _, vc := range doc.Engines.Native.Video {
		if !containsString(codecs, vc.Codec) {
			filtered = append(filtered, vc)
		}
	}
	doc.Engines.Native.Video = filtered
}

func hardwareTestFacts() *decoder.ToolchainFacts {
	return &decoder.ToolchainFacts{
		Identity: "unit-hw-ranking",
		Encoders: map[string]bool{
			"h264_vaapi":        true,
			"hevc_vaapi":        true,
			"h264_videotoolbox": true,
			"hevc_videotoolbox": true,
			"h264_nvenc":        true,
			"hevc_nvenc":        true,
			"h264_qsv":          true,
			"hevc_qsv":          true,
			"h264_amf":          true,
			"hevc_amf":          true,
			"libx264":           true,
			"libx265":           true,
			"libsvtav1":         true,
			"aac":               true,
			"ac3":               true,
			"eac3":              true,
			"flac":              true,
			"libopus":           true,
		},
		Decoders: map[string]bool{
			"h264": true,
			"hevc": true,
			"av1":  true,
			"vp9":  true,
			"vc1":  true,
			"aac":  true,
		},
		Filters: map[string]bool{"zscale": true, "tonemap": true, "scale_vaapi": true},
	}
}

func testHardwareProbe(t *testing.T, facts *decoder.ToolchainFacts, encodes ...string) decoder.HardwareProbe {
	t.Helper()
	makeProbe := func(backend decoder.HardwareBackend) decoder.HardwareProbe {
		p := decoder.HardwareProbe{
			Backend:        backend,
			Available:      true,
			Identity:       facts.Identity,
			Device:         "unit-device",
			Encoder:        "h264_" + string(backend),
			OutputEncoders: map[string]bool{},
			OutputQuality:  map[string]bool{},
		}
		if backend == decoder.BackendVAAPI {
			p.Device = "/dev/dri/renderD128"
			p.ScaleFilters = true
		}
		for _, e := range encodes {
			p.OutputEncoders[e], p.OutputQuality[e] = true, true
		}
		return p
	}
	// Prefer VA-API on Linux to exercise the exact Intel/AMD VA-API path; fall back to
	// any compiled platform backend on macOS/Windows so tests run everywhere.
	order := append([]decoder.HardwareBackend{decoder.BackendVAAPI}, decoder.HardwareBackends...)
	for _, b := range order {
		probe := makeProbe(b)
		for _, out := range decoder.AvailableConversionOutputsForHardware(facts, probe).Video {
			if out.Hardware {
				return probe
			}
		}
	}
	t.Skip("no compiled hardware backend on this platform")
	return decoder.HardwareProbe{}
}

func TestHardwareVideoEncoderOutranksSoftwareOutputs(t *testing.T) {
	facts := hardwareTestFacts()
	hwH264 := testHardwareProbe(t, facts, "h264:8")
	hwH264AndHEVC10 := testHardwareProbe(t, facts, "h264:8", "hevc:8", "hevc:10")
	aac := SourceAudio{Index: 1, Codec: "aac", Channels: 2, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000, BitRate: 192000}}

	cases := []struct {
		name            string
		profile         string
		stripCodecs     []string
		source          *DeliverySource
		target          QualityTarget
		wantToneMap     bool
		wantOutputRange string
	}{
		{
			name:    "chrome-4k-10bit-sdr-hevc",
			profile: "chromium",
			source: videoSource("mkv", "hevc", mediafacts.StreamDetail{
				Profile: "Main 10", Level: 150, Width: 3840, Height: 2160, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
			}, aac),
			target:          QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			wantOutputRange: mediafacts.RangeSDR,
		},
		{
			name:        "roku-4k-hdr10-av1-on-hdr-display-tonemaps-cleanly",
			profile:     "roku_4k",
			stripCodecs: []string{"av1"},
			source: videoSource("mkv", "av1", mediafacts.StreamDetail{
				Profile: "Main", Width: 3840, Height: 2160, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeHDR10,
			}, aac),
			target:          QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			wantToneMap:     true,
			wantOutputRange: mediafacts.RangeSDR,
		},
		{
			name:    "androidtv-1600p-10bit-hevc-downscale",
			profile: "androidtv",
			source: videoSource("mkv", "hevc", mediafacts.StreamDetail{
				Profile: "Main 10", Level: 150, Width: 3840, Height: 1600, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
			}, aac),
			target:          QualityTarget{RungID: "1080p-high", MaxVideoHeight: 1080, MaxVideoBitrateBPS: 8_000_000, AllowHDR: true},
			wantOutputRange: mediafacts.RangeSDR,
		},
		{
			name:    "androidtv-720p-10bit-hevc",
			profile: "androidtv",
			source: videoSource("mkv", "hevc", mediafacts.StreamDetail{
				Profile: "Main 10", Level: 120, Width: 1280, Height: 720, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
			}, aac),
			target:          QualityTarget{RungID: "720p-low", MaxVideoHeight: 720, MaxVideoBitrateBPS: 1_500_000, AllowHDR: true},
			wantOutputRange: mediafacts.RangeSDR,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := plannerProfileDoc(t, tc.profile)
			if len(tc.stripCodecs) > 0 {
				stripNativeVideoCodecs(&doc, tc.stripCodecs...)
			}
			p, err := planDelivery(DeliveryInput{
				Source:             tc.source,
				Device:             &doc,
				Server:             facts,
				Hardware:           hwH264,
				FMP4Output:         true,
				Policy:             openPolicy(),
				Target:             tc.target,
				Config:             DefaultDeliveryConfiguration(),
				TranscodingEnabled: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			if p.VideoAction != "convert" || p.OutputVideoCodec != "h264" || p.OutputBitDepth != 8 || p.HardwareBackend != string(hwH264.Backend) {
				t.Fatalf("expected hardware %s 8-bit, got action=%s codec=%s depth=%d backend=%s reasons=%v",
					hwH264.Encoder, p.VideoAction, p.OutputVideoCodec, p.OutputBitDepth, p.HardwareBackend, p.ReasonCodes)
			}
			if p.ToneMap != tc.wantToneMap || p.OutputRange != tc.wantOutputRange {
				t.Fatalf("ToneMap=%v OutputRange=%q, want ToneMap=%v OutputRange=%q",
					p.ToneMap, p.OutputRange, tc.wantToneMap, tc.wantOutputRange)
			}
			if p.Trace == nil || p.Trace.Video == nil || p.Trace.Video.OutputRange != tc.wantOutputRange {
				t.Fatalf("Trace.Video.OutputRange=%v want %q", p.Trace, tc.wantOutputRange)
			}
			graph, err := p.conversionGraph(nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			videoArgs := strings.Join(graph.Video, " ")
			if graph.Backend != hwH264.Backend || !strings.Contains(videoArgs, "-c:v "+hwH264.Encoder) {
				t.Fatalf("expected %s graph, got backend=%s video=%v", hwH264.Encoder, graph.Backend, graph.Video)
			}
		})
	}

	t.Run("hardware-10bit-hevc-hdr-beats-hardware-8bit-h264-on-hdr-display", func(t *testing.T) {
		doc := plannerProfileDoc(t, "roku_4k")
		stripNativeVideoCodecs(&doc, "av1")
		source := videoSource("mkv", "av1", mediafacts.StreamDetail{
			Profile: "Main", Width: 3840, Height: 2160, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeHDR10,
		}, aac)
		p, err := planDelivery(DeliveryInput{
			Source:             source,
			Device:             &doc,
			Server:             facts,
			Hardware:           hwH264AndHEVC10,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if p.VideoAction != "convert" || p.OutputVideoCodec != "hevc" || p.OutputBitDepth != 10 ||
			p.OutputRange != mediafacts.RangeHDR10 || p.ToneMap || p.HardwareBackend != string(hwH264AndHEVC10.Backend) {
			t.Fatalf("expected 10-bit HDR10 hardware hevc without tone-mapping, got codec=%s depth=%d range=%s toneMap=%v backend=%s",
				p.OutputVideoCodec, p.OutputBitDepth, p.OutputRange, p.ToneMap, p.HardwareBackend)
		}
	})

	t.Run("software-fallback-prefers-libx264-over-libsvtav1", func(t *testing.T) {
		doc := plannerProfileDoc(t, "chromium")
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

	t.Run("software-av1-used-only-when-av1-is-the-only-accepted-codec", func(t *testing.T) {
		doc := plannerProfileDoc(t, "chromium")
		stripNativeVideoCodecs(&doc, "h264", "hevc", "vp9")
		if doc.Engines.Native != nil {
			for i := range doc.Engines.Native.Transports {
				if doc.Engines.Native.Transports[i].Transport == TransportHLSFMP4 {
					doc.Engines.Native.Transports[i].Video = []string{"av1"}
				}
			}
		}
		source := videoSource("mkv", "hevc", mediafacts.StreamDetail{
			Profile: "Main 10", Level: 150, Width: 1920, Height: 1080, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
		}, aac)
		p, err := planDelivery(DeliveryInput{
			Source:             source,
			Device:             &doc,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if p.VideoAction != "convert" || p.OutputVideoCodec != "av1" || p.HardwareBackend != string(decoder.BackendSoftware) {
			t.Fatalf("expected software av1 last resort, got action=%s codec=%s backend=%s", p.VideoAction, p.OutputVideoCodec, p.HardwareBackend)
		}
	})
}

func TestDisplayCappedTranscodingAndUncappedDirectOrRemux(t *testing.T) {
	facts := hardwareTestFacts()
	hwH264 := testHardwareProbe(t, facts, "h264:8")
	aac := SourceAudio{Index: 1, Codec: "aac", Channels: 2, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000, BitRate: 192000}}

	t.Run("roku-4k-on-1080p-sdr-display-caps-4k-av1-hdr10-transcode-to-1080p-sdr-hw-h264", func(t *testing.T) {
		doc := plannerProfileDoc(t, "roku_4k")
		stripNativeVideoCodecs(&doc, "av1")
		doc.Display = ClientDisplay{Width: 1920, Height: 1080, DynamicRanges: []string{mediafacts.RangeSDR}, MaxFrameRate: 60}
		source := videoSource("mkv", "av1", mediafacts.StreamDetail{
			Profile: "Main", Width: 3840, Height: 2160, FrameRate: 23.976, BitDepth: 10, DynamicRange: mediafacts.RangeHDR10,
		}, aac)
		p, err := planDelivery(DeliveryInput{
			Source:             source,
			Device:             &doc,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		w, h := convertedDimensions(p)
		if p.VideoAction != "convert" || p.OutputVideoCodec != "h264" || p.OutputBitDepth != 8 ||
			p.OutputRange != mediafacts.RangeSDR || !p.ToneMap || p.HardwareBackend != string(hwH264.Backend) {
			t.Fatalf("unexpected transcode target: action=%s codec=%s depth=%d range=%s toneMap=%v backend=%s",
				p.VideoAction, p.OutputVideoCodec, p.OutputBitDepth, p.OutputRange, p.ToneMap, p.HardwareBackend)
		}
		if w != 1920 || h != 1080 || p.TargetWidth != 1920 || p.TargetHeight != 1080 {
			t.Fatalf("expected 1920x1080 display-capped transcode, got converted=%dx%d target=%dx%d", w, h, p.TargetWidth, p.TargetHeight)
		}
		if p.ConversionTarget == nil || p.ConversionTarget.VideoLevel > 41 {
			t.Fatalf("expected <=4.1 H.264 level for 1080p24 output, got %+v", p.ConversionTarget)
		}
	})

	t.Run("quality-target-tighter-than-display-wins-and-display-tighter-than-quality-caps-bitrate", func(t *testing.T) {
		doc := plannerProfileDoc(t, "roku_4k")
		stripNativeVideoCodecs(&doc, "av1")
		doc.Display = ClientDisplay{Width: 1920, Height: 1080, DynamicRanges: []string{mediafacts.RangeSDR}, MaxFrameRate: 60}
		source := videoSource("mkv", "av1", mediafacts.StreamDetail{
			Profile: "Main", Width: 3840, Height: 2160, FrameRate: 24, BitDepth: 10, DynamicRange: mediafacts.RangeSDR,
		}, aac)

		p720, err := planDelivery(DeliveryInput{
			Source:             source,
			Device:             &doc,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "720p-high", MaxVideoHeight: 720, MaxVideoWidth: 1280, MaxVideoBitrateBPS: 3_000_000, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if w, h := convertedDimensions(p720); w != 1280 || h != 720 || p720.TargetHeight != 720 {
			t.Fatalf("expected tighter 720p quality target to win over 1080p display, got %dx%d targetHeight=%d", w, h, p720.TargetHeight)
		}

		p4kRung, err := planDelivery(DeliveryInput{
			Source:             source,
			Device:             &doc,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "2160p", MaxVideoHeight: 2160, MaxVideoWidth: 3840, MaxVideoBitrateBPS: 20_000_000, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if w, h := convertedDimensions(p4kRung); w != 1920 || h != 1080 || p4kRung.TargetHeight != 1080 {
			t.Fatalf("expected 1080p display to cap 2160p rung, got %dx%d targetHeight=%d", w, h, p4kRung.TargetHeight)
		}
		if want := decoder.CodecVideoBitrate("h264", 1080); p4kRung.VideoBitrateBPS != want {
			t.Fatalf("expected 1080p bitrate %d after display cap, got %d", want, p4kRung.VideoBitrateBPS)
		}
	})

	t.Run("direct-play-and-copy-remux-are-never-forced-to-transcode-by-display", func(t *testing.T) {
		hevc4k := mediafacts.StreamDetail{
			Profile: "Main 10", Level: 153, Width: 3840, Height: 2160, FrameRate: 23.976, BitDepth: 10,
			DynamicRange: mediafacts.RangeSDR, CodecTag: "hvc1",
		}
		source := videoSource("mkv", "hevc", hevc4k, aac)

		roku := plannerProfileDoc(t, "roku_4k")
		roku.Display = ClientDisplay{Width: 1920, Height: 1080, DynamicRanges: []string{mediafacts.RangeSDR}, MaxFrameRate: 60}
		pDirect, err := planDelivery(DeliveryInput{
			Source:             source,
			Device:             &roku,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if pDirect.Strategy != DeliveryOriginal || pDirect.VideoAction != "original" {
			t.Fatalf("4K HEVC MKV on 4K Roku + 1080p TV must still Direct Play, got strategy=%s action=%s", pDirect.Strategy, pDirect.VideoAction)
		}

		appleTV := plannerProfileDoc(t, "appletv_dv")
		appleTV.Display = ClientDisplay{Width: 1920, Height: 1080, DynamicRanges: []string{mediafacts.RangeSDR}, MaxFrameRate: 60}
		pRemux, err := planDelivery(DeliveryInput{
			Source:             source,
			Device:             &appleTV,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if pRemux.Strategy != DeliveryCopyRemux || pRemux.VideoAction != "copy" {
			t.Fatalf("4K HEVC MKV on 4K Apple TV + 1080p TV must still Copy Remux, got strategy=%s action=%s", pRemux.Strategy, pRemux.VideoAction)
		}
	})

	t.Run("portrait-mobile-phone-caps-orientation-independently", func(t *testing.T) {
		phone := plannerProfileDoc(t, "ios")
		phone.Display = ClientDisplay{Width: 1179, Height: 2556, DynamicRanges: []string{mediafacts.RangeSDR}, MaxFrameRate: 60}

		landscape4K := videoSource("mkv", "vp9", mediafacts.StreamDetail{
			Profile: "Profile 0", Width: 3840, Height: 2160, FrameRate: 24, BitDepth: 8, DynamicRange: mediafacts.RangeSDR,
		}, aac)
		pLandscape, err := planDelivery(DeliveryInput{
			Source:             landscape4K,
			Device:             &phone,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		lw, lh := convertedDimensions(pLandscape)
		if lw < 2000 || lh != 1178 || pLandscape.TargetWidth != 2556 || pLandscape.TargetHeight != 1178 {
			t.Fatalf("portrait 1179x2556 phone transcoding 4K landscape must cap to 2556x1179 (~2094x1178), not 1179x662; got converted=%dx%d target=%dx%d",
				lw, lh, pLandscape.TargetWidth, pLandscape.TargetHeight)
		}

		// Reporting the same panel in landscape order (2556x1179) must yield identical output.
		phoneLandscape := phone
		phoneLandscape.Display.Width, phoneLandscape.Display.Height = 2556, 1179
		pLandscape2, err := planDelivery(DeliveryInput{
			Source:             landscape4K,
			Device:             &phoneLandscape,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		lw2, lh2 := convertedDimensions(pLandscape2)
		if lw2 != lw || lh2 != lh {
			t.Fatalf("landscape display order gave %dx%d vs portrait order %dx%d", lw2, lh2, lw, lh)
		}

		// Portrait 4K video (rotated 90 degrees from 3840x2160) on 1179x2556 phone caps to 1179x2556.
		portrait4K := videoSource("mkv", "vp9", mediafacts.StreamDetail{
			Profile: "Profile 0", Width: 3840, Height: 2160, Rotation: 90, FrameRate: 24, BitDepth: 8, DynamicRange: mediafacts.RangeSDR,
		}, aac)
		pPortrait, err := planDelivery(DeliveryInput{
			Source:             portrait4K,
			Device:             &phone,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		pw, ph := convertedDimensions(pPortrait)
		if pw != 1178 || ph != 2096 || pPortrait.TargetWidth != 1179 {
			t.Fatalf("portrait 1179x2556 phone transcoding portrait 4K video expected 1178x2096 (targetW=1179), got converted=%dx%d target=%dx%d",
				pw, ph, pPortrait.TargetWidth, pPortrait.TargetHeight)
		}
	})

	t.Run("display-capped-area-breaks-ties-inside-chooseVideoOutput", func(t *testing.T) {
		client := ClientProfile{
			Version: ClientProfileVersion,
			Engine:  EngineNative,
			Display: ClientDisplay{Width: 1920, Height: 1080, DynamicRanges: []string{mediafacts.RangeSDR}},
			Video: []ClientVideoCodec{
				{Codec: "h264", BitDepths: []int{8}, MaxWidth: 3840, MaxHeight: 2160, DynamicRanges: []string{mediafacts.RangeSDR}},
				{Codec: "hevc", BitDepths: []int{8}, MaxWidth: 1920, MaxHeight: 1080, DynamicRanges: []string{mediafacts.RangeSDR}},
			},
			Audio: []ClientAudioCodec{
				{Codec: "aac", MaxChannels: 2},
			},
			Transports: []ClientTransport{
				{Transport: TransportHLSFMP4, Containers: []string{"fmp4"}, Video: []string{"h264", "hevc"}, Audio: []string{"aac"}},
			},
		}
		outputs := ConversionOutputs{
			Video: []ConversionVideoOutput{
				{Codec: "h264", BitDepth: 8, Ranges: []string{mediafacts.RangeSDR}, Transports: []string{TransportHLSFMP4}},
				{Codec: "hevc", BitDepth: 8, Ranges: []string{mediafacts.RangeSDR}, Transports: []string{TransportHLSFMP4}},
			},
			Audio: []ConversionAudioOutput{
				{Codec: "aac", Bitrates: map[int]int{2: 192000}, Transports: []string{TransportHLSFMP4}},
			},
		}
		src := &SourceVideo{Codec: "vc1", StreamDetail: mediafacts.StreamDetail{Width: 3840, Height: 2160, FrameRate: 24, BitDepth: 8, DynamicRange: mediafacts.RangeSDR}}
		chosen, ok := chooseVideoOutput(src, client, client.Transports, true, false, true, outputs, &aac, QualityTarget{RungID: "original"})
		if !ok || chosen.Codec != "hevc" {
			t.Fatalf("with 1080p display capping both codecs to 1920x1080, expected HEVC via codecOrder, got %+v (ok=%v)", chosen, ok)
		}
		// Without a display cap, H.264's 4K decoder ceiling has larger area than 1080p HEVC.
		client.Display = ClientDisplay{DynamicRanges: []string{mediafacts.RangeSDR}}
		chosenUncapped, ok := chooseVideoOutput(src, client, client.Transports, true, false, true, outputs, &aac, QualityTarget{RungID: "original"})
		if !ok || chosenUncapped.Codec != "h264" {
			t.Fatalf("without display cap, expected 4K H.264 to beat 1080p HEVC by area, got %+v (ok=%v)", chosenUncapped, ok)
		}
	})

	t.Run("tone-mapping-off-keeps-hdr-in-software-instead-of-unmapped-hw-sdr", func(t *testing.T) {
		roku4K := plannerProfileDoc(t, "roku_4k")
		stripNativeVideoCodecs(&roku4K, "av1")
		roku4K.Display = ClientDisplay{Width: 3840, Height: 2160, DynamicRanges: []string{mediafacts.RangeSDR, mediafacts.RangeHDR10}, MaxFrameRate: 60}
		hdrAV1 := videoSource("mkv", "av1", mediafacts.StreamDetail{
			Profile: "Main", Width: 3840, Height: 2160, FrameRate: 24, BitDepth: 10, DynamicRange: mediafacts.RangeHDR10,
		}, aac)
		cfg := DefaultDeliveryConfiguration()
		cfg.ToneMapping = false
		p, err := planDelivery(DeliveryInput{
			Source:             hdrAV1,
			Device:             &roku4K,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             cfg,
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if p.VideoAction != "convert" || p.OutputVideoCodec != "hevc" || p.OutputRange != mediafacts.RangeHDR10 || p.ToneMapOff {
			t.Fatalf("with ToneMapping=false on HDR display, expected software HEVC HDR10 (not unmapped HW SDR), got codec=%s depth=%d range=%s toneMapOff=%v",
				p.OutputVideoCodec, p.OutputBitDepth, p.OutputRange, p.ToneMapOff)
		}
	})

	t.Run("missing-tone-mapping-filter-falls-back-to-software-hdr-on-hdr-display", func(t *testing.T) {
		roku4K := plannerProfileDoc(t, "roku_4k")
		stripNativeVideoCodecs(&roku4K, "av1")
		roku4K.Display = ClientDisplay{Width: 3840, Height: 2160, DynamicRanges: []string{mediafacts.RangeSDR, mediafacts.RangeHDR10}, MaxFrameRate: 60}
		hdrAV1 := videoSource("mkv", "av1", mediafacts.StreamDetail{
			Profile: "Main", Width: 3840, Height: 2160, FrameRate: 24, BitDepth: 10, DynamicRange: mediafacts.RangeHDR10,
		}, aac)
		noToneMapFacts := *facts
		noToneMapFacts.Filters = map[string]bool{}
		p, err := planDelivery(DeliveryInput{
			Source:             hdrAV1,
			Device:             &roku4K,
			Server:             &noToneMapFacts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if p.VideoAction != "convert" || p.OutputVideoCodec != "hevc" || p.OutputRange != mediafacts.RangeHDR10 || p.ToneMap {
			t.Fatalf("without tone-mapping filter on HDR display, expected software HEVC HDR10 fallback, got codec=%s range=%s toneMap=%v",
				p.OutputVideoCodec, p.OutputRange, p.ToneMap)
		}
	})

	t.Run("display-capped-original-transcode-uses-1080p-bitrate-not-4k-ceiling", func(t *testing.T) {
		roku1080 := plannerProfileDoc(t, "roku_4k")
		stripNativeVideoCodecs(&roku1080, "av1")
		roku1080.Display = ClientDisplay{Width: 1920, Height: 1080, DynamicRanges: []string{mediafacts.RangeSDR}, MaxFrameRate: 60}
		src4K := videoSource("mkv", "av1", mediafacts.StreamDetail{
			Profile: "Main", Width: 3840, Height: 2160, FrameRate: 24, BitDepth: 10, DynamicRange: mediafacts.RangeHDR10,
		}, aac)
		p, err := planDelivery(DeliveryInput{
			Source:             src4K,
			Device:             &roku1080,
			Server:             facts,
			Hardware:           hwH264,
			FMP4Output:         true,
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true, MaxVideoBitrateBPS: 40_000_000},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		want1080 := decoder.CodecVideoBitrate("h264", 1080)
		if p.TargetHeight != 1080 || p.VideoBitrateBPS != want1080 {
			t.Fatalf("display-capped 4K->1080p transcode at Original should use 1080p bitrate (%d), got targetH=%d bitrate=%d",
				want1080, p.TargetHeight, p.VideoBitrateBPS)
		}
	})
}
