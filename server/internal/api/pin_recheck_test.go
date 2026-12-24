package api

import (
	"strings"
	"testing"
	"time"
)

// A device that remembers the owner's PIN enters the main profile without it and sees every
// owner page, but changes nothing sensitive until the PIN is typed; a typed PIN counts for an
// hour. The person can turn the check off, which itself needs the PIN. A remembered PIN is
// good on its own device only, until the PIN changes or the owner stops PINs being remembered.
func TestARememberedPINAndSensitiveSettings(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	clock := newRigClock(time.Now())
	s.setClock(clock.Now)
	first := setup(t, s)
	main := first.Profiles[0].ID
	owner := onMain(t, s, first)
	if me := get[Me](t, s, owner.AccessToken, "/v1/me"); !first.RememberProfiles || first.PINRememberDays != -1 || !me.RememberProfiles || me.PINRememberDays != -1 {
		t.Fatal("sign-in and the account snapshot should offer remembering for the life of the sign-in by default")
	}
	if code := status(t, s, "PUT", "/v1/profiles/"+main+"/pin", owner.AccessToken, ProfilePIN{PIN: "1234"}); code != 200 {
		t.Fatalf("setting a PIN answered %d", code)
	}
	choose := "/v1/profiles/" + main + "/select"
	deviceFive := signIn(t, s, 5).Session
	enter := func(token string, body ProfileSelect) (int, Session) {
		t.Helper()
		var out Session
		w := call(t, s, "POST", choose, token, body, nil)
		if w.Code == 200 {
			jsonInto(w, &out)
		}
		return w.Code, out
	}
	sensitive := func(token, name string) int {
		return status(t, s, "POST", "/v1/admin/members", token, MemberCreate{Username: name, Password: testPassword})
	}

	// Typed, and remembered from now on: everything works, for an hour.
	code, typed := enter(deviceFive.AccessToken, ProfileSelect{PIN: "1234", RememberPIN: true})
	if code != 200 || typed.PINToken == "" {
		t.Fatalf("choosing with the PIN and rememberPin answered %d, token present %t", code, typed.PINToken != "")
	}
	if got := sensitive(typed.AccessToken, "ann"); got != 200 {
		t.Fatalf("a sensitive change just after typing the PIN answered %d", got)
	}
	// Typed and not remembered: no token, and no hour to run out.
	if code, plain := enter(signIn(t, s, 6).Session.AccessToken, ProfileSelect{PIN: "1234"}); code != 200 || plain.PINToken != "" {
		t.Fatalf("choosing with the PIN alone answered %d, token present %t", code, plain.PINToken != "")
	}

	// Entered with the remembered PIN: the owner's pages open, sensitive changes ask for the PIN.
	code, kept := enter(typed.AccessToken, ProfileSelect{PINToken: typed.PINToken})
	if code != 200 || kept.Viewer.Role != "owner" {
		t.Fatalf("entering with a remembered PIN answered %d as %q", code, kept.Viewer.Role)
	}
	if got := status(t, s, "GET", "/v1/admin/members", kept.AccessToken, nil); got != 200 {
		t.Errorf("an owner page from a remembered PIN answered %d", got)
	}
	if w := call(t, s, "POST", "/v1/admin/members", kept.AccessToken, MemberCreate{Username: "bob", Password: testPassword}, nil); w.Code != 403 ||
		!strings.Contains(w.Body.String(), "profile_pin_required") {
		t.Errorf("a sensitive change from a remembered PIN answered %d %s", w.Code, w.Body)
	}
	for name, c := range map[string]struct {
		method, path string
		body         any
	}{
		"removing the PIN":      {"DELETE", "/v1/profiles/" + main + "/pin", nil},
		"changing the PIN":      {"PUT", "/v1/profiles/" + main + "/pin", ProfilePIN{PIN: "9999"}},
		"the sign-in settings":  {"PUT", "/v1/admin/settings/sign-in", map[string]any{"staySignedInDays": 7}},
		"making a key":          {"POST", "/v1/admin/api-keys", KeyCreate{Name: "Tool", Scopes: []string{"read"}}},
		"a backup's passphrase": {"PUT", "/v1/admin/backups/passphrase", map[string]any{}},
		"emptying what is gone": {"DELETE", "/v1/admin/libraries/lib_1/missing?confirm=true", nil},
		"a remote source":       {"DELETE", "/v1/admin/remote-sources/src_1", nil},
		"linking the server":    {"POST", "/v1/admin/portico/link", map[string]any{}},
		"an integration's key":  {"PUT", "/v1/admin/settings/integrations", map[string]any{}},
		"restarting the server":     {"POST", "/v1/admin/restart", nil},
		"installing a server update": {"POST", "/v1/admin/updates/install", nil},
		"removing a TV source":  {"DELETE", "/v1/admin/live/sources/src_1", nil},
		"turning the check off": {"PATCH", "/v1/preferences", PreferencesEdit{Scope: "profile-server", DeviceClass: "web", Values: map[string]any{pinRecheckSetting: false}}},
	} {
		if got := status(t, s, c.method, c.path, kept.AccessToken, c.body); got != 403 {
			t.Errorf("%s from a remembered PIN answered %d, want 403", name, got)
		}
	}
	if got := status(t, s, "PUT", "/v1/admin/settings/general", kept.AccessToken, map[string]any{"name": "Den"}); got != 200 {
		t.Errorf("an ordinary setting from a remembered PIN answered %d", got)
	}
	// Forgot PIN still works from there: it asks for the account's password instead.
	if got := status(t, s, "PUT", "/v1/profiles/"+main+"/pin", kept.AccessToken, ProfilePIN{PIN: "1234", CurrentPassword: testPassword}); got != 200 {
		t.Errorf("Forgot PIN with the password from a remembered PIN answered %d", got)
	}

	// The hour after a typed PIN runs out on a device that remembers it.
	code, typed = enter(kept.AccessToken, ProfileSelect{PIN: "1234", RememberPIN: true})
	if code != 200 {
		t.Fatalf("typing the PIN again answered %d", code)
	}
	clock.Add(10 * time.Minute)
	if got := sensitive(typed.AccessToken, "cat"); got != 200 {
		t.Errorf("a sensitive change ten minutes after typing the PIN answered %d", got)
	}
	// With the check turned off (the PIN was typed), a remembered PIN changes anything.
	if got := status(t, s, "PATCH", "/v1/preferences", typed.AccessToken,
		PreferencesEdit{Scope: "profile-server", DeviceClass: "web", Values: map[string]any{pinRecheckSetting: false}}); got != 200 {
		t.Fatalf("turning the check off after typing the PIN answered %d", got)
	}
	if code, kept = enter(typed.AccessToken, ProfileSelect{PINToken: typed.PINToken}); code != 200 || sensitive(kept.AccessToken, "dan") != 200 {
		t.Errorf("with the check off, a sensitive change from a remembered PIN was refused")
	}
	if code, fresh := enter(kept.AccessToken, ProfileSelect{PIN: "1234"}); code != 200 || status(t, s, "PATCH", "/v1/preferences", fresh.AccessToken,
		PreferencesEdit{Scope: "profile-server", DeviceClass: "web", Values: map[string]any{pinRecheckSetting: true}}) != 200 {
		t.Fatal("turning the check back on was refused")
	}
	// An hour later the same sign-in must type the PIN again.
	in := signIn(t, s, 7)
	var hour Session
	if w := call(t, s, "POST", choose, in.Session.AccessToken, ProfileSelect{PIN: "1234", RememberPIN: true}, &hour); w.Code != 200 {
		t.Fatalf("choosing with the PIN on a third device answered %d", w.Code)
	}
	clock.Add(61 * time.Minute)
	code, hour = renew(t, s, in.Session.RefreshToken, 7, "an-hour-later")
	if code != 200 {
		t.Fatalf("renewing an hour later answered %d", code)
	}
	if got := sensitive(hour.AccessToken, "eve"); got != 403 {
		t.Errorf("a sensitive change 61 minutes after typing the PIN answered %d, want 403", got)
	}
	if got := status(t, s, "GET", "/v1/admin/members", hour.AccessToken, nil); got != 200 {
		t.Errorf("an owner page 61 minutes after typing the PIN answered %d", got)
	}
	if w := call(t, s, "POST", choose, hour.AccessToken, ProfileSelect{PIN: "1234"}, &hour); w.Code != 200 || sensitive(hour.AccessToken, "eve") != 200 {
		t.Errorf("typing the PIN again did not open sensitive changes")
	}

	// Good on its own device only; not after the PIN changes; not once the owner says always ask.
	if code, _ := enter(signIn(t, s, 8).Session.AccessToken, ProfileSelect{PINToken: typed.PINToken}); code != 403 {
		t.Errorf("a remembered PIN carried to another device answered %d", code)
	}
	code, fresh := renew(t, s, deviceFive.RefreshToken, 5, "before-changing-pin")
	if code != 200 {
		t.Fatalf("renewing before changing the PIN answered %d", code)
	}
	if code := status(t, s, "PUT", "/v1/profiles/"+main+"/pin", fresh.AccessToken, ProfilePIN{PIN: "4321"}); code != 200 {
		t.Fatal("changing the PIN after typing it was refused")
	}
	if code, _ := enter(fresh.AccessToken, ProfileSelect{PINToken: typed.PINToken}); code != 403 {
		t.Errorf("a remembered PIN still worked after the PIN changed: %d", code)
	}
	code, typed = enter(fresh.AccessToken, ProfileSelect{PIN: "4321", RememberPIN: true})
	if code != 200 || typed.PINToken == "" {
		t.Fatalf("remembering the new PIN answered %d", code)
	}
	saveSignIn(t, s, typed.AccessToken, `{"pinRememberDays":0}`, 200)
	in = signIn(t, s, 9)
	if me := get[Me](t, s, in.Session.AccessToken, "/v1/me"); in.RememberProfiles || me.RememberProfiles {
		t.Fatal("sign-in and the account snapshot should show always ask")
	}
	if code, _ := enter(typed.AccessToken, ProfileSelect{PINToken: typed.PINToken}); code != 403 {
		t.Errorf("a remembered PIN still worked after the owner chose always ask: %d", code)
	}
	if code, again := enter(typed.AccessToken, ProfileSelect{PIN: "4321", RememberPIN: true}); code != 200 || again.PINToken != "" {
		t.Errorf("with always ask chosen, rememberPin answered %d, token present %t", code, again.PINToken != "")
	}
}

func TestRememberedPINFollowsDeviceUse(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, policy string
		daysOfUse    int
		idleDays     int
	}{
		{name: "life of the sign-in", daysOfUse: 60, idleDays: 90},
		{name: "timed policy", policy: `{"pinRememberDays":7}`, daysOfUse: 8, idleDays: 7},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestServer(t)
			clock := newRigClock(time.Now())
			s.setClock(clock.Now)
			first := setup(t, s)
			owner := onMain(t, s, first)
			if tc.policy != "" {
				saveSignIn(t, s, owner.AccessToken, tc.policy, 200)
			}
			profile := "/v1/profiles/" + first.Profiles[0].ID
			if got := status(t, s, "PUT", profile+"/pin", owner.AccessToken, ProfilePIN{PIN: "1234"}); got != 200 {
				t.Fatalf("setting a PIN answered %d", got)
			}
			session := signIn(t, s, 5).Session
			var typed Session
			if got := call(t, s, "POST", profile+"/select", session.AccessToken, ProfileSelect{PIN: "1234", RememberPIN: true}, &typed).Code; got != 200 || typed.PINToken == "" {
				t.Fatalf("remembering the PIN answered %d, token present %t", got, typed.PINToken != "")
			}
			for day := 1; day <= tc.daysOfUse; day++ {
				clock.Add(24 * time.Hour)
				code, renewed := renew(t, s, session.RefreshToken, 5, "daily-use")
				if code != 200 || renewed.SessionID != session.SessionID {
					t.Fatalf("renewal on day %d answered %d", day, code)
				}
				session = renewed
			}
			kept := ProfileSelect{PINToken: typed.PINToken}
			if got := status(t, s, "POST", profile+"/select", session.AccessToken, kept); got != 200 {
				t.Fatalf("remembered PIN after %d days of daily use answered %d", tc.daysOfUse, got)
			}
			clock.Add(time.Duration(tc.idleDays) * 24 * time.Hour)
			code, renewed := renew(t, s, session.RefreshToken, 5, "after-idle")
			if tc.policy == "" {
				if code != 401 {
					t.Fatalf("renewal after the device's sign-in expired answered %d", code)
				}
				renewed = signIn(t, s, 5).Session
			} else {
				if code != 200 {
					t.Fatalf("the sign-in should survive when only PIN memory expires: %d", code)
				}
				code, renewed = renew(t, s, renewed.RefreshToken, 5, "after-idle-again")
				if code != 200 {
					t.Fatalf("second renewal after the idle gap answered %d", code)
				}
			}
			w := call(t, s, "POST", profile+"/select", renewed.AccessToken, kept, nil)
			if w.Code != 403 || !strings.Contains(w.Body.String(), "profile_pin_reentry") {
				t.Fatalf("remembered PIN after expiry answered %d", w.Code)
			}
		})
	}
}

// Profiles are put in the order asked for, the main one always first, and a list that is not
// exactly the account's profiles is refused.
func TestProfilesArePutInOrder(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMainProfile(t, s).AccessToken
	var a, b Profile
	call(t, s, "POST", "/v1/profiles", owner, ProfileCreate{Name: "A"}, &a)
	call(t, s, "POST", "/v1/profiles", owner, ProfileCreate{Name: "B"}, &b)
	var before Page[Profile]
	call(t, s, "GET", "/v1/profiles", owner, nil, &before)
	main := before.Items[0].ID
	var after Page[Profile]
	if w := call(t, s, "PUT", "/v1/profiles/order", owner, ProfileOrder{IDs: []string{b.ID, main, a.ID}}, &after); w.Code != 200 ||
		len(after.Items) != 3 || after.Items[0].ID != main || after.Items[1].ID != b.ID || after.Items[2].ID != a.ID {
		t.Fatalf("ordering answered %d %+v", w.Code, after.Items)
	}
	call(t, s, "GET", "/v1/profiles", owner, nil, &before)
	if before.Items[1].ID != b.ID {
		t.Errorf("the picker lists %+v after ordering", before.Items)
	}
	for name, ids := range map[string][]string{"one missing": {main, a.ID}, "one twice": {main, a.ID, a.ID}, "a stranger": {main, a.ID, "prf_nobody"}} {
		if code := status(t, s, "PUT", "/v1/profiles/order", owner, ProfileOrder{IDs: ids}); code != 400 {
			t.Errorf("%s answered %d, want 400", name, code)
		}
	}
}

// Every route named as sensitive exists: a renamed route must not drop out of the check unseen.
func TestSensitiveRoutesExist(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	known := map[string]bool{}
	for _, route := range s.Routes() {
		known[route.Pattern] = true
	}
	for pattern := range sensitiveRoutes {
		if !known[pattern] {
			t.Errorf("%s is named as sensitive and is not a route", pattern)
		}
	}
}
