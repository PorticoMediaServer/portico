package reading

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func setupRevocationFixture(t *testing.T) (*db.DB, *Service, db.Book, db.Viewer, db.SessionState, db.APIKey, *time.Time) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	d, err := db.Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })

	now := time.Now().UTC().Truncate(time.Second)
	session, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "x", ProfileName: "Owner", Now: now,
		Session: db.NewSession{
			ID: db.NewSessionID(), RefreshHash: "r", ExpiresAt: now.Add(24 * time.Hour),
			Device: db.DeviceInfo{InstallationID: "test", Name: "Test", Platform: "web", App: "web", AppVersion: "1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, session.UserID)
	if err != nil {
		t.Fatal(err)
	}
	session, err = d.SelectProfile(ctx, db.ProfileSelection{UserID: session.UserID, SessionID: session.ID, ProfileID: profiles[0].ID, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	v := db.Viewer{UserID: session.UserID, ProfileID: profiles[0].ID}

	libDir := filepath.Join(dir, "books")
	if err := os.MkdirAll(libDir, 0o755); err != nil {
		t.Fatal(err)
	}
	pdfPath := filepath.Join(libDir, "sample.pdf")
	pdfData := bytes.Repeat([]byte("%PDF-1.4\n"), 4096)
	if err := os.WriteFile(pdfPath, pdfData, 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	lib, err := d.CreateLibrary(ctx, "Books", db.LibraryBooks, "en", []string{libDir})
	if err != nil {
		t.Fatal(err)
	}
	fileRef := db.FileRef{Name: "sample.pdf"}
	batch := db.ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Files:     []db.ImportFile{{FileRef: fileRef, Role: db.FileMedia, Size: info.Size(), ModifiedNS: info.ModTime().UnixNano()}},
		Items: []db.ImportItem{{
			Kind:  db.KindBook,
			Title: "Sample PDF",
			Keys:  []db.ItemKey{db.FileKey(lib.Paths[0].ID, "sample.pdf", 0)},
			Versions: []db.ImportVersion{{
				Name:  "pdf",
				Parts: []db.ImportPart{{File: fileRef}},
			}},
		}},
	}
	if _, err := d.Import(ctx, batch); err != nil {
		t.Fatal(err)
	}
	page, err := d.Items(ctx, v, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindBook}, Limit: 1})
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("items: %v len=%d", err, len(page.Items))
	}
	book, err := d.Book(ctx, v, page.Items[0].PublicID)
	if err != nil {
		t.Fatal(err)
	}
	key, _, err := d.CreateAPIKey(ctx, db.NewAPIKey{
		UserID: session.UserID, ProfileID: profiles[0].ID, Kind: "api_key", Name: "reader-key",
		KeyHash: "hash-1", Scopes: []string{"read"}, ExpiresAt: now.Add(time.Hour), Limit: 10, Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	svc := New(d, "test-book-signing-key", func() time.Time { return now }, nil)
	return d, svc, book, v, session, key, &now
}

func TestKeyBackedBookGrantRevocationHasNoStaleCacheBypass(t *testing.T) {
	ctx := context.Background()
	d, svc, book, v, _, key, now := setupRevocationFixture(t)

	ver := book.Versions[0]
	keyReader := Reader{SessionID: -key.ID, Viewer: v}
	opened := svc.Open(ctx, keyReader, book, ver)
	if opened.Problem != nil || opened.MediaURL == "" {
		t.Fatalf("Open: problem=%v url=%q", opened.Problem, opened.MediaURL)
	}
	token := opened.MediaURL[len("/v1/media/"):]
	g, ok := svc.parse(token)
	if !ok {
		t.Fatal("parse failed")
	}

	// First check succeeds while key is live.
	if ok, _, err := svc.allowed(ctx, token, g); err != nil || !ok {
		t.Fatalf("allowed while live = %v, %v; want true, nil", ok, err)
	}

	// Revoking the API key must take effect immediately without any 5s cache bypass.
	if err := d.RevokeAPIKey(ctx, v.UserID, "api_key", key.PublicID, *now); err != nil {
		t.Fatal(err)
	}
	if ok, _, err := svc.allowed(ctx, token, g); err != nil || ok {
		t.Fatalf("allowed immediately after revoke = %v, %v; want false, nil", ok, err)
	}

	// Create a second key to verify expiration and user-disable revocation too.
	key2, _, err := d.CreateAPIKey(ctx, db.NewAPIKey{
		UserID: v.UserID, ProfileID: v.ProfileID, Kind: "api_key", Name: "reader-key-2",
		KeyHash: "hash-2", Scopes: []string{"read"}, ExpiresAt: now.Add(10 * time.Minute), Limit: 10, Now: *now,
	})
	if err != nil {
		t.Fatal(err)
	}
	opened2 := svc.Open(ctx, Reader{SessionID: -key2.ID, Viewer: v}, book, ver)
	token2 := opened2.MediaURL[len("/v1/media/"):]
	g2, _ := svc.parse(token2)
	if ok, _, err := svc.allowed(ctx, token2, g2); err != nil || !ok {
		t.Fatalf("allowed key2 while live = %v, %v", ok, err)
	}
	// Advance clock past key2 expiry (still inside 4h grant lifetime).
	*now = now.Add(15 * time.Minute)
	if ok, _, err := svc.allowed(ctx, token2, g2); err != nil || ok {
		t.Fatalf("allowed key2 after expiry = %v, %v; want false", ok, err)
	}
}

func TestSourceStreamingCutsOffOnMidFlightRevocation(t *testing.T) {
	ctx := context.Background()
	d, svc, book, v, session, key, now := setupRevocationFixture(t)

	prevBytes := sourceGuardBytes
	sourceGuardBytes = 64
	t.Cleanup(func() { sourceGuardBytes = prevBytes })

	ver := book.Versions[0]
	payload := bytes.Repeat([]byte("A"), 512)

	t.Run("key revocation cuts off in-flight PDF transfer", func(t *testing.T) {
		opened := svc.Open(ctx, Reader{SessionID: -key.ID, Viewer: v}, book, ver)
		token := opened.MediaURL[len("/v1/media/"):]
		g, _ := svc.parse(token)
		r := httptest.NewRequest(http.MethodGet, opened.MediaURL+"/source", nil)
		gr := svc.guardSource(ctx, r, token, g, false, bytes.NewReader(payload))

		buf := make([]byte, 80)
		if n, err := gr.Read(buf); err != nil || n != 80 {
			t.Fatalf("first read = %d, %v; want 80, nil", n, err)
		}
		if err := d.RevokeAPIKey(ctx, v.UserID, "api_key", key.PublicID, *now); err != nil {
			t.Fatal(err)
		}
		if n, err := gr.Read(buf); !errors.Is(err, errGrantRevoked) || n != 0 {
			t.Fatalf("read after key revoke = %d, %v; want 0, errGrantRevoked", n, err)
		}
	})

	t.Run("session revocation cuts off in-flight PDF transfer immediately", func(t *testing.T) {
		opened := svc.Open(ctx, Reader{SessionID: session.ID, Stamp: session.Stamp, Viewer: v}, book, ver)
		token := opened.MediaURL[len("/v1/media/"):]
		g, _ := svc.parse(token)
		r := httptest.NewRequest(http.MethodGet, opened.MediaURL+"/source", nil)
		gr := svc.guardSource(ctx, r, token, g, false, bytes.NewReader(payload))

		buf := make([]byte, 16)
		if n, err := gr.Read(buf); err != nil || n != 16 {
			t.Fatalf("first read = %d, %v; want 16, nil", n, err)
		}
		if err := d.RevokeSession(ctx, session.ID, "signed_out", *now); err != nil {
			t.Fatal(err)
		}
		if n, err := gr.Read(buf); !errors.Is(err, errGrantRevoked) || n != 0 {
			t.Fatalf("read after session revoke = %d, %v; want 0, errGrantRevoked", n, err)
		}
	})

	t.Run("live grant streams full PDF", func(t *testing.T) {
		key3, _, err := d.CreateAPIKey(ctx, db.NewAPIKey{
			UserID: v.UserID, ProfileID: v.ProfileID, Kind: "api_key", Name: "live-key",
			KeyHash: "hash-3", Scopes: []string{"read"}, Limit: 10, Now: *now,
		})
		if err != nil {
			t.Fatal(err)
		}
		opened := svc.Open(ctx, Reader{SessionID: -key3.ID, Viewer: v}, book, ver)
		token := opened.MediaURL[len("/v1/media/"):]
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, opened.MediaURL+"/source", nil)
		svc.ServeMedia(w, r, token, "source")
		if w.Code != http.StatusOK || int64(w.Body.Len()) != ver.Size {
			t.Fatalf("ServeMedia status=%d len=%d want 200 len=%d", w.Code, w.Body.Len(), ver.Size)
		}
		got, err := io.ReadAll(w.Body)
		if err != nil || len(got) == 0 {
			t.Fatalf("read body: %v", err)
		}
	})
}
