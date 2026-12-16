package api

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"golang.org/x/crypto/bcrypt"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

type dbTemplateEntry struct {
	once sync.Once
	dir  string
	err  error
}

var (
	testDBTemplatesMu  sync.Mutex
	testDBTemplateRoot string
	emptyDBTemplate    dbTemplateEntry
	seededDBTemplates  = map[int]*dbTemplateEntry{}
)

func cleanupTestDBTemplates() {
	testDBTemplatesMu.Lock()
	root := testDBTemplateRoot
	testDBTemplateRoot = ""
	clear(seededDBTemplates)
	testDBTemplatesMu.Unlock()
	if root != "" {
		_ = os.RemoveAll(root)
	}
}

func ensureTemplateRootLocked() (string, error) {
	if testDBTemplateRoot == "" {
		root, err := os.MkdirTemp("", "portico-api-test-tpl-*")
		if err != nil {
			return "", err
		}
		testDBTemplateRoot = root
	}
	return testDBTemplateRoot, nil
}

func copyFileBytes(src, dst string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o600)
}

func copyTemplateDB(srcDir, dstMainPath string) error {
	if err := copyFileBytes(filepath.Join(srcDir, "main.db"), dstMainPath); err != nil {
		return err
	}
	srcGuide := filepath.Join(srcDir, "guide.db")
	dstGuide := filepath.Join(filepath.Dir(dstMainPath), "guide.db")
	if _, err := os.Stat(srcGuide); err == nil {
		if _, err := os.Stat(dstGuide); os.IsNotExist(err) {
			if err := copyFileBytes(srcGuide, dstGuide); err != nil {
				return err
			}
		}
	}
	return nil
}

func getEmptyDBTemplate(t *testing.T) string {
	t.Helper()
	emptyDBTemplate.once.Do(func() {
		testDBTemplatesMu.Lock()
		root, err := ensureTemplateRootLocked()
		testDBTemplatesMu.Unlock()
		if err != nil {
			emptyDBTemplate.err = err
			return
		}
		tplDir := filepath.Join(root, "empty")
		if err := os.MkdirAll(tplDir, 0o700); err != nil {
			emptyDBTemplate.err = err
			return
		}
		d, err := db.Open(context.Background(), filepath.Join(tplDir, "main.db"))
		if err != nil {
			emptyDBTemplate.err = err
			return
		}
		if err := d.Close(); err != nil {
			emptyDBTemplate.err = err
			return
		}
		emptyDBTemplate.dir = tplDir
	})
	if emptyDBTemplate.err != nil {
		t.Fatal(emptyDBTemplate.err)
	}
	return emptyDBTemplate.dir
}

func newTestServer(t *testing.T) *Server {
	t.Helper()
	return openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
}

// openTestServer opens the database at path with cheap password hashing. The server's
// clock is the real one until a test calls setClock. The server stops, as the program stops
// it, before its database closes: when the test ends, or when the test restarts it.
func openTestServer(t *testing.T, path string) *Server {
	t.Helper()
	// Private, as the program makes its data folder (a test's own folder is 0755), so that
	// no test but the one about it has the data folder alert.
	os.Chmod(filepath.Dir(path), 0o700)
	if _, err := os.Stat(path); os.IsNotExist(err) {
		_ = copyTemplateDB(getEmptyDBTemplate(t), path)
	}
	d, err := db.Open(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	d.SkipDiskSync()
	t.Cleanup(func() { closeDB(d) })
	ctx, cancel := context.WithCancel(context.Background())
	s, err := New(ctx, d, filepath.Dir(path), "test", slog.New(slog.NewTextHandler(testLog(), nil)))
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	stopWhenDone(t, s, cancel)
	s.passwords = auth.NewPasswords(bcrypt.MinCost, bcrypt.MinCost)
	// No test asks the real TMDB: until a test points it at its stand-in, TMDB is a port where
	// nothing listens, and a lookup fails at once, as a provider that is down.
	s.UseTMDBHost("http://127.0.0.1:1")
	return s
}

// stops holds how to stop each test server.
var stops sync.Map

// stopWhenDone stops a server as the program does, by ending its context and waiting for its
// background work, when the test ends or when stopServer is called, whichever is first.
func stopWhenDone(t *testing.T, s *Server, cancel context.CancelFunc) {
	if s == nil {
		cancel()
		return
	}
	stops.Store(s, func() {
		cancel()
		s.Wait(context.Background())
	})
	t.Cleanup(func() { stopServer(s) })
}

// stopServer stops a test server's background work and waits for it, once.
func stopServer(s *Server) {
	if stop, ok := stops.LoadAndDelete(s); ok {
		stop.(func())()
	}
}

var closed sync.Map

// closeDB closes a test database once, whether a test restarts its server or just ends.
func closeDB(d *db.DB) {
	if _, done := closed.LoadOrStore(d, true); !done {
		d.Close()
	}
}

func newRequest(method, path, token string, body any) *http.Request {
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = strings.NewReader(string(raw))
	}
	r := httptest.NewRequest(method, path, reader)
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	return r
}

func serve(s *Server, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func jsonInto(w *httptest.ResponseRecorder, out any) error {
	return json.Unmarshal(w.Body.Bytes(), out)
}

// call sends one request and decodes the JSON reply into out when out is not nil.
func call(t *testing.T, s *Server, method, path, token string, body, out any) *httptest.ResponseRecorder {
	t.Helper()
	w := serve(s, newRequest(method, path, token, body))
	if out != nil {
		if err := jsonInto(w, out); err != nil {
			t.Fatalf("%s %s answered %d with a body that is not the expected JSON: %s", method, path, w.Code, w.Body)
		}
	}
	return w
}

// A fresh server says it needs setup, and every refusal, including the router's own, uses
// the one error format with the request id that is also in the header.
func TestSystemAndTheErrorFormat(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	var system System
	if w := call(t, s, "GET", "/v1/system", "", nil, &system); w.Code != 200 {
		t.Fatalf("system answered %d", w.Code)
	}
	if !system.SetupRequired || system.APIMajor != 1 || !strings.HasPrefix(system.ID, "srv_") ||
		!slices.Contains(system.Capabilities, "queue-transitions") || !slices.Contains(system.Capabilities, "scrub-previews") ||
		!slices.Contains(system.Capabilities, "live-tv") || !slices.Contains(system.Capabilities, "reading") ||
		!slices.Contains(system.Capabilities, "downloads") || slices.Contains(system.Capabilities, "mcp") ||
		system.Limits.MaxPageSize != db.MaxPageSize || system.Limits.KeyRequestsPerMinute != keyRate {
		t.Fatalf("unexpected system answer: %+v", system)
	}
	wSpec := call(t, s, "GET", "/v1/openapi.json", "", nil, nil)
	if wSpec.Code != 200 || !strings.HasPrefix(wSpec.Header().Get("Content-Type"), "application/json") || wSpec.Header().Get("ETag") == "" {
		t.Fatalf("openapi.json answered %d headers=%v", wSpec.Code, wSpec.Header())
	}
	var spec struct {
		OpenAPI string `json:"openapi"`
	}
	if err := json.Unmarshal(wSpec.Body.Bytes(), &spec); err != nil || spec.OpenAPI != "3.1.0" {
		t.Fatalf("openapi.json invalid: %v %+v", err, spec)
	}
	cond := newRequest("GET", "/v1/openapi.json", "", nil)
	cond.Header.Set("If-None-Match", wSpec.Header().Get("ETag"))
	if w304 := serve(s, cond); w304.Code != http.StatusNotModified {
		t.Fatalf("openapi.json with matching ETag answered %d, want 304", w304.Code)
	}
	for _, c := range []struct {
		method, path, body string
		status             int
		code               string
	}{
		{"GET", "/v1/nothing-here", "", 404, "not_found"},
		{"POST", "/v1/system", "", 405, "method_not_allowed"},
		{"GET", "/v1/system", `{"a":1}`, 400, "invalid_request"},
	} {
		r := httptest.NewRequest(c.method, c.path, strings.NewReader(c.body))
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		var got errorBody
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatalf("%s %s: body is not the error format: %s", c.method, c.path, w.Body)
		}
		if w.Code != c.status || got.Error.Code != c.code || got.Error.RequestID == "" || got.Error.RequestID != w.Header().Get("X-Request-Id") {
			t.Errorf("%s %s: got %d %+v, want %d %s", c.method, c.path, w.Code, got.Error, c.status, c.code)
		}
	}
	if w := call(t, s, "GET", "/v1/health/ready", "", nil, nil); w.Code != 200 {
		t.Errorf("ready answered %d", w.Code)
	}
}

// A route that needs a sign-in refuses a missing or made-up token before reading the body.
func TestSignedInRoutesRefuseWithoutAToken(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	Handle(s, "POST /v1/test/private", SignedIn, func(r *http.Request, _ None) (None, error) { return None{}, nil })
	for _, token := range []string{"", "made-up"} {
		if w := call(t, s, "POST", "/v1/test/private", token, nil, nil); w.Code != 401 {
			t.Errorf("token %q: got %d, want 401", token, w.Code)
		}
	}
}

// testLog is where a test server logs: nowhere, unless PORTICO_TEST_LOG is set.
func testLog() io.Writer {
	if os.Getenv("PORTICO_TEST_LOG") != "" {
		return os.Stderr
	}
	return io.Discard
}
