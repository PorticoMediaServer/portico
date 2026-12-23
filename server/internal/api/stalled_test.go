package api

import (
	"bytes"
	"crypto/rand"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// stallServer answers with next behind the limits, which are short here.
func stallServer(t *testing.T, http2 bool, next http.HandlerFunc) *httptest.Server {
	t.Helper()
	stalled, paused := stalledAfter, pausedAfter
	stalledAfter, pausedAfter = 200*time.Millisecond, 3*time.Second
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		limited, done := limitStalls(w, r)
		defer done()
		next(limited, r)
	}))
	if http2 {
		server.EnableHTTP2 = true
		server.StartTLS()
	} else {
		server.Start()
	}
	t.Cleanup(func() {
		server.CloseClientConnections()
		server.Close()
		stalledAfter, pausedAfter = stalled, paused
	})
	return server
}

// A client that takes nothing of its reply is let go; a player that may be paused is given
// longer. The limits are shared by the whole server, so these tests do not run beside others.
func TestAClientThatTakesNothingIsLetGo(t *testing.T) {
	const size = 32 << 20
	for name, c := range map[string]struct{ http2, played bool }{
		"over HTTP/1": {}, "over HTTP/2": {http2: true}, "a paused player": {played: true},
	} {
		t.Run(name, func(t *testing.T) {
			ended := make(chan error, 1)
			server := stallServer(t, c.http2, func(w http.ResponseWriter, r *http.Request) {
				if c.played {
					allowPauses(&countingWriter{ResponseWriter: &compressResponseWriter{w: w}})
				}
				_, err := w.Write(make([]byte, size))
				ended <- err
			})
			resp, err := server.Client().Get(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if c.played {
				select {
				case err := <-ended:
					t.Fatalf("a paused player was cut off early: %v", err)
				case <-time.After(time.Second):
				}
				if n, err := io.Copy(io.Discard, resp.Body); err != nil || n != size {
					t.Fatalf("going on after a pause gave %d bytes, %v", n, err)
				}
				return
			}
			select {
			case err := <-ended:
				if err == nil {
					t.Fatal("the whole reply was sent to a client that reads nothing")
				}
			case <-time.After(5 * time.Second):
				t.Fatal("a client that reads nothing is still being waited for")
			}
		})
	}
}

// Neither a slow client nor a reply that has nothing to say for a while is cut off, and a
// connection used again later does not carry the earlier limit.
func TestASlowOrQuietReplyIsNotCutOff(t *testing.T) {
	const size = 6 << 20
	file := filepath.Join(t.TempDir(), "film")
	content := make([]byte, size)
	rand.Read(content)
	if err := os.WriteFile(file, content, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, http2 := range map[string]bool{"over HTTP/1": false, "over HTTP/2": true} {
		t.Run(name, func(t *testing.T) {
			server := stallServer(t, http2, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/file":
					http.ServeFile(w, r, file)
				case "/bytes":
					w.Write(content)
				default:
					for range 3 {
						io.WriteString(w, "still here\n")
						w.(http.Flusher).Flush()
						time.Sleep(2 * stalledAfter)
					}
				}
			})
			for _, path := range []string{"/quiet", "/file", "/bytes"} {
				resp, err := server.Client().Get(server.URL + path)
				if err != nil {
					t.Fatalf("%s: %v", path, err)
				}
				var got bytes.Buffer
				buf := make([]byte, 256<<10)
				for path != "/quiet" {
					n, err := io.ReadFull(resp.Body, buf)
					got.Write(buf[:n])
					if err != nil {
						break
					}
					time.Sleep(stalledAfter / 10)
				}
				if path == "/quiet" {
					if _, err := got.ReadFrom(resp.Body); err != nil || got.Len() != 3*len("still here\n") {
						t.Fatalf("a quiet reply ended after %d bytes: %v", got.Len(), err)
					}
				} else if !bytes.Equal(got.Bytes(), content) {
					t.Fatalf("%s sent %d bytes to a slow client, want all %d as they are", path, got.Len(), size)
				}
				resp.Body.Close()
				time.Sleep(stalledAfter + stalledAfter/2)
			}
		})
	}
}

// A request whose body stops partway is answered rather than waited for, and one that takes
// long to work on after its body has come is not ended.
func TestABodyThatStopsIsNotWaitedFor(t *testing.T) {
	cancelled := make(chan error, 1)
	server := stallServer(t, false, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/refused" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var in map[string]any
		if err := readBody(w, r, &in, false); err != nil {
			w.WriteHeader(err.(*Error).Status)
			return
		}
		select {
		case <-r.Context().Done():
		case <-time.After(3 * stalledAfter):
		}
		cancelled <- r.Context().Err()
	})
	resp, err := http.Post(server.URL, "application/json", bytes.NewReader([]byte(`{"a":1}`)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if err := <-cancelled; err != nil {
		t.Errorf("a request was ended while it was worked on: %v", err)
	}
	for path, want := range map[string]string{"/": "HTTP/1.1 400 ", "/refused": "HTTP/1.1 403 "} {
		conn, err := net.Dial("tcp", server.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(conn, "POST "+path+" HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{")
		conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		answer, err := io.ReadAll(conn)
		conn.Close()
		if err != nil || !bytes.HasPrefix(answer, []byte(want)) {
			t.Errorf("a body that stopped partway to %s was answered %q, %v", path, answer, err)
		}
	}
}
