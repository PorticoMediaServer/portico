package api

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/seed"
)

func memberCaps(m Member) db.AccountCaps {
	return db.AccountCaps{
		AllLibraries:   m.AllLibraries,
		Libraries:      m.Libraries,
		AllowDownloads: m.AllowDownloads,
		Limits: db.AccountLimits{
			HomeOnly:           m.Limits.HomeOnly,
			Hours:              m.Limits.ViewingHours,
			MaxRatingAge:       m.Limits.MaxRatingAge,
			AllowUnrated:       m.Limits.AllowUnrated,
			BlockedLabels:      m.Limits.BlockedLabels,
			MaxProfiles:        m.Limits.MaxProfiles,
			AllowWatchTogether: m.Limits.AllowWatchTogether,
			AllowTokens:        m.Limits.AllowTokens,
			AllowLiveTV:        m.Limits.AllowLiveTv,
		},
	}
}

func invitationCaps(i Invitation, allowDownloads bool) db.AccountCaps {
	return db.AccountCaps{
		AllLibraries:   i.AllLibraries,
		Libraries:      i.Libraries,
		AllowDownloads: allowDownloads,
		Limits: db.AccountLimits{
			HomeOnly:           i.Limits.HomeOnly,
			Hours:              i.Limits.ViewingHours,
			MaxRatingAge:       i.Limits.MaxRatingAge,
			AllowUnrated:       i.Limits.AllowUnrated,
			BlockedLabels:      i.Limits.BlockedLabels,
			MaxProfiles:        i.Limits.MaxProfiles,
			AllowWatchTogether: i.Limits.AllowWatchTogether,
			AllowTokens:        i.Limits.AllowTokens,
			AllowLiveTV:        i.Limits.AllowLiveTv,
		},
	}
}

func limitsPayload(l db.AccountLimits) map[string]any {
	labels := l.BlockedLabels
	if labels == nil {
		labels = []string{}
	}
	return map[string]any{
		"homeOnly":           l.HomeOnly,
		"viewingHours":       l.Hours,
		"maxRatingAge":       l.MaxRatingAge,
		"allowUnrated":       l.AllowUnrated,
		"blockedLabels":      labels,
		"allowWatchTogether": l.AllowWatchTogether,
		"allowTokens":        l.AllowTokens,
		"allowLiveTv":        l.AllowLiveTV,
	}
}

func TestAdminDelegationMonotonicityCounterexamples(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	// Pin the clock at 12:00 UTC before signing in so jumping to midday never expires the owner's token after 00:00 UTC.
	clock := newRigClock(s.now().UTC().Truncate(24 * 60 * 60 * 1e9).Add(12 * 60 * 60 * 1e9))
	s.setClock(clock.Now)
	owner := onMainProfile(t, s).AccessToken
	ctx := context.Background()
	if _, err := seed.Import(ctx, s.db, seed.Config{Seed: 5, Items: 200}, nil); err != nil {
		t.Fatal(err)
	}
	libs := get[Libraries](t, s, owner, "/v1/libraries").Items
	if len(libs) < 2 {
		t.Fatalf("expected at least 2 seeded libraries, got %d", len(libs))
	}
	libKids, libHidden := libs[0].ID, libs[1].ID
	labels, err := s.db.Tags(ctx, db.TagLabel)
	if err != nil || len(labels) < 2 {
		t.Fatalf("expected at least 2 labels, got %d (%v)", len(labels), err)
	}
	lblBlocked, lblExtra := labels[0].PublicID, labels[1].PublicID

	// Create a restricted non-owner admin.
	ada := addMember(t, s, owner, "ada", "admin")
	hours := &auth.ViewingHours{
		Timezone: "UTC",
		Windows:  []auth.ViewingWindow{{Days: []int{0, 1, 2, 3, 4, 5, 6}, StartMinute: 0, EndMinute: 23 * 60}},
	}
	age13 := 13
	allFalse, dlFalse := false, false
	kidsSlice := []string{libKids}
	adminLimits := db.AccountLimits{
		HomeOnly:           true,
		Hours:              hours,
		MaxRatingAge:       &age13,
		AllowUnrated:       false,
		BlockedLabels:      []string{lblBlocked},
		AllowWatchTogether: false,
		AllowTokens:        false,
		AllowLiveTV:        false,
	}
	var restrictedAda Member
	if w := call(t, s, "PATCH", "/v1/admin/members/"+ada.ID, owner, map[string]any{
		"allLibraries":   allFalse,
		"libraries":      kidsSlice,
		"allowDownloads": dlFalse,
		"limits":         limitsPayload(adminLimits),
	}, &restrictedAda); w.Code != 200 {
		t.Fatalf("restricting admin answered %d: %s", w.Code, w.Body)
	}
	// Sign in at home inside viewing hours (clock pinned to 12:00 UTC above).
	var signInRes SignInResponse
	if w := sent(t, s, atHome, "POST", "/v1/auth/sign-in", "", SignInRequest{Username: "ada", Password: testPassword, Device: device(1)}, &signInRes); w.Code != 200 {
		t.Fatalf("admin sign-in answered %d: %s", w.Code, w.Body)
	}
	var adminSess Session
	if w := sent(t, s, atHome, "POST", "/v1/profiles/"+signInRes.Profiles[0].ID+"/select", signInRes.Session.AccessToken, ProfileSelect{}, &adminSess); w.Code != 200 {
		t.Fatalf("admin select answered %d: %s", w.Code, w.Body)
	}
	admin := adminSess.AccessToken
	actorCaps := memberCaps(restrictedAda)

	// 1. POST /v1/admin/members MUST inherit restricted admin's ceiling (never all_libraries=1!).
	var created Member
	if w := sent(t, s, atHome, "POST", "/v1/admin/members", admin, MemberCreate{Username: "kid1", Password: testPassword}, &created); w.Code != 200 {
		t.Fatalf("restricted admin CreateMember answered %d: %s", w.Code, w.Body)
	}
	if !db.CapsWithin(memberCaps(created), actorCaps) {
		t.Fatalf("created member exceeded actor caps: got %+v actor %+v", created, restrictedAda)
	}
	if created.AllLibraries || !slices.Equal(created.Libraries, kidsSlice) || created.AllowDownloads ||
		!created.Limits.HomeOnly || created.Limits.MaxRatingAge == nil || *created.Limits.MaxRatingAge != 13 ||
		created.Limits.AllowUnrated || created.Limits.AllowLiveTv || created.Limits.AllowWatchTogether ||
		created.Limits.AllowTokens || !slices.Equal(created.Limits.BlockedLabels, []string{lblBlocked}) {
		t.Fatalf("created member did not inherit full restrictions: %+v", created)
	}

	// 2. PATCH /v1/admin/members/{id} MUST reject every widening vector with 403.
	wideningEdits := map[string]any{
		"allLibraries true":   map[string]any{"allLibraries": true},
		"hidden library":      map[string]any{"libraries": []string{libKids, libHidden}},
		"unknown library":     map[string]any{"libraries": []string{libKids, "lib_nonexistent"}},
		"allowDownloads true": map[string]any{"allowDownloads": true},
		"homeOnly false":      map[string]any{"limits": map[string]any{"homeOnly": false}},
		"maxRatingAge higher": map[string]any{"limits": map[string]any{"maxRatingAge": 16}},
		"maxRatingAge null":   map[string]any{"limits": map[string]any{"maxRatingAge": nil}},
		"allowUnrated true":   map[string]any{"limits": map[string]any{"allowUnrated": true}},
		"allowLiveTv true":    map[string]any{"limits": map[string]any{"allowLiveTv": true}},
		"allowWatchTogether":  map[string]any{"limits": map[string]any{"allowWatchTogether": true}},
		"allowTokens true":    map[string]any{"limits": map[string]any{"allowTokens": true}},
		"drop blockedLabel":   map[string]any{"limits": map[string]any{"blockedLabels": []string{}}},
		"viewingHours null":   map[string]any{"limits": map[string]any{"viewingHours": nil}},
		"viewingHours wider": map[string]any{"limits": map[string]any{
			"viewingHours": auth.ViewingHours{Timezone: "UTC", Windows: []auth.ViewingWindow{{Days: []int{0}, StartMinute: 0, EndMinute: 1440}}},
		}},
		"viewingHours shifted": map[string]any{"limits": map[string]any{
			"viewingHours": auth.ViewingHours{Timezone: "America/New_York", Windows: []auth.ViewingWindow{{Days: []int{1}, StartMinute: 0, EndMinute: 23 * 60}}},
		}},
	}
	for name, body := range wideningEdits {
		if w := sent(t, s, atHome, "PATCH", "/v1/admin/members/"+created.ID, admin, body, nil); w.Code != 403 {
			t.Errorf("PATCH member (%s) answered %d, want 403: %s", name, w.Code, w.Body)
		}
	}

	// Narrowing PATCH succeeds and stays <= actorCaps.
	var narrowed Member
	if w := sent(t, s, atHome, "PATCH", "/v1/admin/members/"+created.ID, admin, map[string]any{
		"libraries": []string{},
		"limits": map[string]any{
			"maxRatingAge":  7,
			"blockedLabels": []string{lblBlocked, lblExtra},
			"viewingHours":  auth.ViewingHours{Timezone: "UTC", Windows: []auth.ViewingWindow{{Days: []int{1}, StartMinute: 600, EndMinute: 960}}},
		},
	}, &narrowed); w.Code != 200 {
		t.Fatalf("narrowing PATCH member answered %d: %s", w.Code, w.Body)
	}
	if !db.CapsWithin(memberCaps(narrowed), actorCaps) {
		t.Fatalf("narrowed member violated monotonicity: %+v", narrowed)
	}

	// 3. POST /v1/admin/invitations with omitted fields defaults to actor's restricted set & limits.
	var inv Invitation
	if w := sent(t, s, atHome, "POST", "/v1/admin/invitations", admin, json.RawMessage(`{}`), &inv); w.Code != 200 {
		t.Fatalf("restricted admin CreateInvitation answered %d: %s", w.Code, w.Body)
	}
	if inv.AllLibraries || !slices.Equal(inv.Libraries, kidsSlice) || !inv.Limits.HomeOnly ||
		inv.Limits.MaxRatingAge == nil || *inv.Limits.MaxRatingAge != 13 || inv.Limits.AllowLiveTv {
		t.Fatalf("default invitation widened beyond restricted admin: %+v", inv)
	}
	// Accepting that invitation produces an account bounded by actorCaps (including AllowDownloads=false!).
	if w := sent(t, s, atHome, "POST", "/v1/auth/invitations/"+inv.Code+"/accept", "", InvitationAccept{
		Username: "joinedkid", Password: testPassword, Device: device(9),
	}, nil); w.Code != 200 {
		t.Fatalf("accepting restricted invitation answered %d: %s", w.Code, w.Body)
	}
	joined := memberNamed(t, s, owner, "joinedkid")
	if !db.CapsWithin(memberCaps(joined), actorCaps) || joined.AllowDownloads {
		t.Fatalf("accepted member escalated beyond restricted admin: %+v", joined)
	}

	// Explicit widening on POST /v1/admin/invitations MUST fail with 403.
	for name, body := range map[string]any{
		"allLibraries true":    map[string]any{"allLibraries": true},
		"hidden library":       map[string]any{"allLibraries": false, "libraries": []string{libHidden}},
		"omitted all + hidden": map[string]any{"libraries": []string{libHidden}},
		"homeOnly false":       map[string]any{"limits": map[string]any{"homeOnly": false}},
		"maxRatingAge null":    map[string]any{"limits": map[string]any{"maxRatingAge": nil}},
		"allowLiveTv true":     map[string]any{"limits": map[string]any{"allowLiveTv": true}},
		"drop blockedLabel":    map[string]any{"limits": map[string]any{"blockedLabels": []string{}}},
		"viewingHours null":    map[string]any{"limits": map[string]any{"viewingHours": nil}},
	} {
		if w := sent(t, s, atHome, "POST", "/v1/admin/invitations", admin, body, nil); w.Code != 403 {
			t.Errorf("POST invitation (%s) answered %d, want 403: %s", name, w.Code, w.Body)
		}
	}

	// PATCH /v1/admin/invitations/{id} widening returns 403; narrowing returns 200.
	var inv2 Invitation
	if w := sent(t, s, atHome, "POST", "/v1/admin/invitations", admin, json.RawMessage(`{}`), &inv2); w.Code != 200 {
		t.Fatalf("creating inv2 answered %d: %s", w.Code, w.Body)
	}
	for name, body := range map[string]any{
		"allLibraries true": map[string]any{"allLibraries": true},
		"hidden library":    map[string]any{"libraries": []string{libKids, libHidden}},
		"homeOnly false":    map[string]any{"limits": map[string]any{"homeOnly": false}},
		"allowLiveTv true":  map[string]any{"limits": map[string]any{"allowLiveTv": true}},
	} {
		if w := sent(t, s, atHome, "PATCH", "/v1/admin/invitations/"+inv2.ID, admin, body, nil); w.Code != 403 {
			t.Errorf("PATCH invitation (%s) answered %d, want 403: %s", name, w.Code, w.Body)
		}
	}
	if w := sent(t, s, atHome, "PATCH", "/v1/admin/invitations/"+inv2.ID, admin, map[string]any{
		"libraries": []string{},
		"limits":    map[string]any{"maxRatingAge": 7},
	}, &inv2); w.Code != 200 || inv2.Limits.MaxRatingAge == nil || *inv2.Limits.MaxRatingAge != 7 {
		t.Fatalf("narrowing PATCH invitation answered %d: %+v", w.Code, inv2)
	}

	// 4. Higher-privileged member & invitation created by owner cannot be edited, reset, deleted,
	// or have their hidden library IDs or open invitation codes leaked to restricted admin.
	vip := addMember(t, s, owner, "vip", "member")
	bothLibs := []string{libKids, libHidden}
	if w := call(t, s, "PATCH", "/v1/admin/members/"+vip.ID, owner, MemberEdit{AllLibraries: &allFalse, Libraries: &bothLibs}, nil); w.Code != 200 {
		t.Fatalf("configuring vip answered %d: %s", w.Code, w.Body)
	}
	var ownerInv Invitation
	if w := call(t, s, "POST", "/v1/admin/invitations", owner, InvitationCreate{Role: "member", AllLibraries: new(true)}, &ownerInv); w.Code != 200 {
		t.Fatalf("owner creating unrestricted invitation answered %d: %s", w.Code, w.Body)
	}

	// Restricted admin cannot edit, delete, reset password of, or touch profiles of vip.
	for name, req := range map[string]struct {
		method, path string
		body         any
	}{
		"patch vip notes":     {"PATCH", "/v1/admin/members/" + vip.ID, map[string]any{"notes": "hi"}},
		"patch vip libraries": {"PATCH", "/v1/admin/members/" + vip.ID, map[string]any{"libraries": kidsSlice}},
		"delete vip":          {"DELETE", "/v1/admin/members/" + vip.ID, nil},
		"reset vip password":  {"POST", "/v1/admin/members/" + vip.ID + "/password-reset", PasswordResetCreate{}},
		"patch owner inv":     {"PATCH", "/v1/admin/invitations/" + ownerInv.ID, map[string]any{"note": "hijack"}},
		"revoke owner inv":    {"DELETE", "/v1/admin/invitations/" + ownerInv.ID, nil},
	} {
		if w := sent(t, s, atHome, req.method, req.path, admin, req.body, nil); w.Code != 403 {
			t.Errorf("%s answered %d, want 403: %s", name, w.Code, w.Body)
		}
	}

	// Hidden library IDs MUST NOT leak in GET /v1/admin/members, GET /v1/admin/members/{id},
	// or GET /v1/admin/invitations, and owner's wider invitation code MUST NOT be listed.
	wMembers := sent(t, s, atHome, "GET", "/v1/admin/members", admin, nil, nil)
	if wMembers.Code != 200 || strings.Contains(wMembers.Body.String(), libHidden) {
		t.Errorf("GET /v1/admin/members leaked hidden library %s: code=%d body=%s", libHidden, wMembers.Code, wMembers.Body)
	}
	wVip := sent(t, s, atHome, "GET", "/v1/admin/members/"+vip.ID, admin, nil, nil)
	if wVip.Code != 200 || strings.Contains(wVip.Body.String(), libHidden) {
		t.Errorf("GET /v1/admin/members/{id} leaked hidden library %s: code=%d body=%s", libHidden, wVip.Code, wVip.Body)
	}
	wInvs := sent(t, s, atHome, "GET", "/v1/admin/invitations", admin, nil, nil)
	if wInvs.Code != 200 || strings.Contains(wInvs.Body.String(), ownerInv.ID) || strings.Contains(wInvs.Body.String(), ownerInv.Code) ||
		strings.Contains(wInvs.Body.String(), libHidden) {
		t.Errorf("GET /v1/admin/invitations leaked wider invitation or hidden library: code=%d body=%s", wInvs.Code, wInvs.Body)
	}
}

func TestAdminDelegationMonotonicityProperty(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	clock := newRigClock(s.now().UTC().Truncate(24 * 60 * 60 * 1e9).Add(12 * 60 * 60 * 1e9))
	s.setClock(clock.Now)
	owner := onMainProfile(t, s).AccessToken
	ctx := context.Background()
	if _, err := seed.Import(ctx, s.db, seed.Config{Seed: 9, Items: 250}, nil); err != nil {
		t.Fatal(err)
	}
	libItems := get[Libraries](t, s, owner, "/v1/libraries").Items
	if len(libItems) < 2 {
		t.Fatalf("need at least 2 libraries, got %d", len(libItems))
	}
	var libPool []string
	for i := 0; i < len(libItems) && i < 3; i++ {
		libPool = append(libPool, libItems[i].ID)
	}
	tagItems, err := s.db.Tags(ctx, db.TagLabel)
	if err != nil || len(tagItems) < 2 {
		t.Fatalf("need at least 2 labels, got %d (%v)", len(tagItems), err)
	}
	var labelPool []string
	for i := 0; i < len(tagItems) && i < 3; i++ {
		labelPool = append(labelPool, tagItems[i].PublicID)
	}

	rng := rand.New(rand.NewPCG(20261212, 777))
	// All test viewing hours keep the current weekday at 12:00 UTC open for the actor so the
	// actor's session stays usable during the API test, while varying other hours/days/timezones.
	today := int(clock.Now().UTC().Weekday())
	makeHours := func(actorMustBeOpenNow bool) *auth.ViewingHours {
		if rng.IntN(3) == 0 {
			return nil
		}
		// Pick windows across the week; if actorMustBeOpenNow, include today 10:00-14:00 UTC.
		windows := []auth.ViewingWindow{}
		if actorMustBeOpenNow {
			windows = append(windows, auth.ViewingWindow{Days: []int{today}, StartMinute: 10 * 60, EndMinute: 14 * 60})
		}
		extra := rng.IntN(3)
		for range extra {
			d := rng.IntN(7)
			start := (rng.IntN(12) * 2) * 60
			end := start + (1+rng.IntN(4))*60
			if end > 1440 {
				end = 1440
			}
			windows = append(windows, auth.ViewingWindow{Days: []int{d}, StartMinute: start, EndMinute: end})
		}
		if len(windows) == 0 {
			windows = append(windows, auth.ViewingWindow{Days: []int{today}, StartMinute: 11 * 60, EndMinute: 13 * 60})
		}
		tz := "UTC"
		if !actorMustBeOpenNow && rng.IntN(4) == 0 {
			tz = "America/Halifax"
		}
		return &auth.ViewingHours{Timezone: tz, Windows: windows}
	}
	randSub := func(pool []string) []string {
		out := []string{}
		for _, item := range pool {
			if rng.IntN(2) == 1 {
				out = append(out, item)
			}
		}
		return out
	}
	ages := []*int{nil, new(0), new(7), new(13), new(18)}
	genCap := func(isActor bool) db.AccountCaps {
		allLibs := rng.IntN(3) == 0
		var libs []string
		if !allLibs {
			libs = randSub(libPool)
		}
		return db.AccountCaps{
			AllLibraries:   allLibs,
			Libraries:      libs,
			AllowDownloads: rng.IntN(2) == 1,
			Limits: db.AccountLimits{
				HomeOnly:           rng.IntN(2) == 1,
				Hours:              makeHours(isActor),
				MaxRatingAge:       ages[rng.IntN(len(ages))],
				AllowUnrated:       rng.IntN(2) == 1,
				BlockedLabels:      randSub(labelPool),
				AllowWatchTogether: rng.IntN(2) == 1,
				AllowTokens:        rng.IntN(2) == 1,
				AllowLiveTV:        rng.IntN(2) == 1,
			},
		}
	}
	// Create a narrower-or-equal candidate half the time so we heavily exercise BOTH 200 and 403 branches.
	genRequested := func(actor db.AccountCaps) db.AccountCaps {
		if rng.IntN(2) == 0 {
			return genCap(false)
		}
		req := actor
		req.Limits = db.AccountLimits{
			HomeOnly:           actor.Limits.HomeOnly || rng.IntN(2) == 1,
			Hours:              actor.Limits.Hours,
			MaxRatingAge:       actor.Limits.MaxRatingAge,
			AllowUnrated:       actor.Limits.AllowUnrated && rng.IntN(2) == 1,
			BlockedLabels:      slices.Clone(actor.Limits.BlockedLabels),
			AllowWatchTogether: actor.Limits.AllowWatchTogether && rng.IntN(2) == 1,
			AllowTokens:        actor.Limits.AllowTokens && rng.IntN(2) == 1,
			AllowLiveTV:        actor.Limits.AllowLiveTV && rng.IntN(2) == 1,
		}
		if actor.AllLibraries {
			req.AllLibraries = rng.IntN(2) == 1
			if !req.AllLibraries {
				req.Libraries = randSub(libPool)
			}
		} else {
			req.AllLibraries = false
			req.Libraries = randSub(actor.Libraries)
		}
		req.AllowDownloads = actor.AllowDownloads && rng.IntN(2) == 1
		if actor.Limits.MaxRatingAge != nil && *actor.Limits.MaxRatingAge > 0 && rng.IntN(2) == 1 {
			lower := rng.IntN(*actor.Limits.MaxRatingAge + 1)
			req.Limits.MaxRatingAge = &lower
		} else if actor.Limits.MaxRatingAge == nil && rng.IntN(2) == 1 {
			req.Limits.MaxRatingAge = ages[rng.IntN(len(ages))]
			req.Limits.AllowUnrated = rng.IntN(2) == 1
		}
		if rng.IntN(2) == 1 {
			extra := labelPool[rng.IntN(len(labelPool))]
			if !slices.Contains(req.Limits.BlockedLabels, extra) {
				req.Limits.BlockedLabels = append(req.Limits.BlockedLabels, extra)
			}
		}
		return req
	}

	adm := addMember(t, s, owner, "propadmin", "admin")
	var accepted, rejected int
	for trial := range 60 {
		actorCap := genCap(true)
		libsArg := actorCap.Libraries
		if libsArg == nil {
			libsArg = []string{}
		}
		var savedAdmin Member
		if w := call(t, s, "PATCH", "/v1/admin/members/"+adm.ID, owner, map[string]any{
			"allLibraries":   actorCap.AllLibraries,
			"libraries":      libsArg,
			"allowDownloads": actorCap.AllowDownloads,
			"limits":         limitsPayload(actorCap.Limits),
		}, &savedAdmin); w.Code != 200 {
			t.Fatalf("trial %d: owner setting admin caps failed %d: %s", trial, w.Code, w.Body)
		}
		actorCap = memberCaps(savedAdmin)
		var in SignInResponse
		if w := sent(t, s, atHome, "POST", "/v1/auth/sign-in", "", SignInRequest{Username: "propadmin", Password: testPassword, Device: device(100 + trial)}, &in); w.Code != 200 {
			t.Fatalf("trial %d: admin sign-in failed %d: %s", trial, w.Code, w.Body)
		}
		var sess Session
		if w := sent(t, s, atHome, "POST", "/v1/profiles/"+in.Profiles[0].ID+"/select", in.Session.AccessToken, ProfileSelect{}, &sess); w.Code != 200 {
			t.Fatalf("trial %d: admin select failed %d: %s", trial, w.Code, w.Body)
		}
		tok := sess.AccessToken

		// 1. CreateMember must always succeed with Cap(result) <= Cap(actor).
		var mem Member
		if w := sent(t, s, atHome, "POST", "/v1/admin/members", tok, MemberCreate{
			Username: fmt.Sprintf("pmem%d", trial), Password: testPassword,
		}, &mem); w.Code != 200 {
			t.Fatalf("trial %d: CreateMember answered %d: %s", trial, w.Code, w.Body)
		}
		if !db.CapsWithin(memberCaps(mem), actorCap) {
			t.Fatalf("trial %d: CreateMember exceeded actorCap: got=%+v actor=%+v", trial, mem, actorCap)
		}

		// 2. UpdateMember with random requestedCap.
		reqCap := genRequested(actorCap)
		reqLibs := reqCap.Libraries
		if reqLibs == nil {
			reqLibs = []string{}
		}
		wantAllow := db.CapsWithin(reqCap, actorCap)
		var updated Member
		wUpd := sent(t, s, atHome, "PATCH", "/v1/admin/members/"+mem.ID, tok, map[string]any{
			"allLibraries":   reqCap.AllLibraries,
			"libraries":      reqLibs,
			"allowDownloads": reqCap.AllowDownloads,
			"limits":         limitsPayload(reqCap.Limits),
		}, &updated)
		if wantAllow {
			accepted++
			if wUpd.Code != 200 {
				t.Fatalf("trial %d: valid UpdateMember answered %d: %s (req=%+v actor=%+v)", trial, wUpd.Code, wUpd.Body, reqCap, actorCap)
			}
			if !db.CapsWithin(memberCaps(updated), actorCap) {
				t.Fatalf("trial %d: UpdateMember result exceeded actorCap", trial)
			}
		} else {
			rejected++
			if wUpd.Code != 403 {
				t.Fatalf("trial %d: widening UpdateMember answered %d, want 403 (req=%+v actor=%+v)", trial, wUpd.Code, reqCap, actorCap)
			}
		}

		// 3. CreateInvitation with random requestedCap (AllowDownloads inherits from actor).
		invReq := genRequested(actorCap)
		invReq.AllowDownloads = actorCap.AllowDownloads
		invLibs := invReq.Libraries
		if invLibs == nil {
			invLibs = []string{}
		}
		wantInvAllow := db.CapsWithin(invReq, actorCap)
		var createdInv Invitation
		wInv := sent(t, s, atHome, "POST", "/v1/admin/invitations", tok, map[string]any{
			"allLibraries": invReq.AllLibraries,
			"libraries":    invLibs,
			"limits":       limitsPayload(invReq.Limits),
		}, &createdInv)
		if wantInvAllow {
			if wInv.Code != 200 {
				t.Fatalf("trial %d: valid CreateInvitation answered %d: %s", trial, wInv.Code, wInv.Body)
			}
			if !db.CapsWithin(invitationCaps(createdInv, actorCap.AllowDownloads), actorCap) {
				t.Fatalf("trial %d: CreateInvitation result exceeded actorCap", trial)
			}
			// 4. UpdateInvitation on createdInv with another random requestedCap.
			invEdit := genRequested(actorCap)
			invEdit.AllowDownloads = actorCap.AllowDownloads
			editLibs := invEdit.Libraries
			if editLibs == nil {
				editLibs = []string{}
			}
			wantEditAllow := db.CapsWithin(invEdit, actorCap)
			var editedInv Invitation
			wEdit := sent(t, s, atHome, "PATCH", "/v1/admin/invitations/"+createdInv.ID, tok, map[string]any{
				"allLibraries": invEdit.AllLibraries,
				"libraries":    editLibs,
				"limits":       limitsPayload(invEdit.Limits),
			}, &editedInv)
			if wantEditAllow {
				if wEdit.Code != 200 {
					t.Fatalf("trial %d: valid UpdateInvitation answered %d: %s", trial, wEdit.Code, wEdit.Body)
				}
				if !db.CapsWithin(invitationCaps(editedInv, actorCap.AllowDownloads), actorCap) {
					t.Fatalf("trial %d: UpdateInvitation result exceeded actorCap", trial)
				}
			} else if wEdit.Code != 403 {
				t.Fatalf("trial %d: widening UpdateInvitation answered %d, want 403", trial, wEdit.Code)
			}
			// Revoke so we stay well below maxOpenInvitations=200.
			sent(t, s, atHome, "DELETE", "/v1/admin/invitations/"+createdInv.ID, tok, nil, nil)
		} else if wInv.Code != 403 {
			t.Fatalf("trial %d: widening CreateInvitation answered %d, want 403 (req=%+v actor=%+v)", trial, wInv.Code, invReq, actorCap)
		}
	}
	if accepted == 0 || rejected == 0 {
		t.Fatalf("property test did not exercise both branches: accepted=%d rejected=%d", accepted, rejected)
	}
}
