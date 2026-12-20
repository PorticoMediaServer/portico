package mediaengine

import (
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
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
