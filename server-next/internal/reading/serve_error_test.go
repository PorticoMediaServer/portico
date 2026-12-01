package reading

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestServeMediaErrorIncludesRequestID(t *testing.T) {
	var svc Service

	t.Run("reuses response X-Request-Id header", func(t *testing.T) {
		w := httptest.NewRecorder()
		w.Header().Set("X-Request-Id", "req_from_middleware")
		r := httptest.NewRequest(http.MethodGet, "/v1/media/bad/source", nil)
		svc.ServeMedia(w, r, "bad", "source")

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
		if body.Error.RequestID != "req_from_middleware" {
			t.Fatalf("error.requestId = %q, want req_from_middleware", body.Error.RequestID)
		}
		if w.Header().Get("X-Request-Id") != "req_from_middleware" {
			t.Fatalf("X-Request-Id header = %q, want req_from_middleware", w.Header().Get("X-Request-Id"))
		}
	})

	t.Run("generates requestId when header absent", func(t *testing.T) {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, "/v1/media/bad/source", nil)
		svc.ServeMedia(w, r, "bad", "source")

		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", w.Code)
		}
		var body struct {
			Error struct {
				Code      string `json:"code"`
				RequestID string `json:"requestId"`
			} `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode error body: %v (%s)", err, w.Body.String())
		}
		if !strings.HasPrefix(body.Error.RequestID, "req_") {
			t.Fatalf("error.requestId = %q, want req_* prefix", body.Error.RequestID)
		}
		if body.Error.RequestID != w.Header().Get("X-Request-Id") {
			t.Fatalf("error.requestId %q != X-Request-Id header %q", body.Error.RequestID, w.Header().Get("X-Request-Id"))
		}
	})

	t.Run("retryable error includes requestId and retry flag", func(t *testing.T) {
		w := httptest.NewRecorder()
		w.Header().Set("X-Request-Id", "req_retry_1")
		writeErrorRetry(w, http.StatusServiceUnavailable, "busy", "Try again.")

		var body struct {
			Error struct {
				Code      string `json:"code"`
				Retry     bool   `json:"retry"`
				RequestID string `json:"requestId"`
			} `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode error body: %v", err)
		}
		if !body.Error.Retry || body.Error.Code != "busy" || body.Error.RequestID != "req_retry_1" {
			t.Fatalf("unexpected retryable error body: %+v", body.Error)
		}
	})
}
