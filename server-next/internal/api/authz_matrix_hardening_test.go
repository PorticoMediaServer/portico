package api

import (
	"context"
	"encoding/base32"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/jobs"
	"github.com/PorticoMediaServer/portico/server-next/internal/live"
)

func TestAuthzRoleMatrixBoundaries(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	addMember(t, s, owner, "adm", "admin")
	addMember(t, s, owner, "mem", "member")
	admin := signInAs(t, s, "adm", testPassword, 10).AccessToken
	member := signInAs(t, s, "mem", testPassword, 11).AccessToken

	var kid Profile
	if w := call(t, s, "POST", "/v1/profiles", owner, ProfileCreate{Name: "Kid"}, &kid); w.Code != 200 {
		t.Fatalf("creating secondary profile answered %d: %s", w.Code, w.Body)
	}
	var kidSess Session
	if w := call(t, s, "POST", "/v1/profiles/"+kid.ID+"/select", signIn(t, s, 12).Session.AccessToken, ProfileSelect{}, &kidSess); w.Code != 200 {
		t.Fatalf("selecting secondary profile answered %d: %s", w.Code, w.Body)
	}
	secondary := kidSess.AccessToken

	// Owner-only endpoints must reject unauthenticated (401), member (403), secondary owner profile (403), and admin (403).
	ownerOnly := []struct{ method, path string }{
		{"GET", "/v1/admin/settings/general"},
		{"GET", "/v1/admin/libraries"},
		{"GET", "/v1/admin/backups"},
		{"GET", "/v1/admin/webhooks"},
		{"GET", "/v1/admin/live/sources"},
		{"GET", "/v1/admin/dvr/permissions"},
		{"GET", "/v1/admin/jobs"},
		{"GET", "/v1/admin/storage"},
		{"GET", "/v1/admin/updates"},
		{"GET", "/v1/admin/api-keys"},
		{"GET", "/v1/admin/dashboard"},
		{"GET", "/v1/admin/statistics"},
	}
	for _, ep := range ownerOnly {
		if code := status(t, s, ep.method, ep.path, "", nil); code != 401 {
			t.Errorf("unauth %s %s = %d, want 401", ep.method, ep.path, code)
		}
		for role, tok := range map[string]string{"member": member, "secondary": secondary, "admin": admin} {
			if code := status(t, s, ep.method, ep.path, tok, nil); code != 403 {
				t.Errorf("%s %s %s = %d, want 403", role, ep.method, ep.path, code)
			}
		}
		if code := status(t, s, ep.method, ep.path, owner, nil); code != 200 {
			t.Errorf("owner %s %s = %d, want 200", ep.method, ep.path, code)
		}
	}

	// Admin endpoints allow owner and admin, but reject member and secondary profiles.
	adminOnly := []struct{ method, path string }{
		{"GET", "/v1/admin/members"},
		{"GET", "/v1/admin/sessions"},
		{"GET", "/v1/admin/invitations"},
	}
	for _, ep := range adminOnly {
		for role, tok := range map[string]string{"member": member, "secondary": secondary} {
			if code := status(t, s, ep.method, ep.path, tok, nil); code != 403 {
				t.Errorf("%s %s %s = %d, want 403", role, ep.method, ep.path, code)
			}
		}
		for role, tok := range map[string]string{"owner": owner, "admin": admin} {
			if code := status(t, s, ep.method, ep.path, tok, nil); code != 200 {
				t.Errorf("%s %s %s = %d, want 200", role, ep.method, ep.path, code)
			}
		}
	}
}

func TestRestrictedAdminCompatAndMCPNowPlayingRedaction(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	s, owner := th.s, th.owner.AccessToken
	on := true
	if code := status(t, s, "PUT", "/v1/admin/settings/integrations", owner, IntegrationSettingsEdit{CompatibleRoutes: &on, Assistants: &on}); code != 200 {
		t.Fatalf("enabling integrations answered %d", code)
	}

	// Create an admin restricted to shows only (excluded from movies library where Heat lives).
	adm := addMember(t, s, owner, "scopedadm", "admin")
	allLibs := false
	showsLib := []string{th.libs["shows"].PublicID}
	if w := call(t, s, "PATCH", "/v1/admin/members/"+adm.ID, owner, MemberEdit{AllLibraries: &allLibs, Libraries: &showsLib}, nil); w.Code != 200 {
		t.Fatalf("restricting admin libraries answered %d: %s", w.Code, w.Body)
	}
	admToken := signInAs(t, s, "scopedadm", testPassword, 41).AccessToken

	var appPass KeyCreated
	if w := call(t, s, "POST", "/v1/me/app-passwords", admToken, KeyCreate{Name: "Tool"}, &appPass); w.Code != 200 {
		t.Fatalf("creating admin app password answered %d: %s", w.Code, w.Body)
	}

	// Owner starts playing a movie from the movies library (which scopedadm cannot see).
	code, _ := th.start(owner, "", PlaybackStart{ItemID: th.film})
	if code != 201 {
		t.Fatalf("owner starting film answered %d", code)
	}

	// 1. Jellyfin-compatible /Sessions via app password must list the stream but redact NowPlayingItem.
	toolHdr := map[string]string{"X-Emby-Authorization": `MediaBrowser Client="Test", Device="Test", DeviceId="d1", Version="1.0"`}
	authCode, loginObj, _ := compatCall(s, "POST", "/Users/AuthenticateByName",
		`{"Username":"scopedadm","Pw":"`+appPass.Secret+`"}`, toolHdr)
	if authCode != 200 {
		t.Fatalf("compat auth answered %d: %v", authCode, loginObj)
	}
	toolToken, _ := loginObj["AccessToken"].(string)
	sessHdr := map[string]string{"X-Emby-Authorization": toolHdr["X-Emby-Authorization"] + `, Token="` + toolToken + `"`}
	sCode, _, list := compatCall(s, "GET", "/Sessions", "", sessHdr)
	rawCompat, _ := json.Marshal(list)
	if sCode != 200 || len(list) != 1 {
		t.Fatalf("restricted admin /Sessions answered %d len=%d: %s", sCode, len(list), rawCompat)
	}
	if strings.Contains(string(rawCompat), "Heat") || strings.Contains(string(rawCompat), "NowPlayingItem") {
		t.Errorf("restricted admin /Sessions leaked restricted library title: %s", rawCompat)
	}

	// 2. MCP now_playing via restricted admin's personal token must also redact the hidden title.
	var admKey KeyCreated
	if w := call(t, s, "POST", "/v1/me/tokens", admToken, KeyCreate{Name: "AdmMCP", Scopes: []string{"read", "admin"}}, &admKey); w.Code != 200 {
		t.Fatalf("creating admin personal token answered %d: %s", w.Code, w.Body)
	}
	text, failed := toolCall(t, s, admKey.Secret, "now_playing", nil)
	if failed {
		t.Fatalf("MCP now_playing failed: %s", text)
	}
	if strings.Contains(text, "Heat") || strings.Contains(text, th.film) {
		t.Errorf("restricted admin MCP now_playing leaked restricted library title: %s", text)
	}
}

func TestScanChangedPathEnumerationOracleBlocked(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	s, owner := th.s, th.owner.AccessToken
	on := true
	if code := status(t, s, "PUT", "/v1/admin/settings/integrations", owner, IntegrationSettingsEdit{Assistants: &on}); code != 200 {
		t.Fatalf("enabling assistants answered %d", code)
	}

	addMember(t, s, owner, "probe", "member")
	memToken := signInAs(t, s, "probe", testPassword, 42).AccessToken
	var memKey KeyCreated
	if w := call(t, s, "POST", "/v1/me/tokens", memToken, KeyCreate{Name: "ReadOnly", Scopes: []string{"read"}}, &memKey); w.Code != 200 {
		t.Fatalf("creating member read token answered %d: %s", w.Code, w.Body)
	}
	var ownerReadKey KeyCreated
	if w := call(t, s, "POST", "/v1/admin/api-keys", owner, KeyCreate{Name: "OwnerRead", Scopes: []string{"read"}}, &ownerReadKey); w.Code != 200 {
		t.Fatalf("creating owner read key answered %d: %s", w.Code, w.Body)
	}
	var ownerLibKey KeyCreated
	if w := call(t, s, "POST", "/v1/admin/api-keys", owner, KeyCreate{Name: "OwnerLib", Scopes: []string{"read", "library"}}, &ownerLibKey); w.Code != 200 {
		t.Fatalf("creating owner library key answered %d: %s", w.Code, w.Body)
	}

	realPath := filepath.Join(th.libs["movies"].Paths[0].Path, "Heat (1995).mkv")
	fakePath := "/definitely/not/a/library/path.mkv"

	// Neither a member nor an owner read-only key may distinguish existing vs non-existing library folders.
	for name, key := range map[string]string{"member_read": memKey.Secret, "owner_read": ownerReadKey.Secret} {
		realText, realFailed := toolCall(t, s, key, "report_changed_files", map[string]any{"paths": realPath})
		fakeText, fakeFailed := toolCall(t, s, key, "report_changed_files", map[string]any{"paths": fakePath})
		if !realFailed || !fakeFailed {
			t.Errorf("%s oracle leak: realFailed=%v (%s) fakeFailed=%v (%s)", name, realFailed, realText, fakeFailed, fakeText)
		}
		if realText != fakeText {
			t.Errorf("%s oracle response differed: real=%q fake=%q", name, realText, fakeText)
		}
	}

	// More than 1,000 paths in MCP report_changed_files is rejected cleanly.
	many := strings.Repeat("/tmp/a.mkv\n", 1001)
	if text, failed := toolCall(t, s, ownerLibKey.Secret, "report_changed_files", map[string]any{"paths": many}); !failed {
		t.Errorf("MCP report_changed_files accepted >1000 paths: %s", text)
	}
}

func TestAdminCannotReadInternalJobs(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	addMember(t, s, owner, "adm", "admin")
	admin := signInAs(t, s, "adm", testPassword, 43).AccessToken

	done := make(chan struct{})
	s.jobs.Register(jobs.Kind{Name: "test_internal_only", Access: jobs.Internal, Run: func(context.Context, jobs.Work) error {
		close(done)
		return nil
	}})
	job, err := s.jobs.Start(context.Background(), "test_internal_only", jobs.Request{Target: jobs.Target{Library: "lib_1"}})
	if err != nil {
		t.Fatalf("starting internal job: %v", err)
	}
	<-done

	if code := status(t, s, "GET", "/v1/jobs/"+job.PublicID, owner, nil); code != 200 {
		t.Fatalf("owner reading internal job answered %d, want 200", code)
	}
	if code := status(t, s, "GET", "/v1/jobs/"+job.PublicID, admin, nil); code != 404 {
		t.Errorf("admin reading internal job answered %d, want 404", code)
	}
	if code := status(t, s, "GET", "/v1/jobs/"+job.PublicID+"/failures", admin, nil); code != 404 {
		t.Errorf("admin reading internal job failures answered %d, want 404", code)
	}
}

func TestDvrProgrammeHidesUnseenRecording(t *testing.T) {
	t.Parallel()
	s, owner, _ := recordable(t)
	late := programmeID(t, s, owner, "Late News")

	// Owner books the programme; this ensures the Recorded TV library exists.
	var booked DvrRecording
	if w := call(t, s, "POST", "/v1/dvr/recordings", owner, DvrRecordingBook{Programme: late}, &booked); w.Code != 200 {
		t.Fatalf("booking programme answered %d: %s", w.Code, w.Body)
	}

	// Create a member with Live TV enabled, but allLibraries=false (no access to Recorded TV library).
	mem := addMember(t, s, owner, "viewer", "member")
	allLibs := false
	noLibs := []string{}
	if w := call(t, s, "PATCH", "/v1/admin/members/"+mem.ID, owner, MemberEdit{AllLibraries: &allLibs, Libraries: &noLibs}, nil); w.Code != 200 {
		t.Fatalf("restricting member libraries answered %d: %s", w.Code, w.Body)
	}
	memToken := signInAs(t, s, "viewer", testPassword, 44).AccessToken

	// Owner sees the recording on GET /v1/live/programmes/{id}.
	ownerProg := get[LiveProgrammeDetail](t, s, owner, "/v1/live/programmes/"+late)
	if ownerProg.Recording == nil || ownerProg.Recording.ID != booked.ID {
		t.Fatalf("owner programme detail missing booking: %+v", ownerProg.Recording)
	}

	// Member without Recorded TV access can still see the guide slot, but MUST NOT see owner's booking.
	memProg := get[LiveProgrammeDetail](t, s, memToken, "/v1/live/programmes/"+late)
	if memProg.Recording != nil {
		t.Errorf("restricted member saw another profile's DVR recording on programme detail: %+v", memProg.Recording)
	}
}

func TestOwnerOnlyAwayBlocksAllPublicSessionRoutes(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	clock := newRigClock(time.Now().UTC())
	s.setClock(clock.Now)
	ownerSess := onMain(t, s, setup(t, s))
	owner := ownerSess.AccessToken

	addMember(t, s, owner, "sam", "member")
	var samSignIn SignInResponse
	if w := sent(t, s, atHome, "POST", "/v1/auth/sign-in", "", SignInRequest{Username: "sam", Password: testPassword, Device: device(60)}, &samSignIn); w.Code != 200 {
		t.Fatalf("member sign-in at home answered %d: %s", w.Code, w.Body)
	}
	samOnMain := onMain(t, s, samSignIn)

	// Enable 2FA on sam and create a pending 2FA challenge at home before policy switch.
	var tfSetup TwoFactorSetup
	if w := call(t, s, "POST", "/v1/me/two-factor", samOnMain.AccessToken, TwoFactorEnrol{CurrentPassword: testPassword}, &tfSetup); w.Code != 200 {
		t.Fatalf("2FA enrol answered %d: %s", w.Code, w.Body)
	}
	secret, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(tfSetup.Secret)
	if err != nil {
		t.Fatal(err)
	}
	totp := func() string { return auth.TOTPCode(secret, auth.TOTPStep(clock.Now())) }
	if w := call(t, s, "POST", "/v1/me/two-factor/confirm", samOnMain.AccessToken, TwoFactorVerify{Code: totp()}, nil); w.Code != 200 {
		t.Fatalf("2FA confirm answered %d: %s", w.Code, w.Body)
	}
	clock.Add(31 * time.Second)
	var samChallenged SignInResponse
	sam2FAReq := SignInRequest{Username: "sam", Password: testPassword, Device: device(61)}
	if w := sent(t, s, atHome, "POST", "/v1/auth/sign-in", "", sam2FAReq, &samChallenged); w.Code != 200 || samChallenged.Challenge == nil {
		t.Fatalf("member 2FA sign-in answered %d: %+v", w.Code, samChallenged)
	}

	// Create and approve a TV code for sam at home before policy switch.
	var tvStarted CodeStarted
	if w := sent(t, s, atHome, "POST", "/v1/auth/codes", "", CodeStart{Device: device(62)}, &tvStarted); w.Code != 200 {
		t.Fatalf("TV code start answered %d: %s", w.Code, w.Body)
	}
	if w := sent(t, s, atHome, "POST", "/v1/auth/codes/"+tvStarted.Code+"/approve", samOnMain.AccessToken, CodeDecision{}, nil); w.Code != 204 {
		t.Fatalf("TV code approve answered %d: %s", w.Code, w.Body)
	}

	// Create an open invitation.
	var inv Invitation
	if w := call(t, s, "POST", "/v1/admin/invitations", owner, InvitationCreate{Role: "member", AllLibraries: new(true)}, &inv); w.Code != 200 {
		t.Fatalf("creating invitation answered %d: %s", w.Code, w.Body)
	}

	// Turn on owner-only away policy (Standard remote security so away requests reach the handlers).
	saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
		v.RemoteAccess = "on"
		v.RemoteSecurity = "standard"
		v.SignInFromOutside = "owner"
	})

	// 1. Refresh away for member -> 403 owner_only_away, refresh token NOT consumed!
	refreshReq := RefreshRequest{RefreshToken: samSignIn.Session.RefreshToken, InstallationID: device(60).InstallationID, RequestID: "req_away_1"}
	if w := sent(t, s, away, "POST", "/v1/auth/refresh", "", refreshReq, nil); w.Code != 403 || !strings.Contains(w.Body.String(), "owner_only_away") {
		t.Errorf("member away refresh = %d %s, want 403 owner_only_away", w.Code, w.Body)
	}
	if w := sent(t, s, atHome, "POST", "/v1/auth/refresh", "", refreshReq, nil); w.Code != 200 {
		t.Errorf("member home refresh after away refusal = %d %s, want 200 (token must not be burned)", w.Code, w.Body)
	}

	// Owner refresh away still succeeds.
	ownerSignIn := signIn(t, s, 63)
	ownerRefresh := RefreshRequest{RefreshToken: ownerSignIn.Session.RefreshToken, InstallationID: device(63).InstallationID, RequestID: "req_owner_1"}
	if w := sent(t, s, away, "POST", "/v1/auth/refresh", "", ownerRefresh, nil); w.Code != 200 {
		t.Errorf("owner away refresh = %d %s, want 200", w.Code, w.Body)
	}

	// 2. 2FA finish away for member -> 403 owner_only_away, challenge NOT consumed!
	tfReq := TwoFactorFinish{Challenge: samChallenged.Challenge.Token, Code: totp()}
	if w := sent(t, s, away, "POST", "/v1/auth/two-factor", "", tfReq, nil); w.Code != 403 || !strings.Contains(w.Body.String(), "owner_only_away") {
		t.Errorf("member away 2FA finish = %d %s, want 403 owner_only_away", w.Code, w.Body)
	}
	if w := sent(t, s, atHome, "POST", "/v1/auth/two-factor", "", tfReq, nil); w.Code != 200 {
		t.Errorf("member home 2FA finish after away refusal = %d %s, want 200", w.Code, w.Body)
	}

	// 3. TV code collect away for member -> 403 owner_only_away, poll secret NOT consumed!
	tvReq := CodeCollect{DeviceSecret: tvStarted.DeviceSecret}
	if w := sent(t, s, away, "POST", "/v1/auth/codes/"+tvStarted.Code+"/redeem", "", tvReq, nil); w.Code != 403 || !strings.Contains(w.Body.String(), "owner_only_away") {
		t.Errorf("member away TV redeem = %d %s, want 403 owner_only_away", w.Code, w.Body)
	}
	if w := sent(t, s, atHome, "POST", "/v1/auth/codes/"+tvStarted.Code+"/redeem", "", tvReq, nil); w.Code != 200 {
		t.Errorf("member home TV redeem after away refusal = %d %s, want 200", w.Code, w.Body)
	}

	// 4. Invitation accept away -> 403 owner_only_away, invitation NOT consumed!
	invReq := InvitationAccept{Username: "newbie", Password: testPassword, Device: device(64)}
	if w := sent(t, s, away, "POST", "/v1/auth/invitations/"+inv.Code+"/accept", "", invReq, nil); w.Code != 403 || !strings.Contains(w.Body.String(), "owner_only_away") {
		t.Errorf("away invitation accept = %d %s, want 403 owner_only_away", w.Code, w.Body)
	}
	if w := sent(t, s, atHome, "POST", "/v1/auth/invitations/"+inv.Code+"/accept", "", invReq, nil); w.Code != 200 {
		t.Errorf("home invitation accept after away refusal = %d %s, want 200", w.Code, w.Body)
	}
}

func TestAPIKeyCannotDisablePinRecheckPreference(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken

	var key KeyCreated
	if w := call(t, s, "POST", "/v1/admin/api-keys", owner, KeyCreate{Name: "PlaybackKey", Scopes: []string{"playback", "admin"}}, &key); w.Code != 200 {
		t.Fatalf("creating key answered %d: %s", w.Code, w.Body)
	}
	for _, body := range []PreferencesEdit{
		{Scope: "profile-server", DeviceClass: "web", Values: map[string]any{"security.askPinForSensitiveSettings": false}},
		{Scope: "profile-server", DeviceClass: "web", Values: map[string]any{"security.askPinForSensitiveSettings": nil}},
	} {
		w := call(t, s, "PATCH", "/v1/preferences", key.Secret, body, nil)
		if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "session_required") {
			t.Errorf("API key PATCH %+v = %d %s, want 403 session_required", body.Values, w.Code, w.Body)
		}
	}
}

func TestAccountUnavailableReturns403AndStopsLiveRecheck(t *testing.T) {
	t.Parallel()
	b := newBookShelf(t)
	s, owner := b.s, b.owner.AccessToken
	mem := addMember(t, s, owner, "disableduser", "member")
	memSess := signInAs(t, s, "disableduser", testPassword, 70)
	nineteen := b.find(db.KindBook, "Nineteen")

	var book BookAnswer
	if w := sent(t, s, atHome, "GET", "/v1/items/"+nineteen+"/book", memSess.AccessToken, nil, &book); w.Code != 200 {
		t.Fatalf("opening book answered %d: %s", w.Code, w.Body)
	}
	partURL := book.MediaURL + "/parts/OEBPS/text/chapter%201.xhtml"

	// Disable the member account directly in DB without revoking existing token to exercise AccountOpen paths.
	disabled := true
	if w := call(t, s, "PATCH", "/v1/admin/members/"+mem.ID, owner, MemberEdit{Disabled: &disabled}, nil); w.Code != 200 {
		t.Fatalf("disabling member answered %d: %s", w.Code, w.Body)
	}

	// Book media URL must answer 403 or 404, never 500.
	if w := sent(t, s, atHome, "GET", partURL, "", nil, nil); w.Code == http.StatusInternalServerError {
		t.Errorf("disabled account book media GET answered 500: %s", w.Body)
	}

	// Background live viewing recheck must return (false, nil) to stop the stream for a disabled account.
	account, err := s.db.Member(context.Background(), mem.ID)
	if err != nil {
		t.Fatal(err)
	}
	ok, err := s.liveViewingAllowed(context.Background(), live.Viewing{UserID: account.ID, ProfileID: 1, ChannelID: "ch_none"})
	if err != nil || ok {
		t.Errorf("liveViewingAllowed for disabled account = (%v, %v), want (false, nil)", ok, err)
	}

	// Switching SignInFromOutside to "owner" stops an active away member live viewing on recheck.
	enabled := false
	if w := call(t, s, "PATCH", "/v1/admin/members/"+mem.ID, owner, MemberEdit{Disabled: &enabled}, nil); w.Code != 200 {
		t.Fatalf("re-enabling member answered %d: %s", w.Code, w.Body)
	}
	saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
		v.RemoteAccess = "on"
		v.RemoteSecurity = "standard"
		v.SignInFromOutside = "owner"
	})
	ok, err = s.liveViewingAllowed(context.Background(), live.Viewing{UserID: account.ID, ProfileID: 1, ChannelID: "ch_none", Away: true})
	if err != nil || ok {
		t.Errorf("liveViewingAllowed for away member under owner_only_away = (%v, %v), want (false, nil)", ok, err)
	}
}

func TestHostileInputValidationAndHeaderInjection(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken

	// 1. Path traversal probes on public artwork and live stream endpoints.
	for _, p := range []string{
		"/v1/images/..%2F..%2Fetc%2Fpasswd",
		"/v1/images/..%5C..%5Cetc%5Cpasswd",
		"/v1/live/streams/bogusgrant/..%2F..%2Fetc%2Fpasswd",
		"/v1/downloads/bogusgrant/..%2F..%2Fetc%2Fpasswd",
	} {
		if w := call(t, s, "GET", p, "", nil, nil); w.Code != http.StatusNotFound {
			t.Errorf("traversal GET %s = %d, want 404", p, w.Code)
		}
	}

	// 2. CRLF / control-char injection in LiveSource UserAgent / Referer is refused with 400.
	for _, bad := range []live.LiveSourceConfig{
		{PlaylistURL: "https://example.test/list.m3u", UserAgent: "Good\r\nX-Injected: 1"},
		{PlaylistURL: "https://example.test/list.m3u", Referer: "https://ok.test/\nEvil: 1"},
		{PlaylistURL: "https://example.test/list.m3u", UserAgent: strings.Repeat("A", 513)},
	} {
		w := call(t, s, "POST", "/v1/admin/live/sources", owner, LiveSourceSave{
			Kind: "playlist", Name: new("BadHeader"), Config: &bad,
		}, nil)
		if w.Code != http.StatusBadRequest {
			t.Errorf("LiveSourceSave with hostile header %+v = %d, want 400", bad, w.Code)
		}
	}

	// 3. Oversized JSON body (> maxBody) is refused with 413 body_too_large.
	huge := `{"name":"` + strings.Repeat("x", maxBody+64) + `"}`
	req := httptest.NewRequest("POST", "/v1/profiles", strings.NewReader(huge))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+owner)
	if w := serve(s, req); w.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("oversized JSON body = %d, want 413", w.Code)
	}

	// 4. Trailing second JSON value is refused with 400.
	dup := httptest.NewRequest("POST", "/v1/profiles", strings.NewReader(`{"name":"A"}{"name":"B"}`))
	dup.Header.Set("Content-Type", "application/json")
	dup.Header.Set("Authorization", "Bearer "+owner)
	if w := serve(s, dup); w.Code != http.StatusBadRequest {
		t.Errorf("multi-value JSON body = %d, want 400", w.Code)
	}

	// 5. Over-limit tags ?ids= (>200 entries) is refused with 400.
	manyIDs := strings.Repeat("tag_1,", 201) + "tag_2"
	if code := status(t, s, "GET", "/v1/tags?ids="+manyIDs, owner, nil); code != http.StatusBadRequest {
		t.Errorf("GET /v1/tags with 202 ids = %d, want 400", code)
	}

	// 6. CORS rejects CRLF or untrusted origins (never reflects untrusted Origin).
	corsReq := httptest.NewRequest("OPTIONS", "/v1/system", nil)
	corsReq.Header.Set("Origin", "https://evil.example")
	corsReq.Header.Set("Access-Control-Request-Method", "GET")
	w := serve(s, corsReq)
	if got := w.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Errorf("untrusted CORS origin reflected: %q", got)
	}
}
