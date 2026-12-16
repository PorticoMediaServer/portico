package api

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/livefeed"
)

type sseReader struct {
	resp   *http.Response
	lines  chan string
	closed chan struct{}
}

func openSSE(t *testing.T, handler http.Handler, path, token string) *sseReader {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("GET %s answered %d: %s", path, resp.StatusCode, body)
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

func (r *sseReader) waitLine(t *testing.T, substr string, timeout time.Duration) string {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case line := <-r.lines:
			if strings.Contains(line, substr) {
				return line
			}
		case <-r.closed:
			t.Fatalf("SSE stream closed before seeing %q", substr)
		case <-timer.C:
			t.Fatalf("timed out waiting for SSE line containing %q", substr)
		}
	}
}

func (r *sseReader) waitClosed(t *testing.T, timeout time.Duration) {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case <-r.closed:
			return
		case <-r.lines:
		case <-timer.C:
			t.Fatal("SSE stream did not close promptly")
		}
	}
}

func (r *sseReader) assertOpen(t *testing.T, d time.Duration) {
	t.Helper()
	select {
	case <-r.closed:
		t.Fatal("SSE stream closed unexpectedly")
	case <-time.After(d):
	}
}

func TestEventsDisconnectPromptlyOnRevocationAndPolicyChanges(t *testing.T) {
	// Keep the fallback ticker slow for wakeup-driven revocation/policy checks.
	origFallback := eventsFallback
	eventsFallback = time.Hour
	t.Cleanup(func() { eventsFallback = origFallback })

	// 1. Session revocation disconnects an open /v1/events stream promptly.
	t.Run("session_revoked", func(t *testing.T) {
		s, owner, _ := seededWith(t, 10, 0)
		addMember(t, s, owner, "sam", "member")
		in := signInAs(t, s, "sam", testPassword, 20)
		sse := openSSE(t, s, "/v1/events", in.AccessToken)
		sse.waitLine(t, "event: ready", 2*time.Second)

		if w := call(t, s, "DELETE", "/v1/auth/session", in.AccessToken, nil, nil); w.Code != 204 {
			t.Fatalf("sign-out answered %d: %s", w.Code, w.Body)
		}
		sse.waitClosed(t, 2*time.Second)
	})

	// Helper handler that forces requests to appear from outside the home network (HTTPS).
	awayHandler := func(s *Server) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.RemoteAddr = "203.0.113.9:44444"
			s.ServeHTTP(w, r)
		})
	}

	// 2. Setting home_only disconnects an away member's open /v1/events stream promptly.
	t.Run("home_only", func(t *testing.T) {
		s, owner, _ := seededWith(t, 10, 0)
		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})
		sam := addMember(t, s, owner, "sam", "member")
		in := signInAs(t, s, "sam", testPassword, 21)

		sse := openSSE(t, awayHandler(s), "/v1/events", in.AccessToken)
		sse.waitLine(t, "event: ready", 2*time.Second)

		limits := noLimits()
		limits.HomeOnly = true
		hold(t, s, owner, sam.ID, limits)
		sse.waitClosed(t, 2*time.Second)
	})

	// 3. Switching SignInFromOutside to "owner" disconnects an away member while keeping the owner connected.
	t.Run("owner_only_away", func(t *testing.T) {
		s, owner, _ := seededWith(t, 10, 0)
		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})
		addMember(t, s, owner, "sam", "member")
		in := signInAs(t, s, "sam", testPassword, 22)

		memberSSE := openSSE(t, awayHandler(s), "/v1/events", in.AccessToken)
		ownerSSE := openSSE(t, awayHandler(s), "/v1/events", owner)
		memberSSE.waitLine(t, "event: ready", 2*time.Second)
		ownerSSE.waitLine(t, "event: ready", 2*time.Second)

		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.SignInFromOutside = "owner"
		})
		memberSSE.waitClosed(t, 2*time.Second)
		ownerSSE.assertOpen(t, 150*time.Millisecond)
	})

	// 4. Crossing a viewing_hours boundary disconnects an open /v1/events stream on the fallback tick.
	t.Run("viewing_hours", func(t *testing.T) {
		eventsFallback = 50 * time.Millisecond
		defer func() { eventsFallback = time.Hour }()

		s, owner, _ := seededWith(t, 10, 0)
		base := time.Date(2026, 11, 10, 10, 0, 0, 0, time.UTC)
		var advance atomic.Int64
		s.setClock(func() time.Time { return base.Add(time.Duration(advance.Load())) })

		sam := addMember(t, s, owner, "sam", "member")
		limits := noLimits()
		limits.ViewingHours = &auth.ViewingHours{
			Timezone: "UTC",
			Windows:  []auth.ViewingWindow{{Days: []int{int(base.Weekday())}, StartMinute: 9 * 60, EndMinute: 11 * 60}},
		}
		hold(t, s, owner, sam.ID, limits)
		in := signInAs(t, s, "sam", testPassword, 23)

		sse := openSSE(t, s, "/v1/events", in.AccessToken)
		sse.waitLine(t, "event: ready", 2*time.Second)

		// Move past 11:00 UTC without issuing any DB write.
		advance.Store(int64(2 * time.Hour))
		sse.waitClosed(t, 2*time.Second)
	})
}

func TestEventsWakeupAndCoalescedResync(t *testing.T) {
	origFallback := eventsFallback
	eventsFallback = time.Hour
	t.Cleanup(func() { eventsFallback = origFallback })

	s, token, _ := seeded(t)
	libraries := get[Libraries](t, s, token, "/v1/libraries")
	film := get[ItemPage](t, s, token, "/v1/items?library="+libraries.Items[0].ID+"&kind=movie&limit=1").Items[0]

	// 1. Both DB commits and livefeed publishes wake /v1/events immediately even with a 1-hour fallback.
	sse := openSSE(t, s, "/v1/events", token)
	sse.waitLine(t, "event: ready", 2*time.Second)

	if w := call(t, s, "PUT", "/v1/items/"+film.ID+"/state", token, map[string]any{"positionMs": 45_000}, nil); w.Code != 200 {
		t.Fatalf("PUT state answered %d: %s", w.Code, w.Body)
	}
	sse.waitLine(t, `"topic":"state","op":"updated","id":"`+film.ID+`"`, 2*time.Second)

	v := viewerOfToken(t, s, token)
	s.live.ToAccount(v.UserID, livefeed.TopicPlayback, livefeed.OpUpdated, "ses_live_test")
	sse.waitLine(t, `"topic":"playback","op":"updated","id":"ses_live_test"`, 2*time.Second)

	// 2. Simultaneous DB reread (after > head) and livefeed loss (live < p.start) coalesce into one resync.
	resyncSSE := openSSE(t, s, "/v1/events?cursor=999999999.1", token)
	resyncSSE.waitLine(t, ": connected", 2*time.Second)
	idLine := resyncSSE.waitLine(t, "id: ", 2*time.Second)
	resyncSSE.waitLine(t, "event: resync", 2*time.Second)
	resyncSSE.waitLine(t, "data: {}", 2*time.Second)

	// Trigger a livefeed event and verify no second resync arrives before it.
	s.live.ToAccount(v.UserID, livefeed.TopicPlayback, livefeed.OpUpdated, "ses_after_resync")
	deadline := time.After(2 * time.Second)
	for {
		select {
		case line := <-resyncSSE.lines:
			if strings.Contains(line, "event: resync") {
				t.Fatalf("expected a single coalesced resync event, got a second one (first id %q)", idLine)
			}
			if strings.Contains(line, "ses_after_resync") {
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for post-resync event")
		}
	}
}

func TestMediaGrantsEnforceOwnerOnlyAway(t *testing.T) {
	t.Parallel()
	t.Run("playback_and_subtitles", func(t *testing.T) {
		s, owner, _ := seededWith(t, 20, 0)
		engine := &fakeEngine{}
		s.Playback().SetEngine(engine, engine)
		s.ServeMediaWith(func(w http.ResponseWriter, r *http.Request, grant, file string) {
			w.WriteHeader(http.StatusOK)
			io.WriteString(w, "media-bytes")
		})
		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})

		addMember(t, s, owner, "sam", "member")
		memberToken := signInAs(t, s, "sam", testPassword, 30).AccessToken

		libs := get[Libraries](t, s, owner, "/v1/libraries")
		film := get[ItemPage](t, s, owner, "/v1/items?library="+libs.Items[0].ID+"&kind=movie&limit=1").Items[0]

		var memberSess, ownerSess PlaybackSession
		if w := call(t, s, "POST", "/v1/playback/sessions", memberToken, PlaybackStart{ItemID: film.ID}, &memberSess); w.Code != 201 {
			t.Fatalf("member start playback answered %d: %s", w.Code, w.Body)
		}
		if w := call(t, s, "POST", "/v1/playback/sessions", owner, PlaybackStart{ItemID: film.ID}, &ownerSess); w.Code != 201 {
			t.Fatalf("owner start playback answered %d: %s", w.Code, w.Body)
		}

		// Extract grants from /v1/media/{grant}/master.m3u8
		memberGrant := strings.Split(strings.TrimPrefix(memberSess.Presentation.URL, "/v1/media/"), "/")[0]
		ownerGrant := strings.Split(strings.TrimPrefix(ownerSess.Presentation.URL, "/v1/media/"), "/")[0]

		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.SignInFromOutside = "owner"
		})

		// Member pre-issued media and subtitle grants must be refused away from home.
		for _, path := range []string{
			memberSess.Presentation.URL,
			"/v1/media/subtitles/" + memberGrant + "/track/1/en.vtt",
		} {
			w := sent(t, s, away, "GET", path, "", nil, nil)
			if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "owner_only_away") {
				t.Errorf("member away GET %s = %d %s, want 403 owner_only_away", path, w.Code, w.Body)
			}
			if w := sent(t, s, atHome, "GET", path, "", nil, nil); w.Code != http.StatusOK {
				t.Errorf("member at home GET %s = %d, want 200", path, w.Code)
			}
		}

		// Owner grants away from home remain permitted.
		for _, path := range []string{
			ownerSess.Presentation.URL,
			"/v1/media/subtitles/" + ownerGrant + "/track/1/en.vtt",
		} {
			if w := sent(t, s, away, "GET", path, "", nil, nil); w.Code != http.StatusOK {
				t.Errorf("owner away GET %s = %d %s, want 200", path, w.Code, w.Body)
			}
		}
	})

	t.Run("downloads", func(t *testing.T) {
		rig := newDownloadRig(t)
		saveRemote(t, rig.s, rig.owner, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})
		addMember(t, rig.s, rig.owner, "max", "member")
		memberToken := signInAs(t, rig.s, "max", testPassword, 31).AccessToken

		getURL := func(token string) string {
			t.Helper()
			code, asked := rig.ask(token, DownloadAsk{ItemID: rig.film, Quality: "original"})
			if code != 201 {
				t.Fatalf("download ask answered %d", code)
			}
			var item DownloadedItem
			if w := call(t, rig.s, "GET", "/v1/downloads/"+asked.ID+"/items/"+rig.film, token, nil, &item); w.Code != 200 || len(item.Files) != 1 {
				t.Fatalf("download item answered %d: %s", w.Code, w.Body)
			}
			return item.Files[0].URL
		}
		memberURL := getURL(memberToken)
		ownerURL := getURL(rig.owner)

		saveRemote(t, rig.s, rig.owner, func(v *RemoteAccessSettings) {
			v.SignInFromOutside = "owner"
		})

		fetch := func(peer, path string) *httptest.ResponseRecorder {
			r := newRequest("GET", path, "", nil)
			r.RemoteAddr = peer + ":4000"
			r.Header.Set("Range", "bytes=0-31")
			return serve(rig.s, r)
		}
		if w := fetch("203.0.113.9", memberURL); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "owner_only_away") {
			t.Errorf("member away download = %d %s, want 403 owner_only_away", w.Code, w.Body)
		}
		if w := fetch("127.0.0.1", memberURL); w.Code != http.StatusPartialContent {
			t.Errorf("member home download = %d, want 206", w.Code)
		}
		if w := fetch("203.0.113.9", ownerURL); w.Code != http.StatusPartialContent {
			t.Errorf("owner away download = %d %s, want 206", w.Code, w.Body)
		}
	})

	t.Run("reading", func(t *testing.T) {
		b := newBookShelf(t)
		s, owner := b.s, b.owner.AccessToken
		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})
		addMember(t, s, owner, "max", "member")
		memberToken := signInAs(t, s, "max", testPassword, 32).AccessToken
		nineteen := b.find(db.KindBook, "Nineteen")

		memberURL := get[BookAnswer](t, s, memberToken, "/v1/items/"+nineteen+"/book").MediaURL + "/parts/OEBPS/text/chapter%201.xhtml"
		ownerURL := get[BookAnswer](t, s, owner, "/v1/items/"+nineteen+"/book").MediaURL + "/parts/OEBPS/text/chapter%201.xhtml"

		saveRemote(t, s, owner, func(v *RemoteAccessSettings) {
			v.SignInFromOutside = "owner"
		})

		if w := sent(t, s, away, "GET", memberURL, "", nil, nil); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "owner_only_away") {
			t.Errorf("member away reading = %d %s, want 403 owner_only_away", w.Code, w.Body)
		}
		if w := sent(t, s, atHome, "GET", memberURL, "", nil, nil); w.Code != http.StatusOK {
			t.Errorf("member home reading = %d, want 200", w.Code)
		}
		if w := sent(t, s, away, "GET", ownerURL, "", nil, nil); w.Code != http.StatusOK {
			t.Errorf("owner away reading = %d %s, want 200", w.Code, w.Body)
		}
	})
}

func TestMemoryResponseBounds(t *testing.T) {
	t.Parallel()
	rec := newMemoryResponse(8)
	rec.Header().Set("Content-Type", "application/json")
	rec.WriteHeader(http.StatusCreated)
	rec.WriteHeader(http.StatusInternalServerError) // second WriteHeader must be ignored
	if rec.code != http.StatusCreated {
		t.Fatalf("code = %d, want 201", rec.code)
	}
	if _, err := rec.Write([]byte("1234")); err != nil {
		t.Fatalf("first write failed: %v", err)
	}
	if _, err := rec.Write([]byte("56789")); err == nil || !rec.overflow {
		t.Fatalf("expected overflow error, got err=%v overflow=%v", err, rec.overflow)
	}
}
