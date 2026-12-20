package streaming

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type staticSettings DeliveryConfiguration

func (s staticSettings) Delivery() DeliveryConfiguration { return DeliveryConfiguration(s) }

func TestReplacedGrantReturns410StreamReplacedAndExpiresAfter2Min(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	lib := filepath.Join(dir, "lib")
	if err := os.MkdirAll(lib, 0o755); err != nil {
		t.Fatal(err)
	}
	media := filepath.Join(lib, "movie.mp4")
	if err := os.WriteFile(media, []byte("0123456789abcdef"), 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(media)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	streams, err := New(context.Background(), Options{
		Folder:    filepath.Join(dir, "work"),
		Libraries: func() []string { return []string{lib} },
	})
	if err != nil {
		t.Fatal(err)
	}
	streams.now = func() time.Time { return now }
	t.Cleanup(func() { _ = streams.Shutdown(context.Background()) })

	plan := DeliveryPlan{Mode: "direct", Strategy: DeliveryOriginal, SourceContainer: "mp4", SourceVideoCodec: "h264"}
	first, err := streams.Start(context.Background(), StartRequest{
		SessionID: "pbs_1", Generation: 1, Plan: plan, Path: media, Size: info.Size(), Modified: info.ModTime(),
	})
	if err != nil {
		t.Fatalf("first Start: %v", err)
	}

	second, err := streams.Start(context.Background(), StartRequest{
		SessionID: "pbs_1", Generation: 2, Plan: plan, Path: media, Size: info.Size(), Modified: info.ModTime(),
	})
	if err != nil {
		t.Fatalf("second Start: %v", err)
	}

	// Old replaced grant answers 410 Gone with code "stream_replaced".
	w := httptest.NewRecorder()
	streams.ServeMedia(w, httptest.NewRequest(http.MethodGet, first.URL, nil), first.Grant, "original")
	if w.Code != http.StatusGone {
		t.Fatalf("replaced grant status = %d, want 410: %s", w.Code, w.Body.String())
	}
	var payload struct {
		Error struct {
			Code          string `json:"code"`
			SessionID     string `json:"sessionId"`
			NewGeneration int    `json:"newGeneration"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode 410 body: %v", err)
	}
	if payload.Error.Code != "stream_replaced" || payload.Error.SessionID != "pbs_1" || payload.Error.NewGeneration != 2 {
		t.Fatalf("unexpected 410 payload: %+v", payload.Error)
	}

	// New grant serves 200 OK.
	w2 := httptest.NewRecorder()
	streams.ServeMedia(w2, httptest.NewRequest(http.MethodGet, second.URL, nil), second.Grant, "original")
	if w2.Code != http.StatusOK {
		t.Fatalf("new grant status = %d, want 200", w2.Code)
	}

	// Unknown grant still returns 404 not_found.
	wUnknown := httptest.NewRecorder()
	streams.ServeMedia(wUnknown, httptest.NewRequest(http.MethodGet, "/v1/media/nope/original", nil), "nope", "original")
	if wUnknown.Code != http.StatusNotFound || !strings.Contains(wUnknown.Body.String(), `"not_found"`) {
		t.Fatalf("unknown grant status=%d body=%s, want 404 not_found", wUnknown.Code, wUnknown.Body.String())
	}

	// After 2 minutes, replaced grant expires out of the LRU and falls back to 404.
	now = now.Add(2*time.Minute + time.Second)
	wExpired := httptest.NewRecorder()
	streams.ServeMedia(wExpired, httptest.NewRequest(http.MethodGet, first.URL, nil), first.Grant, "original")
	if wExpired.Code != http.StatusNotFound {
		t.Fatalf("expired replaced grant status = %d, want 404", wExpired.Code)
	}

	// Explicitly stopped grant (not replaced) returns 404 not_found.
	streams.Stop("pbs_1")
	wStopped := httptest.NewRecorder()
	streams.ServeMedia(wStopped, httptest.NewRequest(http.MethodGet, second.URL, nil), second.Grant, "original")
	if wStopped.Code != http.StatusNotFound {
		t.Fatalf("stopped grant status = %d, want 404", wStopped.Code)
	}
}

func TestFailedReplacementKeepsOldGrantAliveAtExistingURL(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	lib := filepath.Join(dir, "lib")
	if err := os.MkdirAll(lib, 0o755); err != nil {
		t.Fatal(err)
	}
	media := filepath.Join(lib, "movie.mp4")
	if err := os.WriteFile(media, []byte("0123456789abcdef"), 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(media)
	if err != nil {
		t.Fatal(err)
	}

	settings := staticSettings(DeliveryConfiguration{MaxConversions: 1})
	streams, err := New(context.Background(), Options{
		Folder:    filepath.Join(dir, "work"),
		Libraries: func() []string { return []string{lib} },
		Settings:  settings,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = streams.Shutdown(context.Background()) })

	// Occupy the single conversion slot with another session.
	streams.hls.mu.Lock()
	other := &stream{
		id:      "other-id",
		session: "pbs_other",
		grant:   "grant-other",
		mode:    "hls",
		plan:    &DeliveryPlan{Mode: "hls", VideoAction: "convert"},
		changed: make(chan struct{}),
	}
	streams.hls.streams[other.id] = other
	streams.byGrant[other.grant] = other
	streams.bySession[other.session] = other
	streams.hls.mu.Unlock()

	directPlan := DeliveryPlan{Mode: "direct", Strategy: DeliveryOriginal, SourceContainer: "mp4", SourceVideoCodec: "h264"}
	first, err := streams.Start(context.Background(), StartRequest{
		SessionID: "pbs_keep", Generation: 1, Plan: directPlan, Path: media, Size: info.Size(), Modified: info.ModTime(),
	})
	if err != nil {
		t.Fatalf("initial Start: %v", err)
	}

	// Attempt to replace with a conversion while capacity is full.
	convertPlan := DeliveryPlan{Mode: "hls", Strategy: DeliveryVideoConversion, VideoAction: "convert", OutputVideoCodec: "h264"}
	streams.hls.binary = "/bin/true"
	_, err = streams.Start(context.Background(), StartRequest{
		SessionID: "pbs_keep", Generation: 2, Plan: convertPlan, Path: media, Size: info.Size(), Modified: info.ModTime(),
	})
	if !errors.Is(err, ErrConversionCapacity) {
		t.Fatalf("expected ErrConversionCapacity, got %v", err)
	}

	// Old grant MUST still serve 200 OK (never stopped, never marked 410).
	w := httptest.NewRecorder()
	streams.ServeMedia(w, httptest.NewRequest(http.MethodGet, first.URL, nil), first.Grant, "original")
	if w.Code != http.StatusOK {
		t.Fatalf("old grant after failed replacement answered %d, want 200: %s", w.Code, w.Body.String())
	}
}

func TestSegmentCacheControlPrivateNoStore(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	streams, err := New(context.Background(), Options{Folder: filepath.Join(dir, "work")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = streams.Shutdown(context.Background()) })

	stDir := filepath.Join(streams.hls.root, "st1")
	if err := os.MkdirAll(stDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if streams.hls.outputRoot == nil {
		root, err := os.OpenRoot(streams.hls.root)
		if err != nil {
			t.Fatal(err)
		}
		streams.hls.outputRoot = root
		t.Cleanup(func() { _ = root.Close() })
	}
	if err := os.WriteFile(filepath.Join(stDir, "generation"), []byte(outputStamp), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"init.mp4", "segment-000000.m4s", "segment-000000.ts"} {
		if err := os.WriteFile(filepath.Join(stDir, name), []byte("segment-bytes"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		container string
		file      string
		wantCT    string
	}{
		{"fmp4_hls", "init.mp4", "video/mp4"},
		{"fmp4_hls", "segment-000000.m4s", "video/iso.segment"},
		{"mpegts_hls", "segment-000000.ts", "video/mp2t"},
	} {
		streams.hls.mu.Lock()
		st := &stream{
			id:      "st1",
			session: "s-" + tc.file,
			grant:   "grant-" + tc.file,
			mode:    "hls",
			plan:    &DeliveryPlan{Mode: "hls", OutputContainer: tc.container, Duration: 60},
			output:  "complete",
			changed: make(chan struct{}),
		}
		streams.hls.streams[st.id] = st
		streams.byGrant[st.grant] = st
		streams.bySession[st.session] = st
		streams.hls.mu.Unlock()

		w := httptest.NewRecorder()
		streams.ServeMedia(w, httptest.NewRequest(http.MethodGet, "/v1/media/"+st.grant+"/"+tc.file, nil), st.grant, tc.file)
		if w.Code != http.StatusOK {
			t.Fatalf("%s status = %d, want 200: %s", tc.file, w.Code, w.Body.String())
		}
		if got := w.Header().Get("Cache-Control"); got != "private, no-store" {
			t.Fatalf("%s Cache-Control = %q, want %q", tc.file, got, "private, no-store")
		}
		if got := w.Header().Get("Content-Type"); got != tc.wantCT {
			t.Fatalf("%s Content-Type = %q, want %q", tc.file, got, tc.wantCT)
		}
	}
}

func TestTailWriterPreservesFirstErrorLineAndClassifies(t *testing.T) {
	t.Parallel()
	tw := &tailWriter{limit: 4096}
	_, _ = tw.Write([]byte("av_interleaved_write_frame(): No space left on device\n"))
	noise := strings.Repeat("[hls @ 0x7f0001] muxer trailing flush warning\n", 200)
	_, _ = tw.Write([]byte(noise))

	diag := sanitizeConverterOutput(tw.String())
	if len(diag) > 2000 {
		t.Fatalf("sanitized diagnostic exceeded 2000 bytes: %d", len(diag))
	}
	if !strings.Contains(diag, "No space left on device") {
		t.Fatalf("first error line lost from diagnostic: %q", diag[:min(len(diag), 200)])
	}
	if got := classifyConverterFailure(diag); got != FailureOutOfSpace {
		t.Fatalf("classifyConverterFailure = %q, want %q", got, FailureOutOfSpace)
	}
}

func TestStagedConversionCountsTowardMaxConversions(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	streams, err := New(context.Background(), Options{
		Folder:   filepath.Join(dir, "work"),
		Settings: staticSettings(DeliveryConfiguration{MaxConversions: 1}),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = streams.Shutdown(context.Background()) })

	first := &stream{
		id:      "staged-1",
		session: "pbs_1",
		grant:   "grant-1",
		mode:    "hls",
		plan:    &DeliveryPlan{Mode: "hls", VideoAction: "convert"},
		changed: make(chan struct{}),
	}
	if _, err := streams.stage(first, nil); err != nil {
		t.Fatalf("first stage: %v", err)
	}
	second := &stream{
		id:      "staged-2",
		session: "pbs_2",
		grant:   "grant-2",
		mode:    "hls",
		plan:    &DeliveryPlan{Mode: "hls", VideoAction: "convert"},
		changed: make(chan struct{}),
	}
	if _, err := streams.stage(second, nil); !errors.Is(err, ErrConversionCapacity) {
		t.Fatalf("second concurrent stage err = %v, want ErrConversionCapacity", err)
	}
	streams.stop(first)
	if _, err := streams.stage(second, nil); err != nil {
		t.Fatalf("stage after rollback err = %v, want nil", err)
	}
}
