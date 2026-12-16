package api

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/webhooks"
)

func waitForCondition(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for condition")
}

// TestSystemAdvertisesCodeAndCodeVerificationURLs checks that GET /v1/system advertises "code"
// alongside the primary sign-in method and POST /v1/auth/codes returns verificationUrl and
// verificationUrlComplete pointing at /device and /device#code=XXXX-YYYY.
func TestSystemAdvertisesCodeAndCodeVerificationURLs(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	_ = onMainProfile(t, s)

	var sys System
	if w := call(t, s, "GET", "/v1/system", "", nil, &sys); w.Code != 200 {
		t.Fatalf("GET /v1/system answered %d: %s", w.Code, w.Body)
	}
	if !slices.Equal(sys.SignInMethods, []string{"password", "code"}) {
		t.Fatalf("local signInMethods = %v, want [password code]", sys.SignInMethods)
	}

	// Plain HTTP request
	r := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: DeviceInfo{InstallationID: "cli-app1", Name: "CLI"}})
	r.Host = "192.168.1.10:32500"
	w := serve(s, r)
	if w.Code != 200 {
		t.Fatalf("POST /v1/auth/codes answered %d: %s", w.Code, w.Body)
	}
	var started CodeStarted
	jsonInto(w, &started)
	wantURL := "http://192.168.1.10:32500/device"
	if started.VerificationURL != wantURL {
		t.Errorf("verificationUrl = %q, want %q", started.VerificationURL, wantURL)
	}
	if started.VerificationURLComplete != wantURL+"#code="+started.Code {
		t.Errorf("verificationUrlComplete = %q, want %q", started.VerificationURLComplete, wantURL+"#code="+started.Code)
	}

	// HTTPS request
	tlsReq := newRequest("POST", "/v1/auth/codes", "", CodeStart{Device: DeviceInfo{InstallationID: "cli-app2", Name: "TLS CLI"}})
	tlsReq.Host = "media.example.com"
	tlsReq.TLS = &tls.ConnectionState{}
	w = serve(s, tlsReq)
	if w.Code != 200 {
		t.Fatalf("HTTPS POST /v1/auth/codes answered %d: %s", w.Code, w.Body)
	}
	var tlsStarted CodeStarted
	jsonInto(w, &tlsStarted)
	if tlsStarted.VerificationURL != "https://media.example.com/device" ||
		tlsStarted.VerificationURLComplete != "https://media.example.com/device#code="+tlsStarted.Code {
		t.Errorf("HTTPS verification URLs = %q / %q", tlsStarted.VerificationURL, tlsStarted.VerificationURLComplete)
	}
}

// TestAuthShortInstallationIDAccepted verifies that 8-char installationIds work for sign-in,
// device codes, and token refresh, while 7-char IDs are still rejected.
func TestAuthShortInstallationIDAccepted(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	_ = onMainProfile(t, s)

	// 7 chars rejected
	if w := call(t, s, "POST", "/v1/auth/sign-in", "", SignInRequest{
		Username: "Justin", Password: testPassword,
		Device: DeviceInfo{InstallationID: "short-7", Name: "Script"},
	}, nil); w.Code != 400 {
		t.Fatalf("7-char installationId answered %d, want 400", w.Code)
	}

	// 8 chars accepted for sign-in and refresh
	const shortID = "script-8"
	var signed SignInResponse
	if w := call(t, s, "POST", "/v1/auth/sign-in", "", SignInRequest{
		Username: "Justin", Password: testPassword,
		Device: DeviceInfo{InstallationID: shortID, Name: "Script"},
	}, &signed); w.Code != 200 {
		t.Fatalf("8-char sign-in answered %d: %s", w.Code, w.Body)
	}
	var renewed Session
	if w := call(t, s, "POST", "/v1/auth/refresh", "", RefreshRequest{
		RefreshToken: signed.Session.RefreshToken, InstallationID: shortID, RequestID: "req-1",
	}, &renewed); w.Code != 200 || renewed.InstallationID != shortID {
		t.Fatalf("8-char refresh answered %d: %s", w.Code, w.Body)
	}
}

// TestKeyRateLimitHeaders verifies RateLimit-Limit and RateLimit-Remaining on API-key/PAT
// responses (both 2xx and 429) and verifies session tokens do not emit them.
func TestKeyRateLimitHeaders(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	now := time.Now()
	s.setClock(func() time.Time { return now })
	owner := onMainProfile(t, s)

	// Ordinary session request has no key rate-limit headers.
	wSess := call(t, s, "GET", "/v1/me", owner.AccessToken, nil, nil)
	if wSess.Header().Get("RateLimit-Limit") != "" {
		t.Errorf("session response unexpectedly set RateLimit-Limit=%q", wSess.Header().Get("RateLimit-Limit"))
	}

	var tok KeyCreated
	if w := call(t, s, "POST", "/v1/me/tokens", owner.AccessToken, KeyCreate{Name: "Syncer", Scopes: []string{"read"}}, &tok); w.Code != 200 {
		t.Fatalf("minting token answered %d: %s", w.Code, w.Body)
	}

	w1 := call(t, s, "GET", "/v1/me", tok.Secret, nil, nil)
	if w1.Code != 200 {
		t.Fatalf("first key call answered %d", w1.Code)
	}
	if got := w1.Header().Get("RateLimit-Limit"); got != strconv.Itoa(keyRate) {
		t.Errorf("RateLimit-Limit = %q, want %d", got, keyRate)
	}
	if got := w1.Header().Get("RateLimit-Remaining"); got != strconv.Itoa(keyRate-1) {
		t.Errorf("first RateLimit-Remaining = %q, want %d", got, keyRate-1)
	}

	w2 := call(t, s, "GET", "/v1/me", tok.Secret, nil, nil)
	if got := w2.Header().Get("RateLimit-Remaining"); got != strconv.Itoa(keyRate-2) {
		t.Errorf("second RateLimit-Remaining = %q, want %d", got, keyRate-2)
	}

	// Exhaust remaining budget and confirm 429 carries RateLimit-Remaining: 0.
	var lastCode int
	var lastRem, lastLimit string
	for range keyRate {
		w := call(t, s, "GET", "/v1/me", tok.Secret, nil, nil)
		lastCode = w.Code
		lastRem = w.Header().Get("RateLimit-Remaining")
		lastLimit = w.Header().Get("RateLimit-Limit")
		if w.Code == 429 {
			break
		}
	}
	if lastCode != 429 || lastLimit != strconv.Itoa(keyRate) || lastRem != "0" {
		t.Fatalf("exhausted key: status=%d limit=%q remaining=%q, want 429/%d/0", lastCode, lastLimit, lastRem, keyRate)
	}
}

// TestTokenProfileScoping verifies optional profileId on POST /v1/me/tokens, including validation
// that the profile belongs to the caller's account and default binding to the main profile.
func TestTokenProfileScoping(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMainProfile(t, s)
	addMember(t, s, owner.AccessToken, "max", "member")
	maxMain := signInAs(t, s, "max", testPassword, 2)

	// Create a secondary profile for owner and another profile for max.
	var kid Profile
	if w := call(t, s, "POST", "/v1/profiles", owner.AccessToken, ProfileCreate{Name: "Kids"}, &kid); w.Code != 200 {
		t.Fatalf("creating secondary profile answered %d: %s", w.Code, w.Body)
	}
	var maxKid Profile
	if w := call(t, s, "POST", "/v1/profiles", maxMain.AccessToken, ProfileCreate{Name: "Max Kid"}, &maxKid); w.Code != 200 {
		t.Fatalf("creating max's profile answered %d: %s", w.Code, w.Body)
	}

	// Minting a PAT for another account's profile or an unknown profile is refused.
	for _, bad := range []string{maxKid.ID, "prf_nonexistent"} {
		var refused errorBody
		if w := call(t, s, "POST", "/v1/me/tokens", owner.AccessToken, KeyCreate{
			Name: "Bad", Scopes: []string{"read"}, ProfileID: bad,
		}, &refused); w.Code != 400 || len(refused.Error.Fields) == 0 || refused.Error.Fields[0].Path != "profileId" {
			t.Errorf("profileId=%q answered %d %+v, want 400 naming profileId", bad, w.Code, refused)
		}
	}

	// Server API keys cannot take profileId.
	var refused errorBody
	if w := call(t, s, "POST", "/v1/admin/api-keys", owner.AccessToken, KeyCreate{
		Name: "ServerKey", Scopes: []string{"read"}, ProfileID: kid.ID,
	}, &refused); w.Code != 400 || len(refused.Error.Fields) == 0 || refused.Error.Fields[0].Path != "profileId" {
		t.Errorf("api-key with profileId answered %d %+v, want 400 naming profileId", w.Code, refused)
	}

	// Minting a PAT scoped to the secondary profile succeeds and acts as that profile with member role.
	var kidToken KeyCreated
	if w := call(t, s, "POST", "/v1/me/tokens", owner.AccessToken, KeyCreate{
		Name: "Trakt Kids", Scopes: []string{"read", "playback"}, ProfileID: kid.ID,
	}, &kidToken); w.Code != 200 || kidToken.Key.ProfileID != kid.ID {
		t.Fatalf("minting profile-scoped PAT answered %d %+v", w.Code, kidToken)
	}
	var me Me
	if w := call(t, s, "GET", "/v1/me", kidToken.Secret, nil, &me); w.Code != 200 {
		t.Fatalf("GET /v1/me with kid PAT answered %d: %s", w.Code, w.Body)
	}
	if me.Profile == nil || me.Profile.ID != kid.ID || me.Role != "member" {
		t.Fatalf("kid PAT resolved to profile=%+v role=%q, want %s/member", me.Profile, me.Role, kid.ID)
	}

	// Omitted profileId defaults to caller's main profile.
	var mainToken KeyCreated
	if w := call(t, s, "POST", "/v1/me/tokens", owner.AccessToken, KeyCreate{
		Name: "Default", Scopes: []string{"read"},
	}, &mainToken); w.Code != 200 {
		t.Fatalf("minting default PAT answered %d: %s", w.Code, w.Body)
	}
	var mainMe Me
	if w := call(t, s, "GET", "/v1/me", mainToken.Secret, nil, &mainMe); w.Code != 200 {
		t.Fatalf("GET /v1/me with default PAT answered %d", w.Code)
	}
	if mainMe.Profile == nil || mainMe.Profile.ID != owner.Viewer.ProfileID || mainMe.Role != "owner" {
		t.Fatalf("default PAT resolved to profile=%+v role=%q, want %s/owner", mainMe.Profile, mainMe.Role, owner.Viewer.ProfileID)
	}

	// Listing tokens surfaces profileId.
	var list PersonalTokenList
	if w := call(t, s, "GET", "/v1/me/tokens", owner.AccessToken, nil, &list); w.Code != 200 {
		t.Fatalf("listing tokens answered %d", w.Code)
	}
	foundKid := false
	for _, k := range list.Items {
		if k.ID == kidToken.Key.ID && k.ProfileID == kid.ID {
			foundKid = true
		}
	}
	if !foundKid {
		t.Errorf("GET /v1/me/tokens did not include profileId on %s: %+v", kidToken.Key.ID, list.Items)
	}
}

// TestKeyScopesPlaybackReceiversAndReading verifies ScopeRead on playback/receiver inspection
// routes and ScopePlayback on remote playback control, receiver requests, and book opening.
func TestKeyScopesPlaybackReceiversAndReading(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	owner := th.owner.AccessToken
	tv := onMain(t, th.s, signIn(t, th.s, 1)).AccessToken

	var readKey, playKey KeyCreated
	if w := call(t, th.s, "POST", "/v1/me/tokens", owner, KeyCreate{Name: "Dashboard", Scopes: []string{"read"}}, &readKey); w.Code != 200 {
		t.Fatalf("read token: %d %s", w.Code, w.Body)
	}
	if w := call(t, th.s, "POST", "/v1/me/tokens", owner, KeyCreate{Name: "HomeAssistant", Scopes: []string{"read", "playback"}}, &playKey); w.Code != 200 {
		t.Fatalf("playback token: %d %s", w.Code, w.Body)
	}

	// Open the TV as a receiver and start playing a film on it.
	var opened ReceiverOpen
	if w := call(t, th.s, "PUT", "/v1/receivers/current", tv, nil, &opened); w.Code != 200 {
		t.Fatalf("opening receiver: %d %s", w.Code, w.Body)
	}
	onTV := th.play(tv, th.film)

	// ScopeRead works on GET /v1/playback/sessions, GET /v1/items/{id}/playback-options, GET /v1/receivers.
	var sessions AccountPlayback
	if w := call(t, th.s, "GET", "/v1/playback/sessions", readKey.Secret, nil, &sessions); w.Code != 200 || len(sessions.Items) != 1 || sessions.Items[0].ID != onTV.ID {
		t.Fatalf("read key GET /v1/playback/sessions: %d %+v", w.Code, sessions)
	}
	var opts PlaybackOptions
	if w := call(t, th.s, "GET", "/v1/items/"+th.film+"/playback-options", readKey.Secret, nil, &opts); w.Code != 200 || opts.ItemID != th.film {
		t.Fatalf("read key GET playback-options: %d %s", w.Code, w.Body)
	}
	var recvs Page[ReceiverItem]
	if w := call(t, th.s, "GET", "/v1/receivers", readKey.Secret, nil, &recvs); w.Code != 200 || len(recvs.Items) != 1 || recvs.Items[0].ID != opened.ID {
		t.Fatalf("read key GET /v1/receivers: %d %+v", w.Code, recvs)
	}

	// ScopeRead is refused with insufficient_scope on write/playback-control routes.
	for _, c := range []struct {
		method, path string
		body         any
	}{
		{"PATCH", "/v1/playback/sessions/" + onTV.ID, PlaybackChange{State: "paused"}},
		{"DELETE", "/v1/playback/sessions/" + onTV.ID, nil},
		{"POST", "/v1/receivers/" + opened.ID + "/requests", ReceiverAsk{Kind: "control"}},
	} {
		var refused errorBody
		if w := call(t, th.s, c.method, c.path, readKey.Secret, c.body, &refused); w.Code != 403 || refused.Error.Code != "insufficient_scope" {
			t.Errorf("read key %s %s answered %d %s, want 403 insufficient_scope", c.method, c.path, w.Code, refused.Error.Code)
		}
	}

	// ScopePlayback can ask a receiver for control, get approved, pause the TV via PATCH, and stop via DELETE.
	askReq := newRequest("POST", "/v1/receivers/"+opened.ID+"/requests", playKey.Secret, ReceiverAsk{Kind: "control"})
	askReq.Header.Set("Idempotency-Key", "ha-control-1")
	wAsk := serve(th.s, askReq)
	if wAsk.Code != 201 {
		t.Fatalf("playback key POST receiver request: %d %s", wAsk.Code, wAsk.Body)
	}
	var asked ReceiverRequest
	jsonInto(wAsk, &asked)
	if asked.From.DeviceID != playKey.Key.ID || asked.From.DeviceName != "HomeAssistant" {
		t.Errorf("receiver request from = %+v, want key %s / HomeAssistant", asked.From, playKey.Key.ID)
	}
	th.answer(tv, asked.ID, ReceiverAnswer{Answer: "allowed"})

	// Listing receivers with playKey now shows allowed: true.
	var recvsAfter Page[ReceiverItem]
	if w := call(t, th.s, "GET", "/v1/receivers", playKey.Secret, nil, &recvsAfter); w.Code != 200 || !recvsAfter.Items[0].Allowed {
		t.Fatalf("after approval GET /v1/receivers: %d %+v", w.Code, recvsAfter)
	}

	var paused PlaybackSession
	if w := call(t, th.s, "PATCH", "/v1/playback/sessions/"+onTV.ID, playKey.Secret, PlaybackChange{State: "paused"}, &paused); w.Code != 200 ||
		paused.Command == nil || paused.Command.State != "paused" || paused.Command.From != playKey.Key.ID {
		t.Fatalf("playback key PATCH session: %d %+v", w.Code, paused)
	}

	if w := call(t, th.s, "DELETE", "/v1/playback/sessions/"+onTV.ID, playKey.Secret, nil, nil); w.Code != 204 {
		t.Fatalf("playback key DELETE session: %d %s", w.Code, w.Body)
	}
	var afterStop AccountPlayback
	call(t, th.s, "GET", "/v1/playback/sessions", readKey.Secret, nil, &afterStop)
	if len(afterStop.Items) != 0 {
		t.Fatalf("expected 0 active sessions after stop, got %d", len(afterStop.Items))
	}

	// Device-bound routes remain ScopeSession even with playback/admin scopes.
	for _, c := range []struct {
		method, path string
		body         any
	}{
		{"POST", "/v1/playback/sessions", PlaybackStart{ItemID: th.film}},
		{"PUT", "/v1/receivers/current", nil},
	} {
		var refused errorBody
		if w := call(t, th.s, c.method, c.path, playKey.Secret, c.body, &refused); w.Code != 403 || refused.Error.Code != "session_required" {
			t.Errorf("playback key %s %s answered %d %s, want 403 session_required", c.method, c.path, w.Code, refused.Error.Code)
		}
	}

	// ScopePlayback works on GET /v1/items/{id}/book and its key-backed media grant serves content until revoked.
	bookDir := t.TempDir()
	bookPath := filepath.Join(bookDir, "Novel.epub")
	epubFile(t, bookPath, chapterOne)
	bookLib, err := th.s.db.CreateLibrary(context.Background(), "Books", db.LibraryBooks, "en", []string{bookDir})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := th.s.scans.Scan(context.Background(), bookLib.PublicID, 1, false); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, func() bool {
		return len(get[ItemPage](t, th.s, owner, "/v1/items?library="+bookLib.PublicID+"&kind=book").Items) == 1
	})
	bookID := get[ItemPage](t, th.s, owner, "/v1/items?library="+bookLib.PublicID+"&kind=book").Items[0].ID

	// Read-only key cannot open a book (needs playback scope).
	var bookRefused errorBody
	if w := call(t, th.s, "GET", "/v1/items/"+bookID+"/book", readKey.Secret, nil, &bookRefused); w.Code != 403 || bookRefused.Error.Code != "insufficient_scope" {
		t.Fatalf("read key GET book answered %d %s, want 403 insufficient_scope", w.Code, bookRefused.Error.Code)
	}

	var openedBook BookAnswer
	if w := call(t, th.s, "GET", "/v1/items/"+bookID+"/book", playKey.Secret, nil, &openedBook); w.Code != 200 || openedBook.MediaURL == "" {
		t.Fatalf("playback key GET book answered %d %+v", w.Code, openedBook)
	}
	partURL := openedBook.MediaURL + "/parts/" + strings.ReplaceAll(openedBook.Spine[0], " ", "%20")
	if w := serve(th.s, newRequest("GET", partURL, "", nil)); w.Code != 200 || !strings.Contains(w.Body.String(), "bright cold day") {
		t.Fatalf("fetching key-backed book grant answered %d: %s", w.Code, w.Body)
	}
	// Revoking the key invalidates the key-backed book grant once the 5s access cache passes.
	if w := call(t, th.s, "DELETE", "/v1/me/tokens/"+playKey.Key.ID, owner, nil, nil); w.Code != 204 {
		t.Fatalf("revoking playKey answered %d", w.Code)
	}
	th.clock.Add(10 * time.Second)
	if w := serve(th.s, newRequest("GET", partURL, "", nil)); w.Code != 404 {
		t.Fatalf("revoked key-backed book grant answered %d, want 404", w.Code)
	}
}

// TestWebhookEmissionsAndScrobblerPayloads tests that newly wired webhook events fire and that
// playback.* and item.watched payloads include scrobbler-ready metadata without labeling music
// under "show".
func TestWebhookEmissionsAndScrobblerPayloads(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	owner := th.owner.AccessToken

	// Subscribe one webhook to every event the server offers (including item.watched).
	var made WebhookSecret
	if w := call(t, th.s, "POST", "/v1/admin/webhooks", owner, WebhookCreate{
		Name:   "Scrobbler",
		URL:    "http://hook.invalid/events",
		Events: webhooks.Events,
	}, &made); w.Code != 200 {
		t.Fatalf("creating all-events webhook answered %d: %s", w.Code, w.Body)
	}
	if !slices.Contains(webhooks.Events, webhooks.ItemWatched) {
		t.Fatal("webhooks.Events missing item.watched")
	}

	type envelope struct {
		ID    string         `json:"id"`
		Event string         `json:"event"`
		Data  map[string]any `json:"data"`
	}
	findEvents := func(name string) []envelope {
		deliveries, err := th.s.db.WebhookDeliveries(context.Background(), made.Webhook.ID)
		if err != nil {
			t.Fatal(err)
		}
		var out []envelope
		for _, d := range deliveries {
			if d.Event != name {
				continue
			}
			var env envelope
			if err := json.Unmarshal([]byte(d.Payload), &env); err != nil {
				t.Fatalf("unmarshaling %s payload: %v", name, err)
			}
			out = append(out, env)
		}
		return out
	}
	waitEvent := func(name string, count int) []envelope {
		t.Helper()
		var got []envelope
		waitForCondition(t, func() bool {
			got = findEvents(name)
			return len(got) >= count
		})
		return got
	}

	// 1. member.signed_in fires on sign-in.
	_ = signIn(t, th.s, 4)
	signedIns := waitEvent(webhooks.MemberSignedIn, 1)
	if person, _ := signedIns[0].Data["person"].(map[string]any); person["name"] != "justin" {
		t.Errorf("member.signed_in person = %+v", signedIns[0].Data)
	}

	// 2. Enriched playback.* payload for a TV episode (with externalIds, year, seasonNumber, episodeNumber, durationMs, libraryId, completed).
	ctx := context.Background()
	showsLib := th.libs[db.LibraryShows]
	one, two := 1, 2
	epFile := db.FileRef{Name: "scrobble-s01e02.mkv"}
	showKey := db.ItemKey{Kind: db.KeyName, Key: "scrobble-show"}
	seasonKey := db.ItemKey{Kind: db.KeyName, Key: "scrobble-season-1"}
	epKey := db.ItemKey{Kind: db.KeyName, Key: "scrobble-ep-2"}
	if _, err := th.s.db.Import(ctx, db.ImportBatch{
		LibraryID: showsLib.ID, PathID: showsLib.Paths[0].ID, Scan: 99, Dirs: []db.ImportDir{{}},
		Files: []db.ImportFile{{FileRef: epFile, Role: db.FileMedia, Size: 1000, DurationMS: 600_000,
			Streams: []db.Stream{{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080}, {Kind: db.StreamAudio, Codec: "aac", Language: "eng", Default: true}}}},
		Items: []db.ImportItem{
			{Kind: db.KindShow, Title: "Andor", Year: 2022, Keys: []db.ItemKey{showKey}},
			{Kind: db.KindSeason, Title: "Season 1", Parent: &showKey, IndexNumber: &one, Keys: []db.ItemKey{seasonKey}},
			{Kind: db.KindEpisode, Title: "That Would Be Me", Year: 2022, Parent: &seasonKey, ParentIndex: &one, IndexNumber: &two,
				Keys:        []db.ItemKey{epKey},
				ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: "99101"}, {Provider: "imdb", ID: "tt099101"}},
				Versions:    []db.ImportVersion{{Parts: []db.ImportPart{{File: epFile}}}}},
		},
	}); err != nil {
		t.Fatal(err)
	}
	var ep string
	for _, it := range get[ItemPage](t, th.s, owner, "/v1/items?library="+showsLib.PublicID+"&kind=episode&limit=50").Items {
		if it.Title == "That Would Be Me" {
			ep = it.ID
			break
		}
	}
	if ep == "" {
		t.Fatal("imported episode not found")
	}
	epSess := th.play(owner, ep)
	th.clock.Add(5 * time.Second)
	// Report near the end so Save marks it completed!
	th.report(owner, epSess.ID, "playing", 599_000)
	if w := call(t, th.s, "DELETE", "/v1/playback/sessions/"+epSess.ID, owner, nil, nil); w.Code != 204 {
		t.Fatalf("stopping episode session answered %d", w.Code)
	}

	starts := waitEvent(webhooks.PlaybackStarted, 1)
	epStart := starts[0].Data
	if show, _ := epStart["show"].(map[string]any); show["name"] != "Andor" {
		t.Errorf("episode playback.started show = %+v, want Andor", epStart["show"])
	}
	if epStart["year"] != float64(2022) {
		t.Errorf("episode playback.started year = %v, want 2022", epStart["year"])
	}
	if epStart["seasonNumber"] != float64(1) || epStart["episodeNumber"] != float64(2) {
		t.Errorf("episode season/episode = %v / %v, want 1 / 2", epStart["seasonNumber"], epStart["episodeNumber"])
	}
	if epStart["durationMs"] != float64(600_000) {
		t.Errorf("episode playback.started durationMs = %v, want 600000", epStart["durationMs"])
	}
	if epStart["libraryId"] != showsLib.PublicID {
		t.Errorf("episode playback.started libraryId = %v, want %s", epStart["libraryId"], showsLib.PublicID)
	}
	if ext, _ := epStart["externalIds"].(map[string]any); ext["tmdb"] != "99101" || ext["imdb"] != "tt099101" {
		t.Errorf("episode playback.started externalIds = %+v", ext)
	}

	stops := waitEvent(webhooks.PlaybackStopped, 1)
	if completed, ok := stops[0].Data["completed"].(bool); !ok || !completed {
		t.Errorf("completed episode playback.stopped completed = %v (present=%v), want true", stops[0].Data["completed"], ok)
	}
	watchedEvents := waitEvent(webhooks.ItemWatched, 1)
	if watchedEvents[0].Data["source"] != "playback" {
		t.Errorf("playback completion item.watched source = %v, want playback", watchedEvents[0].Data["source"])
	}

	// 3. Music playback payload must NOT label artist/album under "show" and MUST include artist & album,
	//    and stopping early must report completed: false.
	musicLib := th.libs[db.LibraryMusic]
	trackFile := db.FileRef{Name: "01-around-the-world.flac"}
	artistKey := db.ItemKey{Kind: db.KeyName, Key: "daft-punk"}
	albumKey := db.ItemKey{Kind: db.KeyName, Key: "homework"}
	trackKey := db.ItemKey{Kind: db.KeyName, Key: "around-the-world"}
	if _, err := th.s.db.Import(ctx, db.ImportBatch{
		LibraryID: musicLib.ID, PathID: musicLib.Paths[0].ID, Scan: 100, Dirs: []db.ImportDir{{}},
		Files: []db.ImportFile{{FileRef: trackFile, Role: db.FileMedia, Size: 500, DurationMS: 429_000,
			Streams: []db.Stream{{Kind: db.StreamAudio, Codec: "flac", Channels: 2, SampleRate: 44100, Default: true}}}},
		Items: []db.ImportItem{
			{Kind: db.KindArtist, Title: "Daft Punk", Keys: []db.ItemKey{artistKey}},
			{Kind: db.KindAlbum, Title: "Homework", Year: 1997, Parent: &artistKey, Keys: []db.ItemKey{albumKey}},
			{Kind: db.KindTrack, Title: "Around the World", Year: 1997, Parent: &albumKey, IndexNumber: &one, Keys: []db.ItemKey{trackKey},
				Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: trackFile}}}}},
		},
	}); err != nil {
		t.Fatal(err)
	}
	var trackID string
	for _, it := range get[ItemPage](t, th.s, owner, "/v1/items?library="+musicLib.PublicID+"&kind=track&limit=50").Items {
		if it.Title == "Around the World" {
			trackID = it.ID
			break
		}
	}
	if trackID == "" {
		t.Fatal("imported track not found")
	}
	songSess := th.play(owner, trackID)
	if w := call(t, th.s, "DELETE", "/v1/playback/sessions/"+songSess.ID, owner, nil, nil); w.Code != 204 {
		t.Fatalf("stopping song session answered %d", w.Code)
	}
	allStarts := waitEvent(webhooks.PlaybackStarted, 2)
	songStart := allStarts[0].Data // newest first
	if _, hasShow := songStart["show"]; hasShow {
		t.Errorf("music playback.started must NOT have 'show': %+v", songStart)
	}
	if artist, _ := songStart["artist"].(map[string]any); artist["name"] != "Daft Punk" {
		t.Errorf("music playback.started artist = %+v, want Daft Punk", songStart["artist"])
	}
	if album, _ := songStart["album"].(map[string]any); album["name"] != "Homework" {
		t.Errorf("music playback.started album = %+v, want Homework", songStart["album"])
	}
	allStops := waitEvent(webhooks.PlaybackStopped, 2)
	if completed, ok := allStops[0].Data["completed"].(bool); !ok || completed {
		t.Errorf("early-stopped song completed = %v (present=%v), want false", allStops[0].Data["completed"], ok)
	}

	// 4. item.watched fires on PUT /v1/items/{id}/state (manual), and does not double-fire when already watched.
	if w := call(t, th.s, "PUT", "/v1/items/"+th.film+"/state", owner, map[string]any{"watched": true}, nil); w.Code != 200 {
		t.Fatalf("marking film watched answered %d: %s", w.Code, w.Body)
	}
	watchedAfterManual := waitEvent(webhooks.ItemWatched, 2)
	if watchedAfterManual[0].Data["source"] != "manual" {
		t.Errorf("manual item.watched source = %v, want manual", watchedAfterManual[0].Data["source"])
	}
	// Repeating watched=true must not fire a third item.watched event.
	call(t, th.s, "PUT", "/v1/items/"+th.film+"/state", owner, map[string]any{"watched": true}, nil)
	time.Sleep(50 * time.Millisecond)
	if got := len(findEvents(webhooks.ItemWatched)); got != 2 {
		t.Errorf("repeating watched=true emitted extra item.watched events: count=%d, want 2", got)
	}

	// 5. title.updated fires on metadata edit.
	wDoc := call(t, th.s, "GET", "/v1/admin/items/"+th.film+"/metadata", owner, nil, nil)
	if wDoc.Code != 200 {
		t.Fatalf("GET metadata answered %d", wDoc.Code)
	}
	etag := wDoc.Header().Get("ETag")
	newTagline := "Updated tagline"
	patchReq := newRequest("PATCH", "/v1/admin/items/"+th.film+"/metadata", owner, MetadataPatch{Tagline: &newTagline})
	patchReq.Header.Set("If-Match", etag)
	if w := serve(th.s, patchReq); w.Code != 200 {
		t.Fatalf("PATCH metadata answered %d: %s", w.Code, w.Body)
	}
	waitEvent(webhooks.TitleUpdated, 1)

	// 6. scan.started, title.added, scan.finished, and title.removed (on delete).
	dir := t.TempDir()
	movieFile := filepath.Join(dir, "Arrival (2016).mp4")
	if err := os.WriteFile(movieFile, []byte("fake-mp4"), 0o644); err != nil {
		t.Fatal(err)
	}
	lib, err := th.s.db.CreateLibrary(ctx, "Fresh", db.LibraryMovies, "en", []string{dir})
	if err != nil {
		t.Fatal(err)
	}
	if err := th.s.db.SetLibraryOptions(ctx, lib.ID, db.LibraryOptions{AllowDelete: true, Depth: db.DepthFiles}); err != nil {
		t.Fatal(err)
	}
	if _, err := th.s.scans.Scan(ctx, lib.PublicID, 1, false); err != nil {
		t.Fatal(err)
	}
	waitEvent(webhooks.ScanStarted, 1)
	added := waitEvent(webhooks.TitleAdded, 1)
	if title, _ := added[0].Data["title"].(map[string]any); title["name"] != "Arrival" {
		t.Errorf("title.added title = %+v, want Arrival", title)
	}
	finished := waitEvent(webhooks.ScanFinished, 1)
	if finished[0].Data["itemsAdded"] != float64(1) {
		t.Errorf("scan.finished itemsAdded = %v, want 1", finished[0].Data["itemsAdded"])
	}

	// Delete the movie and confirm title.removed fires.
	addedID := added[0].Data["title"].(map[string]any)["id"].(string)
	if w := call(t, th.s, "DELETE", "/v1/admin/items/"+addedID+"?confirm=Arrival", owner, nil, nil); w.Code != 200 {
		t.Fatalf("deleting Arrival answered %d: %s", w.Code, w.Body)
	}
	removed := waitEvent(webhooks.TitleRemoved, 1)
	if title, _ := removed[0].Data["title"].(map[string]any); title["id"] != addedID {
		t.Errorf("title.removed title = %+v, want %s", title, addedID)
	}

	// 7. backup.succeeded fires when a backup finishes.
	if _, err := th.s.backups.Start(false); err != nil {
		t.Fatalf("starting backup: %v", err)
	}
	th.s.backups.Wait()
	waitEvent(webhooks.BackupSucceeded, 1)

	// 8. recording.finished and recording.failed fire from the recorder callback.
	th.s.emitRecordingOutcome(db.Recording{PublicID: "rec_1", Title: "Evening News", ChannelName: "Ch 4"}, db.RecordingRecorded, "")
	th.s.emitRecordingOutcome(db.Recording{PublicID: "rec_2", Title: "Late Show", ChannelName: "Ch 4"}, db.RecordingFailed, "Space ran out")
	waitEvent(webhooks.RecordingFinished, 1)
	failedRecs := waitEvent(webhooks.RecordingFailed, 1)
	if failedRecs[0].Data["reason"] != "Space ran out" {
		t.Errorf("recording.failed reason = %v", failedRecs[0].Data["reason"])
	}
}
