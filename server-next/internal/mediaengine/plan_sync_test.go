package mediaengine

import (
	"encoding/json"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

func TestApplyLiveDeliveryPlanSyncsDowngradedCopyToConverted(t *testing.T) {
	initialPlan := streaming.DeliveryPlan{
		Mode:             "hls",
		Strategy:         streaming.DeliveryCopyRemux,
		OutputContainer:  "mpegts_hls",
		VideoAction:      "copy",
		SourceVideoCodec: "h264",
		OutputVideoCodec: "h264",
		AudioAction:      "copy",
		SourceAudioCodec: "aac",
		OutputAudioCodec: "aac",
		Engine:           streaming.EngineNative,
		Trace: &streaming.DecisionTrace{
			Container: "mov",
			Video:     &streaming.TraceVideo{Codec: "h264", Width: 1920, Height: 1080, BitDepth: 8, OutputRange: "sdr"},
			Audio:     &streaming.TraceAudio{Codec: "aac", Channels: 2},
		},
	}
	downgraded := streaming.DeliveryPlan{
		Mode:             "hls",
		Strategy:         streaming.DeliveryVideoConversion,
		OutputContainer:  "fmp4_hls",
		VideoAction:      "convert",
		SourceVideoCodec: "h264",
		OutputVideoCodec: "h264",
		AudioAction:      "copy",
		SourceAudioCodec: "aac",
		OutputAudioCodec: "aac",
		HardwareBackend:  "vaapi",
		TargetHeight:     1080,
		VideoBitrateBPS:  8_000_000,
		AudioBitrateBPS:  192_000,
		Engine:           streaming.EngineNative,
		ReasonCodes:      []string{streaming.ReasonCopyTimelineUnavailable, streaming.ReasonHardwareBackend},
		Trace: &streaming.DecisionTrace{
			Container: "mov",
			Video:     &streaming.TraceVideo{Codec: "h264", Width: 1920, Height: 1080, BitDepth: 8, OutputRange: "sdr"},
			Audio:     &streaming.TraceAudio{Codec: "aac", Channels: 2},
		},
	}
	if sameDeliveredPlan(initialPlan, downgraded) {
		t.Fatal("expected initial and downgraded plans to differ")
	}
	out := playback.Plan{
		Mode:       "stream",
		Route:      playback.RouteRepackaged,
		Strategy:   playback.StrategyRepackaged,
		Container:  "mpegts_hls",
		VideoCodec: "h264",
		AudioCodec: "aac",
		Video:      &playback.Decision{Action: "copy", To: "h264"},
		Audio:      &playback.Decision{Action: "copy", To: "aac"},
	}
	applyLiveDeliveryPlan(&out, downgraded, db.PlaybackVersion{})
	if out.Route != playback.RouteConverted || out.Strategy != playback.StrategyVideoConverted {
		t.Fatalf("route/strategy not synced: route=%s strategy=%s", out.Route, out.Strategy)
	}
	if out.Container != "fmp4_hls" || out.Video.Action != "transcode" || out.VideoCodec != "h264" || !out.Hardware {
		t.Fatalf("live plan fields not synced: container=%s video=%+v codec=%s hw=%v", out.Container, out.Video, out.VideoCodec, out.Hardware)
	}
	if len(out.PlaybackInfo) == 0 {
		t.Fatal("expected refreshed PlaybackInfo JSON")
	}
	var info map[string]any
	if err := json.Unmarshal(out.PlaybackInfo, &info); err != nil {
		t.Fatalf("unmarshal PlaybackInfo: %v", err)
	}
	if info["route"] != "converted" {
		t.Fatalf("PlaybackInfo route=%v want converted", info["route"])
	}
}
