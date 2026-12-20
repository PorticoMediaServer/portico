package api

import "testing"

// F-07: deleting a profile removes it from any active Watch Together groups immediately.
func TestWatchTogetherLeavesOnProfileDelete(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	host := th.owner.AccessToken
	addMember(t, th.s, host, "ada", "member")
	adaMain := signInAs(t, th.s, "ada", testPassword, 30)

	var guest Profile
	if w := call(t, th.s, "POST", "/v1/profiles", adaMain.AccessToken, ProfileCreate{Name: "Guest"}, &guest); w.Code != 200 {
		t.Fatalf("creating profile answered %d: %s", w.Code, w.Body)
	}
	var signInResp SignInResponse
	if w := call(t, th.s, "POST", "/v1/auth/sign-in", "", SignInRequest{Username: "ada", Password: testPassword, Device: device(31)}, &signInResp); w.Code != 200 {
		t.Fatalf("sign-in answered %d: %s", w.Code, w.Body)
	}
	var onGuest Session
	if w := call(t, th.s, "POST", "/v1/profiles/"+guest.ID+"/select", signInResp.Session.AccessToken, ProfileSelect{}, &onGuest); w.Code != 200 {
		t.Fatalf("selecting guest profile answered %d: %s", w.Code, w.Body)
	}

	code, made := th.room("POST", "/v1/groups", host, GroupCreate{Name: "Watch night", Control: "host"})
	if code != 201 {
		t.Fatalf("creating group answered %d", code)
	}
	if code, _ := th.room("POST", "/v1/groups/join", onGuest.AccessToken, GroupJoin{Code: made.Invitation.Code}); code != 200 {
		t.Fatalf("guest joining answered %d", code)
	}
	_, room := th.room("GET", "/v1/groups/"+made.ID, host, nil)
	if len(room.Members) != 2 {
		t.Fatalf("expected 2 members in group, got %d", len(room.Members))
	}

	if code := status(t, th.s, "DELETE", "/v1/profiles/"+guest.ID, adaMain.AccessToken, nil); code != 204 {
		t.Fatalf("deleting guest profile answered %d", code)
	}
	_, room = th.room("GET", "/v1/groups/"+made.ID, host, nil)
	if len(room.Members) != 1 {
		t.Fatalf("expected 1 member after deleting guest profile, got %d: %+v", len(room.Members), room.Members)
	}
}
