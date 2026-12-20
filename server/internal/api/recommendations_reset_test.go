package api

import "testing"

// Reset recommendations answers with this server's id, accepts an optional Idempotency-Key
// header, and refuses a malformed Idempotency-Key.
func TestResetRecommendationsAnswers(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	var done RecommendationsResetDone
	r := newRequest("POST", "/v1/me/recommendations:reset", owner, nil)
	r.Header.Set("Idempotency-Key", "op_1-a")
	w := serve(s, r)
	if w.Code != 200 || jsonInto(w, &done) != nil || done.ServerID != s.id {
		t.Fatalf("reset answered %d: %s", w.Code, w.Body)
	}
	bad := newRequest("POST", "/v1/me/recommendations:reset", owner, nil)
	bad.Header.Set("Idempotency-Key", "not one")
	if w := serve(s, bad); w.Code != 400 {
		t.Errorf("an idempotency key with a space answered %d, want 400", w.Code)
	}
}
