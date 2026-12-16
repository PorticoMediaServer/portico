package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
)

func TestStartupRemovesLegacyBookTextAndDropsSearchRoute(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if err := os.WriteFile(filepath.Join(dir, "booktext.db"+suffix), []byte("legacy"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var log lockedBuffer
	s := openLoggedServer(t, filepath.Join(dir, "main.db"), &log)

	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if _, err := os.Stat(filepath.Join(dir, "booktext.db"+suffix)); !os.IsNotExist(err) {
			t.Fatalf("booktext.db%s still exists after startup (err=%v)", suffix, err)
		}
	}

	owner := onMain(t, s, setup(t, s)).AccessToken
	w := serve(s, newRequest(http.MethodGet, "/v1/reading/search?q=hello", owner, nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("GET /v1/reading/search status = %d, want 404", w.Code)
	}
}

func TestReadingMetadataProvidersAndCredentials(t *testing.T) {
	t.Parallel()
	var log lockedBuffer
	s := openLoggedServer(t, filepath.Join(t.TempDir(), "main.db"), &log)
	owner := onMain(t, s, setup(t, s)).AccessToken

	// Free reading providers are available out of the box; BYO key providers require credentials.
	books := s.metadata.LibraryProviders(db.LibraryBooks)
	audiobooks := s.metadata.LibraryProviders(db.LibraryAudiobooks)
	comics := s.metadata.LibraryProviders(db.LibraryComics)

	hasAvail := func(list []metadata.LibraryMetadataProvider, id string, wantAvail bool) bool {
		return slices.ContainsFunc(list, func(p metadata.LibraryMetadataProvider) bool {
			return p.ID == id && p.Available == wantAvail
		})
	}
	if !hasAvail(books, "openlibrary", true) || !hasAvail(books, "hardcover", false) || !hasAvail(books, "local", true) {
		t.Fatalf("books providers = %+v", books)
	}
	if !hasAvail(audiobooks, "audnexus", true) || !hasAvail(audiobooks, "local", true) {
		t.Fatalf("audiobooks providers = %+v", audiobooks)
	}
	if !hasAvail(comics, "anilist", true) || !hasAvail(comics, "comicvine", false) || !hasAvail(comics, "local", true) {
		t.Fatalf("comics providers = %+v", comics)
	}

	// Saving Hardcover token & ComicVine API key enables them cleanly without leaking secrets.
	hcTok, cvKey := "hc-secret-token-123", "cv-secret-key-456"
	r := newRequest(http.MethodPut, "/v1/admin/metadata/settings", owner, MetadataSettingsChange{
		HardcoverAPIToken: &hcTok,
		ComicVineAPIKey:   &cvKey,
	})
	r.Header.Set("If-Match", `"1"`)
	w := serve(s, r)
	if w.Code != http.StatusOK {
		t.Fatalf("save metadata settings: code=%d body=%s", w.Code, w.Body.String())
	}
	if bytes.Contains(w.Body.Bytes(), []byte(hcTok)) || bytes.Contains(w.Body.Bytes(), []byte(cvKey)) {
		t.Fatalf("settings response leaked saved secret")
	}
	var saved MetadataSettings
	if err := json.Unmarshal(w.Body.Bytes(), &saved); err != nil {
		t.Fatal(err)
	}
	if !saved.HardcoverCredentialConfigured || !saved.ComicVineCredentialConfigured {
		t.Fatalf("saved flags = %+v", saved)
	}
	if !hasAvail(s.metadata.LibraryProviders(db.LibraryBooks), "hardcover", true) {
		t.Fatal("hardcover should be available after saving token")
	}
	if !hasAvail(s.metadata.LibraryProviders(db.LibraryComics), "comicvine", true) {
		t.Fatal("comicvine should be available after saving key")
	}

	// Clearing keys removes provider availability cleanly.
	empty := ""
	r = newRequest(http.MethodPut, "/v1/admin/metadata/settings", owner, MetadataSettingsChange{
		HardcoverAPIToken: &empty,
		ComicVineAPIKey:   &empty,
	})
	r.Header.Set("If-Match", `"2"`)
	w = serve(s, r)
	if w.Code != http.StatusOK {
		t.Fatalf("clear metadata settings: code=%d body=%s", w.Code, w.Body.String())
	}
	saved = MetadataSettings{}
	if err := json.Unmarshal(w.Body.Bytes(), &saved); err != nil {
		t.Fatal(err)
	}
	if saved.HardcoverCredentialConfigured || saved.ComicVineCredentialConfigured {
		t.Fatalf("cleared flags = %+v", saved)
	}
	if !hasAvail(s.metadata.LibraryProviders(db.LibraryBooks), "hardcover", false) ||
		!hasAvail(s.metadata.LibraryProviders(db.LibraryComics), "comicvine", false) {
		t.Fatal("hardcover and comicvine should be unavailable after clearing keys")
	}
}
