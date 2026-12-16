package db

import (
	"context"
	"errors"
	"math/rand/v2"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
)

func randomSubset(rng *rand.Rand, pool []string) []string {
	out := []string{}
	for _, item := range pool {
		if rng.IntN(2) == 1 {
			out = append(out, item)
		}
	}
	return out
}

func randomHours(rng *rand.Rand) *auth.ViewingHours {
	if rng.IntN(3) == 0 {
		return nil
	}
	zones := []string{"UTC", "America/Halifax", "America/New_York", "Asia/Tokyo", "Etc/GMT+4"}
	tz := zones[rng.IntN(len(zones))]
	n := 1 + rng.IntN(3)
	windows := make([]auth.ViewingWindow, 0, n)
	for range n {
		var days []int
		for d := range 7 {
			if rng.IntN(2) == 1 {
				days = append(days, d)
			}
		}
		if len(days) == 0 {
			days = []int{rng.IntN(7)}
		}
		start := rng.IntN(24) * 60
		end := (rng.IntN(24) + 1) * 60
		if start == end {
			end = (start + 60) % 1440
			if end == 0 {
				end = 1440
			}
		}
		windows = append(windows, auth.ViewingWindow{Days: days, StartMinute: start, EndMinute: end})
	}
	return &auth.ViewingHours{Timezone: tz, Windows: windows}
}

func randomCaps(rng *rand.Rand) AccountCaps {
	libsPool := []string{"lib_a", "lib_b", "lib_c", "lib_d"}
	labelPool := []string{"tag_1", "tag_2", "tag_3"}
	ages := []*int{nil, new(0), new(7), new(13), new(16), new(18), new(21)}
	profLimits := []*int{nil, new(1), new(2), new(4)}
	allLibs := rng.IntN(3) == 0
	var libs []string
	if !allLibs {
		libs = randomSubset(rng, libsPool)
	}
	return AccountCaps{
		AllLibraries:   allLibs,
		Libraries:      libs,
		AllowDownloads: rng.IntN(2) == 1,
		AllowDVR:       rng.IntN(4) == 0,
		Limits: AccountLimits{
			HomeOnly:           rng.IntN(2) == 1,
			Hours:              randomHours(rng),
			MaxRatingAge:       ages[rng.IntN(len(ages))],
			AllowUnrated:       rng.IntN(2) == 1,
			BlockedLabels:      randomSubset(rng, labelPool),
			MaxProfiles:        profLimits[rng.IntN(len(profLimits))],
			AllowWatchTogether: rng.IntN(2) == 1,
			AllowTokens:        rng.IntN(2) == 1,
			AllowLiveTV:        rng.IntN(2) == 1,
		},
	}
}

func TestCapsWithinLatticeProperties(t *testing.T) {
	t.Parallel()
	rng := rand.New(rand.NewPCG(20261212, 101))
	samples := make([]AccountCaps, 250)
	for i := range samples {
		samples[i] = randomCaps(rng)
		if !CapsWithin(samples[i], samples[i]) {
			t.Fatalf("reflexivity failed for sample %d: %+v", i, samples[i])
		}
	}
	// Check transitivity over random triples.
	for range 2000 {
		a := samples[rng.IntN(len(samples))]
		b := samples[rng.IntN(len(samples))]
		c := samples[rng.IntN(len(samples))]
		if CapsWithin(a, b) && CapsWithin(b, c) && !CapsWithin(a, c) {
			t.Fatalf("transitivity failed: a=%+v b=%+v c=%+v", a, b, c)
		}
	}
	// Single-dimension widening must always fail CapsWithin.
	for i, actor := range samples {
		if !actor.AllLibraries {
			wider := actor
			wider.AllLibraries = true
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: AllLibraries=true should widen restricted actor", i)
			}
			wider = actor
			wider.Libraries = append(slices.Clone(actor.Libraries), "lib_hidden")
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: adding hidden library should fail", i)
			}
		}
		if !actor.AllowDownloads {
			wider := actor
			wider.AllowDownloads = true
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: enabling downloads should fail", i)
			}
		}
		if !actor.AllowDVR {
			wider := actor
			wider.AllowDVR = true
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: enabling DVR should fail", i)
			}
		}
		if !actor.Limits.AllowLiveTV {
			wider := actor
			wider.Limits = cloneAccountLimits(actor.Limits)
			wider.Limits.AllowLiveTV = true
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: enabling Live TV should fail", i)
			}
		}
		if !actor.Limits.AllowWatchTogether {
			wider := actor
			wider.Limits = cloneAccountLimits(actor.Limits)
			wider.Limits.AllowWatchTogether = true
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: enabling Watch Together should fail", i)
			}
		}
		if !actor.Limits.AllowTokens {
			wider := actor
			wider.Limits = cloneAccountLimits(actor.Limits)
			wider.Limits.AllowTokens = true
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: enabling tokens should fail", i)
			}
		}
		if actor.Limits.HomeOnly {
			wider := actor
			wider.Limits = cloneAccountLimits(actor.Limits)
			wider.Limits.HomeOnly = false
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: clearing HomeOnly should fail", i)
			}
		}
		if actor.Limits.MaxRatingAge != nil {
			wider := actor
			wider.Limits = cloneAccountLimits(actor.Limits)
			wider.Limits.MaxRatingAge = nil
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: clearing MaxRatingAge should fail", i)
			}
			if *actor.Limits.MaxRatingAge < 21 {
				wider = actor
				wider.Limits = cloneAccountLimits(actor.Limits)
				higher := *actor.Limits.MaxRatingAge + 1
				wider.Limits.MaxRatingAge = &higher
				if CapsWithin(wider, actor) {
					t.Fatalf("sample %d: raising MaxRatingAge should fail", i)
				}
			}
			if !actor.Limits.AllowUnrated {
				wider = actor
				wider.Limits = cloneAccountLimits(actor.Limits)
				wider.Limits.AllowUnrated = true
				if CapsWithin(wider, actor) {
					t.Fatalf("sample %d: enabling AllowUnrated should fail", i)
				}
			}
		}
		if len(actor.Limits.BlockedLabels) > 0 {
			wider := actor
			wider.Limits = cloneAccountLimits(actor.Limits)
			wider.Limits.BlockedLabels = wider.Limits.BlockedLabels[1:]
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: removing a blocked label should fail", i)
			}
		}
		if actor.Limits.MaxProfiles != nil {
			wider := actor
			wider.Limits = cloneAccountLimits(actor.Limits)
			wider.Limits.MaxProfiles = nil
			if CapsWithin(wider, actor) {
				t.Fatalf("sample %d: clearing MaxProfiles should fail", i)
			}
		}
	}
}

func TestViewingHoursWithinSemantics(t *testing.T) {
	t.Parallel()
	// Cross-timezone & DST checks.
	halifax := &auth.ViewingHours{
		Timezone: "America/Halifax",
		Windows:  []auth.ViewingWindow{{Days: []int{1, 2, 3, 4, 5}, StartMinute: 9 * 60, EndMinute: 17 * 60}},
	}
	halifaxNarrow := &auth.ViewingHours{
		Timezone: "America/Halifax",
		Windows:  []auth.ViewingWindow{{Days: []int{1, 3}, StartMinute: 10 * 60, EndMinute: 16 * 60}},
	}
	halifaxWide := &auth.ViewingHours{
		Timezone: "America/Halifax",
		Windows:  []auth.ViewingWindow{{Days: []int{1}, StartMinute: 8 * 60, EndMinute: 17 * 60}},
	}
	// In Halifax, 09:00-17:00 is 13:00-21:00 UTC in winter (AST -4) and 12:00-20:00 UTC in summer (ADT -3).
	// Their intersection year-round is 13:00-20:00 UTC.
	utcSafe := &auth.ViewingHours{
		Timezone: "UTC",
		Windows:  []auth.ViewingWindow{{Days: []int{1}, StartMinute: 13 * 60, EndMinute: 20 * 60}},
	}
	utcSummerOnly := &auth.ViewingHours{
		Timezone: "UTC",
		Windows:  []auth.ViewingWindow{{Days: []int{1}, StartMinute: 12 * 60, EndMinute: 20 * 60}},
	}
	if !ViewingHoursWithin(halifaxNarrow, halifax) {
		t.Error("narrower same-zone window should be within actor")
	}
	if ViewingHoursWithin(halifaxWide, halifax) {
		t.Error("wider same-zone window must be rejected")
	}
	if ViewingHoursWithin(nil, halifax) {
		t.Error("nil (unrestricted) must be rejected when actor has restricted hours")
	}
	if !ViewingHoursWithin(halifax, nil) {
		t.Error("any window must be within unrestricted actor")
	}
	if !ViewingHoursWithin(utcSafe, halifax) {
		t.Error("UTC intersection window (13:00-20:00) should be within Halifax 09:00-17:00 year-round")
	}
	if ViewingHoursWithin(utcSummerOnly, halifax) {
		t.Error("UTC 12:00-20:00 widens Halifax 09:00-17:00 during winter (AST) and must be rejected")
	}

	// Randomized semantic soundness check across winter, summer, and DST weeks.
	rng := rand.New(rand.NewPCG(20261212, 202))
	checkWeeks := []time.Time{
		time.Date(2026, 1, 11, 0, 0, 0, 0, time.UTC),
		time.Date(2026, 3, 8, 0, 0, 0, 0, time.UTC),
		time.Date(2026, 7, 12, 0, 0, 0, 0, time.UTC),
		time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC),
	}
	for range 200 {
		actor := randomHours(rng)
		target := randomHours(rng)
		if !ViewingHoursWithin(target, actor) {
			continue
		}
		for _, week := range checkWeeks {
			for step := range 7 * 48 { // every 30 minutes across the week
				at := week.Add(time.Duration(step) * 30 * time.Minute)
				tOpen := target == nil
				if target != nil {
					tOpen, _ = target.Open(at)
				}
				aOpen := actor == nil
				if actor != nil {
					aOpen, _ = actor.Open(at)
				}
				if tOpen && !aOpen {
					t.Fatalf("soundness violation at %s: target %+v open while actor %+v closed", at, target, actor)
				}
			}
		}
	}
}

func TestDBDelegationDirectEnforcement(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	now := time.Now().UTC()

	ownerRes, err := d.CreateOwner(ctx, NewOwner{
		Username: "owner", PasswordHash: "hash", ProfileName: "Owner",
		Session: NewSession{ID: NewSessionID(), RefreshHash: "r1", ExpiresAt: now.Add(time.Hour),
			Device: DeviceInfo{InstallationID: "i1", Name: "dev", Platform: "web", App: "web", AppVersion: "1"}}, Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	kidsLib, err := d.CreateLibrary(ctx, "Kids", LibraryMovies, "en", []string{"/tmp/kids"})
	if err != nil {
		t.Fatal(err)
	}
	secretLib, err := d.CreateLibrary(ctx, "Secret", LibraryMovies, "en", []string{"/tmp/secret"})
	if err != nil {
		t.Fatal(err)
	}
	admin, err := d.CreateMember(ctx, NewMember{
		ActorID: ownerRes.UserID, ActorRole: "owner", Username: "scoped", PasswordHash: "hash", Role: "admin", ProfileName: "Scoped", Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	allFalse, dlFalse := false, false
	kidsOnly := []string{kidsLib.PublicID}
	age13 := 13
	if _, err := d.UpdateMember(ctx, MemberEdit{
		ActorID: ownerRes.UserID, ActorRole: "owner", PublicID: admin.PublicID,
		AllLibraries: &allFalse, Libraries: &kidsOnly, AllowDownloads: &dlFalse,
		Limits: func(l AccountLimits) (AccountLimits, error) {
			l.HomeOnly = true
			l.MaxRatingAge = &age13
			l.AllowLiveTV = false
			return l, nil
		}, Now: now,
	}); err != nil {
		t.Fatal(err)
	}

	// Direct CreateMember by restricted admin must inherit all restrictions.
	created, err := d.CreateMember(ctx, NewMember{
		ActorID: admin.ID, ActorRole: "admin", Username: "child", PasswordHash: "hash", Role: "member", ProfileName: "Child", Now: now,
	})
	if err != nil {
		t.Fatalf("CreateMember by restricted admin: %v", err)
	}
	if created.AllLibraries || !slices.Equal(created.Libraries, kidsOnly) || created.AllowDownloads ||
		!created.Limits.HomeOnly || created.Limits.MaxRatingAge == nil || *created.Limits.MaxRatingAge != 13 || created.Limits.AllowLiveTV {
		t.Fatalf("created member did not inherit admin restrictions: %+v", created)
	}

	// Direct CreateInvitation with explicit widening must fail with ErrNotPermitted.
	if _, err := d.CreateInvitation(ctx, NewInvitation{
		ActorID: admin.ID, ActorRole: "admin", PublicID: NewID("inv"), CodeHash: "h1",
		Role: "member", AllLibraries: true, Limits: NoAccountLimits, ExpiresAt: now.Add(24 * time.Hour), Now: now,
	}); !errors.Is(err, ErrNotPermitted) {
		t.Fatalf("widening CreateInvitation = %v, want ErrNotPermitted", err)
	}

	// Invitation created with omitted fields inherits admin restrictions including AllowDownloads=false.
	inv, err := d.CreateInvitation(ctx, NewInvitation{
		ActorID: admin.ID, ActorRole: "admin", PublicID: NewID("inv"), CodeHash: "h2",
		Role: "member", AllLibrariesOmitted: true, LibrariesOmitted: true, LimitsOmitted: true,
		ExpiresAt: now.Add(24 * time.Hour), Now: now,
	})
	if err != nil {
		t.Fatalf("CreateInvitation by restricted admin: %v", err)
	}
	if inv.AllLibraries || !slices.Equal(inv.Libraries, kidsOnly) || inv.AllowDownloads || !inv.Limits.HomeOnly {
		t.Fatalf("invitation did not inherit restrictions: %+v", inv)
	}
	if _, err := d.AcceptInvitation(ctx, Acceptance{
		CodeHash: "h2", Username: "invitee", PasswordHash: "hash", ProfileName: "Invitee",
		Session: NewSession{ID: NewSessionID(), RefreshHash: "r2", ExpiresAt: now.Add(time.Hour), AtHome: false,
			Device: DeviceInfo{InstallationID: "i2", Name: "dev2", Platform: "web", App: "web", AppVersion: "1"}}, Now: now,
	}); !errors.Is(err, ErrAwayFromHome) {
		t.Fatalf("AcceptInvitation away from home = %v, want ErrAwayFromHome", err)
	}
	if _, err := d.AcceptInvitation(ctx, Acceptance{
		CodeHash: "h2", Username: "invitee", PasswordHash: "hash", ProfileName: "Invitee",
		Session: NewSession{ID: NewSessionID(), RefreshHash: "r2", ExpiresAt: now.Add(time.Hour), AtHome: true,
			Device: DeviceInfo{InstallationID: "i2", Name: "dev2", Platform: "web", App: "web", AppVersion: "1"}}, Now: now,
	}); err != nil {
		t.Fatalf("AcceptInvitation at home: %v", err)
	}
	var invitee Member
	members, err := d.Members(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range members {
		if m.Username == "invitee" {
			invitee = m
		}
	}
	if invitee.ID == 0 || invitee.AllLibraries || invitee.AllowDownloads || !slices.Equal(invitee.Libraries, kidsOnly) || !invitee.Limits.HomeOnly {
		t.Fatalf("accepted member escalated beyond invitation/admin caps: %+v", invitee)
	}

	// MembersFor / MemberFor redact secretLib from restricted admin.
	both := []string{kidsLib.PublicID, secretLib.PublicID}
	bob, err := d.CreateMember(ctx, NewMember{
		ActorID: ownerRes.UserID, ActorRole: "owner", Username: "bob", PasswordHash: "hash", Role: "member", ProfileName: "Bob", Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.UpdateMember(ctx, MemberEdit{
		ActorID: ownerRes.UserID, ActorRole: "owner", PublicID: bob.PublicID,
		AllLibraries: &allFalse, Libraries: &both, Now: now,
	}); err != nil {
		t.Fatal(err)
	}
	seenBob, err := d.MemberFor(ctx, admin.ID, bob.PublicID)
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(seenBob.Libraries, secretLib.PublicID) || !slices.Equal(seenBob.Libraries, kidsOnly) {
		t.Fatalf("MemberFor leaked hidden library: %v", seenBob.Libraries)
	}
}
