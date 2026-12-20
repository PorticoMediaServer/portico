package mediaengine

import (
	"path/filepath"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

// subtitleFacts is the subtitle in force as the playback info names it: its format, language
// and where it came from, and how it is shown. No title or file name is given. Nil when no
// subtitle is shown.
func subtitleFacts(v db.PlaybackVersion, in *playback.SubtitleInForce) *streaming.PlaybackSubtitleFacts {
	if in == nil {
		return nil
	}
	rendering := map[string]string{"burn": "burnedIn", "device": "drawnByDevice", "sidecar": "externalText"}[in.Delivery]
	if rendering == "" {
		return nil
	}
	out := &streaming.PlaybackSubtitleFacts{Rendering: rendering}
	for _, track := range v.Tracks {
		if track.Kind != db.StreamSubtitle || playback.TrackID(track) != in.TrackID {
			continue
		}
		out.Format, out.Language, out.Origin = subtitleFormat(track), track.Language, "embedded"
		switch {
		case track.Downloaded != "":
			out.Origin = "provider"
		case track.Sidecar:
			out.Origin = "sidecar"
		}
		break
	}
	return out
}

// subtitleSourceContainer returns the container name used for native subtitle
// compatibility checks, preserving .m2ts and .vob distinctions that ffprobe
// reports under broader demuxer families (e.g. mpegts / mpeg).
func subtitleSourceContainer(plan streaming.DeliveryPlan, facts mediafacts.Facts, path string) string {
	c := plan.SourceContainer
	if c == "strm" && facts.Container != "" {
		c = facts.Container
	}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".m2ts":
		return "m2ts"
	case ".vob":
		return "vob"
	}
	return c
}

// subtitleInForceForTrack resolves the honest SubtitleInForce delivery mode
// for a chosen non-burned subtitle track.
func subtitleInForceForTrack(profile streaming.ClientProfile, plan streaming.DeliveryPlan, track db.Track, id, kind, container string, served bool) *playback.SubtitleInForce {
	embedded := !track.Sidecar && track.Downloaded == ""
	if plan.Engine == streaming.EngineMPV {
		switch {
		case served && kind != "text" && profile.RendersSubtitle(kind):
			return &playback.SubtitleInForce{TrackID: id, Kind: kind, Delivery: "device"}
		case plan.Strategy == streaming.DeliveryOriginal && embedded && profile.EmbeddedSubtitles && profile.RendersSubtitle(kind):
			return &playback.SubtitleInForce{TrackID: id, Kind: track.Codec, Delivery: "device"}
		case served:
			return &playback.SubtitleInForce{TrackID: id, Kind: "text", Delivery: "sidecar"}
		}
		return nil
	}
	if plan.Strategy == streaming.DeliveryOriginal && embedded && streaming.NativeDirectSubtitleSupported(profile, kind, plan.Mode, container) {
		outKind := kind
		if outKind == "text" && track.Codec != "" {
			outKind = track.Codec
		}
		return &playback.SubtitleInForce{TrackID: id, Kind: outKind, Delivery: "device"}
	}
	if served {
		if kind == streaming.SubtitleASS && profile.RendersSubtitle(streaming.SubtitleASS) {
			return &playback.SubtitleInForce{TrackID: id, Kind: streaming.SubtitleASS, Delivery: "sidecar"}
		}
		if kind == "text" || kind == streaming.SubtitleASS {
			return &playback.SubtitleInForce{TrackID: id, Kind: "text", Delivery: "sidecar"}
		}
	}
	return nil
}
