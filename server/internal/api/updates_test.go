package api

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/updates"
)

// Updates and storage are the owner's pages: an administrator and a member read neither. The
// storage page names the database among what uses space.
func TestUpdatesAndStorageAreTheOwners(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMainProfile(t, s).AccessToken
	addMember(t, s, owner, "ada", "admin")
	addMember(t, s, owner, "max", "member")
	for _, token := range []string{signInAs(t, s, "ada", testPassword, 1).AccessToken, signInAs(t, s, "max", testPassword, 2).AccessToken} {
		for _, c := range []struct{ method, path string }{
			{"GET", "/v1/admin/updates"},
			{"POST", "/v1/admin/updates/check"},
			{"POST", "/v1/admin/updates/install"},
			{"GET", "/v1/admin/storage"},
		} {
			if code := status(t, s, c.method, c.path, token, nil); code != 403 {
				t.Errorf("%s %s by an administrator or member answered %d", c.method, c.path, code)
			}
		}
	}
	if code := status(t, s, "POST", "/v1/admin/updates/install", "", nil); code != 401 {
		t.Errorf("unauthenticated POST /v1/admin/updates/install answered %d, want 401", code)
	}
	var storage Storage
	if w := call(t, s, "GET", "/v1/admin/storage", owner, nil, &storage); w.Code != 200 || storage.DiskBytes == 0 || storage.Level == "" {
		t.Fatalf("storage answered %d: %s", w.Code, w.Body)
	}
	found := false
	for _, f := range storage.Folders {
		found = found || f.Name == "database" && f.Bytes > 0
	}
	if !found {
		t.Errorf("the database is not among what uses space: %+v", storage.Folders)
	}
}

func TestUpdateInstallRouteRefusalsAndAsyncStart(t *testing.T) {
	s := newTestServer(t)
	owner := onMainProfile(t, s).AccessToken

	// Unsupported installKind (Docker container and systemd unit) returns 409 update_unsupported.
	if runtime.GOOS == "linux" {
		t.Setenv("PORTICO_CONTAINER", "1")
		t.Setenv("container", "")
		t.Setenv("INVOCATION_ID", "")
		var st updates.State
		if w := call(t, s, "GET", "/v1/admin/updates", owner, nil, &st); w.Code != 200 || st.Install != "docker" || st.CanSelfUpdate {
			t.Fatalf("expected docker canSelfUpdate=false, got code=%d state=%+v", w.Code, st)
		}
		if w := call(t, s, "POST", "/v1/admin/updates/install", owner, nil, nil); w.Code != 409 || !strings.Contains(w.Body.String(), "update_unsupported") {
			t.Fatalf("docker install answered %d %s, want 409 update_unsupported", w.Code, w.Body)
		}

		t.Setenv("PORTICO_CONTAINER", "")
		t.Setenv("INVOCATION_ID", "unit-123")
		if w := call(t, s, "GET", "/v1/admin/updates", owner, nil, &st); w.Code != 200 || st.Install != "systemd" || st.CanSelfUpdate {
			t.Fatalf("expected systemd canSelfUpdate=false, got code=%d state=%+v", w.Code, st)
		}
		if w := call(t, s, "POST", "/v1/admin/updates/install", owner, nil, nil); w.Code != 409 || !strings.Contains(w.Body.String(), "update_unsupported") {
			t.Fatalf("systemd install answered %d %s, want 409 update_unsupported", w.Code, w.Body)
		}
		t.Setenv("INVOCATION_ID", "")
	}

	// No update checked yet -> 409 no_update_available.
	if w := call(t, s, "POST", "/v1/admin/updates/install", owner, nil, nil); w.Code != 409 || !strings.Contains(w.Body.String(), "no_update_available") {
		t.Fatalf("install with no update answered %d %s, want 409 no_update_available", w.Code, w.Body)
	}

	// After finding a newer release, POST /v1/admin/updates/install answers 202 Accepted.
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tag_name":"v1.2.0","name":"Portico 1.2.0"}`))
	}))
	defer feed.Close()
	s.updates.Version = "v1.0.0"
	t.Setenv("PORTICO_UPDATES_ORIGIN", feed.URL)
	var checked updates.State
	if w := call(t, s, "POST", "/v1/admin/updates/check", owner, nil, &checked); w.Code != 200 || !checked.Newer {
		t.Fatalf("check answered %d state=%+v", w.Code, checked)
	}
	if !checked.CanSelfUpdate {
		t.Skip("test host binary directory is not writable")
	}
	var started updates.State
	w := call(t, s, "POST", "/v1/admin/updates/install", owner, nil, &started)
	if w.Code != http.StatusAccepted {
		t.Fatalf("install answered %d %s, want 202", w.Code, w.Body)
	}
	if started.Apply.Phase != updates.ApplyDownloading || started.Apply.TargetVersion != "v1.2.0" {
		t.Fatalf("unexpected apply state: %+v", started.Apply)
	}
	s.updates.WaitApply()
	// Because the stub release has no signed manifest asset, async verification fails cleanly.
	var after updates.State
	if w := call(t, s, "GET", "/v1/admin/updates", owner, nil, &after); w.Code != 200 || after.Apply.Phase != updates.ApplyFailed {
		t.Fatalf("expected failed apply after missing manifest, got %d %+v", w.Code, after.Apply)
	}
}

// The storage page measures the data folder once and reuses the sizes for ten minutes, so
// opening it again on a large library answers at once; free space is read each time.
func TestStorageSizesAreReused(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "main.db")
	s := openTestServer(t, path)
	clock := newRigClock(time.Now())
	s.setClock(clock.Now)
	owner := onMainProfile(t, s).AccessToken
	read := func() Storage {
		var out Storage
		if w := call(t, s, "GET", "/v1/admin/storage", owner, nil, &out); w.Code != 200 {
			t.Fatalf("storage answered %d: %s", w.Code, w.Body)
		}
		return out
	}
	size := func(st Storage, name string) int64 {
		for _, f := range st.Folders {
			if f.Name == name {
				return f.Bytes
			}
		}
		return 0
	}
	first := read()
	os.MkdirAll(filepath.Join(filepath.Dir(path), "artwork"), 0o700)
	os.WriteFile(filepath.Join(filepath.Dir(path), "artwork", "big"), make([]byte, 1<<20), 0o600)
	if again := read(); size(again, "artwork") != 0 || !again.MeasuredAt.Equal(first.MeasuredAt) {
		t.Errorf("the page measured the folder again at once: %+v", again.Folders)
	}
	clock.Add(11 * time.Minute)
	if later := read(); size(later, "artwork") != 1<<20 {
		t.Errorf("after ten minutes the page still has the old sizes: %+v", later.Folders)
	}
}
