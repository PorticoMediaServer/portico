package streaming

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestServeMediaErrorIncludesRequestID(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s, err := New(ctx, Options{Folder: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("reuses response X-Request-Id header", func(t *testing.T) {
		w := httptest.NewRecorder()
		w.Header().Set("X-Request-Id", "req_stream_1")
		r := httptest.NewRequest(http.MethodGet, "/v1/media/missing/master.m3u8", nil)
		s.ServeMedia(w, r, "missing", "master.m3u8")

		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", w.Code)
		}
		var body struct {
			Error struct {
				Code      string `json:"code"`
				Message   string `json:"message"`
				Retry     bool   `json:"retry"`
				RequestID string `json:"requestId"`
			} `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode error body: %v (%s)", err, w.Body.String())
		}
		if body.Error.RequestID != "req_stream_1" {
			t.Fatalf("error.requestId = %q, want req_stream_1", body.Error.RequestID)
		}
		if w.Header().Get("X-Request-Id") != "req_stream_1" {
			t.Fatalf("X-Request-Id header = %q, want req_stream_1", w.Header().Get("X-Request-Id"))
		}
	})

	t.Run("generates requestId when header absent", func(t *testing.T) {
		w := httptest.NewRecorder()
		mediaError(w, ErrSegmentPreparing)

		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503", w.Code)
		}
		var body struct {
			Error struct {
				Code      string `json:"code"`
				Retry     bool   `json:"retry"`
				RequestID string `json:"requestId"`
			} `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode error body: %v (%s)", err, w.Body.String())
		}
		if !body.Error.Retry || body.Error.Code != "segment_preparing" {
			t.Fatalf("unexpected error payload: %+v", body.Error)
		}
		if !strings.HasPrefix(body.Error.RequestID, "req_") {
			t.Fatalf("error.requestId = %q, want req_* prefix", body.Error.RequestID)
		}
		if body.Error.RequestID != w.Header().Get("X-Request-Id") {
			t.Fatalf("error.requestId %q != X-Request-Id header %q", body.Error.RequestID, w.Header().Get("X-Request-Id"))
		}
	})
}
