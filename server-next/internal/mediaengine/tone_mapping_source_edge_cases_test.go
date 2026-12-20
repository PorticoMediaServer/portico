package mediaengine

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/remote"
)

func TestObserveFactsCachePreservesConcurrentHDRAndCadenceFlags(t *testing.T) {
	// Verify that marking FrameHDRChecked or FrameCadenceChecked on a cached key
	// preserves the other check's flag and stream detail rather than overwriting it.
	e := &Engine{
		remote: func(context.Context, int64) (remote.Storage, time.Duration, error) {
			return nil, 0, errors.New("offline")
		},
	}
	place := db.FileOnDisk{Path: "/nonexistent/movie.mkv", Size: 1000, ModifiedNS: 42}
	key := "1\x00/nonexistent/movie.mkv\x001000\x0042"

	// Seed cache with an already-completed cadence inspection.
	base := mediafacts.Facts{
		FrameCadenceChecked: true,
		Streams: []mediafacts.Stream{
			{
				Index: 0,
				Type:  "video",
				Codec: "hevc",
				Detail: mediafacts.StreamDetail{
					StreamBreadth: mediafacts.StreamBreadth{
						InterlaceAnalysis: "progressive",
						FrameRateMode:     "variable",
					},
				},
			},
		},
	}
	e.facts.Put(key, base)

	// A concurrent Play starting with stale facts (FrameCadenceChecked == false) calls
	// observeToneMappingSource; when the probe cannot open the remote file, the
	// cached entry must retain FrameCadenceChecked and the cadence details without
	// falsely setting FrameHDRChecked on failure.
	stale := mediafacts.Facts{
		Streams: []mediafacts.Stream{
			{Index: 0, Type: "video", Codec: "hevc"},
		},
	}
	got := e.observeToneMappingSource(context.Background(), place.Path, place, 1, stale)
	if !got.FrameCadenceChecked || got.FrameHDRChecked {
		t.Fatalf("expected Cadence preserved and failed HDR unchecked, got HDR=%v Cadence=%v", got.FrameHDRChecked, got.FrameCadenceChecked)
	}
	if got.Streams[0].Detail.FrameRateMode != "variable" {
		t.Fatalf("cadence detail was clobbered: %+v", got.Streams[0].Detail)
	}
	cached, ok := e.facts.Peek(key)
	if !ok || !cached.FrameCadenceChecked || cached.FrameHDRChecked || cached.Streams[0].Detail.FrameRateMode != "variable" {
		t.Fatalf("cached entry lost concurrent cadence result or persisted failed HDR: %+v", cached)
	}
}
