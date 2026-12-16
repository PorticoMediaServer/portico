package api

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/PorticoMediaServer/portico/server-next/internal/livefeed"
)

func decompressBody(t *testing.T, encoding string, raw []byte) []byte {
	t.Helper()
	switch encoding {
	case "":
		return raw
	case "gzip":
		gr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("gzip.NewReader: %v", err)
		}
		defer gr.Close()
		out, err := io.ReadAll(gr)
		if err != nil {
			t.Fatalf("gzip read: %v", err)
		}
		return out
	case "zstd":
		zr, err := zstd.NewReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("zstd.NewReader: %v", err)
		}
		defer zr.Close()
		out, err := io.ReadAll(zr)
		if err != nil {
			t.Fatalf("zstd read: %v", err)
		}
		return out
	default:
		t.Fatalf("unexpected Content-Encoding %q", encoding)
		return nil
	}
}

func hasVaryToken(h http.Header, want string) bool {
	for _, val := range h.Values("Vary") {
		for _, part := range strings.Split(val, ",") {
			if strings.EqualFold(strings.TrimSpace(part), want) {
				return true
			}
		}
	}
	return false
}

func TestNegotiateEncodingQualityWeights(t *testing.T) {
	t.Parallel()
	cases := []struct {
		headers []string
		want    string
	}{
		{nil, ""},
		{[]string{"identity"}, ""},
		{[]string{"br"}, ""},
		{[]string{"gzip"}, "gzip"},
		{[]string{"x-gzip"}, "gzip"},
		{[]string{"gzip, deflate, br"}, "gzip"},
		{[]string{"gzip, deflate, br, zstd"}, "zstd"},
		{[]string{"zstd;q=0.8, gzip;q=0.8"}, "zstd"},
		{[]string{"zstd;q=0.5, gzip;q=0.9"}, "gzip"},
		{[]string{"zstd;q=0, gzip"}, "gzip"},
		{[]string{"gzip;q=0"}, ""},
		{[]string{"zstd;q=0, gzip;q=0, *;q=1"}, ""},
		{[]string{"*;q=0.5"}, "gzip"},
		{[]string{"*;q=0"}, ""},
		{[]string{"gzip;q=0.5", "zstd;q=0.9"}, "zstd"},
		{[]string{"gzip;q=invalid, zstd;q=0.7"}, "zstd"},
	}
	for _, tc := range cases {
		if got := negotiateEncoding(tc.headers); got != tc.want {
			t.Errorf("negotiateEncoding(%q) = %q, want %q", tc.headers, got, tc.want)
		}
	}
}

func TestCompressionMiddlewareAndWireRatios(t *testing.T) {
	t.Parallel()
	s, token, _ := seeded(t)
	libs := get[Libraries](t, s, token, "/v1/libraries")
	filmLibID := libs.Items[0].ID

	// Seed a Continue Watching entry so /v1/home carries rich rows and summaries.
	firstFilm := get[ItemPage](t, s, token, "/v1/items?library="+filmLibID+"&kind=movie&limit=1").Items[0]
	if w := call(t, s, "PUT", "/v1/items/"+firstFilm.ID+"/state", token, map[string]any{"positionMs": 120_000}, nil); w.Code != 200 {
		t.Fatalf("PUT state answered %d", w.Code)
	}

	endpoints := []struct {
		name     string
		path     string
		minRatio float64
	}{
		{"home", "/v1/home", 3.0},
		{"library_items_40", "/v1/items?library=" + filmLibID + "&kind=movie&limit=40", 4.0},
		{"openapi", "/v1/openapi.json", 5.0},
	}

	for _, ep := range endpoints {
		reqRaw := newRequest("GET", ep.path, token, nil)
		wRaw := serve(s, reqRaw)
		if wRaw.Code != 200 || wRaw.Header().Get("Content-Encoding") != "" {
			t.Fatalf("%s uncompressed: code=%d ce=%q", ep.name, wRaw.Code, wRaw.Header().Get("Content-Encoding"))
		}
		if !hasVaryToken(wRaw.Header(), "Accept-Encoding") {
			t.Errorf("%s missing Vary: Accept-Encoding", ep.name)
		}
		plain := wRaw.Body.Bytes()
		if len(plain) < compressMinBytes {
			t.Fatalf("%s fixture too small (%d bytes) to test compression", ep.name, len(plain))
		}

		for _, tc := range []struct {
			accept  string
			wantEnc string
		}{
			{"gzip", "gzip"},
			{"zstd", "zstd"},
			{"gzip, deflate, br, zstd", "zstd"},
			{"zstd;q=0.4, gzip;q=0.9", "gzip"},
			{"zstd;q=0, gzip;q=0", ""},
		} {
			req := newRequest("GET", ep.path, token, nil)
			req.Header.Set("Accept-Encoding", tc.accept)
			w := serve(s, req)
			if w.Code != 200 {
				t.Fatalf("%s (%s): code=%d", ep.name, tc.accept, w.Code)
			}
			gotEnc := w.Header().Get("Content-Encoding")
			if gotEnc != tc.wantEnc {
				t.Fatalf("%s (%s): Content-Encoding=%q, want %q", ep.name, tc.accept, gotEnc, tc.wantEnc)
			}
			if !hasVaryToken(w.Header(), "Accept-Encoding") {
				t.Errorf("%s (%s): missing Vary: Accept-Encoding", ep.name, tc.accept)
			}
			if tc.wantEnc != "" && w.Header().Get("Content-Length") != "" {
				t.Errorf("%s (%s): Content-Length must be removed when compressed, got %q", ep.name, tc.accept, w.Header().Get("Content-Length"))
			}
			decoded := decompressBody(t, gotEnc, w.Body.Bytes())
			if !bytes.Equal(decoded, plain) {
				t.Fatalf("%s (%s): decompressed payload differs from uncompressed body", ep.name, tc.accept)
			}
			if tc.accept == "gzip" || tc.accept == "zstd" {
				ratio := float64(len(plain)) / float64(w.Body.Len())
				t.Logf("wire-bytes %s [%s]: uncompressed=%dB compressed=%dB ratio=%.2fx", ep.name, tc.wantEnc, len(plain), w.Body.Len(), ratio)
				if ratio < ep.minRatio {
					t.Errorf("%s [%s]: ratio %.2fx < %.1fx (%dB -> %dB)", ep.name, tc.wantEnc, ratio, ep.minRatio, len(plain), w.Body.Len())
				}
			}
		}
	}

	// Small (< 1024 B) JSON response is not compressed, yet still advertises Vary: Accept-Encoding.
	reqSmall := newRequest("GET", "/v1/health/live", "", nil)
	reqSmall.Header.Set("Accept-Encoding", "zstd, gzip")
	wSmall := serve(s, reqSmall)
	if wSmall.Code != 200 || wSmall.Header().Get("Content-Encoding") != "" || !hasVaryToken(wSmall.Header(), "Accept-Encoding") {
		t.Fatalf("small reply: code=%d ce=%q vary=%v", wSmall.Code, wSmall.Header().Get("Content-Encoding"), wSmall.Header().Values("Vary"))
	}

	// HEAD and Range requests skip compression.
	reqHead := newRequest("HEAD", "/v1/home", token, nil)
	reqHead.Header.Set("Accept-Encoding", "zstd, gzip")
	wHead := serve(s, reqHead)
	if wHead.Code != 200 || wHead.Header().Get("Content-Encoding") != "" {
		t.Fatalf("HEAD /v1/home: code=%d ce=%q", wHead.Code, wHead.Header().Get("Content-Encoding"))
	}
	reqRange := newRequest("GET", "/v1/home", token, nil)
	reqRange.Header.Set("Accept-Encoding", "zstd, gzip")
	reqRange.Header.Set("Range", "bytes=0-100")
	wRange := serve(s, reqRange)
	if wRange.Header().Get("Content-Encoding") != "" {
		t.Fatalf("Range request was unexpectedly compressed: ce=%q", wRange.Header().Get("Content-Encoding"))
	}

	// ResponseController Unwrap + Flusher work cleanly through compressResponseWriter.
	rec := httptest.NewRecorder()
	s.serveCompressed(rec, reqSmall, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(bytes.Repeat([]byte(`{"k":"v"}`), 200))
		if err := http.NewResponseController(w).Flush(); err != nil {
			t.Errorf("ResponseController.Flush failed: %v", err)
		}
	})
	if !rec.Flushed || rec.Header().Get("Content-Encoding") != "zstd" {
		t.Fatalf("flushed=%v ce=%q, want true zstd", rec.Flushed, rec.Header().Get("Content-Encoding"))
	}
}

func TestWeakETagAndIfNoneMatchCatalogueGETs(t *testing.T) {
	t.Parallel()
	s, owner, members := seededWith(t, 600, 1)
	token := members[0]
	libs := get[Libraries](t, s, token, "/v1/libraries")
	filmLib := libs.Items[0]
	film := get[ItemPage](t, s, token, "/v1/items?library="+filmLib.ID+"&kind=movie&limit=1").Items[0]

	paths := []string{"/v1/home", "/v1/libraries", "/v1/items/" + film.ID}
	tags := map[string]string{}

	for _, path := range paths {
		var firstTag string
		for _, enc := range []string{"", "gzip", "zstd"} {
			r := newRequest("GET", path, token, nil)
			if enc != "" {
				r.Header.Set("Accept-Encoding", enc)
			}
			w := serve(s, r)
			if w.Code != 200 {
				t.Fatalf("GET %s (%s): code=%d", path, enc, w.Code)
			}
			etag := w.Header().Get("ETag")
			if !strings.HasPrefix(etag, `W/"`) || !strings.HasSuffix(etag, `"`) {
				t.Fatalf("GET %s (%s): ETag=%q, want weak ETag W/\"...\"", path, enc, etag)
			}
			cc := w.Header().Get("Cache-Control")
			if cc != "private, no-cache" || strings.Contains(cc, "public") {
				t.Fatalf("GET %s (%s): Cache-Control=%q, want private, no-cache", path, enc, cc)
			}
			if firstTag == "" {
				firstTag = etag
			} else if etag != firstTag {
				t.Fatalf("GET %s (%s): ETag %q differs from identity ETag %q", path, enc, etag, firstTag)
			}

			// Exact weak ETag, strong equivalent, list, and wildcard all return 304 with 0 bytes.
			strong := strings.TrimPrefix(etag, "W/")
			for _, inm := range []string{etag, strong, `"other", ` + etag + `, "z"`, "*"} {
				cond := newRequest("GET", path, token, nil)
				cond.Header.Set("If-None-Match", inm)
				if enc != "" {
					cond.Header.Set("Accept-Encoding", enc)
				}
				w304 := serve(s, cond)
				if w304.Code != http.StatusNotModified || w304.Body.Len() != 0 || w304.Header().Get("Content-Encoding") != "" {
					t.Fatalf("GET %s (%s) If-None-Match=%s: code=%d body=%d ce=%q", path, enc, inm, w304.Code, w304.Body.Len(), w304.Header().Get("Content-Encoding"))
				}
				if w304.Header().Get("ETag") != etag {
					t.Fatalf("GET %s 304 missing matching ETag: got %q want %q", path, w304.Header().Get("ETag"), etag)
				}
			}

			// Stale ETag returns full 200.
			stale := newRequest("GET", path, token, nil)
			stale.Header.Set("If-None-Match", `W/"stale"`)
			if enc != "" {
				stale.Header.Set("Accept-Encoding", enc)
			}
			if w200 := serve(s, stale); w200.Code != 200 || w200.Body.Len() == 0 {
				t.Fatalf("GET %s (%s) stale ETag: code=%d body=%d", path, enc, w200.Code, w200.Body.Len())
			}
		}
		tags[path] = firstTag
	}

	// Mutating watch progress changes both /v1/items/{id} and /v1/home ETags.
	if w := call(t, s, "PUT", "/v1/items/"+film.ID+"/state", token, map[string]any{"positionMs": 65_000}, nil); w.Code != 200 {
		t.Fatalf("PUT state: %d", w.Code)
	}
	for _, path := range []string{"/v1/items/" + film.ID, "/v1/home"} {
		cond := newRequest("GET", path, token, nil)
		cond.Header.Set("If-None-Match", tags[path])
		w := serve(s, cond)
		if w.Code != 200 || w.Header().Get("ETag") == tags[path] {
			t.Fatalf("%s after state change: code=%d oldETag=%q newETag=%q", path, w.Code, tags[path], w.Header().Get("ETag"))
		}
	}

	// Renaming a library changes /v1/libraries ETag.
	newName := filmLib.Name + " HD"
	if w := call(t, s, "PATCH", "/v1/admin/libraries/"+filmLib.ID, owner, LibraryEdit{Name: &newName}, nil); w.Code != 200 {
		t.Fatalf("PATCH library: %d %s", w.Code, w.Body)
	}
	condLib := newRequest("GET", "/v1/libraries", token, nil)
	condLib.Header.Set("If-None-Match", tags["/v1/libraries"])
	if w := serve(s, condLib); w.Code != 200 || w.Header().Get("ETag") == tags["/v1/libraries"] {
		t.Fatalf("/v1/libraries after rename: code=%d oldETag=%q newETag=%q", w.Code, tags["/v1/libraries"], w.Header().Get("ETag"))
	}
}

func TestStreamingAndBinaryEndpointsNeverCompressed(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 20, 0)

	// 1. SSE /v1/events with Accept-Encoding: zstd, gzip must remain uncompressed and flushable.
	ts := httptest.NewServer(s)
	defer ts.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", ts.URL+"/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+owner)
	req.Header.Set("Accept-Encoding", "zstd, gzip")
	// Disable Go http.Client auto-gunzip so we inspect the real wire Content-Encoding header.
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET /v1/events: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != "" || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("/v1/events: status=%d ct=%q ce=%q", resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Content-Encoding"))
	}
	lineCh := make(chan string, 16)
	go func() {
		for sc := bufio.NewScanner(resp.Body); sc.Scan(); {
			lineCh <- sc.Text()
		}
	}()
	sawConnected, sawReady := false, false
	deadline := time.After(3 * time.Second)
	for !(sawConnected && sawReady) {
		select {
		case line := <-lineCh:
			if strings.Contains(line, ": connected") {
				sawConnected = true
			}
			if strings.Contains(line, "event: ready") {
				sawReady = true
			}
		case <-deadline:
			t.Fatalf("SSE did not flush promptly (connected=%v ready=%v)", sawConnected, sawReady)
		}
	}

	// 2. Media grant binary streaming response (> 4 KiB) is never compressed.
	s.ServeMediaWith(func(w http.ResponseWriter, r *http.Request, grant, file string) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(bytes.Repeat([]byte("M"), 8192))
	})
	reqMedia := newRequest("GET", "/v1/media/testgrant/video.mp4", "", nil)
	reqMedia.Header.Set("Accept-Encoding", "zstd, gzip")
	wMedia := serve(s, reqMedia)
	if wMedia.Code != 200 || wMedia.Header().Get("Content-Encoding") != "" || wMedia.Body.Len() != 8192 {
		t.Fatalf("media response: code=%d ce=%q len=%d", wMedia.Code, wMedia.Header().Get("Content-Encoding"), wMedia.Body.Len())
	}

	// 3. Artwork image response is never compressed.
	var poster bytes.Buffer
	_ = jpeg.Encode(&poster, image.NewRGBA(image.Rect(0, 0, 400, 600)), nil)
	const imgHash = "0123456789abcdef0123456789abcdef"
	if err := s.artwork.Put(imgHash, poster.Bytes()); err != nil {
		t.Fatalf("artwork.Put: %v", err)
	}
	reqImg := newRequest("GET", "/v1/images/"+imgHash, "", nil)
	reqImg.Header.Set("Accept-Encoding", "zstd, gzip")
	wImg := serve(s, reqImg)
	if wImg.Code != 200 || wImg.Header().Get("Content-Encoding") != "" || wImg.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("image response: code=%d ct=%q ce=%q", wImg.Code, wImg.Header().Get("Content-Type"), wImg.Header().Get("Content-Encoding"))
	}
}

func TestLivefeedFifteenMinuteLastEventIDReplay(t *testing.T) {
	origFallback := eventsFallback
	eventsFallback = time.Hour
	t.Cleanup(func() { eventsFallback = origFallback })

	s, _, members := seededWith(t, 10, 1)
	token := members[0]
	var offset atomic.Int64
	base := time.Now()
	s.setClock(func() time.Time { return base.Add(time.Duration(offset.Load())) })
	// Reset livefeed publisher to use the controllable clock.
	s.live = livefeed.New(func() time.Time { return s.now() })

	first := openSSE(t, s, "/v1/events", token)
	idLine := first.waitLine(t, "id: ", 2*time.Second)
	cursor := strings.TrimPrefix(idLine, "id: ")
	first.waitLine(t, "event: ready", 2*time.Second)

	v := viewerOfToken(t, s, token)
	offset.Store(int64(2 * time.Minute))
	s.live.ToAccount(v.UserID, livefeed.TopicPlayback, livefeed.OpUpdated, "ses_ten_min_replay")

	// Reconnect 10 minutes later using Last-Event-ID: event replays cleanly without resync.
	offset.Store(int64(10 * time.Minute))
	reconnected := openSSEWithHeaders(t, s, "/v1/events", token, map[string]string{"Last-Event-ID": cursor})
	reconnected.waitLine(t, ": connected", 2*time.Second)
	deadline := time.After(2 * time.Second)
	for {
		select {
		case line := <-reconnected.lines:
			if strings.Contains(line, "event: resync") {
				t.Fatalf("unexpected resync for 10-minute-old Last-Event-ID cursor")
			}
			if strings.Contains(line, "ses_ten_min_replay") {
				goto testExpired
			}
		case <-deadline:
			t.Fatal("timed out waiting for replayed livefeed event after 10m gap")
		}
	}

testExpired:
	// After 16 minutes (past 15m window), a renewed token with the same cursor gracefully falls back to resync.
	offset.Store(int64(16 * time.Minute))
	claims, err := s.tokens.ExpiredAccess(token)
	if err != nil {
		t.Fatal(err)
	}
	freshToken, _ := s.tokens.Access(claims, s.now(), s.now().Add(time.Hour))
	expired := openSSEWithHeaders(t, s, "/v1/events", freshToken, map[string]string{"Last-Event-ID": cursor})
	expired.waitLine(t, "event: resync", 2*time.Second)
}

func openSSEWithHeaders(t *testing.T, s *Server, path, token string, extra map[string]string) *sseReader {
	t.Helper()
	ts := httptest.NewServer(s)
	t.Cleanup(ts.Close)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	for k, v := range extra {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s failed: err=%v resp=%v", path, err, resp)
	}
	r := &sseReader{resp: resp, lines: make(chan string, 128), closed: make(chan struct{})}
	go func() {
		defer close(r.closed)
		defer resp.Body.Close()
		for sc := bufio.NewScanner(resp.Body); sc.Scan(); {
			r.lines <- sc.Text()
		}
	}()
	return r
}

func TestIdentityProofGETCORSSimpleAndConnectionHints(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	const hosted = "https://web.getportico.tv"
	nonce := strings.Repeat("q", 43)

	// 1. CORS-simple GET from home IP with no request body and no Content-Type.
	rHome := httptest.NewRequest("GET", "http://portico.test/v1/system/identity-proof?nonce="+nonce, nil)
	rHome.RemoteAddr = "127.0.0.1:50000"
	rHome.Header.Set("Origin", hosted)
	rHome.Header.Set("Accept", "application/json; portico-route-proof=2")
	wHome := serve(s, rHome)
	if wHome.Code != 200 {
		t.Fatalf("GET identity-proof (home) answered %d: %s", wHome.Code, wHome.Body)
	}
	if wHome.Header().Get("Cache-Control") != "no-store" || wHome.Header().Get("Access-Control-Allow-Origin") != hosted {
		t.Fatalf("GET identity-proof headers=%v", wHome.Header())
	}
	var proof IdentityProof
	if err := jsonInto(wHome, &proof); err != nil {
		t.Fatal(err)
	}
	if proof.Connection == nil || !proof.Connection.AtHome || proof.Connection.SecureConnections != "preferred" {
		t.Fatalf("home advisory connection = %+v, want atHome=true secureConnections=preferred", proof.Connection)
	}
	dec := base64.RawURLEncoding.DecodeString
	rawPayload, _ := dec(proof.Payload)
	sig, _ := dec(proof.Signature)
	var said struct {
		Kind, Version, BaseURL, Nonce, ServerID, PublicKey, Fingerprint string
	}
	if err := json.Unmarshal(rawPayload, &said); err != nil {
		t.Fatal(err)
	}
	pub, _ := dec(said.PublicKey)
	if !ed25519.Verify(pub, rawPayload, sig) {
		t.Fatal("GET identity-proof signature invalid")
	}
	if said.Kind != "portico.route-proof" || said.Version != "1" || said.Nonce != nonce || said.BaseURL != "http://portico.test" {
		t.Fatalf("GET identity-proof payload=%+v", said)
	}
	sum := sha256.Sum256(append([]byte("portico.server.identity.v1\x00"), pub...))
	if wantID := "srv_" + base64.RawURLEncoding.EncodeToString(sum[:]); said.ServerID != wantID {
		t.Fatalf("serverId=%q, want %q", said.ServerID, wantID)
	}

	// 2. Explicit baseUrl + away IP + secureConnections=required reflected in advisory connection.
	saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
		v.RemoteSecurity = "standard"
		v.SecureConnections = "required"
	})
	explicitOrigin := "https://media.example.com:8443"
	rAway := httptest.NewRequest("GET", "https://media.example.com:8443/v1/system/identity-proof?nonce="+nonce+"&baseUrl="+url.QueryEscape(explicitOrigin), nil)
	rAway.RemoteAddr = "198.51.100.7:41000"
	rAway.Header.Set("Origin", hosted)
	wAway := serve(s, rAway)
	if wAway.Code != 200 {
		t.Fatalf("GET identity-proof (away TLS) answered %d: %s", wAway.Code, wAway.Body)
	}
	var awayProof IdentityProof
	if err := jsonInto(wAway, &awayProof); err != nil {
		t.Fatal(err)
	}
	if awayProof.Connection == nil || awayProof.Connection.AtHome || awayProof.Connection.SecureConnections != "required" {
		t.Fatalf("away advisory connection = %+v, want atHome=false secureConnections=required", awayProof.Connection)
	}
	awayPayload, _ := dec(awayProof.Payload)
	var awaySaid struct{ BaseURL, Nonce string }
	_ = json.Unmarshal(awayPayload, &awaySaid)
	if awaySaid.BaseURL != explicitOrigin || awaySaid.Nonce != nonce {
		t.Fatalf("explicit baseUrl payload = %+v", awaySaid)
	}

	// 3. Invalid/missing/duplicate nonce strictly rejected with 400.
	for _, bad := range []string{
		"/v1/system/identity-proof",
		"/v1/system/identity-proof?nonce=short",
		"/v1/system/identity-proof?nonce=" + strings.Repeat("!", 43),
		"/v1/system/identity-proof?nonce=" + nonce + "&nonce=" + nonce,
	} {
		req := httptest.NewRequest("GET", "https://media.example.com:8443"+bad, nil)
		if w := serve(s, req); w.Code != 400 {
			t.Errorf("GET %s answered %d, want 400", bad, w.Code)
		}
	}

	// 4. POST /v1/system/identity-proof remains backward-compatible (omits connection key).
	postReq := newRequest("POST", "/v1/system/identity-proof", "", IdentityQuestion{BaseURL: "http://portico.test", Nonce: nonce})
	postReq.RemoteAddr = "127.0.0.1:50000"
	wPost := serve(s, postReq)
	if wPost.Code != 200 {
		t.Fatalf("POST identity-proof answered %d: %s", wPost.Code, wPost.Body)
	}
	var postMap map[string]any
	if err := json.Unmarshal(wPost.Body.Bytes(), &postMap); err != nil {
		t.Fatal(err)
	}
	keys := make([]string, 0, len(postMap))
	for k := range postMap {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	if !slices.Equal(keys, []string{"payload", "signature"}) {
		t.Fatalf("POST identity-proof top-level keys = %v, want [payload signature]", keys)
	}
}

func TestColdConnectAndHomeWireByteAndRTTBudgets(t *testing.T) {
	t.Parallel()
	s, token, _ := seeded(t)
	libs := get[Libraries](t, s, token, "/v1/libraries")
	firstFilm := get[ItemPage](t, s, token, "/v1/items?library="+libs.Items[0].ID+"&kind=movie&limit=1").Items[0]
	if w := call(t, s, "PUT", "/v1/items/"+firstFilm.ID+"/state", token, map[string]any{"positionMs": 90_000}, nil); w.Code != 200 {
		t.Fatalf("PUT state: %d", w.Code)
	}
	nonce := strings.Repeat("r", 43)

	type flowResult struct {
		rtts           int
		wireBytes      int
		uncompBytes    int
		revalBodyBytes int
	}
	runFlow := func(acceptEncoding string) flowResult {
		var res flowResult
		etags := map[string]string{}

		// RTT 1: CORS-simple GET identity-proof (no OPTIONS preflight, includes advisory connection hints).
		rProof := httptest.NewRequest("GET", "http://portico.test/v1/system/identity-proof?nonce="+nonce, nil)
		rProof.RemoteAddr = "127.0.0.1:42000"
		rProof.Header.Set("Origin", "https://web.getportico.tv")
		if acceptEncoding != "" {
			rProof.Header.Set("Accept-Encoding", acceptEncoding)
		}
		wProof := serve(s, rProof)
		if wProof.Code != 200 {
			t.Fatalf("proof failed: %d", wProof.Code)
		}
		var proof IdentityProof
		if err := json.Unmarshal(decompressBody(t, wProof.Header().Get("Content-Encoding"), wProof.Body.Bytes()), &proof); err != nil {
			t.Fatal(err)
		}
		if proof.Connection == nil {
			t.Fatal("proof missing advisory connection hints; would require extra RTT")
		}
		res.rtts++
		res.wireBytes += wProof.Body.Len()
		res.uncompBytes += len(decompressBody(t, wProof.Header().Get("Content-Encoding"), wProof.Body.Bytes()))

		// RTT 2 & 3: GET /v1/libraries and GET /v1/home.
		for _, path := range []string{"/v1/libraries", "/v1/home"} {
			req := newRequest("GET", path, token, nil)
			if acceptEncoding != "" {
				req.Header.Set("Accept-Encoding", acceptEncoding)
			}
			w := serve(s, req)
			if w.Code != 200 {
				t.Fatalf("GET %s failed: %d", path, w.Code)
			}
			etags[path] = w.Header().Get("ETag")
			res.rtts++
			res.wireBytes += w.Body.Len()
			res.uncompBytes += len(decompressBody(t, w.Header().Get("Content-Encoding"), w.Body.Bytes()))
		}

		// Warm revalidation with If-None-Match yields 0 body bytes.
		for _, path := range []string{"/v1/libraries", "/v1/home"} {
			req := newRequest("GET", path, token, nil)
			req.Header.Set("If-None-Match", etags[path])
			if acceptEncoding != "" {
				req.Header.Set("Accept-Encoding", acceptEncoding)
			}
			w := serve(s, req)
			if w.Code != http.StatusNotModified {
				t.Fatalf("reval %s: code=%d, want 304", path, w.Code)
			}
			res.revalBodyBytes += w.Body.Len()
		}
		return res
	}

	plain := runFlow("")
	gz := runFlow("gzip")
	zs := runFlow("zstd")

	const maxColdRTTs = 3
	const maxCompressedFlowBytes = 12_000
	for name, r := range map[string]flowResult{"gzip": gz, "zstd": zs} {
		ratio := float64(plain.uncompBytes) / float64(r.wireBytes)
		t.Logf("cold-connect+home [%s]: rtts=%d uncompressed=%dB wire=%dB ratio=%.2fx reval=%dB",
			name, r.rtts, plain.uncompBytes, r.wireBytes, ratio, r.revalBodyBytes)
		if r.rtts > maxColdRTTs {
			t.Errorf("%s cold-connect+home RTTs=%d > budget %d", name, r.rtts, maxColdRTTs)
		}
		if r.wireBytes > maxCompressedFlowBytes {
			t.Errorf("%s cold-connect+home wire=%dB > budget %dB", name, r.wireBytes, maxCompressedFlowBytes)
		}
		if ratio < 3.0 {
			t.Errorf("%s cold-connect+home ratio=%.2fx < 3.0x (%dB -> %dB)", name, ratio, plain.uncompBytes, r.wireBytes)
		}
		if r.revalBodyBytes != 0 {
			t.Errorf("%s warm revalidation body=%dB, want 0", name, r.revalBodyBytes)
		}
	}
	_ = fmt.Sprint(plain.wireBytes)
}
