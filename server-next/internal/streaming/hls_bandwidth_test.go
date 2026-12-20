package streaming

import (
	"regexp"
	"strconv"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
)

// Wave 4 P2: Master playlist BANDWIDTH and AVERAGE-BANDWIDTH for a converted stream
// must advertise the planned target video+audio bitrate, not the 4K source file's bitrate.
func TestConvertedMasterPlaylistBandwidthUsesTargetNotSourceBitrate(t *testing.T) {
	bwRe := regexp.MustCompile(`BANDWIDTH=(\d+),AVERAGE-BANDWIDTH=(\d+)`)
	parseBW := func(t *testing.T, master string) (peak, avg int) {
		t.Helper()
		m := bwRe.FindStringSubmatch(master)
		if m == nil {
			t.Fatalf("missing BANDWIDTH/AVERAGE-BANDWIDTH in master:\n%s", master)
		}
		peak, _ = strconv.Atoi(m[1])
		avg, _ = strconv.Atoi(m[2])
		return peak, avg
	}

	t.Run("quality-mode-720p-from-62mbps-4k-source", func(t *testing.T) {
		target, err := (decoder.ConversionTarget{
			VideoCodec: "h264", BitDepth: 8, DynamicRange: "sdr",
			Width: 1280, Height: 720, RateControl: "quality",
			AudioCodec: "aac", AudioChannels: 2, AudioSampleRate: 48000, AudioBitrateBPS: 192_000,
			Packaging: "fmp4_hls",
		}).Normalized()
		if err != nil {
			t.Fatal(err)
		}
		plan := &DeliveryPlan{
			Mode:             "hls",
			Strategy:         DeliveryVideoConversion,
			OutputContainer:  "fmp4_hls",
			VideoAction:      "convert",
			OutputVideoCodec: "h264",
			OutputBitDepth:   8,
			OutputRange:      "sdr",
			TargetWidth:      1280,
			TargetHeight:     720,
			AudioAction:      "convert",
			OutputAudioCodec: "aac",
			AudioBitrateBPS:  192_000,
			ConversionTarget: &target,
			Trace: &DecisionTrace{
				BitRate: 62_500_000,
				Video:   &TraceVideo{Codec: "hevc", Width: 3840, Height: 2160, FrameRate: 23.976},
			},
		}
		master := string(hlsMasterManifest(plan))
		peak, avg := parseBW(t, master)
		if peak > 15_000_000 || avg > 10_000_000 {
			t.Fatalf("720p converted stream advertised 4K source bitrate: peak=%d avg=%d\n%s", peak, avg, master)
		}
		if peak < avg {
			t.Fatalf("invalid HLS bandwidth: peak=%d < average=%d", peak, avg)
		}
	})

	t.Run("bitrate-capped-720p-from-62mbps-4k-source", func(t *testing.T) {
		plan := &DeliveryPlan{
			Mode:             "hls",
			Strategy:         DeliveryVideoConversion,
			OutputContainer:  "mpegts_hls",
			VideoAction:      "convert",
			OutputVideoCodec: "h264",
			TargetWidth:      1280,
			TargetHeight:     720,
			VideoBitrateBPS:  4_000_000,
			AudioAction:      "convert",
			OutputAudioCodec: "aac",
			AudioBitrateBPS:  192_000,
			Trace: &DecisionTrace{
				BitRate: 62_500_000,
				Video:   &TraceVideo{Codec: "hevc", Width: 3840, Height: 2160, FrameRate: 23.976},
			},
		}
		master := string(hlsMasterManifest(plan))
		peak, avg := parseBW(t, master)
		if peak != 4_192_000 || avg != 4_192_000 {
			t.Fatalf("capped 720p stream bandwidth: peak=%d avg=%d, want 4192000", peak, avg)
		}
	})

	t.Run("copy-remux-keeps-source-bitrate", func(t *testing.T) {
		plan := &DeliveryPlan{
			Mode:             "hls",
			Strategy:         DeliveryCopyRemux,
			OutputContainer:  "fmp4_hls",
			VideoAction:      "copy",
			OutputVideoCodec: "hevc",
			AudioAction:      "copy",
			OutputAudioCodec: "aac",
			Trace: &DecisionTrace{
				BitRate: 25_000_000,
				Video:   &TraceVideo{Codec: "hevc", Width: 3840, Height: 2160, FrameRate: 23.976},
			},
		}
		master := string(hlsMasterManifest(plan))
		peak, avg := parseBW(t, master)
		if peak < 25_000_000 || avg < 25_000_000 {
			t.Fatalf("copy-remux should advertise source bitrate, got peak=%d avg=%d", peak, avg)
		}
	})
}
