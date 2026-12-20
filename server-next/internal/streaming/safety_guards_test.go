package streaming

import (
	"encoding/json"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func TestVideoSafetyGuardsRefFramesAnamorphicVFRAndBaseline(t *testing.T) {
	baseline := BaselineCapabilityDocument().Profile(EngineNative)
	direct := baseline.Transports[0]
	hls := baseline.Transports[3]

	// Baseline rejects 8K H.264.
	eightK := &SourceVideo{
		Codec: "h264",
		StreamDetail: mediafacts.StreamDetail{
			StreamBreadth: mediafacts.StreamBreadth{ChromaSubsampling: "4:2:0"},
			Profile:       "High",
			Level:         60,
			BitDepth:      8,
			Width:         7680,
			Height:        4320,
			FrameRate:     24,
			DynamicRange:  "sdr",
		},
	}
	if rej := videoRejections(eightK, baseline, direct, false, false); !hasRejection(rej, RejectResolution, RejectVideoLevel) {
		t.Fatalf("expected baseline to reject 8K H.264, got %+v", rej)
	}

	// Baseline rejects yuv444p (4:4:4 chroma / High 4:4:4 Predictive).
	yuv444 := &SourceVideo{
		Codec: "h264",
		StreamDetail: mediafacts.StreamDetail{
			StreamBreadth: mediafacts.StreamBreadth{ChromaSubsampling: "4:4:4"},
			Profile:       "High 4:4:4 Predictive",
			Level:         41,
			BitDepth:      8,
			Width:         1920,
			Height:        1080,
			FrameRate:     24,
			DynamicRange:  "sdr",
		},
	}
	if rej := videoRejections(yuv444, baseline, direct, false, false); !hasRejection(rej, RejectChroma, RejectVideoProfile) {
		t.Fatalf("expected baseline to reject yuv444p, got %+v", rej)
	}

	// Baseline rejects VFR.
	vfr := &SourceVideo{
		Codec: "h264",
		StreamDetail: mediafacts.StreamDetail{
			StreamBreadth: mediafacts.StreamBreadth{ChromaSubsampling: "4:2:0", FrameRateMode: "variable"},
			Profile:       "High",
			Level:         41,
			BitDepth:      8,
			Width:         1920,
			Height:        1080,
			FrameRate:     24,
			DynamicRange:  "sdr",
		},
	}
	if rej := videoRejections(vfr, baseline, direct, false, false); !hasRejection(rej, RejectFrameRateMode) {
		t.Fatalf("expected baseline to reject VFR, got %+v", rej)
	}
	if rej := videoRejections(vfr, baseline, hls, false, true); !hasRejection(rej, RejectFrameRateMode) {
		t.Fatalf("expected explicit frameRateModes=[constant] to still reject VFR copy-remux, got %+v", rej)
	}

	// Wave 4 P1-1: Clients that omit frameRateModes (Roku, iOS, Vega) tolerate VFR during
	// copy-remux rather than forcing a video transcode on VFR HEVC MKV sources.
	vfrHEVC := videoSource("mkv", "hevc", mediafacts.StreamDetail{
		StreamBreadth: mediafacts.StreamBreadth{ChromaSubsampling: "4:2:0", FrameRateMode: "variable"},
		Profile:       "Main 10",
		Level:         120,
		BitDepth:      10,
		Width:         1920,
		Height:        816,
		FrameRate:     23.976,
		DynamicRange:  mediafacts.RangeSDR,
	}, SourceAudio{Index: 1, Codec: "aac", Channels: 2, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000, BitRate: 192000}})
	for _, profileName := range []string{"roku_4k", "ios", "vega"} {
		var doc CapabilityDocument
		if err := json.Unmarshal(profileDocument(t, profileName), &doc); err != nil {
			t.Fatal(err)
		}
		p, err := planDelivery(DeliveryInput{
			Source:             vfrHEVC,
			Device:             &doc,
			Server:             plannerToolchain(),
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
			FMP4Output:         true,
		})
		if err != nil {
			t.Fatalf("%s: planDelivery failed: %v", profileName, err)
		}
		if p.VideoAction == "convert" {
			t.Fatalf("%s: VFR HEVC MKV with omitted frameRateModes should not force video convert; got strategy=%s action=%s trace=%+v",
				profileName, p.Strategy, p.VideoAction, p.Trace.Routes)
		}
		// Explicitly restricting frameRateModes to ["constant"] must still force transcode.
		restricted := doc
		for i := range restricted.Engines.Native.Video {
			restricted.Engines.Native.Video[i].FrameRateModes = []string{"constant"}
		}
		pr, err := planDelivery(DeliveryInput{
			Source:             vfrHEVC,
			Device:             &restricted,
			Server:             plannerToolchain(),
			Policy:             openPolicy(),
			Target:             QualityTarget{RungID: "original", Kind: QualityAutomatic, AllowHDR: true},
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
			FMP4Output:         true,
		})
		if err != nil {
			t.Fatalf("%s restricted: planDelivery failed: %v", profileName, err)
		}
		if pr.VideoAction != "convert" {
			t.Fatalf("%s restricted: explicit frameRateModes=[constant] must force convert, got strategy=%s action=%s",
				profileName, pr.Strategy, pr.VideoAction)
		}
	}

	// H.264 Level 4.1 DPB limit at 1080p is 4 ref frames: refs=16 must be rejected.
	level41Client := ClientProfile{
		Video: []ClientVideoCodec{{
			Codec: "h264", MaxLevel: 41, BitDepths: []int{8},
			MaxWidth: 1920, MaxHeight: 1080, MaxFrameRate: 60, DynamicRanges: []string{"sdr"},
		}},
	}
	highRefs := &SourceVideo{
		Codec: "h264",
		StreamDetail: mediafacts.StreamDetail{
			Profile: "High", Level: 41, RefFrames: 16, BitDepth: 8,
			Width: 1920, Height: 1080, FrameRate: 24, DynamicRange: "sdr",
		},
	}
	if rej := videoRejections(highRefs, level41Client, direct, false, false); !hasRejection(rej, RejectVideoRefFrames) {
		t.Fatalf("expected H.264 Level 4.1 1080p refs=16 to be rejected, got %+v", rej)
	}
	okRefs := *highRefs
	okRefs.RefFrames = 4
	if rej := videoRejections(&okRefs, level41Client, direct, false, false); len(rej) != 0 {
		t.Fatalf("expected H.264 Level 4.1 1080p refs=4 to pass, got %+v", rej)
	}

	// Anamorphic SAR display width exceeding MaxWidth is rejected, and HLS copy rejects anamorphic SAR.
	wideAnamorphic := &SourceVideo{
		Codec: "h264",
		StreamDetail: mediafacts.StreamDetail{
			Profile: "High", Level: 41, BitDepth: 8, Width: 1920, Height: 1080,
			SampleAspectRatio: "2:1", Anamorphic: true, FrameRate: 24, DynamicRange: "sdr",
		},
	}
	if rej := videoRejections(wideAnamorphic, level41Client, direct, false, false); !hasRejection(rej, RejectResolution) {
		t.Fatalf("expected 1920x1080 SAR 2:1 (3840 displayed) to exceed MaxWidth=1920, got %+v", rej)
	}
	dvdAnamorphic := &SourceVideo{
		Codec: "h264",
		StreamDetail: mediafacts.StreamDetail{
			Profile: "High", Level: 31, BitDepth: 8, Width: 720, Height: 480,
			SampleAspectRatio: "32:27", Anamorphic: true, FrameRate: 24, DynamicRange: "sdr",
		},
	}
	if rej := videoRejections(dvdAnamorphic, baseline, hls, false, true); !hasRejection(rej, RejectAnamorphic) {
		t.Fatalf("expected HLS copy to reject anamorphic SAR, got %+v", rej)
	}
}
