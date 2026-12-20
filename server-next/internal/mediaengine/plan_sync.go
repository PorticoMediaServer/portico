package mediaengine

import (
	"encoding/json"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

// SyncPlan refreshes a session's reported playback.Plan from the live streaming
// producer whenever the producer downgraded a copy plan or changed backend/codec
// (for example, when a source's copy timeline could not be indexed or hardware
// encoding fell back to software).
func (e *Engine) SyncPlan(sessionID string, current playback.Plan) (playback.Plan, bool) {
	status, ok := e.place(sessionID).streams.Status(sessionID)
	if !ok {
		return current, false
	}
	p, ok := current.Detail.(*planned)
	if !ok || p == nil {
		return current, false
	}
	live := status.Plan
	if sameDeliveredPlan(p.plan, live) {
		return current, false
	}
	nextDetail := *p
	nextDetail.plan = live
	updated := current
	updated.Detail = &nextDetail
	applyLiveDeliveryPlan(&updated, live, p.version)
	return updated, true
}

func sameDeliveredPlan(a, b streaming.DeliveryPlan) bool {
	return a.Mode == b.Mode &&
		a.Strategy == b.Strategy &&
		a.OutputContainer == b.OutputContainer &&
		a.VideoAction == b.VideoAction &&
		a.OutputVideoCodec == b.OutputVideoCodec &&
		a.AudioAction == b.AudioAction &&
		a.OutputAudioCodec == b.OutputAudioCodec &&
		a.AudioChannels == b.AudioChannels &&
		a.HardwareBackend == b.HardwareBackend &&
		a.ToneMap == b.ToneMap &&
		a.TargetHeight == b.TargetHeight &&
		a.VideoBitrateBPS == b.VideoBitrateBPS &&
		a.AudioBitrateBPS == b.AudioBitrateBPS
}

func applyLiveDeliveryPlan(out *playback.Plan, plan streaming.DeliveryPlan, version db.PlaybackVersion) {
	videoCodec := plan.OutputVideoCodec
	if videoCodec == "" && plan.VideoAction != "none" {
		videoCodec = plan.SourceVideoCodec
	}
	audioCodec := plan.OutputAudioCodec
	if audioCodec == "" && plan.AudioAction != "none" {
		audioCodec = plan.SourceAudioCodec
	}
	if r, ok := routes[plan.Strategy]; ok {
		out.Route = r
	}
	if st, ok := strategies[plan.Strategy]; ok {
		out.Strategy = st
	}
	out.Mode = "stream"
	if plan.Strategy == streaming.DeliveryOriginal {
		out.Mode = "direct"
	}
	if plan.Engine != "" {
		out.Player = plan.Engine
	}
	out.VideoCodec = videoCodec
	out.AudioCodec = audioCodec
	out.Container = plan.OutputContainer
	out.BitrateKbps = (plan.VideoBitrateBPS + plan.AudioBitrateBPS) / 1000
	out.Audio = &playback.Decision{
		Action:   action(plan.AudioAction),
		Reasons:  plan.ReasonCodes,
		To:       plan.OutputAudioCodec,
		Channels: plan.AudioChannels,
	}
	if out.Mode == "direct" {
		out.Audio.Action = "direct"
		out.Audio.Reasons, out.Audio.To = nil, ""
	}
	if out.Video != nil || videoCodec != "" {
		if out.Mode == "direct" {
			out.Video = &playback.Decision{Action: "direct"}
		} else {
			out.Video = &playback.Decision{Action: action(plan.VideoAction), To: plan.OutputVideoCodec}
		}
		if plan.ToneMap {
			out.HDR = &playback.HDR{ToneMapped: true}
		} else {
			out.HDR = nil
		}
		if plan.VideoAction == "convert" {
			out.ConvertingToHeight = plan.TargetHeight
			out.Hardware = plan.HardwareBackend != "" && plan.HardwareBackend != "software"
		} else {
			out.ConvertingToHeight = 0
			out.Hardware = false
		}
	}
	if info := streaming.PlaybackInfoForPlan(plan, subtitleFacts(version, out.Subtitle)); info != nil {
		if raw, err := json.Marshal(info); err == nil {
			out.PlaybackInfo = raw
		}
	}
}
