package api

import (
	"context"
	"net/http"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// TestRestrictedAdminActivitySessionsAndTags verifies restricted-admin visibility invariants:
//   - Account-level rating (maxRatingAge, allowUnrated) and blockedLabels limits are enforced
//     for restricted admins across GET /v1/admin/sessions, streamsSeenBy (compat/MCP),
//     GET /v1/admin/play-history (including ?text= search), and GET /v1/admin/play-history/summary.
//   - GET /v1/tags (and ?ids=...) filters out tags from hidden libraries, over-rating items,
//     and blocked labels for restricted admins while keeping all tags visible to unrestricted
//     admins and the owner.
func TestRestrictedAdminActivitySessionsAndTags(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	ctx := context.Background()
	owner := th.owner.AccessToken

	// Rate film ("Heat") as R (17) with a label "adult-only", and rate episode 0 ("Secrets") as TV-G (0) with label "family-safe".
	patchMeta := func(itemID string, body map[string]any) {
		t.Helper()
		metaGet := call(t, th.s, "GET", "/v1/admin/items/"+itemID+"/metadata", owner, nil, nil)
		req := newRequest("PATCH", "/v1/admin/items/"+itemID+"/metadata", owner, body)
		req.Header.Set("If-Match", metaGet.Header().Get("ETag"))
		if w := serve(th.s, req); w.Code != 200 {
			t.Fatalf("edit metadata %s: %d %s", itemID, w.Code, w.Body)
		}
	}
	patchMeta(th.film, map[string]any{"contentRating": "R", "labels": []string{"adult-only"}})
	patchMeta(th.eps[0], map[string]any{"contentRating": "TV-G", "labels": []string{"family-safe"}})
	patchMeta(th.song, map[string]any{"labels": []string{"music-only-tag"}})

	allTags := get[TagPage](t, th.s, owner, "/v1/tags?limit=200").Items
	tagByName := map[string]string{}
	for _, tg := range allTags {
		tagByName[tg.Name] = tg.ID
	}
	adultTagID := tagByName["adult-only"]
	familyTagID := tagByName["family-safe"]
	musicTagID := tagByName["music-only-tag"]
	if adultTagID == "" || familyTagID == "" || musicTagID == "" {
		t.Fatalf("missing expected tags in %+v", tagByName)
	}

	// Create three admins:
	//   1) fullAdmin: unrestricted
	//   2) ratedAdmin: all libraries, maxRatingAge=13 (hides R film, allows TV-G episode)
	//   3) labelLibAdmin: restricted to Movies + TV libraries and blockedLabels=[adult-only]
	_ = addMember(t, th.s, owner, "fulladmin", "admin")
	ratedAdmin := addMember(t, th.s, owner, "ratedadmin", "admin")
	labelLibAdmin := addMember(t, th.s, owner, "labellibadmin", "admin")
	member := addMember(t, th.s, owner, "viewer", "member")

	limRated := noLimits()
	limRated.MaxRatingAge = new(13)
	limRated.AllowUnrated = false
	hold(t, th.s, owner, ratedAdmin.ID, limRated)

	limLabel := noLimits()
	limLabel.BlockedLabels = []string{adultTagID}
	hold(t, th.s, owner, labelLibAdmin.ID, limLabel)
	moviesAndShows, no := []string{th.libs[db.LibraryMovies].PublicID, th.libs[db.LibraryShows].PublicID}, false
	if code := status(t, th.s, "PATCH", "/v1/admin/members/"+labelLibAdmin.ID, owner, MemberEdit{AllLibraries: &no, Libraries: &moviesAndShows}); code != 200 {
		t.Fatalf("restrict labelLibAdmin libraries: %d", code)
	}
	_ = member

	fullTok := signInAs(t, th.s, "fulladmin", testPassword, 80).AccessToken
	ratedTok := signInAs(t, th.s, "ratedadmin", testPassword, 81).AccessToken
	labelLibTok := signInAs(t, th.s, "labellibadmin", testPassword, 82).AccessToken
	viewerTok := signInAs(t, th.s, "viewer", testPassword, 83).AccessToken

	// Record finished plays for both the R-rated film and the TV-G episode, plus start an active R-rated stream.
	finishPlay := func(tok, itemID string) {
		sess := th.play(tok, itemID)
		status(t, th.s, "DELETE", "/v1/playback/sessions/"+sess.ID, tok, PlaybackStop{PositionMs: ptr(hour)})
	}
	finishPlay(viewerTok, th.film)
	finishPlay(owner, th.eps[0])
	activeFilm := th.play(viewerTok, th.film)
	defer status(t, th.s, "DELETE", "/v1/playback/sessions/"+activeFilm.ID, viewerTok, PlaybackStop{})

	// 1. GET /v1/tags: unrestricted admin sees all tags; restricted admins never see hidden-library,
	// blocked-label, or over-rating-only tags.
	tagSet := func(tok string) map[string]bool {
		out := map[string]bool{}
		for _, tg := range get[TagPage](t, th.s, tok, "/v1/tags?limit=200").Items {
			out[tg.ID] = true
		}
		return out
	}
	fullSet := tagSet(fullTok)
	if !fullSet[adultTagID] || !fullSet[familyTagID] || !fullSet[musicTagID] {
		t.Fatalf("unrestricted admin missing tags: %+v", fullSet)
	}
	ratedSet := tagSet(ratedTok)
	if ratedSet[adultTagID] || !ratedSet[familyTagID] {
		t.Fatalf("rating-restricted admin tags leaked adultTag or hid familyTag: %+v", ratedSet)
	}
	labelLibSet := tagSet(labelLibTok)
	if labelLibSet[adultTagID] || labelLibSet[musicTagID] || !labelLibSet[familyTagID] {
		t.Fatalf("library/label-restricted admin tags leaked hidden tag: %+v", labelLibSet)
	}
	// Selected ?ids= lookup must also filter hidden tags for restricted admins.
	sel := get[TagPage](t, th.s, labelLibTok, "/v1/tags?ids="+adultTagID+","+musicTagID+","+familyTagID)
	if len(sel.Items) != 1 || sel.Items[0].ID != familyTagID {
		t.Fatalf("selected tags for restricted admin leaked hidden tags: %+v", sel.Items)
	}

	// 2. GET /v1/admin/sessions & streamsSeenBy: both restricted admins see the stream entry
	// with title/itemId/image withheld, whereas fullAdmin and owner see "Heat".
	for name, tok := range map[string]string{"ratedAdmin": ratedTok, "labelLibAdmin": labelLibTok} {
		sessions := get[Page[NowPlaying]](t, th.s, tok, "/v1/admin/sessions").Items
		if len(sessions) != 1 {
			t.Fatalf("%s sessions count = %d, want 1", name, len(sessions))
		}
		if sessions[0].Title != "" || sessions[0].ItemID != "" || sessions[0].Image != "" {
			t.Errorf("%s leaked restricted active session details: %+v", name, sessions[0])
		}
		seen, err := th.s.streamsSeenBy(ctx, viewerOfToken(t, th.s, tok), true)
		if err != nil {
			t.Fatal(err)
		}
		if len(seen) != 1 || seen[0].Visible || seen[0].Title != "" {
			t.Errorf("%s streamsSeenBy leaked restricted stream: %+v", name, seen)
		}
	}
	if fullSessions := get[Page[NowPlaying]](t, th.s, fullTok, "/v1/admin/sessions").Items; len(fullSessions) != 1 || fullSessions[0].Title != "Heat" {
		t.Fatalf("unrestricted admin sessions = %+v, want Heat", fullSessions)
	}

	// 3. GET /v1/admin/play-history & ?text= & /summary: restricted admins see the R-rated play
	// withheld, get 0 results for ?text=Heat (no search oracle), get Totals == nil, and never
	// see "Heat" in summary Titles.
	for name, tok := range map[string]string{"ratedAdmin": ratedTok, "labelLibAdmin": labelLibTok} {
		plays := get[Page[PlayEntry]](t, th.s, tok, "/v1/admin/play-history").Items
		if len(plays) != 2 {
			t.Fatalf("%s play-history len = %d, want 2", name, len(plays))
		}
		withheldCount, visibleSecrets := 0, 0
		for _, p := range plays {
			if p.Withheld {
				withheldCount++
				if p.Title != "" || p.ItemID != "" || p.Image != "" || p.LibraryID != "" || p.LibraryName != "" {
					t.Errorf("%s withheld play still exposed fields: %+v", name, p)
				}
			} else if p.Title == "Secrets" {
				visibleSecrets++
			} else {
				t.Errorf("%s unexpected visible play: %+v", name, p)
			}
		}
		if withheldCount != 1 || visibleSecrets != 1 {
			t.Errorf("%s expected 1 withheld + 1 visible Secrets, got withheld=%d secrets=%d", name, withheldCount, visibleSecrets)
		}
		if searched := get[Page[PlayEntry]](t, th.s, tok, "/v1/admin/play-history?text=Heat").Items; len(searched) != 0 {
			t.Errorf("%s ?text=Heat search leaked restricted play: %+v", name, searched)
		}
		if searchedOK := get[Page[PlayEntry]](t, th.s, tok, "/v1/admin/play-history?text=Secrets").Items; len(searchedOK) != 1 {
			t.Errorf("%s ?text=Secrets returned %d items, want 1", name, len(searchedOK))
		}
		summary := get[PlaySummary](t, th.s, tok, "/v1/admin/play-history/summary")
		if summary.Totals != nil {
			t.Errorf("%s restricted admin summary exposed server-wide Totals: %+v", name, summary.Totals)
		}
		if len(summary.Titles) != 1 || summary.Titles[0].Name != "Secrets" {
			t.Errorf("%s summary Titles = %+v, want only Secrets", name, summary.Titles)
		}
	}

	// 4. Property invariant: for every admin account, every exposed item ID and tag ID across
	// /v1/tags, /v1/admin/sessions, /v1/admin/play-history, /v1/admin/play-history/summary, and
	// streamsSeenBy must be visible under db.Viewer visibility.
	for name, tok := range map[string]string{"owner": owner, "fullAdmin": fullTok, "ratedAdmin": ratedTok, "labelLibAdmin": labelLibTok} {
		v := viewerOfToken(t, th.s, tok)
		for _, sess := range get[Page[NowPlaying]](t, th.s, tok, "/v1/admin/sessions").Items {
			if sess.ItemID != "" {
				if _, err := th.s.db.Item(ctx, v, sess.ItemID); err != nil {
					t.Errorf("%s /v1/admin/sessions exposed invisible item %s: %v", name, sess.ItemID, err)
				}
			}
		}
		for _, p := range get[Page[PlayEntry]](t, th.s, tok, "/v1/admin/play-history").Items {
			if p.ItemID != "" {
				if _, err := th.s.db.Item(ctx, v, p.ItemID); err != nil {
					t.Errorf("%s /v1/admin/play-history exposed invisible item %s: %v", name, p.ItemID, err)
				}
			}
		}
		for _, top := range get[PlaySummary](t, th.s, tok, "/v1/admin/play-history/summary").Titles {
			if top.ID != "" {
				if _, err := th.s.db.Item(ctx, v, top.ID); err != nil {
					t.Errorf("%s /v1/admin/play-history/summary exposed invisible item %s: %v", name, top.ID, err)
				}
			}
		}
		if name != "owner" {
			for _, tg := range get[TagPage](t, th.s, tok, "/v1/tags?limit=200").Items {
				res, err := th.s.db.Items(ctx, v, db.ItemQuery{Tag: tg.ID, Limit: 1, WithTotal: true})
				if err != nil {
					t.Fatal(err)
				}
				if res.Total == 0 {
					t.Errorf("%s /v1/tags exposed tag %q (%s) with 0 visible titles", name, tg.Name, tg.ID)
				}
			}
		}
	}
}

// TestRestrictedAndKidsProfileCannotApproveTVSignIn verifies TV sign-in approval restrictions:
// Kids and restricted non-primary profiles (and remembered-PIN stale primary sessions)
// cannot review or authorize persistent account-wide TV sign-in sessions.
func TestRestrictedAndKidsProfileCannotApproveTVSignIn(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	first := setup(t, s)
	mainID := first.Profiles[0].ID
	owner := onMain(t, s, first)

	// Lock the primary profile with a PIN and create both a restricted Kids profile and an
	// unrestricted non-primary profile.
	if code := status(t, s, "PUT", "/v1/profiles/"+mainID+"/pin", owner.AccessToken, ProfilePIN{PIN: "2468"}); code != 200 {
		t.Fatalf("set main PIN: %d", code)
	}
	var kid, sibling Profile
	call(t, s, "POST", "/v1/profiles", owner.AccessToken, ProfileCreate{Name: "Kids"}, &kid)
	call(t, s, "PUT", "/v1/profiles/"+kid.ID+"/restrictions", owner.AccessToken, map[string]any{"maxRatingAge": 7, "allowLiveTv": false}, nil)
	call(t, s, "POST", "/v1/profiles", owner.AccessToken, ProfileCreate{Name: "Sibling"}, &sibling)

	startTV := func(n int) CodeStarted {
		t.Helper()
		var out CodeStarted
		if w := call(t, s, "POST", "/v1/auth/codes", "", CodeStart{Device: device(n)}, &out); w.Code != 200 {
			t.Fatalf("start TV code: %d %s", w.Code, w.Body)
		}
		return out
	}

	// Neither Kids nor any non-primary profile can review, approve, or deny a TV code.
	for i, prof := range []Profile{kid, sibling} {
		var sess Session
		if w := call(t, s, "POST", "/v1/profiles/"+prof.ID+"/select", signIn(t, s, 90+i).Session.AccessToken, ProfileSelect{}, &sess); w.Code != 200 {
			t.Fatalf("select %s: %d %s", prof.Name, w.Code, w.Body)
		}
		tv := startTV(120 + i)
		if code := status(t, s, "GET", "/v1/auth/codes/"+tv.Code, sess.AccessToken, nil); code != http.StatusForbidden {
			t.Errorf("%s GET /v1/auth/codes/{id} = %d, want 403", prof.Name, code)
		}
		for _, deny := range []bool{false, true} {
			if code := status(t, s, "POST", "/v1/auth/codes/"+tv.Code+"/approve", sess.AccessToken, CodeDecision{Deny: deny}); code != http.StatusForbidden {
				t.Errorf("%s POST approve(deny=%v) = %d, want 403", prof.Name, deny, code)
			}
		}
		var res CodeResult
		if w := call(t, s, "POST", "/v1/auth/codes/"+tv.Code+"/redeem", "", CodeCollect{DeviceSecret: tv.DeviceSecret}, &res); w.Code != 200 || res.Status != "pending" || res.SignIn != nil {
			t.Fatalf("TV code after %s attempt = %d %+v, want pending", prof.Name, w.Code, res)
		}
	}

	// Primary profile entered via a remembered PIN (PINStale == true) must re-enter PIN to approve.
	dev := signIn(t, s, 95).Session
	var typed, remembered, fresh Session
	call(t, s, "POST", "/v1/profiles/"+mainID+"/select", dev.AccessToken, ProfileSelect{PIN: "2468", RememberPIN: true}, &typed)
	call(t, s, "POST", "/v1/profiles/"+mainID+"/select", typed.AccessToken, ProfileSelect{PINToken: typed.PINToken}, &remembered)
	tvStale := startTV(130)
	if w := call(t, s, "POST", "/v1/auth/codes/"+tvStale.Code+"/approve", remembered.AccessToken, CodeDecision{}, nil); w.Code != http.StatusForbidden {
		t.Fatalf("stale remembered-PIN primary approve = %d %s, want 403", w.Code, w.Body)
	}
	// Re-entering the primary PIN approves normally and mints a TV session.
	call(t, s, "POST", "/v1/profiles/"+mainID+"/select", remembered.AccessToken, ProfileSelect{PIN: "2468"}, &fresh)
	if code := status(t, s, "POST", "/v1/auth/codes/"+tvStale.Code+"/approve", fresh.AccessToken, CodeDecision{}); code != http.StatusNoContent {
		t.Fatalf("fresh primary approve = %d, want 204", code)
	}
	var res CodeResult
	if w := call(t, s, "POST", "/v1/auth/codes/"+tvStale.Code+"/redeem", "", CodeCollect{DeviceSecret: tvStale.DeviceSecret}, &res); w.Code != 200 || res.Status != "approved" || res.SignIn == nil {
		t.Fatalf("TV redeem after primary approval = %d %+v, want approved", w.Code, res)
	}
}
