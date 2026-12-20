package api

import (
	"net/http/httptest"
	"testing"
)

type hookResponseWriter struct {
	*httptest.ResponseRecorder
	onWrite func(total int)
	total   int
}

func (w *hookResponseWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseRecorder.Write(p)
	w.total += n
	if w.onWrite != nil {
		w.onWrite(w.total)
	}
	return n, err
}

func TestInFlightDownloadStopsOnSessionRevocationAndMemberDisable(t *testing.T) {
	origBytes := downloadRevocationCheckBytes
	downloadRevocationCheckBytes = 4096
	t.Cleanup(func() { downloadRevocationCheckBytes = origBytes })

	rig := newDownloadRig(t)
	if len(rig.clip) < 16384 {
		t.Fatalf("expected clip >= 16 KiB, got %d", len(rig.clip))
	}

	// Sign in a second owner device so revoking its session can happen mid-stream.
	var second SignInResponse
	call(t, rig.s, "POST", "/v1/auth/sign-in", "", SignInRequest{Username: "justin", Password: testPassword, Device: device(88)}, &second)
	secondToken := onMain(t, rig.s, second).AccessToken

	code, dl := rig.ask(secondToken, DownloadAsk{ItemID: rig.film, Quality: "original"})
	if code != 201 {
		t.Fatalf("ask answered %d", code)
	}
	var described DownloadedItem
	call(t, rig.s, "GET", "/v1/downloads/"+dl.ID+"/items/"+rig.film, secondToken, nil, &described)
	if len(described.Files) != 1 {
		t.Fatalf("expected 1 file, got %d", len(described.Files))
	}

	// Revoke the session after the first chunk is written; transfer must terminate early.
	revoked := false
	rec := httptest.NewRecorder()
	hw := &hookResponseWriter{
		ResponseRecorder: rec,
		onWrite: func(total int) {
			if !revoked && total >= 4096 {
				revoked = true
				if w := call(t, rig.s, "DELETE", "/v1/auth/session", secondToken, nil, nil); w.Code != 204 {
					t.Errorf("sign-out answered %d: %s", w.Code, w.Body)
				}
			}
		},
	}
	req := httptest.NewRequest("GET", described.Files[0].URL, nil)
	req.RemoteAddr = "127.0.0.1:12345"
	rig.s.ServeHTTP(hw, req)
	if !revoked {
		t.Fatal("revocation hook did not fire")
	}
	if rec.Body.Len() >= len(rig.clip) {
		t.Fatalf("in-flight download was not cut off on session revocation: sent %d of %d bytes", rec.Body.Len(), len(rig.clip))
	}

	// Also verify disabling a member cuts off an in-flight download.
	member := addMember(t, rig.s, rig.owner, "revoked-member", "member")
	memberToken := signInAs(t, rig.s, "revoked-member", testPassword, 89).AccessToken
	code, memberDL := rig.ask(memberToken, DownloadAsk{ItemID: rig.film, Quality: "original"})
	if code != 201 {
		t.Fatalf("member ask answered %d", code)
	}
	var memberDescribed DownloadedItem
	call(t, rig.s, "GET", "/v1/downloads/"+memberDL.ID+"/items/"+rig.film, memberToken, nil, &memberDescribed)

	disabled := false
	yes := true
	rec2 := httptest.NewRecorder()
	hw2 := &hookResponseWriter{
		ResponseRecorder: rec2,
		onWrite: func(total int) {
			if !disabled && total >= 4096 {
				disabled = true
				if w := call(t, rig.s, "PATCH", "/v1/admin/members/"+member.ID, rig.owner, MemberEdit{Disabled: &yes}, nil); w.Code != 200 {
					t.Errorf("disable member answered %d: %s", w.Code, w.Body)
				}
			}
		},
	}
	req2 := httptest.NewRequest("GET", memberDescribed.Files[0].URL, nil)
	req2.RemoteAddr = "127.0.0.1:12345"
	rig.s.ServeHTTP(hw2, req2)
	if !disabled {
		t.Fatal("disable hook did not fire")
	}
	if rec2.Body.Len() >= len(rig.clip) {
		t.Fatalf("in-flight download was not cut off on member disable: sent %d of %d bytes", rec2.Body.Len(), len(rig.clip))
	}
}
