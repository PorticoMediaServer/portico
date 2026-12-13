package mediafacts

import (
	"reflect"
	"testing"
)

func TestPlaybackFactsRoundTripAndFreshness(t *testing.T) {
	in := Facts{
		FrameHDRChecked:     true,
		FrameCadenceChecked: true,
		OriginUS:            123456,
		TimingKnown:         true,
		AttachedPicture:     true,
		Container:           "matroska",
		VideoCodec:          "hevc",
		AudioCodec:          "eac3",
		Width:               3840,
		Height:              2160,
		Duration:            7200.5,
		BitRate:             25_000_000,
		Tags:                map[string]string{"replaygain_track_gain": "-6.2 dB"},
		Streams: []Stream{
			{
				Index:          0,
				Type:           "video",
				Codec:          "hevc",
				Default:        true,
				CodecSetupHash: "deadbeef",
				CodecSetupSize: 42,
				TimeBase:       "1/1000",
				ColorTransfer:  "smpte2084",
				ColorPrimaries: "bt2020",
				Detail: StreamDetail{
					StreamBreadth: StreamBreadth{
						ChromaSubsampling:          "4:2:0",
						FrameRateNumerator:         24000,
						FrameRateDenominator:       1001,
						FrameRateMode:              "constant",
						InterlaceAnalysis:          InterlaceFieldOrderProgressive,
						DolbyVisionRPU:             true,
						DolbyVisionBaseLayer:       true,
						DolbyVisionMetadataKnown:   true,
						DolbyVisionEnhancementType: "mel",
					},
					AverageFrameRate:         "24000/1001",
					DeclaredFrameRate:        "24000/1001",
					HDR10Plus:                true,
					Profile:                  "Main 10",
					Level:                    153,
					PixelFormat:              "yuv420p10le",
					BitDepth:                 10,
					Width:                    3840,
					Height:                   2160,
					FrameRate:                23.976,
					Rotation:                 90,
					SampleAspectRatio:        "1:1",
					RefFrames:                4,
					CodecTag:                 "hvc1",
					BitRate:                  22_000_000,
					DynamicRange:             RangeDolbyVision,
					DolbyVisionProfile:       7,
					DolbyVisionLevel:         6,
					DolbyVisionCompatibility: 1,
					EnhancementLayer:         true,
					MasterDisplay:            "G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50)",
					MaxCLL:                   "1000,400",
				},
			},
			{
				Index:           2,
				Type:            "audio",
				Codec:           "eac3",
				Language:        "eng",
				Title:           "Atmos",
				Channels:        6,
				ChannelLayout:   "5.1(side)",
				Default:         true,
				HearingImpaired: true,
				Commentary:      true,
				TimeBase:        "1/48000",
				Detail: StreamDetail{
					StreamBreadth: StreamBreadth{
						AudioDescription: true,
						AudioVariant:     "eac3_joc",
					},
					Profile:       "Dolby Digital Plus + Dolby Atmos",
					BitRate:       768_000,
					SampleRate:    48000,
					BitsPerSample: 24,
					ObjectAudio:   "atmos",
				},
			},
		},
	}

	raw, ok := EncodePlaybackFacts(in, 10<<30, 999999)
	if !ok || raw == "" {
		t.Fatal("EncodePlaybackFacts failed")
	}

	got, ok := DecodePlaybackFacts(raw, 10<<30, 999999)
	if !ok {
		t.Fatal("DecodePlaybackFacts failed for matching size/mtime")
	}
	if !reflect.DeepEqual(got, in) {
		t.Fatalf("round-trip mismatch:\n got=%+v\nwant=%+v", got, in)
	}

	// Mismatched size or modified time must be rejected.
	if _, ok := DecodePlaybackFacts(raw, (10<<30)+1, 999999); ok {
		t.Fatal("DecodePlaybackFacts accepted mismatched size")
	}
	if _, ok := DecodePlaybackFacts(raw, 10<<30, 999998); ok {
		t.Fatal("DecodePlaybackFacts accepted mismatched mtime")
	}
	if _, ok := DecodePlaybackFacts("{not json", 10<<30, 999999); ok {
		t.Fatal("DecodePlaybackFacts accepted invalid json")
	}
}
