package api

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
)

// blockingResponseWriter pauses after the first non-empty Write so a test can trigger
// mid-stream revocation deterministically without depending on kernel TCP buffers.
type blockingResponseWriter struct {
	*httptest.ResponseRecorder
	once   sync.Once
	began  chan struct{}
	resume chan struct{}
	bytes  atomic.Int64
}

func newBlockingResponseWriter() *blockingResponseWriter {
	return &blockingResponseWriter{
		ResponseRecorder: httptest.NewRecorder(),
		began:            make(chan struct{}),
		resume:           make(chan struct{}),
	}
}

func (w *blockingResponseWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseRecorder.Write(p)
	w.bytes.Add(int64(n))
	if n > 0 {
		w.once.Do(func() {
			close(w.began)
			<-w.resume
		})
	}
	return n, err
}

func startLiveFromPeer(t *testing.T, s *Server, peer, token, channelID string) PlaybackSession {
	t.Helper()
	r := newRequest(http.MethodPost, "/v1/playback/sessions", token, PlaybackStart{Channel: channelID})
	r.RemoteAddr = peer + ":4000"
	w := serve(s, r)
	if w.Code != http.StatusCreated {
		t.Fatalf("start live from %s answered %d: %s", peer, w.Code, w.Body)
	}
	var started PlaybackSession
	if err := jsonInto(w, &started); err != nil {
		t.Fatal(err)
	}
	return started
}

func openLiveStreamProbe(t *testing.T, s *Server, peer, streamURL string) (*livePermissionProbe, <-chan struct{}) {
	t.Helper()
	probe := &livePermissionProbe{ResponseRecorder: httptest.NewRecorder(), began: make(chan struct{})}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		r := newRequest(http.MethodGet, streamURL, "", nil)
		r.RemoteAddr = peer + ":4001"
		s.ServeHTTP(probe, r)
	}()
	select {
	case <-probe.began:
	case <-finished:
		t.Fatalf("live stream %s ended before sending bytes (code=%d body=%s)", streamURL, probe.Code, probe.Body.String())
	case <-time.After(3 * time.Second):
		t.Fatalf("live stream %s sent no bytes within 3s", streamURL)
	}
	return probe, finished
}

func awayHTTPHandler(s *Server) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = away + ":44444"
		s.ServeHTTP(w, r)
	})
}

// Verifies immediate revocation across Live TV streams and /v1/events SSE streams under
// concurrent load: API-key revocation, SignInFromOutside="owner", homeOnly toggle, and
// concurrent session sign-out storms under -race.
func TestLiveAndSSEImmediateRevocationUnderConcurrentLoad(t *testing.T) {
	origFallback := eventsFallback
	eventsFallback = time.Hour
	t.Cleanup(func() { eventsFallback = origFallback })

	t.Run("api_key_live_and_sse_immediate_revocation", func(t *testing.T) {
		s, owner, _ := recordable(t)
		if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
			t.Fatalf("bufferSeconds=0: %d", code)
		}
		channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items
		if len(channels) == 0 {
			t.Fatal("expected channels")
		}

		addMember(t, s, owner, "keyuser", "member")
		sess := signInAs(t, s, "keyuser", testPassword, 10)
		var key KeyCreated
		if w := call(t, s, "POST", "/v1/me/tokens", sess.AccessToken, KeyCreate{
			Name: "LiveKey", Scopes: []string{"read", "playback"},
		}, &key); w.Code != 200 {
			t.Fatalf("create personal token: %d %s", w.Code, w.Body)
		}

		// Verify personal access tokens are rejected for playback sessions (session_required)
		// while an open API-key /v1/events SSE stream terminates immediately upon key revocation.
		if w := sent(t, s, atHome, http.MethodPost, "/v1/playback/sessions", key.Secret, PlaybackStart{Channel: channels[0].ID}, nil); w.Code != http.StatusForbidden {
			t.Fatalf("API-key POST /v1/playback/sessions = %d, want 403 session_required", w.Code)
		}
		sse := openSSE(t, s, "/v1/events", key.Secret)
		sse.waitLine(t, "event: ready", 2*time.Second)

		// Also verify that a live viewing tied to an API key terminates immediately on
		// DELETE /v1/me/tokens/{id} via revokeKey -> s.viewings.Recheck.
		sessLive := startLiveFromPeer(t, s, atHome, sess.AccessToken, channels[0].ID)
		keys, err := s.db.APIKeys(context.Background(), viewerOfToken(t, s, sess.AccessToken).UserID, personalTokens.kind, s.now())
		if err != nil || len(keys) != 1 {
			t.Fatalf("APIKeys = %+v, err=%v", keys, err)
		}
		s.viewings.SetAuth(sessLive.ID, db.TokenStamp{}, keys[0].ID)
		_, liveDone := openLiveStreamProbe(t, s, atHome, sessLive.Presentation.URL)

		// Revoke the API key: both open streams must cut off immediately without waiting
		// for periodic tickers.
		if code := status(t, s, "DELETE", "/v1/me/tokens/"+key.Key.ID, sess.AccessToken, nil); code != 204 {
			t.Fatalf("revoke personal token: %d", code)
		}
		select {
		case <-liveDone:
		case <-time.After(2 * time.Second):
			t.Fatal("API-key-bound live stream did not terminate immediately on key revocation")
		}
		sse.waitClosed(t, 2*time.Second)
		if code := status(t, s, "GET", sessLive.Presentation.URL, "", nil); code != 404 {
			t.Fatalf("revoked live stream grant answered %d, want 404", code)
		}
	})

	t.Run("owner_only_away_kills_active_member_live_and_sse", func(t *testing.T) {
		s, owner, _ := recordable(t)
		if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
			t.Fatalf("bufferSeconds=0: %d", code)
		}
		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})
		channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items

		addMember(t, s, owner, "awaymember", "member")
		memberTok := signInAs(t, s, "awaymember", testPassword, 11).AccessToken

		memberLive := startLiveFromPeer(t, s, away, memberTok, channels[0].ID)
		ownerLive := startLiveFromPeer(t, s, away, owner, channels[0].ID)
		_, memberLiveDone := openLiveStreamProbe(t, s, away, memberLive.Presentation.URL)
		_, ownerLiveDone := openLiveStreamProbe(t, s, away, ownerLive.Presentation.URL)
		memberSSE := openSSE(t, awayHTTPHandler(s), "/v1/events", memberTok)
		ownerSSE := openSSE(t, awayHTTPHandler(s), "/v1/events", owner)
		memberSSE.waitLine(t, "event: ready", 2*time.Second)
		ownerSSE.waitLine(t, "event: ready", 2*time.Second)

		// Flip SignInFromOutside -> "owner": away member streams stop immediately; owner continues.
		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.SignInFromOutside = "owner"
		})
		select {
		case <-memberLiveDone:
		case <-time.After(2 * time.Second):
			t.Fatal("away member live stream stayed open after SignInFromOutside=owner")
		}
		memberSSE.waitClosed(t, 2*time.Second)

		// Owner's away streams remain alive.
		select {
		case <-ownerLiveDone:
			t.Fatal("away owner live stream closed unexpectedly")
		case <-time.After(150 * time.Millisecond):
		}
		ownerSSE.assertOpen(t, 100*time.Millisecond)
		s.viewings.Stop(ownerLive.ID, viewerOfToken(t, s, owner).UserID)
		<-ownerLiveDone
	})

	t.Run("home_only_kills_active_api_key_and_session_live_and_sse", func(t *testing.T) {
		s, owner, _ := recordable(t)
		if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
			t.Fatalf("bufferSeconds=0: %d", code)
		}
		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})
		channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items

		sam := addMember(t, s, owner, "homemember", "member")
		sess := signInAs(t, s, "homemember", testPassword, 12)
		var key KeyCreated
		if w := call(t, s, "POST", "/v1/me/tokens", sess.AccessToken, KeyCreate{
			Name: "AwayKey", Scopes: []string{"read", "playback"},
		}, &key); w.Code != 200 {
			t.Fatalf("create personal token: %d %s", w.Code, w.Body)
		}

		sessLive := startLiveFromPeer(t, s, away, sess.AccessToken, channels[0].ID)
		_, sessLiveDone := openLiveStreamProbe(t, s, away, sessLive.Presentation.URL)
		sessSSE := openSSE(t, awayHTTPHandler(s), "/v1/events", sess.AccessToken)
		keySSE := openSSE(t, awayHTTPHandler(s), "/v1/events", key.Secret)
		sessSSE.waitLine(t, "event: ready", 2*time.Second)
		keySSE.waitLine(t, "event: ready", 2*time.Second)

		limits := noLimits()
		limits.HomeOnly = true
		hold(t, s, owner, sam.ID, limits)

		select {
		case <-sessLiveDone:
		case <-time.After(2 * time.Second):
			t.Fatal("away live stream did not terminate immediately on homeOnly=true")
		}
		sessSSE.waitClosed(t, 2*time.Second)
		keySSE.waitClosed(t, 2*time.Second)
	})

	t.Run("concurrent_session_signout_storm_no_races", func(t *testing.T) {
		s, owner, _ := recordable(t)
		if code := status(t, s, "PUT", "/v1/admin/settings/live", owner, map[string]any{"bufferSeconds": 0}); code != 200 {
			t.Fatalf("bufferSeconds=0: %d", code)
		}
		channels := get[Page[LiveChannel]](t, s, owner, "/v1/live/channels").Items

		const workers = 6
		var wg sync.WaitGroup
		errCh := make(chan error, workers)
		for i := range workers {
			name := fmt.Sprintf("storm%d", i)
			addMember(t, s, owner, name, "member")
			sess := signInAs(t, s, name, testPassword, 30+i)
			wg.Add(1)
			go func(tok string, idx int) {
				defer wg.Done()
				started := startLiveFromPeer(t, s, atHome, tok, channels[0].ID)
				probe := &livePermissionProbe{ResponseRecorder: httptest.NewRecorder(), began: make(chan struct{})}
				done := make(chan struct{})
				go func() {
					defer close(done)
					s.ServeHTTP(probe, newRequest(http.MethodGet, started.Presentation.URL, "", nil))
				}()
				select {
				case <-probe.began:
				case <-time.After(3 * time.Second):
					errCh <- fmt.Errorf("worker %d live stream sent no bytes", idx)
					return
				}
				sse := openSSE(t, s, "/v1/events", tok)
				sse.waitLine(t, "event: ready", 2*time.Second)
				// Concurrently trigger Recheck & sign-out to hammer Viewings synchronization under -race.
				go s.viewings.Recheck(context.Background())
				if code := status(t, s, "DELETE", "/v1/auth/session", tok, nil); code != 204 {
					errCh <- fmt.Errorf("worker %d sign-out code=%d", idx, code)
					return
				}
				select {
				case <-done:
				case <-time.After(3 * time.Second):
					errCh <- fmt.Errorf("worker %d live stream hung after sign-out", idx)
					return
				}
				sse.waitClosed(t, 3*time.Second)
			}(sess.AccessToken, i)
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Error(err)
		}
	})
}

// Verifies mid-stream revocation on concurrent download transfers and book /source transfers
// (on session sign-out, homeOnly, and SignInFromOutside="owner") and confirms opening books
// never creates a stray booktext.db.
func TestDownloadAndBookSourceMidStreamRevocationUnderLoad(t *testing.T) {
	origBytes := downloadRevocationCheckBytes
	downloadRevocationCheckBytes = 4 << 10
	t.Cleanup(func() { downloadRevocationCheckBytes = origBytes })

	ctx := context.Background()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
		v.RemoteAccess = "on"
		v.RemoteSecurity = "standard"
	})

	// Seed a 512 KiB synthetic movie file (no ffmpeg needed for original-quality downloads).
	const fileSize = 512 << 10
	movieDir := t.TempDir()
	moviePath := filepath.Join(movieDir, "big.mkv")
	if err := os.WriteFile(moviePath, bytes.Repeat([]byte("M"), fileSize), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(moviePath)
	if err != nil {
		t.Fatal(err)
	}
	filmLib, err := s.db.CreateLibrary(ctx, "Films", db.LibraryMovies, "en", []string{movieDir})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.db.Import(ctx, db.ImportBatch{
		LibraryID: filmLib.ID, PathID: filmLib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Files: []db.ImportFile{{
			FileRef: db.FileRef{Name: "big.mkv"}, Role: db.FileMedia,
			Size: info.Size(), ModifiedNS: info.ModTime().UnixNano(),
			Container: "matroska", DurationMS: 60_000, Bitrate: 1_000_000,
			Streams: []db.Stream{
				{Kind: db.StreamVideo, Codec: "h264", Width: 640, Height: 360, BitDepth: 8},
				{Kind: db.StreamAudio, Codec: "aac", Channels: 2, SampleRate: 44100, Default: true},
			},
		}},
		Items: []db.ImportItem{{
			Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "big"}}, Title: "Big Movie",
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "big.mkv"}}}}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	filmID := get[ItemPage](t, s, owner, "/v1/items?library="+filmLib.PublicID+"&kind=movie").Items[0].ID

	// Seed a 512 KiB synthetic PDF book (exceeds reading's 256 KiB sourceGuardBytes).
	bookDir := t.TempDir()
	pdfData := append([]byte("%PDF-1.4\n1 0 obj<<>>endobj\n"), bytes.Repeat([]byte("%"), fileSize-48)...)
	pdfData = append(pdfData, []byte("\ntrailer<<>>\n%%EOF\n")...)
	if err := os.MkdirAll(filepath.Join(bookDir, "Author"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bookDir, "Author", "Manual.pdf"), pdfData, 0o600); err != nil {
		t.Fatal(err)
	}
	bookLib, err := s.db.CreateLibrary(ctx, "Books", db.LibraryBooks, "en", []string{bookDir})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := (&scan.Scanner{DB: s.db}).Scan(ctx, bookLib); err != nil {
		t.Fatal(err)
	}
	bookID := get[ItemPage](t, s, owner, "/v1/items?library="+bookLib.PublicID+"&kind=book").Items[0].ID

	getDownloadURL := func(tok string) string {
		t.Helper()
		var asked Download
		if w := call(t, s, "POST", "/v1/downloads", tok, DownloadAsk{ItemID: filmID, Quality: "original"}, &asked); w.Code != 201 {
			t.Fatalf("POST /v1/downloads = %d: %s", w.Code, w.Body)
		}
		var item DownloadedItem
		if w := call(t, s, "GET", "/v1/downloads/"+asked.ID+"/items/"+filmID, tok, nil, &item); w.Code != 200 || len(item.Files) != 1 {
			t.Fatalf("GET download item = %d: %s", w.Code, w.Body)
		}
		return item.Files[0].URL
	}
	getBookSourceURL := func(tok string) string {
		t.Helper()
		return get[BookAnswer](t, s, tok, "/v1/items/"+bookID+"/book").MediaURL + "/source"
	}

	runMidStreamCase := func(t *testing.T, peer, dlURL, bookURL string, revoke func()) {
		t.Helper()
		dlW := newBlockingResponseWriter()
		bookW := newBlockingResponseWriter()
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			r := newRequest(http.MethodGet, dlURL, "", nil)
			r.RemoteAddr = peer + ":5001"
			s.ServeHTTP(dlW, r)
		}()
		go func() {
			defer wg.Done()
			r := newRequest(http.MethodGet, bookURL, "", nil)
			r.RemoteAddr = peer + ":5002"
			s.ServeHTTP(bookW, r)
		}()

		select {
		case <-dlW.began:
		case <-time.After(3 * time.Second):
			t.Fatal("download transfer did not begin")
		}
		select {
		case <-bookW.began:
		case <-time.After(3 * time.Second):
			t.Fatal("book /source transfer did not begin")
		}

		revoke()
		close(dlW.resume)
		close(bookW.resume)
		wg.Wait()

		if got := dlW.bytes.Load(); got >= fileSize {
			t.Fatalf("download transfer was not cut off mid-stream: wrote %d/%d bytes", got, fileSize)
		}
		if got := bookW.bytes.Load(); got >= int64(len(pdfData)) {
			t.Fatalf("book /source transfer was not cut off mid-stream: wrote %d/%d bytes", got, len(pdfData))
		}

		// Subsequent requests on both grants must now be denied (401/403/404).
		denied := func(code int) bool {
			return code == http.StatusUnauthorized || code == http.StatusForbidden || code == http.StatusNotFound
		}
		if w := sent(t, s, peer, http.MethodGet, dlURL, "", nil, nil); !denied(w.Code) {
			t.Fatalf("post-revocation download GET = %d, want 401/403/404", w.Code)
		}
		if w := sent(t, s, peer, http.MethodGet, bookURL, "", nil, nil); !denied(w.Code) {
			t.Fatalf("post-revocation book /source GET = %d, want 401/403/404", w.Code)
		}
	}

	t.Run("session_sign_out", func(t *testing.T) {
		addMember(t, s, owner, "dlreader1", "member")
		tok := signInAs(t, s, "dlreader1", testPassword, 51).AccessToken
		runMidStreamCase(t, atHome, getDownloadURL(tok), getBookSourceURL(tok), func() {
			if code := status(t, s, "DELETE", "/v1/auth/session", tok, nil); code != 204 {
				t.Fatalf("sign-out code = %d", code)
			}
		})
	})

	t.Run("home_only_away", func(t *testing.T) {
		m := addMember(t, s, owner, "dlreader2", "member")
		tok := signInAs(t, s, "dlreader2", testPassword, 52).AccessToken
		runMidStreamCase(t, away, getDownloadURL(tok), getBookSourceURL(tok), func() {
			limits := noLimits()
			limits.HomeOnly = true
			hold(t, s, owner, m.ID, limits)
		})
	})

	t.Run("owner_only_away", func(t *testing.T) {
		addMember(t, s, owner, "dlreader3", "member")
		tok := signInAs(t, s, "dlreader3", testPassword, 53).AccessToken
		runMidStreamCase(t, away, getDownloadURL(tok), getBookSourceURL(tok), func() {
			saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
				v.SignInFromOutside = "owner"
			})
		})
	})

	// Opening and streaming books must never create any booktext.db file.
	if matches, _ := filepath.Glob(filepath.Join(s.dataDir, "booktext.db*")); len(matches) != 0 {
		t.Fatalf("stray booktext.db files created: %v", matches)
	}
}
