package api

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/serverlog"
)

// The owner and administrators read Messages and only the owner records more detail; a member does neither. The
// owner's support export holds the messages with file paths replaced, the settings without
// secrets and the activity record, and no password.
func TestMessagesAndSupportExport(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	l, err := serverlog.Open(filepath.Join(t.TempDir(), "logs"), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	s.UseLog(l)
	s.log = slog.New(l.Handler())
	owner := onMainProfile(t, s)
	addMember(t, s, owner.AccessToken, "ada", "admin")
	addMember(t, s, owner.AccessToken, "max", "member")
	held := addMember(t, s, owner.AccessToken, "kit", "admin")
	none, no := []string{}, false
	if code := status(t, s, "PATCH", "/v1/admin/members/"+held.ID, owner.AccessToken, MemberEdit{AllLibraries: &no, Libraries: &none}); code != 200 {
		t.Fatalf("holding an administrator to some libraries answered %d", code)
	}
	limited := signInAs(t, s, "kit", testPassword, 3).AccessToken
	admin := signInAs(t, s, "ada", testPassword, 1).AccessToken
	member := signInAs(t, s, "max", testPassword, 2).AccessToken
	s.log.With("log_kind", "scan").Warn("a library folder cannot be read", "path", "/srv/media/films/Heat (1995)/heat.mkv", "password", "hunter2")
	s.log.Error("a file could not be opened", "error", "open /media/Films/The Thing (1982)/The Thing (1982).mkv: no such file or directory")
	if code := status(t, s, "PUT", "/v1/admin/settings/backups", owner.AccessToken, json.RawMessage(`{"folder":"/mnt/nas/The Archive"}`)); code != 200 {
		t.Fatalf("setting the backup folder answered %d", code)
	}

	var page LogPage
	if w := call(t, s, "GET", "/v1/admin/logs?level=warn", admin, nil, &page); w.Code != 200 || len(page.Items) != 2 ||
		!strings.Contains(page.Items[1].Attrs["path"], "heat.mkv") || page.Items[1].Attrs["password"] != "[hidden]" {
		t.Fatalf("an administrator's Messages answered %d: %s", w.Code, w.Body)
	}
	var scans LogPage
	if w := call(t, s, "GET", "/v1/admin/logs?kind=scan", admin, nil, &scans); w.Code != 200 || len(scans.Items) != 1 || scans.Items[0].Kind != "scan" {
		t.Fatalf("the scan filter answered %d: %s", w.Code, w.Body)
	}
	for _, path := range []string{"/v1/admin/logs?kind=unknown", "/v1/admin/logs/events?kind=unknown"} {
		if code := status(t, s, "GET", path, admin, nil); code != 400 {
			t.Errorf("an unknown kind at %s answered %d", path, code)
		}
	}
	// Messages name the files of every library: not for a member, nor for an administrator
	// held to some libraries.
	for _, token := range []string{member, limited} {
		for _, c := range []struct{ method, path string }{{"GET", "/v1/admin/logs"}, {"PUT", "/v1/admin/logs/detail"}, {"GET", "/v1/admin/logs/events"}} {
			var body any
			if c.method == "PUT" {
				body = LogDetail{Minutes: 30}
			}
			if code := status(t, s, c.method, c.path, token, body); code != 403 {
				t.Errorf("a member or limited administrator: %s %s answered %d", c.method, c.path, code)
			}
		}
	}
	// Record more detail is the owner's: an administrator who reads Messages cannot start it.
	if code := status(t, s, "PUT", "/v1/admin/logs/detail", admin, LogDetail{Minutes: 30}); code != 403 {
		t.Errorf("an administrator started Record more detail: %d", code)
	}
	var detail LogDetailState
	if call(t, s, "PUT", "/v1/admin/logs/detail", owner.AccessToken, LogDetail{Minutes: 30}, &detail); detail.DetailUntil == nil {
		t.Errorf("Record more detail did not start")
	}
	call(t, s, "PUT", "/v1/admin/logs/detail", owner.AccessToken, LogDetail{}, &detail)

	if code := status(t, s, "POST", "/v1/admin/support-export", admin, SupportExportRequest{}); code != 403 {
		t.Errorf("an administrator made a support export: %d", code)
	}
	w := call(t, s, "POST", "/v1/admin/support-export", owner.AccessToken, SupportExportRequest{Days: 1}, nil)
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("the support export answered %d: %s", w.Code, w.Body)
	}
	z, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, f := range z.File {
		r, _ := f.Open()
		raw, _ := io.ReadAll(r)
		files[f.Name] = string(raw)
		r.Close()
	}
	var capabilities ServerCapabilities
	if err := json.Unmarshal([]byte(files["capabilities.json"]), &capabilities); err != nil {
		t.Fatal(err)
	}
	areas := map[string]bool{}
	for _, c := range capabilities.Items {
		areas[c.Area] = true
	}
	if !areas["ffmpeg"] || !areas["graphics"] || !areas["folders"] || !areas["protection"] ||
		strings.Contains(files["capabilities.json"], s.dataDir) || !strings.Contains(files["capabilities.json"], "[path]") {
		t.Fatalf("the export's capabilities: %s", files["capabilities.json"])
	}
	withPaths := call(t, s, "POST", "/v1/admin/support-export", owner.AccessToken, SupportExportRequest{Days: 1, IncludePaths: true}, nil)
	included, err := zip.NewReader(bytes.NewReader(withPaths.Body.Bytes()), int64(withPaths.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range included.File {
		if f.Name != "capabilities.json" {
			continue
		}
		r, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(r)
		r.Close()
		if err != nil || !strings.Contains(string(raw), s.dataDir) {
			t.Fatalf("Include paths lost the capabilities' data folder: %s (%v)", raw, err)
		}
	}
	messages := files["messages.jsonl"]
	if !strings.Contains(messages, "a library folder cannot be read") || strings.Contains(messages, "heat.mkv") || strings.Contains(messages, "hunter2") ||
		strings.Contains(messages, "Thing") || !strings.Contains(messages, "no such file") {
		t.Errorf("the exported messages: %s", messages)
	}
	if strings.Contains(files["settings.json"], "Archive") {
		t.Errorf("the export's settings name the backup folder: %s", files["settings.json"])
	}
	if !strings.Contains(files["settings.json"], `"general"`) || !strings.Contains(files["activity.jsonl"], "member.") {
		t.Errorf("the export's settings and activity: %s / %s", files["settings.json"], files["activity.jsonl"])
	}
}

func TestFollowLogRevocationDemotionScopeAndCap(t *testing.T) {
	newLogServer := func(t *testing.T) (*Server, Session) {
		t.Helper()
		s := newTestServer(t)
		l, err := serverlog.Open(filepath.Join(t.TempDir(), "logs"), io.Discard)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		s.UseLog(l)
		s.log = slog.New(l.Handler())
		return s, onMainProfile(t, s)
	}

	t.Run("session_revoked", func(t *testing.T) {
		s, owner := newLogServer(t)
		addMember(t, s, owner.AccessToken, "ada", "admin")
		admin := signInAs(t, s, "ada", testPassword, 10)
		sse := openSSE(t, s, "/v1/admin/logs/events", admin.AccessToken)
		sse.waitLine(t, ": connected", 2*time.Second)

		if w := call(t, s, "DELETE", "/v1/auth/session", admin.AccessToken, nil, nil); w.Code != 204 {
			t.Fatalf("sign-out answered %d: %s", w.Code, w.Body)
		}
		sse.waitClosed(t, 2*time.Second)
	})

	t.Run("role_demoted", func(t *testing.T) {
		s, owner := newLogServer(t)
		ada := addMember(t, s, owner.AccessToken, "ada", "admin")
		admin := signInAs(t, s, "ada", testPassword, 11)
		sse := openSSE(t, s, "/v1/admin/logs/events", admin.AccessToken)
		sse.waitLine(t, ": connected", 2*time.Second)

		role := "member"
		if code := status(t, s, "PATCH", "/v1/admin/members/"+ada.ID, owner.AccessToken, MemberEdit{Role: &role}); code != 200 {
			t.Fatalf("demoting admin answered %d", code)
		}
		sse.waitClosed(t, 2*time.Second)
	})

	t.Run("library_scope_narrowed", func(t *testing.T) {
		s, owner := newLogServer(t)
		ada := addMember(t, s, owner.AccessToken, "ada", "admin")
		admin := signInAs(t, s, "ada", testPassword, 12)
		sse := openSSE(t, s, "/v1/admin/logs/events", admin.AccessToken)
		sse.waitLine(t, ": connected", 2*time.Second)

		no, none := false, []string{}
		if code := status(t, s, "PATCH", "/v1/admin/members/"+ada.ID, owner.AccessToken, MemberEdit{AllLibraries: &no, Libraries: &none}); code != 200 {
			t.Fatalf("narrowing admin libraries answered %d", code)
		}
		sse.waitClosed(t, 2*time.Second)
	})

	t.Run("api_key_revoked_and_expired", func(t *testing.T) {
		origHB := eventsHeartbeat
		eventsHeartbeat = 40 * time.Millisecond
		t.Cleanup(func() { eventsHeartbeat = origHB })

		s, owner := newLogServer(t)
		base := time.Now().UTC()
		var advance atomic.Int64
		s.setClock(func() time.Time { return base.Add(time.Duration(advance.Load())) })

		var key KeyCreated
		if w := call(t, s, "POST", "/v1/admin/api-keys", owner.AccessToken, KeyCreate{Name: "Log Watcher", Scopes: []string{"admin"}}, &key); w.Code != 200 {
			t.Fatalf("creating api key answered %d: %s", w.Code, w.Body)
		}
		sse := openSSE(t, s, "/v1/admin/logs/events", key.Secret)
		sse.waitLine(t, ": connected", 2*time.Second)

		if code := status(t, s, "DELETE", "/v1/admin/api-keys/"+key.Key.ID, owner.AccessToken, nil); code != 204 {
			t.Fatalf("revoking api key answered %d", code)
		}
		sse.waitClosed(t, 2*time.Second)

		exp := base.Add(5 * time.Minute)
		var expiring KeyCreated
		if w := call(t, s, "POST", "/v1/admin/api-keys", owner.AccessToken, KeyCreate{Name: "Expiring", Scopes: []string{"admin"}, ExpiresAt: &exp}, &expiring); w.Code != 200 {
			t.Fatalf("creating expiring key answered %d: %s", w.Code, w.Body)
		}
		sseExp := openSSE(t, s, "/v1/admin/logs/events", expiring.Secret)
		sseExp.waitLine(t, ": connected", 2*time.Second)
		advance.Store(int64(10 * time.Minute))
		sseExp.waitClosed(t, 2*time.Second)
	})

	t.Run("owner_only_away_and_concurrency_cap", func(t *testing.T) {
		s, owner := newLogServer(t)
		saveRemote(t, s, owner.AccessToken, func(v *RemoteAccessSettings) {
			v.RemoteAccess = "on"
			v.RemoteSecurity = "standard"
		})
		addMember(t, s, owner.AccessToken, "ada", "admin")
		admin := signInAs(t, s, "ada", testPassword, 13)
		awaySrv := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.RemoteAddr = "203.0.113.9:44444"
			s.ServeHTTP(w, r)
		})
		adminSSE := openSSE(t, awaySrv, "/v1/admin/logs/events", admin.AccessToken)
		ownerSSE := openSSE(t, awaySrv, "/v1/admin/logs/events", owner.AccessToken)
		adminSSE.waitLine(t, ": connected", 2*time.Second)
		ownerSSE.waitLine(t, ": connected", 2*time.Second)

		saveRemote(t, s, owner.AccessToken, func(v *RemoteAccessSettings) {
			v.SignInFromOutside = "owner"
		})
		adminSSE.waitClosed(t, 2*time.Second)
		ownerSSE.assertOpen(t, 150*time.Millisecond)

		// Per-caller cap (logFeedsPerCaller == 2): a 3rd stream pushes out the 1st.
		second := openSSE(t, s, "/v1/admin/logs/events", owner.AccessToken)
		second.waitLine(t, ": connected", 2*time.Second)
		third := openSSE(t, s, "/v1/admin/logs/events", owner.AccessToken)
		third.waitLine(t, ": connected", 2*time.Second)
		ownerSSE.waitClosed(t, 2*time.Second)
	})
}
