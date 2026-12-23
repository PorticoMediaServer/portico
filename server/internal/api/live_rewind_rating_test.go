package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
)

// fakeLiveHLS records StartLive conversions and ServeLive requests (including clamped ?at=)
// so tests can inspect Roku ChannelWindow clamping, HLS rewind clamping, and headers.
type fakeLiveHLS struct {
	mu       sync.Mutex
	started  []live.Conversion
	servedAt []string
	stopped  map[string]bool
}

func (f *fakeLiveHLS) StartLive(_ context.Context, r live.Conversion) (*live.Play, error) {
	f.mu.Lock()
	f.started = append(f.started, r)
	f.mu.Unlock()
	return &live.Play{Route: "repackaged", Engine: "hls", Container: "mpegts_hls"}, nil
}

func (f *fakeLiveHLS) ServeLive(w http.ResponseWriter, r *http.Request, sessionID, file string) {
	f.mu.Lock()
	f.servedAt = append(f.servedAt, r.URL.Query().Get("at"))
	f.mu.Unlock()
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("#EXTM3U\n#EXTINF:2,\nseg0.ts\n"))
}

func (f *fakeLiveHLS) StopLive(sessionID string) {
	f.mu.Lock()
	if f.stopped == nil {
		f.stopped = map[string]bool{}
	}
	f.stopped[sessionID] = true
	f.mu.Unlock()
}

func (f *fakeLiveHLS) LiveFailed(string) bool { return false }

func (f *fakeLiveHLS) lastConversion() live.Conversion {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.started[len(f.started)-1]
}

func (f *fakeLiveHLS) lastAt() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.servedAt) == 0 {
		return ""
	}
	return f.servedAt[len(f.servedAt)-1]
}

// TestLiveRewindRatingClampAndRokuChannelWindow verifies the rewind rating floor:
//   - A shared rewind buffer containing an earlier TV-MA programme followed by TV-G clamps
//     LiveWindow.OldestAt and all ?at= rewind requests (TS & HLS) to the contiguous
//     rating-allowed floor, delivering zero TV-MA packets for any ?at= in the buffer.
//   - Roku capabilities (client.family == "roku") have ChannelWindow disabled when the
//     channel buffer holds disallowed pre-floor content, while unrestricted viewers keep it.
//   - Lowering maxRatingAge via PUT /v1/profiles/{id}/restrictions immediately stops active
//     live viewings without waiting for the 10-second background tick.
//   - Crossing into a disallowed programme stops an open MPEG-TS stream immediately.
func TestLiveRewindRatingClampAndRokuChannelWindow(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 20, 0)
	if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
		t.Fatalf("disable live buffer: %d", code)
	}

	base := time.Now().UTC().Truncate(time.Minute)
	clock := newRigClock(base.Add(-2 * time.Minute))
	s.setClock(clock.Now)
	// Re-mint owner access token valid for the simulated clock window.
	ownerClaims, err := s.tokens.CheckAccess(owner, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	owner, _ = s.tokens.Access(ownerClaims, clock.Now(), clock.Now().Add(time.Hour))

	// Tagged MPEG-TS stream: writes 0xAA payload during TV-MA (base-5m..base), 0xBB during TV-G (base..base+5m).
	var payloadTag atomic.Uint32
	payloadTag.Store(0xAA)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/playlist.m3u":
			fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id=\"mix.example\" tvg-chno=\"1\",Mixed Channel\nhttp://%s/stream.ts\n", r.Host)
		case "/guide.xml":
			fmt.Fprint(w, `<?xml version="1.0" encoding="UTF-8"?><tv><channel id="mix.example"><display-name>Mixed Channel</display-name></channel></tv>`)
		case "/stream.ts":
			for r.Context().Err() == nil {
				pkt := bytes.Repeat([]byte{byte(payloadTag.Load())}, 188)
				pkt[0] = 0x47
				if _, err := w.Write(pkt); err != nil {
					return
				}
				w.(http.Flusher).Flush()
				time.Sleep(2 * time.Millisecond)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer provider.Close()
	// Close tuners BEFORE provider.Close() so provider's active stream connections terminate cleanly.
	defer s.tuners.Close()
	s.sources.AllowLoopbackForTest()

	src := addSource(t, s, owner, LiveSourceSave{
		Kind:   "playlist",
		Name:   new("Mixed"),
		Config: &live.LiveSourceConfig{PlaylistURL: provider.URL + "/playlist.m3u", GuideURL: provider.URL + "/guide.xml"},
	})
	srcRow, err := s.db.LiveSource(context.Background(), src.ID)
	if err != nil {
		t.Fatal(err)
	}
	ageMA, ageG := 17, 0
	if err := s.db.ReplaceSourceGuide(context.Background(), srcRow.ID, func(add func(db.GuideProgramme) error) error {
		for _, p := range []db.GuideProgramme{
			{GuideKey: "mix.example", StartsAt: base.Add(-5 * time.Minute), EndsAt: base, ProgrammeKey: "ma-1", Title: "Adult Movie", Rating: "TV-MA", RatingAge: &ageMA},
			{GuideKey: "mix.example", StartsAt: base, EndsAt: base.Add(5 * time.Minute), ProgrammeKey: "g-1", Title: "Cartoons", Rating: "TV-G", RatingAge: &ageG},
			{GuideKey: "mix.example", StartsAt: base.Add(5 * time.Minute), EndsAt: base.Add(10 * time.Minute), ProgrammeKey: "ma-2", Title: "Late Adult", Rating: "TV-MA", RatingAge: &ageMA},
		} {
			if err := add(p); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items
	if len(channels) != 1 {
		t.Fatalf("expected 1 channel, got %d", len(channels))
	}
	chID := channels[0].ID

	// Owner tunes during TV-MA (base-2m) so the shared rewind buffer accumulates TV-MA (0xAA) segments.
	var ownerSess PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", owner, PlaybackStart{Channel: chID}, &ownerSess); w.Code != 201 {
		t.Fatalf("owner tune answered %d: %s", w.Code, w.Body)
	}
	// Let at least one TV-MA segment populate at base-2m.
	if w := readLivePackets(t, s, ownerSess.Presentation.URL); w.Code != 200 || w.Body.Len() < 188*4 {
		t.Fatalf("owner TV-MA read failed: %d (%d bytes)", w.Code, w.Body.Len())
	}

	// Move clock to base+5s (TV-G now airing) and switch stream payload to 0xBB.
	clock.Set(base.Add(5 * time.Second))
	payloadTag.Store(0xBB)
	// Wait until the tuner rolls a new segment at >= base+5s carrying 0xBB bytes.
	deadline := time.Now().Add(3 * time.Second)
	for {
		w := readLivePackets(t, s, ownerSess.Presentation.URL)
		if w.Code == 200 && bytes.Contains(w.Body.Bytes(), bytes.Repeat([]byte{0xBB}, 10)) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("tuner did not roll a TV-G segment with 0xBB payload")
		}
		time.Sleep(15 * time.Millisecond)
	}
	// Advance clock slightly into TV-G (base+1m) so both TV-MA and TV-G segments coexist in the buffer.
	clock.Set(base.Add(time.Minute))

	// Create a Kids profile (maxRatingAge: 7) and sign into it on a second device.
	var kid Profile
	if w := call(t, s, "POST", "/v1/profiles", owner, ProfileCreate{Name: "Kid"}, &kid); w.Code != 200 && w.Code != 201 {
		t.Fatalf("create kid profile: %d %s", w.Code, w.Body)
	}
	if w := call(t, s, "PUT", "/v1/profiles/"+kid.ID+"/restrictions", owner, map[string]any{"maxRatingAge": 7, "allowLiveTv": true}, nil); w.Code != 200 {
		t.Fatalf("restrict kid profile: %d %s", w.Code, w.Body)
	}
	kidSignIn := signIn(t, s, 91)
	var kidSession Session
	if w := call(t, s, "POST", "/v1/profiles/"+kid.ID+"/select", kidSignIn.Session.AccessToken, ProfileSelect{}, &kidSession); w.Code != 200 {
		t.Fatalf("select kid profile: %d %s", w.Code, w.Body)
	}

	// 1. Kid tunes to the channel at base+1m: LiveWindow.OldestAt must be clamped to >= base (floor).
	var kidLive PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", kidSession.AccessToken, PlaybackStart{Channel: chID}, &kidLive); w.Code != 201 {
		t.Fatalf("kid tune answered %d: %s", w.Code, w.Body)
	}
	floor := base
	if kidLive.Live == nil || kidLive.Live.OldestAt.Before(floor) {
		t.Fatalf("kid LiveWindow.OldestAt = %v, want >= %v", kidLive.Live, floor)
	}

	// 2. Property test across ?at= timestamps spanning the entire buffer [base-5m..base+1m]:
	// Kid must NEVER receive a single TV-MA (0xAA) packet for ANY ?at=, and must receive TV-G (0xBB).
	for offsetSec := -300; offsetSec <= 60; offsetSec += 30 {
		at := base.Add(time.Duration(offsetSec) * time.Second)
		w := readLivePackets(t, s, kidLive.Presentation.URL+"?at="+at.Format(time.RFC3339Nano))
		if w.Code != 200 {
			t.Fatalf("kid TS ?at=%s answered %d: %s", at.Format(time.RFC3339), w.Code, w.Body)
		}
		raw := w.Body.Bytes()
		if len(raw) < 188 {
			t.Fatalf("kid TS ?at=%s returned only %d bytes", at.Format(time.RFC3339), len(raw))
		}
		for i := 0; i+188 <= len(raw); i += 188 {
			if raw[i+1] == 0xAA {
				t.Fatalf("TV-MA packet leaked to kid for ?at=%s", at.Format(time.RFC3339))
			}
		}
	}

	// 3. Roku ChannelWindow clamping and HLS ?at= clamping + no-store header.
	fakeHLS := &fakeLiveHLS{}
	s.LiveHLSWith(fakeHLS)
	defer s.LiveHLSWith(nil)

	rokuCaps := json.RawMessage(`{"client":{"family":"roku","platform":"roku","os":"roku"}}`)
	if w := call(t, s, "PUT", "/v1/devices/current/capabilities", kidSession.AccessToken, CapabilityDocument{raw: rokuCaps}, nil); w.Code != 204 && w.Code != 200 {
		t.Fatalf("put kid roku caps: %d %s", w.Code, w.Body)
	}
	var kidRoku PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", kidSession.AccessToken, PlaybackStart{Channel: chID}, &kidRoku); w.Code != 201 {
		t.Fatalf("kid roku tune: %d %s", w.Code, w.Body)
	}
	conv := fakeHLS.lastConversion()
	if isRokuCapabilities(conv.Capabilities) {
		t.Fatalf("Roku ChannelWindow was not clamped for restricted kid with TV-MA buffer: %s", conv.Capabilities)
	}

	// Requesting HLS index.m3u8 with ?at=base-2m (during TV-MA) clamps ?at= to >= base and sets no-store.
	w := call(t, s, "GET", kidRoku.Presentation.URL+"?at="+base.Add(-2*time.Minute).Format(time.RFC3339Nano), "", nil, nil)
	if w.Code != 200 {
		t.Fatalf("kid HLS ?at= answered %d: %s", w.Code, w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Errorf("restricted live HLS Cache-Control = %q, want no-store", cc)
	}
	gotAt, err := time.Parse(time.RFC3339Nano, fakeHLS.lastAt())
	if err != nil || gotAt.Before(floor) {
		t.Fatalf("HLS ServeLive received unclamped at=%q (want >= %v)", fakeHLS.lastAt(), floor)
	}

	// Unrestricted owner on Roku keeps unmodified client.family == "roku" (ChannelWindow intact).
	if w := call(t, s, "PUT", "/v1/devices/current/capabilities", owner, CapabilityDocument{raw: rokuCaps}, nil); w.Code != 204 && w.Code != 200 {
		t.Fatalf("put owner roku caps: %d %s", w.Code, w.Body)
	}
	var ownerRoku PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", owner, PlaybackStart{Channel: chID}, &ownerRoku); w.Code != 201 {
		t.Fatalf("owner roku tune: %d %s", w.Code, w.Body)
	}
	if !isRokuCapabilities(fakeHLS.lastConversion().Capabilities) {
		t.Fatalf("unrestricted owner Roku capabilities unexpectedly clamped: %s", fakeHLS.lastConversion().Capabilities)
	}

	// 4. Lowering profile restrictions (disabling Live TV or tightening maxRatingAge) immediately stops
	// active live viewings on PUT /v1/profiles/{id}/restrictions without waiting for the 10s tick.
	if w := call(t, s, "PUT", "/v1/profiles/"+kid.ID+"/restrictions", owner, map[string]any{"allowLiveTv": false}, nil); w.Code != 200 {
		t.Fatalf("disable kid live tv: %d %s", w.Code, w.Body)
	}
	if code := status(t, s, "GET", kidRoku.Presentation.URL, "", nil); code != 404 {
		t.Fatalf("kid HLS grant stayed open after restriction downgrade: HTTP %d, want 404", code)
	}

	// 5. Re-enable Live TV, start raw TS stream, and verify crossing base+5m (TV-MA) stops open TS stream immediately.
	s.LiveHLSWith(nil)
	if w := call(t, s, "PUT", "/v1/profiles/"+kid.ID+"/restrictions", owner, map[string]any{"maxRatingAge": 7, "allowLiveTv": true}, nil); w.Code != 200 {
		t.Fatalf("re-enable kid live tv: %d %s", w.Code, w.Body)
	}
	var boundaryLive PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", kidSession.AccessToken, PlaybackStart{Channel: chID}, &boundaryLive); w.Code != 201 {
		t.Fatalf("kid boundary tune: %d %s", w.Code, w.Body)
	}
	probe := &livePermissionProbe{ResponseRecorder: httptest.NewRecorder(), began: make(chan struct{})}
	streamDone := make(chan struct{})
	go func() {
		s.ServeHTTP(probe, newRequest("GET", boundaryLive.Presentation.URL, "", nil))
		close(streamDone)
	}()
	select {
	case <-probe.began:
	case <-time.After(3 * time.Second):
		t.Fatal("live TS stream sent no initial bytes")
	}
	// Jump clock past base+5m (Late Adult, TV-MA) WITHOUT calling Recheck: liveBoundaryWriter stops it immediately.
	clock.Set(base.Add(5*time.Minute + time.Second))
	select {
	case <-streamDone:
	case <-time.After(3 * time.Second):
		t.Fatal("open live TS stream did not stop immediately on programme rating transition")
	}
	if code := status(t, s, "GET", boundaryLive.Presentation.URL, "", nil); code != 404 {
		t.Fatalf("post-transition live TS grant answered %d, want 404", code)
	}
}

// TestGetProgrammeAiringsEnforcesRatingLimit verifies that GET /v1/live/programmes/{id}
// filters GuideAirings by rated(lv, a.RatingAge) across shared titles and series keys.
func TestGetProgrammeAiringsEnforcesRatingLimit(t *testing.T) {
	t.Parallel()
	s, owner, _ := recordable(t)
	if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
		t.Fatal(code)
	}
	channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items
	if len(channels) == 0 {
		t.Fatal("expected at least one channel")
	}
	ctx := context.Background()
	chRow, err := s.db.LiveChannelByID(ctx, viewerOfToken(t, s, owner), channels[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	base := s.now().Add(time.Hour).Truncate(time.Minute)
	ageG, age14, ageMA := 0, 14, 17
	if err := s.db.ReplaceSourceGuide(ctx, chRow.GuideSource, func(add func(db.GuideProgramme) error) error {
		airings := []db.GuideProgramme{
			{
				GuideKey: chRow.GuideKey, StartsAt: base, EndsAt: base.Add(30 * time.Minute),
				ProgrammeKey: "ep-g", SeriesKey: "anthology", Title: "Anthology", Rating: "TV-G", RatingAge: &ageG,
			},
			{
				GuideKey: chRow.GuideKey, StartsAt: base.Add(1 * time.Hour), EndsAt: base.Add(90 * time.Minute),
				ProgrammeKey: "ep-14", SeriesKey: "anthology", Title: "Anthology", Rating: "TV-14", RatingAge: &age14,
			},
			{
				GuideKey: chRow.GuideKey, StartsAt: base.Add(2 * time.Hour), EndsAt: base.Add(150 * time.Minute),
				ProgrammeKey: "ep-ma", SeriesKey: "anthology", Title: "Anthology", Rating: "TV-MA", RatingAge: &ageMA,
			},
			{
				GuideKey: chRow.GuideKey, StartsAt: base.Add(3 * time.Hour), EndsAt: base.Add(210 * time.Minute),
				ProgrammeKey: "ep-unrated", SeriesKey: "anthology", Title: "Anthology",
			},
		}
		for _, a := range airings {
			if err := add(a); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	refG := programmeRef(channels[0].ID, base)
	ageByStart := map[time.Time]*int{
		base.UTC():                    &ageG,
		base.Add(1 * time.Hour).UTC(): &age14,
		base.Add(2 * time.Hour).UTC(): &ageMA,
		base.Add(3 * time.Hour).UTC(): nil,
	}

	var kid Profile
	call(t, s, "POST", "/v1/profiles", owner, ProfileCreate{Name: "Kid"}, &kid)
	kidSignIn := signIn(t, s, 96)
	var kidSess Session
	call(t, s, "POST", "/v1/profiles/"+kid.ID+"/select", kidSignIn.Session.AccessToken, ProfileSelect{}, &kidSess)

	for _, tc := range []struct {
		maxAge    *int
		wantCount int
	}{
		{new(7), 1},  // unrated allowed; TV-14 and TV-MA hidden
		{new(14), 2}, // TV-14 + unrated allowed; TV-MA hidden
		{new(17), 3}, // TV-14 + TV-MA + unrated allowed
		{nil, 3},     // unrestricted
	} {
		body := map[string]any{"maxRatingAge": tc.maxAge, "allowLiveTv": true}
		if w := call(t, s, "PUT", "/v1/profiles/"+kid.ID+"/restrictions", owner, body, nil); w.Code != 200 {
			t.Fatalf("set restrictions %+v: %d %s", tc, w.Code, w.Body)
		}
		got := get[LiveProgrammeDetail](t, s, kidSess.AccessToken, "/v1/live/programmes/"+refG)
		if got.NotAvailable {
			t.Fatalf("TV-G programme unexpectedly NotAvailable for %+v", tc)
		}
		if len(got.Airings) != tc.wantCount {
			t.Errorf("restrictions=%+v: got %d airings (%+v), want %d", tc, len(got.Airings), got.Airings, tc.wantCount)
		}
		lv := db.LiveViewer{LiveTV: true, MaxAge: tc.maxAge}
		for _, a := range got.Airings {
			age := ageByStart[a.StartsAt.UTC()]
			if !rated(lv, age) {
				t.Errorf("restrictions=%+v leaked disallowed airing at %v (ratingAge=%v)", tc, a.StartsAt, age)
			}
		}
	}
}
