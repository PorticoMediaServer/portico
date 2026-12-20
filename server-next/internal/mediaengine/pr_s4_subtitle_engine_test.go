package mediaengine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

func testEngineWithFacts(t *testing.T, relPath string, facts mediafacts.Facts) (*Engine, db.PlaybackItem, db.PlaybackVersion) {
	t.Helper()
	ctx := context.Background()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "s4.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })

	libDir := t.TempDir()
	fullPath := filepath.Join(libDir, relPath)
	if err := os.WriteFile(fullPath, make([]byte, 4096), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(fullPath)
	if err != nil {
		t.Fatal(err)
	}
	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{libDir})
	if err != nil {
		t.Fatal(err)
	}

	var streams []db.Stream
	for _, s := range facts.Streams {
		switch s.Type {
		case "video":
			streams = append(streams, db.Stream{Kind: db.StreamVideo, Codec: s.Codec, Width: facts.Width, Height: facts.Height})
		case "audio":
			streams = append(streams, db.Stream{Kind: db.StreamAudio, Codec: s.Codec, Channels: s.Channels, Language: s.Language, Default: s.Default})
		case "subtitle":
			streams = append(streams, db.Stream{Kind: db.StreamSubtitle, Codec: s.Codec, Language: s.Language, Default: s.Default})
		}
	}
	age := 12
	_, err = d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Files: []db.ImportFile{{
			FileRef:    db.FileRef{Name: relPath},
			Role:       db.FileMedia,
			Size:       info.Size(),
			ModifiedNS: info.ModTime().UnixNano(),
			Container:  facts.Container,
			DurationMS: int64(facts.Duration * 1000),
			Streams:    streams,
		}},
		Items: []db.ImportItem{{
			Kind:      db.KindMovie,
			Keys:      []db.ItemKey{{Kind: db.KeyFile, Key: relPath}},
			Title:     "S4 Test",
			RatingAge: &age,
			Versions:  []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: relPath}}}}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	owner, err := d.CreateOwner(ctx, db.NewOwner{
		Username:     "owner",
		PasswordHash: "hash",
		ProfileName:  "Main",
		Now:          now,
		Session: db.NewSession{
			RefreshHash: "refresh-s4",
			ExpiresAt:   now.Add(24 * time.Hour),
			AtHome:      true,
			Device:      db.DeviceInfo{InstallationID: strings.Repeat("c", 32), Name: "TV", Platform: "android"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, owner.UserID)
	if err != nil || len(profiles) == 0 {
		t.Fatalf("profiles: %+v %v", profiles, err)
	}
	viewer := db.Viewer{UserID: owner.UserID, ProfileID: profiles[0].ID}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}})
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("items: %+v %v", page.Items, err)
	}
	playItem, err := d.PlaybackItem(ctx, viewer, page.Items[0].PublicID)
	if err != nil {
		t.Fatal(err)
	}

	ready := make(chan struct{})
	close(ready)
	eng := &Engine{
		db:     d,
		ctx:    ctx,
		facts:  lruCache[mediafacts.Facts]{cap: 16},
		asking: &toolset{asked: ready, converter: true, fragmented: true},
	}
	place := db.FileOnDisk{Path: fullPath, Size: info.Size(), ModifiedNS: info.ModTime().UnixNano()}
	eng.facts.Put(sourceKey(0, fullPath, place), facts)
	return eng, playItem, playItem.Versions[0]
}

func media3CapsJSON() json.RawMessage {
	return json.RawMessage(`{
		"version": 2,
		"client": {"family": "android", "platform": "android"},
		"display": {"dynamicRanges": ["sdr"]},
		"audioOutput": {"route": "speaker", "maxChannels": 2},
		"engines": {
			"native": {
				"name": "exoplayer",
				"evidence": "probed",
				"video": [{"codec": "h264", "bitDepths": [8], "maxWidth": 1920, "maxHeight": 1080, "maxFrameRate": 60, "dynamicRanges": ["sdr"]}],
				"audio": [{"codec": "aac", "maxChannels": 6}],
				"transports": [
					{"transport": "direct", "containers": ["mkv", "mp4", "ts", "m2ts", "vob"], "video": ["h264"], "audio": ["aac"]},
					{"transport": "hls_ts", "containers": ["mpegts"], "video": ["h264"], "audio": ["aac"]},
					{"transport": "hls_fmp4", "containers": ["fmp4"], "video": ["h264"], "audio": ["aac"]}
				],
				"subtitleRendering": ["text", "ass", "pgs", "vobsub", "dvb"],
				"embeddedAudioSwitching": true
			}
		}
	}`)
}

func webCapsJSON() json.RawMessage {
	return json.RawMessage(`{
		"version": 2,
		"client": {"family": "web", "form": "browser"},
		"display": {"dynamicRanges": ["sdr"]},
		"audioOutput": {"route": "speaker", "maxChannels": 2},
		"engines": {
			"native": {
				"name": "hls.js",
				"evidence": "probed",
				"video": [{"codec": "h264", "bitDepths": [8], "maxWidth": 1920, "maxHeight": 1080, "maxFrameRate": 60, "dynamicRanges": ["sdr"]}],
				"audio": [{"codec": "aac", "maxChannels": 2}],
				"transports": [
					{"transport": "direct", "containers": ["mp4"], "video": ["h264"], "audio": ["aac"]},
					{"transport": "hls_ts", "containers": ["mpegts"], "video": ["h264"], "audio": ["aac"]}
				],
				"subtitleRendering": ["text"]
			}
		}
	}`)
}

func TestMedia3SubtitleContainerAndModeGatingAndWebHonesty(t *testing.T) {
	vDetail := mediafacts.StreamDetail{Profile: "High", Level: 41, BitDepth: 8, Width: 1920, Height: 1080, FrameRate: 24, DynamicRange: mediafacts.RangeSDR, BitRate: 8_000_000}

	t.Run("MKV + PGS direct play keeps picture with Delivery=device", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "matroska", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Language: "en", Default: true},
				{Index: 2, Type: "subtitle", Codec: "hdmv_pgs_subtitle", Language: "en"},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "direct.mkv", facts)
		plan, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: media3CapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{SubtitleTrackID: "2", Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if plan.Mode != "direct" || plan.Subtitle == nil || plan.Subtitle.Delivery != "device" || plan.Subtitle.Kind != "pgs" {
			t.Fatalf("expected direct MKV + PGS -> Delivery=device, got mode=%s route=%s sub=%+v", plan.Mode, plan.Route, plan.Subtitle)
		}
	})

	t.Run("MKV + PGS forced to HLS via unsupported audio requires burn-in", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "matroska", VideoCodec: "h264", AudioCodec: "truehd", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "truehd", Channels: 6, Language: "en", Default: true},
				{Index: 2, Type: "subtitle", Codec: "hdmv_pgs_subtitle", Language: "en"},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "hls-audio.mkv", facts)
		plan, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: media3CapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{SubtitleTrackID: "2", Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if plan.Subtitle == nil || plan.Subtitle.Delivery != "burn" || plan.Strategy != playback.StrategyVideoConverted {
			t.Fatalf("MKV + PGS on HLS audio conversion must burn in: strategy=%s sub=%+v", plan.Strategy, plan.Subtitle)
		}
	})

	t.Run("MKV + PGS forced to HLS via bitrate cap requires burn-in", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "matroska", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Language: "en", Default: true},
				{Index: 2, Type: "subtitle", Codec: "hdmv_pgs_subtitle", Language: "en"},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "hls-cap.mkv", facts)
		plan, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: media3CapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{
				SubtitleTrackID: "2",
				Quality:         playback.Quality{Mode: playback.QualityFixed, ID: "720p-high", MaxHeight: 720, MaxVideoBitrateKbps: 4000},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		if plan.Subtitle == nil || plan.Subtitle.Delivery != "burn" {
			t.Fatalf("MKV + PGS on HLS bitrate cap must burn in: strategy=%s sub=%+v", plan.Strategy, plan.Subtitle)
		}
	})

	t.Run("M2TS + PGS requires burn-in even on direct-capable profile", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "mpegts", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Language: "en", Default: true},
				{Index: 2, Type: "subtitle", Codec: "hdmv_pgs_subtitle", Language: "en"},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "disc.m2ts", facts)
		plan, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: media3CapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{SubtitleTrackID: "2", Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if plan.Subtitle == nil || plan.Subtitle.Delivery != "burn" {
			t.Fatalf("M2TS + PGS must burn in: mode=%s strategy=%s sub=%+v", plan.Mode, plan.Strategy, plan.Subtitle)
		}
	})

	t.Run("VOB + VobSub requires burn-in", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "vob", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Language: "en", Default: true},
				{Index: 2, Type: "subtitle", Codec: "dvd_subtitle", Language: "en"},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "dvd.vob", facts)
		plan, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: media3CapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{SubtitleTrackID: "2", Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if plan.Subtitle == nil || plan.Subtitle.Delivery != "burn" {
			t.Fatalf("VOB + VobSub must burn in: mode=%s strategy=%s sub=%+v", plan.Mode, plan.Strategy, plan.Subtitle)
		}
	})

	t.Run("TS + DVB direct play avoids burn-in, TS + DVB over HLS burns in", func(t *testing.T) {
		factsDirect := mediafacts.Facts{
			Container: "mpegts", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Language: "en", Default: true},
				{Index: 2, Type: "subtitle", Codec: "dvb_subtitle", Language: "en"},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "broadcast.ts", factsDirect)
		plan, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: media3CapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{SubtitleTrackID: "2", Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if plan.Mode != "direct" || plan.Subtitle == nil || plan.Subtitle.Delivery != "device" || plan.Subtitle.Kind != "dvb" {
			t.Fatalf("TS + DVB direct play should avoid burn-in: mode=%s sub=%+v", plan.Mode, plan.Subtitle)
		}

		// Force HLS via quality cap -> must burn in!
		planHLS, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: media3CapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{
				SubtitleTrackID: "2",
				Quality:         playback.Quality{Mode: playback.QualityFixed, ID: "720p-high", MaxHeight: 720, MaxVideoBitrateKbps: 4000},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		if planHLS.Subtitle == nil || planHLS.Subtitle.Delivery != "burn" {
			t.Fatalf("TS + DVB over HLS must burn in: mode=%s sub=%+v", planHLS.Mode, planHLS.Subtitle)
		}
	})

	t.Run("MKV + ASS on HLS delivers device-rendered ASS without burn-in", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "matroska", VideoCodec: "h264", AudioCodec: "truehd", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "truehd", Channels: 6, Language: "en", Default: true},
				{Index: 2, Type: "subtitle", Codec: "ass", Language: "en"},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "styled.mkv", facts)
		plan, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: media3CapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{SubtitleTrackID: "2", Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if plan.Strategy != playback.StrategyAudioConverted || plan.Subtitle == nil || plan.Subtitle.Delivery != "device" || plan.Subtitle.Kind != "ass" {
			t.Fatalf("MKV + ASS on HLS audio conversion should deliver device-rendered ASS without burn-in: strategy=%s sub=%+v", plan.Strategy, plan.Subtitle)
		}
	})

	t.Run("Apple AVPlayer keeps beside-stream PGS and ASS as Delivery=device without burn-in over HLS", func(t *testing.T) {
		appleCaps := `{
			"version": 2,
			"client": {"family": "apple"},
			"display": {"width": 3840, "height": 2160, "dynamicRanges": ["sdr", "hdr10"], "maxFrameRate": 60},
			"engines": {
				"native": {
					"name": "avplayer",
					"evidence": "probed",
					"video": [{"codec": "h264", "profiles": ["high", "main"], "maxLevel": 51, "bitDepths": [8], "maxWidth": 3840, "maxHeight": 2160, "maxFrameRate": 60, "dynamicRanges": ["sdr"]}],
					"audio": [{"codec": "aac", "maxChannels": 6, "maxSampleRate": 48000}],
					"transports": [
						{"transport": "direct", "containers": ["mp4", "mov"], "video": ["h264"], "audio": ["aac"]},
						{"transport": "hls_fmp4", "containers": ["fmp4"], "video": ["h264"], "audio": ["aac"]}
					],
					"subtitleRendering": ["text", "ass", "pgs", "vobsub", "dvb"],
					"embeddedAudioSwitching": true
				}
			}
		}`
		for _, tc := range []struct {
			name     string
			codec    string
			wantKind string
		}{
			{"pgs", "hdmv_pgs_subtitle", "pgs"},
			{"ass", "ass", "ass"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				facts := mediafacts.Facts{
					Container: "matroska", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 120,
					Streams: []mediafacts.Stream{
						{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
						{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Language: "en", Default: true},
						{Index: 2, Type: "subtitle", Codec: tc.codec, Language: "en"},
					},
				}
				eng, item, ver := testEngineWithFacts(t, "apple-"+tc.name+".mkv", facts)
				plan, err := eng.Plan(playback.PlanRequest{
					Item: item, Version: ver, Capabilities: json.RawMessage(appleCaps), Network: playback.NetworkLocal,
					Choice: playback.Choice{SubtitleTrackID: "2", Quality: playback.Quality{Mode: playback.QualityOriginal}},
				})
				if err != nil {
					t.Fatal(err)
				}
				if plan.Strategy != playback.StrategyRepackaged || plan.Subtitle == nil || plan.Subtitle.Delivery != "device" || plan.Subtitle.Kind != tc.wantKind {
					t.Fatalf("Apple AVPlayer %s over HLS must keep remux + device delivery without burn-in: strategy=%s sub=%+v", tc.name, plan.Strategy, plan.Subtitle)
				}
			})
		}
	})

	t.Run("Web direct-play MP4 with embedded SRT emits Delivery=sidecar never device", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "mp4", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Language: "en", Default: true},
				{Index: 2, Type: "subtitle", Codec: "subrip", Language: "en"},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "web.mp4", facts)
		plan, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: webCapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{SubtitleTrackID: "2", Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if plan.Mode != "direct" || plan.Subtitle == nil || plan.Subtitle.Delivery != "sidecar" {
			t.Fatalf("web direct-play MP4 embedded SRT must emit Delivery=sidecar: mode=%s sub=%+v", plan.Mode, plan.Subtitle)
		}
	})

	t.Run("Explicit missing audio track returns Invalid error instead of silently ignoring", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "mp4", VideoCodec: "h264", AudioCodec: "aac", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "aac", Channels: 2, Language: "en", Default: true},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "missing-audio.mp4", facts)
		_, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: webCapsJSON(), Network: playback.NetworkLocal,
			Choice: playback.Choice{AudioTrackID: "99", Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		var inv *playback.Invalid
		if !errors.As(err, &inv) || inv.Field != "audio.trackId" {
			t.Fatalf("expected playback.Invalid for audio.trackId, got %v", err)
		}
	})

	t.Run("Pinned engine on PlanRequest stays on requested engine", func(t *testing.T) {
		facts := mediafacts.Facts{
			Container: "matroska", VideoCodec: "h264", AudioCodec: "truehd", Width: 1920, Height: 1080, Duration: 120,
			Streams: []mediafacts.Stream{
				{Index: 0, Type: "video", Codec: "h264", Detail: vDetail},
				{Index: 1, Type: "audio", Codec: "truehd", Channels: 6, Language: "en", Default: true},
			},
		}
		eng, item, ver := testEngineWithFacts(t, "pin-engine.mkv", facts)
		bothCaps, err := os.ReadFile(filepath.Join("..", "streaming", "profiles", "android_mpv.json"))
		if err != nil {
			t.Fatal(err)
		}
		var wrapped struct {
			Document json.RawMessage `json:"document"`
		}
		if err := json.Unmarshal(bothCaps, &wrapped); err != nil {
			t.Fatal(err)
		}
		pinned, err := eng.Plan(playback.PlanRequest{
			Item: item, Version: ver, Capabilities: wrapped.Document, Network: playback.NetworkLocal,
			Engine: streaming.EngineNative,
			Choice: playback.Choice{Quality: playback.Quality{Mode: playback.QualityOriginal}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if pinned.Player != streaming.EngineNative {
			t.Fatalf("pinned engine = %q, want native", pinned.Player)
		}
	})
}
