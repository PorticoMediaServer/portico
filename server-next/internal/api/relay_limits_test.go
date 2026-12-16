package api

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
)

type relayCapEngine struct {
	fakeEngine
	lastPlan playback.PlanRequest
}

func (e *relayCapEngine) Qualities(db.PlaybackVersion, db.ItemKind, string) []playback.QualityOption {
	return []playback.QualityOption{
		{Mode: playback.QualityOriginal},
		{Mode: playback.QualityAutomatic},
		{Mode: playback.QualityFixed, ID: "1080p-high", MaxHeight: 1080, MaxVideoBitrateKbps: 10_000},
		{Mode: playback.QualityFixed, ID: "720p-mid", MaxHeight: 720, MaxVideoBitrateKbps: 3_000},
		{Mode: playback.QualityFixed, ID: "480p", MaxHeight: 480, MaxVideoBitrateKbps: 1_500},
	}
}

func (e *relayCapEngine) Plan(r playback.PlanRequest) (playback.Plan, error) {
	e.mu.Lock()
	e.lastPlan = r
	e.mu.Unlock()
	return e.fakeEngine.Plan(r)
}

func TestRelayPlaybackBitrateCapAndStreamLimit(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	eng := &relayCapEngine{}
	th.s.playback.SetEngine(eng, eng)

	// Sign in a second device for the same owner to test MaxConcurrentStreams across devices.
	dev2 := onMain(t, th.s, signIn(t, th.s, 1))

	relayInfo := RelayInfo{
		MaxStreamBitrateBps:  4_000_000, // 4 Mbps -> 88% headroom = 3520 kbps
		MaxConcurrentStreams: 1,
	}
	wantMaxKbps := EffectiveRelayBitrateKbps(relayInfo.MaxStreamBitrateBps)
	if wantMaxKbps != 3520 {
		t.Fatalf("EffectiveRelayBitrateKbps(4_000_000) = %d, want 3520", wantMaxKbps)
	}

	doRelayed := func(method, path, token string, body any, relayed bool) *httptest.ResponseRecorder {
		var rbody *bytes.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			rbody = bytes.NewReader(raw)
		} else {
			rbody = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, path, rbody)
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Authorization", "Bearer "+token)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if relayed {
			req = req.WithContext(WithRelayInfo(req.Context(), relayInfo))
		}
		rec := httptest.NewRecorder()
		th.s.ServeHTTP(rec, req)
		return rec
	}

	// 1. Relayed requests are always treated as away (fromHome == false), even from loopback.
	reqCheck := httptest.NewRequest(http.MethodGet, "/v1/system", nil)
	reqCheck.RemoteAddr = "127.0.0.1:12345"
	if !th.s.fromHome(reqCheck) {
		t.Fatalf("expected direct loopback request to be at home")
	}
	reqRelayed := reqCheck.WithContext(WithRelayInfo(context.Background(), relayInfo))
	if th.s.fromHome(reqRelayed) {
		t.Fatalf("expected relayed request to never count as at home")
	}

	// 2. Relayed playback start caps quality inside 88% of MaxStreamBitrateBps (<= 3520 kbps)
	// and marks network as remote.
	rec1 := doRelayed(http.MethodPost, "/v1/playback/sessions", th.owner.AccessToken, map[string]any{
		"itemId": th.film,
	}, true)
	if rec1.Code != http.StatusCreated {
		t.Fatalf("relayed start 1: status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	var sess1 PlaybackSession
	if err := json.Unmarshal(rec1.Body.Bytes(), &sess1); err != nil {
		t.Fatal(err)
	}
	eng.mu.Lock()
	planned := eng.lastPlan
	eng.mu.Unlock()
	if planned.Network != playback.NetworkRemote {
		t.Fatalf("relayed playback network = %q, want remote", planned.Network)
	}
	// Quality must have been narrowed from 20 Mbps original to <= 3520 kbps (720p-mid @ 3000 kbps).
	if planned.Choice.Quality.ID != "720p-mid" && (planned.Choice.Quality.MaxVideoBitrateKbps == 0 || planned.Choice.Quality.MaxVideoBitrateKbps > wantMaxKbps) {
		t.Fatalf("expected planner quality capped <= %d kbps, got %+v", wantMaxKbps, planned.Choice.Quality)
	}

	// 3. Second device over relay hits MaxConcurrentStreams=1 -> 429 relay_stream_limit!
	rec2 := doRelayed(http.MethodPost, "/v1/playback/sessions", dev2.AccessToken, map[string]any{
		"itemId": th.film,
	}, true)
	if rec2.Code != http.StatusTooManyRequests {
		t.Fatalf("relayed start 2: status=%d, want 429; body=%s", rec2.Code, rec2.Body.String())
	}
	var errResp struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &errResp); err != nil || errResp.Error.Code != "relay_stream_limit" {
		t.Fatalf("expected error code relay_stream_limit, got %s", rec2.Body.String())
	}

	// 4. Direct (non-relayed) request on device 2 is NOT blocked by relay_stream_limit.
	recDirect := doRelayed(http.MethodPost, "/v1/playback/sessions", dev2.AccessToken, map[string]any{
		"itemId": th.film,
	}, false)
	if recDirect.Code != http.StatusCreated {
		t.Fatalf("direct start on dev2: status=%d body=%s", recDirect.Code, recDirect.Body.String())
	}
	var sessDirect PlaybackSession
	_ = json.Unmarshal(recDirect.Body.Bytes(), &sessDirect)
	doRelayed(http.MethodDelete, "/v1/playback/sessions/"+sessDirect.ID, dev2.AccessToken, map[string]any{}, false)

	// 5. After stopping device 1's relayed session, device 2 can start a relayed session.
	recStop := doRelayed(http.MethodDelete, "/v1/playback/sessions/"+sess1.ID, th.owner.AccessToken, map[string]any{}, true)
	if recStop.Code != http.StatusNoContent {
		t.Fatalf("stop relayed session: status=%d body=%s", recStop.Code, recStop.Body.String())
	}
	rec3 := doRelayed(http.MethodPost, "/v1/playback/sessions", dev2.AccessToken, map[string]any{
		"itemId": th.film,
	}, true)
	if rec3.Code != http.StatusCreated {
		t.Fatalf("relayed start after stop: status=%d body=%s", rec3.Code, rec3.Body.String())
	}

	// 6. underOwnZone approves relay.<zone>:443 under Enhanced security.
	th.s.SetPorticoZone("ptc-234567abcdefghijkmnp.portico.direct", func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		return &tls.Certificate{}, nil
	})
	v, _ := th.s.access.current()
	if !th.s.underOwnZone("relay.ptc-234567abcdefghijkmnp.portico.direct:443", v) {
		t.Fatalf("underOwnZone must accept relay.<zone>:443")
	}
	if th.s.underOwnZone("relay.ptc-other000000000000000.portico.direct:443", v) {
		t.Fatalf("underOwnZone must reject another server's relay zone")
	}
}
