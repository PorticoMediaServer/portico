package api

import (
	"context"
	"testing"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// A device drops a request whenever it seeks or loses its network. The channel stays its.
func TestADroppedRequestDoesNotEndALiveViewing(t *testing.T) {
	t.Parallel()
	s, owner, _ := recordable(t)
	channel := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items[0].ID
	max := addMember(t, s, owner, "max", "member")
	var started PlaybackSession
	if w := call(t, s, "POST", "/v1/playback/sessions", signInAs(t, s, "max", testPassword, 4).AccessToken,
		PlaybackStart{Channel: channel}, &started); w.Code != 201 {
		t.Fatalf("start live: %d %s", w.Code, w.Body)
	}
	view := s.viewings.All()[0]
	gone, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, _, err := s.liveStreamAllowed(newRequest("GET", started.Presentation.URL, "", nil).WithContext(gone), view); err == nil {
		t.Fatal("a cancelled request was allowed")
	}
	if len(s.viewings.All()) != 1 {
		t.Fatal("a dropped request ended the viewing")
	}
	yes := true
	if code := status(t, s, "PATCH", "/v1/admin/members/"+max.ID, owner, MemberEdit{Disabled: &yes}); code != 200 {
		t.Fatalf("turning the account off answered %d", code)
	}
	if _, _, _, err := s.liveStreamAllowed(newRequest("GET", started.Presentation.URL, "", nil), view); err == nil || len(s.viewings.All()) != 0 {
		t.Fatalf("an account turned off keeps watching: %v", err)
	}
}

// A key is not one device: what it starts leaves its account's other viewings alone, and each
// of them counts against the account's limit.
func TestAKeysLiveViewingsLeaveEachOtherAlone(t *testing.T) {
	t.Parallel()
	s, owner, _ := recordable(t)
	var me Me
	call(t, s, "GET", "/v1/me", owner, nil, &me)
	account, err := s.db.Account(t.Context(), 1)
	if err != nil || account.PublicID != me.Account.ID {
		t.Fatalf("the owner is not the first account: %v", err)
	}
	profiles, err := s.db.Profiles(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	channel, err := s.db.LiveChannelByID(t.Context(), db.Viewer{UserID: 1, ProfileID: profiles[0].ID},
		get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	r := newRequest("POST", "/v1/playback/sessions", "", nil)
	r = r.WithContext(context.WithValue(r.Context(), callerKey, Caller{UserID: 1, ProfileID: profiles[0].ID, Role: "owner", Key: true, KeyID: 1}))
	for n := range 2 {
		if _, err := s.watchSourceChannel(r, channel, ""); err != nil {
			t.Fatalf("viewing %d: %v", n+1, err)
		}
	}
	all := s.viewings.All()
	if len(all) != 2 {
		t.Fatalf("a key started two viewings and %d are left", len(all))
	}
	if mine, _ := s.viewings.Count(all[0].UserID, 0); mine != 2 {
		t.Fatalf("a third would see %d others", mine)
	}
}
