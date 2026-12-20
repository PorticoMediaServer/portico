package api

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/live"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
)

func TestPlaybackErrorTaxonomyHTTPMapping(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
		wantRetry  bool
	}{
		{"storage_full", playback.NewProblem(playback.CodeConversionStorageFull, nil), http.StatusServiceUnavailable, "conversion_storage_full", true},
		{"source_unreadable", playback.NewProblem(playback.CodeSourceUnreadable, nil), http.StatusServiceUnavailable, "source_unavailable", true},
		{"source_unavailable", playback.NewProblem(playback.CodeSourceUnavailable, nil), http.StatusServiceUnavailable, "source_unavailable", true},
		{"converter_not_started", playback.NewProblem(playback.CodeConverterNotStarted, nil), http.StatusInternalServerError, "conversion_unavailable", false},
		{"encoder_unavailable", playback.NewProblem(playback.CodeEncoderUnavailable, nil), http.StatusInternalServerError, "conversion_unavailable", false},
		{"filter_unavailable", playback.NewProblem(playback.CodeFilterUnavailable, nil), http.StatusInternalServerError, "conversion_unavailable", false},
		{"dv_reshaping", playback.NewProblem(playback.CodeDolbyVisionReshapingUnavailable, nil), http.StatusUnprocessableEntity, "dolby_vision_reshaping_unavailable", false},
		{"source_codec_not_decodable", playback.NewProblem(playback.CodeSourceCodecNotDecodable, nil), http.StatusUnprocessableEntity, "unsupported_media", false},
		{"account_unavailable", playback.NewProblem(playback.CodeAccountUnavailable, nil), http.StatusForbidden, "account_unavailable", false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mapped := playbackError(tc.err)
			apiErr, ok := mapped.(*Error)
			if !ok {
				t.Fatalf("playbackError returned %T (%v), want *api.Error", mapped, mapped)
			}
			if apiErr.Status != tc.wantStatus || apiErr.Code != tc.wantCode || apiErr.Retry != tc.wantRetry {
				t.Fatalf("got status=%d code=%q retry=%v, want status=%d code=%q retry=%v",
					apiErr.Status, apiErr.Code, apiErr.Retry, tc.wantStatus, tc.wantCode, tc.wantRetry)
			}
		})
	}
}

func TestSessionEndExposesStructuredFailureCode(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	token := th.owner.AccessToken
	session := th.play(token, th.film)

	th.engine.mu.Lock()
	failed := th.engine.running[session.ID].Failed
	th.engine.mu.Unlock()

	var now PlaybackSession
	call(t, th.s, "GET", "/v1/playback/sessions/"+session.ID, token, nil, &now)
	prob := playback.NewProblem(playback.CodeConversionStorageFull, nil)
	failed(playback.Stream{
		Grant:          strings.Split(now.Presentation.URL, "/")[3],
		Problem:        prob.Message,
		ProblemCode:    playback.CodeConversionStorageFull,
		ProblemMessage: prob.Message,
		ProblemOwner:   playback.OwnerStorage,
	})

	call(t, th.s, "GET", "/v1/playback/sessions/"+session.ID, token, nil, &now)
	if now.State != "ended" || now.End == nil || now.End.Reason != "failed" || now.End.Code != "conversion_storage_full" || now.End.Message == "" {
		t.Fatalf("expected structured SessionEnd code conversion_storage_full, got %+v", now.End)
	}
}

type steppingLiveHLS struct {
	mu      sync.Mutex
	started []live.Conversion
	stopped []string
	fn      func(live.Conversion) (*live.Play, error)
}

func (f *steppingLiveHLS) StartLive(_ context.Context, r live.Conversion) (*live.Play, error) {
	f.mu.Lock()
	f.started = append(f.started, r)
	fn := f.fn
	f.mu.Unlock()
	return fn(r)
}

func (f *steppingLiveHLS) ServeLive(w http.ResponseWriter, _ *http.Request, sessionID, file string) {
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Write([]byte("#EXTM3U\n# " + sessionID + " " + file + "\n"))
}

func (f *steppingLiveHLS) StopLive(sessionID string) {
	f.mu.Lock()
	f.stopped = append(f.stopped, sessionID)
	f.mu.Unlock()
}

func (f *steppingLiveHLS) LiveFailed(string) bool { return false }

func TestLiveDirectEngineIsNativeAndFailureFallbackEscalatesWithGeneration(t *testing.T) {
	t.Parallel()
	s, owner, members := seededWith(t, 50, 1)
	fake := fakeProvider(t, s.now())
	t.Cleanup(s.tuners.Close)

	hls := &steppingLiveHLS{
		fn: func(r live.Conversion) (*live.Play, error) {
			switch {
			case len(r.ExcludedRoutes) == 0:
				return nil, nil // direct MPEG-TS
			case slices.Contains(r.ExcludedRoutes, playback.StrategyVideoConverted) || slices.Contains(r.ExcludedRoutes, playback.RouteConverted):
				return nil, playback.ErrUnsupported
			case slices.Contains(r.ExcludedRoutes, playback.StrategyRepackaged):
				return &live.Play{Route: playback.RouteConverted, Strategy: playback.StrategyVideoConverted, Engine: "native", Container: "mpegts_hls"}, nil
			default:
				return &live.Play{Route: playback.RouteRepackaged, Strategy: playback.StrategyRepackaged, Engine: "native", Container: "mpegts_hls"}, nil
			}
		},
	}
	s.LiveHLSWith(hls)
	addSource(t, s, owner, LiveSourceSave{Kind: "playlist", Name: new("Antenna"), TunerCount: new(1), Config: &live.LiveSourceConfig{PlaylistURL: fake.URL + "/tuned.m3u"}})
	channels := get[Page[LiveChannel]](t, s, members[0], "/v1/live/channels").Items

	// Initial tune: direct MPEG-TS must emit Engine: "native" (never "copy") and Generation: 1.
	var gen1 PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", members[0], PlaybackStart{Channel: channels[0].ID}, &gen1); w.Code != http.StatusCreated {
		t.Fatalf("start live: %d %s", w.Code, w.Body)
	}
	if gen1.Presentation.Engine != "native" || gen1.Presentation.Route != "original" || gen1.Presentation.Generation != 1 {
		t.Fatalf("direct live presentation = %+v, want engine=native route=original gen=1", gen1.Presentation)
	}

	path := "/v1/playback/sessions/" + gen1.ID

	// Failure on gen 1 escalates direct MPEG-TS -> HLS copy-remux (gen 2).
	var gen2 PlaybackSession
	if w := call(t, s, "PATCH", path, members[0], PlaybackChange{
		Failure: &playback.Failure{Code: "decode_error", Generation: 1},
	}, &gen2); w.Code != http.StatusOK {
		t.Fatalf("gen1 live failure: %d %s", w.Code, w.Body)
	}
	if gen2.Presentation.Generation != 2 || gen2.Presentation.Route != playback.RouteRepackaged ||
		gen2.Presentation.Engine != "native" || !strings.HasSuffix(gen2.Presentation.URL, "/index.m3u8") {
		t.Fatalf("after gen1 live failure: %+v", gen2.Presentation)
	}

	// Duplicate stale failure for gen 1 is ignored without calling StartLive again.
	hls.mu.Lock()
	callsBeforeStale := len(hls.started)
	hls.mu.Unlock()
	var stale PlaybackSession
	if w := call(t, s, "PATCH", path, members[0], PlaybackChange{
		Failure: &playback.Failure{Code: "decode_error", Generation: 1},
	}, &stale); w.Code != http.StatusOK {
		t.Fatalf("stale gen1 failure: %d %s", w.Code, w.Body)
	}
	hls.mu.Lock()
	callsAfterStale := len(hls.started)
	hls.mu.Unlock()
	if callsAfterStale != callsBeforeStale || stale.Presentation.Generation != 2 || stale.Presentation.Route != playback.RouteRepackaged {
		t.Fatalf("stale gen1 failure should be ignored: calls %d->%d pres=%+v", callsBeforeStale, callsAfterStale, stale.Presentation)
	}

	// Failure on gen 2 escalates HLS copy-remux -> HLS H.264/AAC conversion (gen 3).
	var gen3 PlaybackSession
	if w := call(t, s, "PATCH", path, members[0], PlaybackChange{
		Failure: &playback.Failure{Code: "decode_error", Generation: 2},
	}, &gen3); w.Code != http.StatusOK {
		t.Fatalf("gen2 live failure: %d %s", w.Code, w.Body)
	}
	if gen3.Presentation.Generation != 3 || gen3.Presentation.Route != playback.RouteConverted || gen3.Presentation.URL == gen2.Presentation.URL {
		t.Fatalf("after gen2 live failure: %+v", gen3.Presentation)
	}

	// Failure on gen 3 when no route remains returns 422 unsupported_media and stops viewing.
	var refused struct {
		Error Error `json:"error"`
	}
	if w := call(t, s, "PATCH", path, members[0], PlaybackChange{
		Failure: &playback.Failure{Code: "decode_error", Generation: 3},
	}, &refused); w.Code != http.StatusUnprocessableEntity || refused.Error.Code != "unsupported_media" {
		t.Fatalf("terminal live failure: %d %+v", w.Code, refused.Error)
	}
}
