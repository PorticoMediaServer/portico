package api

import (
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/playback"
)

// A media address answers for the session playing it, with who is playing what and from where.
// Once that session ends the address is refused, even while the session can still be read.
func TestLookupMediaGrantFollowsTheRunningSession(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	addMember(t, th.s, th.owner.AccessToken, "sam", "member")
	other := signInAs(t, th.s, "sam", testPassword, 41).AccessToken
	for token, item := range map[string]string{th.owner.AccessToken: th.film, other: th.eps[0]} {
		if code, _ := th.start(token, "", PlaybackStart{ItemID: item}); code != 201 {
			t.Fatalf("starting playback answered %d", code)
		}
	}
	running := th.s.playback.All()
	if len(running) != 2 {
		t.Fatalf("%d sessions are running, want 2", len(running))
	}
	for _, sess := range running {
		want := mediaGrantInfo{
			Grant: sess.Stream.Grant, SessionID: sess.ID, UserID: sess.UserID, ProfileID: sess.ProfileID,
			SignInID: sess.SignInID, ItemID: sess.Item.ID, AtHome: sess.Network == playback.NetworkLocal,
		}
		if got, ok := th.s.lookupMediaGrant(sess.Stream.Grant); !ok || got != want {
			t.Errorf("lookup answered %+v, %v; want %+v", got, ok, want)
		}
	}
	for _, unknown := range []string{"", "no-such-grant"} {
		if got, ok := th.s.lookupMediaGrant(unknown); ok {
			t.Errorf("address %q answered %+v", unknown, got)
		}
	}

	ended := running[0]
	th.s.playback.Stop(t.Context(), ended.ID, ended.UserID, ended.SignInID, nil)
	if got, ok := th.s.lookupMediaGrant(ended.Stream.Grant); ok {
		t.Errorf("the address of an ended session answered %+v", got)
	}
	if got, ok := th.s.lookupMediaGrant(running[1].Stream.Grant); !ok || got.SessionID != running[1].ID {
		t.Errorf("the other session's address answered %+v, %v", got, ok)
	}
}

// An address prepared for the next title has no session of its own yet, so it answers from the
// prepared list until it expires, and is then forgotten.
func TestLookupMediaGrantFallsBackToAPreparedGrant(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	stamp := db.TokenStamp{Boot: 1, Seq: 3}
	th.s.registerPreparedGrant(preparedGrant{
		Grant: "next", SessionID: "prepared-session", UserID: 1, ProfileID: 2, SignInID: 3, Stamp: stamp,
		ItemID: 4, AtHome: true, ExpiresAt: th.clock.Now().Add(time.Minute),
	})
	want := mediaGrantInfo{
		Grant: "next", SessionID: "prepared-session", UserID: 1, ProfileID: 2, SignInID: 3, Stamp: stamp,
		HasStamp: true, ItemID: 4, AtHome: true, Prepared: true,
	}
	if got, ok := th.s.lookupMediaGrant("next"); !ok || got != want {
		t.Fatalf("lookup answered %+v, %v; want %+v", got, ok, want)
	}
	th.clock.Add(2 * time.Minute)
	if got, ok := th.s.lookupMediaGrant("next"); ok {
		t.Fatalf("an expired prepared address answered %+v", got)
	}
	th.s.playbackGuard.mu.Lock()
	defer th.s.playbackGuard.mu.Unlock()
	if _, kept := th.s.playbackGuard.prepared["next"]; kept {
		t.Error("an expired prepared address is still listed")
	}
}
