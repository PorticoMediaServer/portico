package streaming

import (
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
