package api

import (
	"net/http/httptest"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/playqueue"
)

func TestParseIfMatchTag(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw      string
		rev      int64
		present  bool
		wildcard bool
		wantErr  bool
	}{
		{"", 0, false, false, false},
		{"   ", 0, false, false, false},
		{"*", 0, true, true, false},
		{" * ", 0, true, true, false},
		{`"0"`, 0, true, false, false},
		{`"42"`, 42, true, false, false},
		{`W/"42"`, 42, true, false, false},
		{` W/"7" `, 7, true, false, false},
		{"12", 12, true, false, false},
		{`""`, 0, true, false, true},
		{`"42`, 0, true, false, true},
		{`""42""`, 0, true, false, true},
		{`"garbage"`, 0, true, false, true},
	}
	for _, tc := range cases {
		rev, present, wildcard, err := parseIfMatchTag(tc.raw)
		if (err != nil) != tc.wantErr || rev != tc.rev || present != tc.present || wildcard != tc.wildcard {
			t.Errorf("parseIfMatchTag(%q) = (%d, %v, %v, %v), want (%d, %v, %v, err=%v)",
				tc.raw, rev, present, wildcard, err, tc.rev, tc.present, tc.wildcard, tc.wantErr)
		}
	}
}

func TestIfMatchConsistencyAcrossEndpoints(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	s, owner := th.s, th.owner.AccessToken

	// Settings accept weak ETag W/"0" just like strong "0", and reject malformed tags with 412.
	var doc SettingsDocument
	call(t, s, "GET", "/v1/admin/settings/streaming", owner, nil, &doc)
	r := newRequest("PUT", "/v1/admin/settings/streaming", owner, map[string]any{})
	r.Header.Set("If-Match", "W/"+doc.ETag)
	if w := serve(s, r); w.Code != 200 {
		t.Fatalf("PUT settings with weak ETag W/%s: got %d (%s)", doc.ETag, w.Code, w.Body)
	}
	badSettings := newRequest("PUT", "/v1/admin/settings/streaming", owner, map[string]any{})
	badSettings.Header.Set("If-Match", `"not-a-rev"`)
	if w := serve(s, badSettings); w.Code != 412 {
		t.Fatalf("PUT settings with malformed If-Match: got %d, want 412 (%s)", w.Code, w.Body)
	}

	// Metadata editor rejects whitespace-only If-Match with 428 and wildcard/malformed tags with 412.
	for _, tc := range []struct {
		header   string
		wantCode int
		errCode  string
	}{
		{"", 428, "if_match_required"},
		{"   ", 428, "if_match_required"},
		{"*", 412, "stale"},
		{`"garbage"`, 412, "stale"},
		{`"0"`, 412, "stale"},
	} {
		req := newRequest("PATCH", "/v1/admin/items/"+th.film+"/metadata", owner, map[string]any{"title": "Edited"})
		if tc.header != "" {
			req.Header.Set("If-Match", tc.header)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		var body errorBody
		jsonInto(w, &body)
		if w.Code != tc.wantCode || body.Error.Code != tc.errCode {
			t.Errorf("PATCH metadata If-Match=%q: got %d %q, want %d %q (%s)",
				tc.header, w.Code, body.Error.Code, tc.wantCode, tc.errCode, w.Body)
		}
	}

	// Queue entry mutations treat whitespace-only If-Match as missing (428) and reject malformed tags (412).
	var q QueueCreated
	call(t, s, "POST", "/v1/queues", owner, QueueCreate{Source: playqueue.QueueSource{Items: []string{th.film}}}, &q)
	for _, tc := range []struct {
		header   string
		wantCode int
	}{
		{"   ", 428},
		{`"bad"`, 412},
	} {
		req := newRequest("POST", "/v1/queues/"+q.Queue.ID+"/entries", owner, QueueAdd{Source: playqueue.QueueSource{Items: []string{th.eps[0]}}})
		req.Header.Set("If-Match", tc.header)
		if w := serve(s, req); w.Code != tc.wantCode {
			t.Errorf("POST queue entries If-Match=%q: got %d, want %d (%s)", tc.header, w.Code, tc.wantCode, w.Body)
		}
	}
}
