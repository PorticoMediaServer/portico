package api

import (
	"net/http"
	"testing"
	"time"
)

// Connections which say no address, such as those through a relay, share one count: their
// wrong guesses are slowed, no one of them blocks the rest for long, and guesses at one
// account do not slow another.
func TestGuessesWithoutAnAddressAreSlowed(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	clock := newRigClock(time.Now())
	s.setClock(clock.Now)
	owner := onMainProfile(t, s).AccessToken
	addMember(t, s, owner, "max", "member")
	send := func(method, path, token string, body any) (int, time.Duration) {
		r := newRequest(method, path, token, body)
		r.RemoteAddr = "relay"
		w := serve(s, r)
		var refused errorBody
		jsonInto(w, &refused)
		return w.Code, time.Duration(refused.Error.RetryAfterMs) * time.Millisecond
	}
	guess := func(username, password string) (int, time.Duration) {
		return send("POST", "/v1/auth/sign-in", "", SignInRequest{Username: username, Password: password, Device: device(7)})
	}
	slowed := false
	for range 12 {
		code, _ := guess("justin", "not the password")
		slowed = slowed || code == http.StatusTooManyRequests
	}
	if !slowed {
		t.Fatal("twelve wrong passwords for one account were never slowed")
	}
	if code, _ := guess("max", testPassword); code != 200 {
		t.Fatalf("someone else's right password answered %d", code)
	}
	// Wrong keys belong to no account.
	refusals := 0
	for range 100 {
		code, wait := send("GET", "/v1/me", keyPrefix+"wrong", nil)
		if code != http.StatusTooManyRequests {
			continue
		}
		if refusals++; wait > time.Minute {
			t.Fatalf("everyone without an address waits %v", wait)
		}
	}
	if refusals < 50 {
		t.Fatalf("%d of a hundred wrong keys were made to wait", refusals)
	}
	if code, _ := send("GET", "/v1/me", owner, nil); code != 200 {
		t.Fatalf("a signed-in person without an address answered %d", code)
	}
}
