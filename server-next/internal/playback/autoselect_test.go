package playback

import (
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func TestAutoSubtitleTrackHonorsModeForcedAndLanguagePreferences(t *testing.T) {
	version := db.PlaybackVersion{
		Tracks: []db.Track{
			{Index: 1, Stream: db.Stream{Kind: db.StreamAudio, Language: "eng", Default: true}},
			{Index: 2, Stream: db.Stream{Kind: db.StreamAudio, Language: "jpn"}},
			{Index: 3, Stream: db.Stream{Kind: db.StreamSubtitle, Language: "eng", Forced: true}},
			{Index: 4, Stream: db.Stream{Kind: db.StreamSubtitle, Language: "eng"}},
			{Index: 5, Stream: db.Stream{Kind: db.StreamSubtitle, Language: "spa"}},
		},
	}

	// Default mode ("foreign") with English audio selects the English forced track.
	if got := autoSubtitleTrack(version, nil, "en-US", "1"); got != "3" {
		t.Fatalf("foreign mode with native audio: got %q, want 3 (forced)", got)
	}
	// Default mode ("foreign") with Japanese audio selects the full English subtitle.
	if got := autoSubtitleTrack(version, nil, "en-US", "2"); got != "4" {
		t.Fatalf("foreign mode with foreign audio: got %q, want 4 (full en)", got)
	}
	// Always mode with Spanish preference selects the Spanish full track.
	alwaysSpa := map[string]string{
		"playback.subtitleMode":               `"always"`,
		"playback.preferredSubtitleLanguages": `["es"]`,
	}
	if got := autoSubtitleTrack(version, alwaysSpa, "en-US", "1"); got != "5" {
		t.Fatalf("always mode with es pref: got %q, want 5", got)
	}
	// Off mode selects nothing, even when a forced track exists.
	off := map[string]string{"playback.subtitleMode": `"off"`}
	if got := autoSubtitleTrack(version, off, "en-US", "1"); got != "" {
		t.Fatalf("off mode: got %q, want empty", got)
	}
}
