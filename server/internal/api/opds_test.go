package api

import (
	"bytes"
	"context"
	"encoding/base32"
	"encoding/xml"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/auth"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/opds"
)

type parsedOPDSFeed struct {
	XMLName xml.Name         `xml:"http://www.w3.org/2005/Atom feed"`
	ID      string           `xml:"http://www.w3.org/2005/Atom id"`
	Title   string           `xml:"http://www.w3.org/2005/Atom title"`
	Updated string           `xml:"http://www.w3.org/2005/Atom updated"`
	Links   []parsedOPDSLink `xml:"http://www.w3.org/2005/Atom link"`
	Entries []parsedEntry    `xml:"http://www.w3.org/2005/Atom entry"`
}

type parsedOPDSLink struct {
	Rel        string `xml:"rel,attr"`
	Href       string `xml:"href,attr"`
	Type       string `xml:"type,attr"`
	Title      string `xml:"title,attr"`
	Length     int64  `xml:"length,attr"`
	FacetGroup string `xml:"http://opds-spec.org/2010/catalog facetGroup,attr"`
}

type parsedEntry struct {
	Title    string           `xml:"http://www.w3.org/2005/Atom title"`
	ID       string           `xml:"http://www.w3.org/2005/Atom id"`
	Updated  string           `xml:"http://www.w3.org/2005/Atom updated"`
	Language string           `xml:"http://purl.org/dc/terms/ language"`
	Issued   string           `xml:"http://purl.org/dc/terms/ issued"`
	Summary  string           `xml:"http://www.w3.org/2005/Atom summary"`
	Authors  []parsedAuthor   `xml:"http://www.w3.org/2005/Atom author"`
	Links    []parsedOPDSLink `xml:"http://www.w3.org/2005/Atom link"`
}

type parsedAuthor struct {
	Name string `xml:"http://www.w3.org/2005/Atom name"`
}

type parsedOpenSearch struct {
	XMLName   xml.Name `xml:"http://a9.com/-/spec/opensearch/1.1/ OpenSearchDescription"`
	ShortName string   `xml:"http://a9.com/-/spec/opensearch/1.1/ ShortName"`
	URLs      []struct {
		Type     string `xml:"type,attr"`
		Template string `xml:"template,attr"`
	} `xml:"http://a9.com/-/spec/opensearch/1.1/ Url"`
}

func opdsReq(s *Server, method, target string, modify func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, nil)
	r.RemoteAddr = "127.0.0.1:45000"
	if modify != nil {
		modify(r)
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func parseFeed(t *testing.T, w *httptest.ResponseRecorder, wantMediaType string) parsedOPDSFeed {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
	ct := w.Header().Get("Content-Type")
	if !strings.HasPrefix(ct, wantMediaType) {
		t.Fatalf("Content-Type = %q, want prefix %q", ct, wantMediaType)
	}
	var feed parsedOPDSFeed
	if err := xml.Unmarshal(w.Body.Bytes(), &feed); err != nil {
		t.Fatalf("xml.Unmarshal failed: %v\n%s", err, w.Body.String())
	}
	if feed.ID == "" || feed.Title == "" || feed.Updated == "" {
		t.Fatalf("incomplete Atom feed header: %+v", feed)
	}
	if _, err := time.Parse(time.RFC3339, feed.Updated); err != nil {
		t.Fatalf("feed updated %q is not RFC3339: %v", feed.Updated, err)
	}
	return feed
}

func findLink(links []parsedOPDSLink, rel string) *parsedOPDSLink {
	for i := range links {
		if links[i].Rel == rel {
			return &links[i]
		}
	}
	return nil
}

type opdsFixture struct {
	s             *Server
	clock         *rigClock
	ownerUser     string
	ownerToken    string
	ownerProfile  string
	booksLib      db.Library
	comicsLib     db.Library
	restrictedLib db.Library
	moviesLib     db.Library
	epubBookID    string
	epubBytes     []byte
	pdfBytes      []byte
	cbzBytes      []byte
	cbzIssueID    string
	adultBookID   string
	blockedBookID string
	secretBookID  string
	authorName    string
}

func newOPDSFixture(t *testing.T) *opdsFixture {
	t.Helper()
	s := newTestServer(t)
	clock := newRigClock(time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	s.setClock(clock.Now)
	first := setup(t, s)
	sess := onMain(t, s, first)
	ctx := context.Background()

	booksDir := filepath.Join(t.TempDir(), "books")
	comicsDir := filepath.Join(t.TempDir(), "comics")
	restrictedDir := filepath.Join(t.TempDir(), "restricted")
	moviesDir := filepath.Join(t.TempDir(), "movies")
	for _, d := range []string{booksDir, comicsDir, restrictedDir, moviesDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	epubPath := filepath.Join(booksDir, "Dune.epub")
	epubFile(t, epubPath, chapterOne)
	epubBytes, err := os.ReadFile(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	pdfBytes := []byte("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n" + strings.Repeat("A", 64))
	pdfPath := filepath.Join(booksDir, "Dune.pdf")
	if err := os.WriteFile(pdfPath, pdfBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	adultPath := filepath.Join(booksDir, "Adult Novel.epub")
	epubFile(t, adultPath, chapterOne)
	blockedPath := filepath.Join(booksDir, "Blocked Tale.epub")
	epubFile(t, blockedPath, chapterOne)
	extra1Path := filepath.Join(booksDir, "Amber Chronicles.epub")
	epubFile(t, extra1Path, chapterOne)
	extra2Path := filepath.Join(booksDir, "Zephyr & Storm.epub")
	epubFile(t, extra2Path, chapterOne)

	cbzPath := filepath.Join(comicsDir, "Saga 001.cbz")
	page := pngPicture(t, 32, 48)
	zipFile(t, cbzPath, [2]string{"001.png", page}, [2]string{"002.png", page})
	cbzBytes, err := os.ReadFile(cbzPath)
	if err != nil {
		t.Fatal(err)
	}
	cbz2Path := filepath.Join(comicsDir, "Saga 002.cbz")
	zipFile(t, cbz2Path, [2]string{"001.png", page})

	secretPath := filepath.Join(restrictedDir, "Secret Folio.epub")
	epubFile(t, secretPath, chapterOne)

	coverPNG := []byte(pngPicture(t, 40, 60))
	coverHash := "0123456789abcdef0123456789abcdef"
	if err := s.artwork.Put(coverHash, coverPNG); err != nil {
		t.Fatal(err)
	}

	booksLib, err := s.db.CreateLibrary(ctx, "Books", db.LibraryBooks, "en", []string{booksDir})
	if err != nil {
		t.Fatal(err)
	}
	comicsLib, err := s.db.CreateLibrary(ctx, "Comics", db.LibraryComics, "en", []string{comicsDir})
	if err != nil {
		t.Fatal(err)
	}
	restrictedLib, err := s.db.CreateLibrary(ctx, "Private Archive", db.LibraryBooks, "en", []string{restrictedDir})
	if err != nil {
		t.Fatal(err)
	}
	moviesLib, err := s.db.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{moviesDir})
	if err != nil {
		t.Fatal(err)
	}

	statInfo := func(p string) (int64, int64) {
		info, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		return info.Size(), info.ModTime().UnixNano()
	}
	epubSize, epubMod := statInfo(epubPath)
	pdfSize, pdfMod := statInfo(pdfPath)
	adultSize, adultMod := statInfo(adultPath)
	blockedSize, blockedMod := statInfo(blockedPath)
	extra1Size, extra1Mod := statInfo(extra1Path)
	extra2Size, extra2Mod := statInfo(extra2Path)
	cbzSize, cbzMod := statInfo(cbzPath)
	cbz2Size, cbz2Mod := statInfo(cbz2Path)
	secretSize, secretMod := statInfo(secretPath)

	ratingPG := 10
	ratingAdult := 18
	authorName := "Frank Herbert & <Co>"
	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: booksLib.ID, PathID: booksLib.Paths[0].ID, Scan: 1,
		Dirs: []db.ImportDir{{}},
		Files: []db.ImportFile{
			{FileRef: db.FileRef{Name: "Dune.epub"}, Role: db.FileMedia, Size: epubSize, ModifiedNS: epubMod},
			{FileRef: db.FileRef{Name: "Dune.pdf"}, Role: db.FileMedia, Size: pdfSize, ModifiedNS: pdfMod},
			{FileRef: db.FileRef{Name: "Adult Novel.epub"}, Role: db.FileMedia, Size: adultSize, ModifiedNS: adultMod},
			{FileRef: db.FileRef{Name: "Blocked Tale.epub"}, Role: db.FileMedia, Size: blockedSize, ModifiedNS: blockedMod},
			{FileRef: db.FileRef{Name: "Amber Chronicles.epub"}, Role: db.FileMedia, Size: extra1Size, ModifiedNS: extra1Mod},
			{FileRef: db.FileRef{Name: "Zephyr & Storm.epub"}, Role: db.FileMedia, Size: extra2Size, ModifiedNS: extra2Mod},
		},
		Items: []db.ImportItem{
			{
				Kind: db.KindBook, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "dune"}},
				Title: "Dune & Arrakis <1>", Year: 1965, ReleaseDate: "1965-08-01",
				Summary: "Desert planet <sandworms> & spice.", ContentRating: "PG", RatingAge: &ratingPG,
				Credits: []db.ImportCredit{{Name: authorName, Role: db.RoleAuthor}},
				Images:  []db.ImportImage{{Role: db.ImageCover, Source: db.ImageFromEmbedded, FileHash: coverHash, Width: 40, Height: 60}},
				Versions: []db.ImportVersion{
					{Name: "PDF", Parts: []db.ImportPart{{File: db.FileRef{Name: "Dune.pdf"}}}},
					{Name: "EPUB", Parts: []db.ImportPart{{File: db.FileRef{Name: "Dune.epub"}}}},
				},
			},
			{
				Kind: db.KindBook, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "adult"}},
				Title: "Adult Novel", Year: 2020, ContentRating: "R", RatingAge: &ratingAdult,
				Credits:  []db.ImportCredit{{Name: "Mature Writer", Role: db.RoleAuthor}},
				Images:   []db.ImportImage{{Role: db.ImageCover, Source: db.ImageFromEmbedded, FileHash: coverHash, Width: 40, Height: 60}},
				Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "Adult Novel.epub"}}}}},
			},
			{
				Kind: db.KindBook, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "blocked"}},
				Title: "Blocked Tale", Year: 2021, ContentRating: "PG", RatingAge: &ratingPG,
				Tags:     []db.TagName{{Kind: db.TagLabel, Name: "spoilers"}},
				Images:   []db.ImportImage{{Role: db.ImageCover, Source: db.ImageFromEmbedded, FileHash: coverHash, Width: 40, Height: 60}},
				Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "Blocked Tale.epub"}}}}},
			},
			{
				Kind: db.KindBook, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "amber"}},
				Title: "Amber Chronicles", Year: 1970, ContentRating: "PG", RatingAge: &ratingPG,
				Credits:  []db.ImportCredit{{Name: "Roger Zelazny", Role: db.RoleAuthor}},
				Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "Amber Chronicles.epub"}}}}},
			},
			{
				Kind: db.KindBook, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "zephyr"}},
				Title: "Zephyr & Storm", Year: 2022, ContentRating: "PG", RatingAge: &ratingPG,
				Credits:  []db.ImportCredit{{Name: authorName, Role: db.RoleAuthor}},
				Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "Zephyr & Storm.epub"}}}}},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	idx1, idx2 := 1, 2
	sagaSeriesKey := db.ItemKey{Kind: db.KeyFolder, Key: "saga"}
	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: comicsLib.ID, PathID: comicsLib.Paths[0].ID, Scan: 1,
		Dirs: []db.ImportDir{{}},
		Files: []db.ImportFile{
			{FileRef: db.FileRef{Name: "Saga 001.cbz"}, Role: db.FileMedia, Size: cbzSize, ModifiedNS: cbzMod},
			{FileRef: db.FileRef{Name: "Saga 002.cbz"}, Role: db.FileMedia, Size: cbz2Size, ModifiedNS: cbz2Mod},
		},
		Items: []db.ImportItem{
			{Kind: db.KindSeries, Keys: []db.ItemKey{sagaSeriesKey}, Title: "Saga", Year: 2012, ContentRating: "PG", RatingAge: &ratingPG},
			{
				Kind: db.KindIssue, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "saga1"}},
				Parent: &sagaSeriesKey, IndexNumber: &idx1,
				Title: "Saga #1", Year: 2012, ContentRating: "PG", RatingAge: &ratingPG,
				Credits:  []db.ImportCredit{{Name: "Brian K. Vaughan", Role: db.RoleWriter}},
				Images:   []db.ImportImage{{Role: db.ImageCover, Source: db.ImageFromEmbedded, FileHash: coverHash, Width: 40, Height: 60}},
				Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "Saga 001.cbz"}}}}},
			},
			{
				Kind: db.KindIssue, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "saga2"}},
				Parent: &sagaSeriesKey, IndexNumber: &idx2,
				Title: "Saga #2", Year: 2012, ContentRating: "PG", RatingAge: &ratingPG,
				Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "Saga 002.cbz"}}}}},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: restrictedLib.ID, PathID: restrictedLib.Paths[0].ID, Scan: 1,
		Dirs:  []db.ImportDir{{}},
		Files: []db.ImportFile{{FileRef: db.FileRef{Name: "Secret Folio.epub"}, Role: db.FileMedia, Size: secretSize, ModifiedNS: secretMod}},
		Items: []db.ImportItem{{
			Kind: db.KindBook, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "secret"}},
			Title: "Secret Folio", Year: 2024, ContentRating: "PG", RatingAge: &ratingPG,
			Images:   []db.ImportImage{{Role: db.ImageCover, Source: db.ImageFromEmbedded, FileHash: coverHash, Width: 40, Height: 60}},
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "Secret Folio.epub"}}}}},
		}},
	}); err != nil {
		t.Fatal(err)
	}

	s.db.StartSearch(filepath.Join(t.TempDir(), "search.db"), slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := s.db.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}

	findItem := func(lib db.Library, title string) string {
		page, err := s.db.Items(ctx, db.Viewer{UserID: 1, ProfileID: 1}, db.ItemQuery{
			Library: lib.PublicID, Kinds: []db.ItemKind{db.KindBook, db.KindComic, db.KindIssue}, Limit: 50,
		})
		if err != nil {
			t.Fatal(err)
		}
		for _, it := range page.Items {
			if it.Title == title {
				return it.PublicID
			}
		}
		t.Fatalf("item %q not found in %s", title, lib.Name)
		return ""
	}

	return &opdsFixture{
		s:             s,
		clock:         clock,
		ownerUser:     first.Account.Username,
		ownerToken:    sess.AccessToken,
		ownerProfile:  first.Profiles[0].ID,
		booksLib:      booksLib,
		comicsLib:     comicsLib,
		restrictedLib: restrictedLib,
		moviesLib:     moviesLib,
		epubBookID:    findItem(booksLib, "Dune & Arrakis <1>"),
		epubBytes:     epubBytes,
		pdfBytes:      pdfBytes,
		cbzBytes:      cbzBytes,
		cbzIssueID:    findItem(comicsLib, "Saga #1"),
		adultBookID:   findItem(booksLib, "Adult Novel"),
		blockedBookID: findItem(booksLib, "Blocked Tale"),
		secretBookID:  findItem(restrictedLib, "Secret Folio"),
		authorName:    authorName,
	}
}

func TestOPDSAuthentication(t *testing.T) {
	t.Parallel()
	f := newOPDSFixture(t)

	// Unauthenticated requests to every OPDS endpoint must answer 401 with Basic realm challenge.
	endpoints := []string{
		"/opds",
		"/opds/",
		"/opds/opensearch.xml",
		"/opds/recent",
		"/opds/search?q=Dune",
		"/opds/libraries/" + f.booksLib.PublicID,
		"/opds/items/" + f.epubBookID + "/cover",
		"/opds/items/" + f.epubBookID + "/download",
	}
	for _, ep := range endpoints {
		w := opdsReq(f.s, http.MethodGet, ep, nil)
		if w.Code != http.StatusUnauthorized || w.Header().Get("WWW-Authenticate") != opds.BasicAuthChallenge {
			t.Fatalf("unauthenticated GET %s = %d (WWW-Authenticate=%q), want 401 + %q",
				ep, w.Code, w.Header().Get("WWW-Authenticate"), opds.BasicAuthChallenge)
		}
	}

	// Wrong Basic password returns 401 with Basic challenge.
	if w := opdsReq(f.s, http.MethodGet, "/opds", func(r *http.Request) {
		r.SetBasicAuth(f.ownerUser, "wrong-password")
	}); w.Code != http.StatusUnauthorized || w.Header().Get("WWW-Authenticate") != opds.BasicAuthChallenge {
		t.Fatalf("wrong password = %d (WWW-Authenticate=%q)", w.Code, w.Header().Get("WWW-Authenticate"))
	}

	// Valid Basic Auth with local username + password succeeds.
	parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds", func(r *http.Request) {
		r.SetBasicAuth(f.ownerUser, testPassword)
	}), opds.NavigationType)

	// Valid Bearer JWT access token succeeds.
	parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/", func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+f.ownerToken)
	}), opds.NavigationType)

	// Create a personal access token (read scope), a playback-only key, and an app password.
	makeKey := func(path string, req KeyCreate) string {
		t.Helper()
		r := newRequest(http.MethodPost, path, f.ownerToken, req)
		r.Header.Set("Idempotency-Key", db.NewID("idem"))
		w := serve(f.s, r)
		if w.Code != http.StatusOK {
			t.Fatalf("POST %s = %d: %s", path, w.Code, w.Body.String())
		}
		var created KeyCreated
		jsonInto(w, &created)
		return created.Secret
	}
	pat := makeKey("/v1/me/tokens", KeyCreate{Name: "KOReader", Scopes: []string{"read"}})
	apiKey := makeKey("/v1/admin/api-keys", KeyCreate{Name: "CalibreSync", Scopes: []string{"read"}})
	playbackOnlyKey := makeKey("/v1/me/tokens", KeyCreate{Name: "NoRead", Scopes: []string{"playback"}})
	appPassword := makeKey("/v1/me/app-passwords", KeyCreate{Name: "Panels"})

	// Personal token works via Basic (password field), Basic (username field), Bearer, and X-Portico-Key.
	for _, tc := range []struct {
		name string
		set  func(*http.Request)
	}{
		{"basic-pat-password", func(r *http.Request) { r.SetBasicAuth("api-key", pat) }},
		{"basic-pat-username", func(r *http.Request) { r.SetBasicAuth(pat, "") }},
		{"basic-apikey-password", func(r *http.Request) { r.SetBasicAuth("key", apiKey) }},
		{"bearer-pat", func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+pat) }},
		{"x-portico-key", func(r *http.Request) { r.Header.Set("X-Portico-Key", apiKey) }},
		{"basic-app-password", func(r *http.Request) { r.SetBasicAuth(f.ownerUser, appPassword) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds", tc.set), opds.NavigationType)
		})
	}

	// A key without the read scope is refused with 403.
	if w := opdsReq(f.s, http.MethodGet, "/opds", func(r *http.Request) {
		r.Header.Set("X-Portico-Key", playbackOnlyKey)
	}); w.Code != http.StatusForbidden {
		t.Fatalf("playback-only key = %d, want 403", w.Code)
	}

	// Enabling two-step sign-in blocks Basic password auth on OPDS while PAT and App Password still work.
	var twoStep TwoFactorSetup
	if w := call(t, f.s, http.MethodPost, "/v1/me/two-factor", f.ownerToken, TwoFactorEnrol{CurrentPassword: testPassword}, &twoStep); w.Code != http.StatusOK {
		t.Fatalf("enrol 2fa = %d: %s", w.Code, w.Body.String())
	}
	secret, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(twoStep.Secret)
	if err != nil {
		t.Fatal(err)
	}
	code := auth.TOTPCode(secret, auth.TOTPStep(f.clock.Now()))
	if w := call(t, f.s, http.MethodPost, "/v1/me/two-factor/confirm", f.ownerToken, TwoFactorVerify{Code: code}, nil); w.Code != http.StatusOK {
		t.Fatalf("confirm 2fa = %d: %s", w.Code, w.Body.String())
	}
	if w := opdsReq(f.s, http.MethodGet, "/opds", func(r *http.Request) {
		r.SetBasicAuth(f.ownerUser, testPassword)
	}); w.Code != http.StatusForbidden {
		t.Fatalf("Basic password with 2FA enabled = %d, want 403", w.Code)
	}
	parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds", func(r *http.Request) {
		r.SetBasicAuth("api-key", pat)
	}), opds.NavigationType)
	parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds", func(r *http.Request) {
		r.SetBasicAuth(f.ownerUser, appPassword)
	}), opds.NavigationType)
}

func TestOPDSFeedsCoversAndDownloads(t *testing.T) {
	t.Parallel()
	f := newOPDSFixture(t)
	authHeader := func(r *http.Request) { r.SetBasicAuth(f.ownerUser, testPassword) }

	// 1. Root navigation feed lists Recently Added and only Books & Comics libraries (never Movies).
	root := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds", authHeader), opds.NavigationType)
	searchLink := findLink(root.Links, opds.RelSearch)
	if searchLink == nil || searchLink.Href != "/opds/opensearch.xml" || searchLink.Type != opds.OpenSearchType {
		t.Fatalf("root missing opensearch link: %+v", root.Links)
	}
	var titles []string
	for _, e := range root.Entries {
		titles = append(titles, e.Title)
	}
	joined := strings.Join(titles, "|")
	for _, want := range []string{"Recently Added", "Books", "Comics", "Private Archive"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("root missing %q in entries: %v", want, titles)
		}
	}
	if strings.Contains(joined, "Movies") {
		t.Fatalf("root leaked non-reading Movies library: %v", titles)
	}
	if w := opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.moviesLib.PublicID, authHeader); w.Code != http.StatusNotFound {
		t.Fatalf("GET movies library on OPDS = %d, want 404", w.Code)
	}

	// 2. OpenSearch description points to /opds/search?q={searchTerms}.
	osw := opdsReq(f.s, http.MethodGet, "/opds/opensearch.xml", authHeader)
	if osw.Code != http.StatusOK || !strings.HasPrefix(osw.Header().Get("Content-Type"), opds.OpenSearchType) {
		t.Fatalf("opensearch = %d ct=%q", osw.Code, osw.Header().Get("Content-Type"))
	}
	var osDesc parsedOpenSearch
	if err := xml.Unmarshal(osw.Body.Bytes(), &osDesc); err != nil {
		t.Fatalf("opensearch XML invalid: %v", err)
	}
	if len(osDesc.URLs) != 1 || osDesc.URLs[0].Template != "/opds/search?q={searchTerms}" {
		t.Fatalf("opensearch URLs = %+v", osDesc.URLs)
	}

	// 3. Books library acquisition feed includes metadata, facets, cover links and acquisition links.
	libFeed := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.booksLib.PublicID, authHeader), opds.AcquisitionType)
	var hasAuthorsFacet, hasSeriesFacet bool
	for _, l := range libFeed.Links {
		if l.Rel == opds.RelFacet && l.Title == "By Author" && l.FacetGroup == "Browse" {
			hasAuthorsFacet = true
		}
		if l.Rel == opds.RelFacet && l.Title == "By Series" && l.FacetGroup == "Browse" {
			hasSeriesFacet = true
		}
	}
	if !hasAuthorsFacet || !hasSeriesFacet {
		t.Fatalf("library feed missing facets: %+v", libFeed.Links)
	}
	var dune *parsedEntry
	for i := range libFeed.Entries {
		if libFeed.Entries[i].Title == "Dune & Arrakis <1>" {
			dune = &libFeed.Entries[i]
			break
		}
	}
	if dune == nil {
		t.Fatalf("Dune entry missing from library feed: %+v", libFeed.Entries)
	}
	if dune.Language != "en" || dune.Issued != "1965-08-01" || dune.Summary != "Desert planet <sandworms> & spice." {
		t.Fatalf("Dune metadata mismatch: %+v", dune)
	}
	if len(dune.Authors) != 1 || dune.Authors[0].Name != f.authorName {
		t.Fatalf("Dune authors = %+v, want %q", dune.Authors, f.authorName)
	}
	imgLink := findLink(dune.Links, opds.RelImage)
	thumbLink := findLink(dune.Links, opds.RelThumbnail)
	if imgLink == nil || thumbLink == nil {
		t.Fatalf("Dune missing cover links: %+v", dune.Links)
	}
	var acqLinks []parsedOPDSLink
	for _, l := range dune.Links {
		if l.Rel == opds.RelAcquisition {
			acqLinks = append(acqLinks, l)
		}
	}
	if len(acqLinks) != 2 || acqLinks[0].Type != "application/epub+zip" || acqLinks[0].Length != int64(len(f.epubBytes)) ||
		acqLinks[1].Type != "application/pdf" || acqLinks[1].Length != int64(len(f.pdfBytes)) {
		t.Fatalf("Dune acquisition links = %+v", acqLinks)
	}

	// 4. Pagination with rel="next" and rel="previous".
	p1 := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.booksLib.PublicID+"?limit=2", authHeader), opds.AcquisitionType)
	if len(p1.Entries) != 2 || findLink(p1.Links, opds.RelPrevious) != nil {
		t.Fatalf("page 1 invalid: entries=%d links=%+v", len(p1.Entries), p1.Links)
	}
	next1 := findLink(p1.Links, opds.RelNext)
	if next1 == nil {
		t.Fatalf("page 1 missing rel=next: %+v", p1.Links)
	}
	p2 := parseFeed(t, opdsReq(f.s, http.MethodGet, next1.Href, authHeader), opds.AcquisitionType)
	if len(p2.Entries) != 2 || findLink(p2.Links, opds.RelPrevious) == nil || findLink(p2.Links, opds.RelNext) == nil {
		t.Fatalf("page 2 invalid: entries=%d links=%+v", len(p2.Entries), p2.Links)
	}
	p3 := parseFeed(t, opdsReq(f.s, http.MethodGet, findLink(p2.Links, opds.RelNext).Href, authHeader), opds.AcquisitionType)
	if len(p3.Entries) != 1 || findLink(p3.Links, opds.RelPrevious) == nil || findLink(p3.Links, opds.RelNext) != nil {
		t.Fatalf("page 3 invalid: entries=%d links=%+v", len(p3.Entries), p3.Links)
	}

	// 5. Authors facet navigation and author books feed.
	authors := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.booksLib.PublicID+"/authors", authHeader), opds.NavigationType)
	var authorHref string
	for _, e := range authors.Entries {
		if e.Title == f.authorName {
			if l := findLink(e.Links, opds.RelSubsection); l != nil {
				authorHref = l.Href
			}
		}
	}
	if authorHref == "" {
		t.Fatalf("author %q missing from authors facet: %+v", f.authorName, authors.Entries)
	}
	authorBooks := parseFeed(t, opdsReq(f.s, http.MethodGet, authorHref, authHeader), opds.AcquisitionType)
	if len(authorBooks.Entries) != 2 {
		t.Fatalf("author books count = %d, want 2: %+v", len(authorBooks.Entries), authorBooks.Entries)
	}

	// 6. Comics series facet navigation and volume-ordered issues feed.
	seriesList := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.comicsLib.PublicID+"/series", authHeader), opds.NavigationType)
	if len(seriesList.Entries) != 1 || seriesList.Entries[0].Title != "Saga" {
		t.Fatalf("comics series facet = %+v", seriesList.Entries)
	}
	seriesBooks := parseFeed(t, opdsReq(f.s, http.MethodGet, findLink(seriesList.Entries[0].Links, opds.RelSubsection).Href, authHeader), opds.AcquisitionType)
	if len(seriesBooks.Entries) != 2 || seriesBooks.Entries[0].Title != "Saga #1" || seriesBooks.Entries[1].Title != "Saga #2" {
		t.Fatalf("series issues order = %+v", seriesBooks.Entries)
	}

	// 7. Recently Added and Search feeds.
	recent := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/recent", authHeader), opds.AcquisitionType)
	if len(recent.Entries) < 7 {
		t.Fatalf("recent entries = %d, want >= 7", len(recent.Entries))
	}
	searchFeed := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/search?q="+url.QueryEscape("Dune"), authHeader), opds.AcquisitionType)
	if len(searchFeed.Entries) != 1 || searchFeed.Entries[0].Title != "Dune & Arrakis <1>" {
		t.Fatalf("search for Dune = %+v", searchFeed.Entries)
	}

	// 8. Cover serving (full and thumbnail) with ETag + 304 Not Modified.
	cov := opdsReq(f.s, http.MethodGet, imgLink.Href, authHeader)
	if cov.Code != http.StatusOK || !strings.HasPrefix(cov.Header().Get("Content-Type"), "image/") || cov.Body.Len() == 0 {
		t.Fatalf("cover = %d ct=%q len=%d", cov.Code, cov.Header().Get("Content-Type"), cov.Body.Len())
	}
	etag := cov.Header().Get("ETag")
	if etag == "" {
		t.Fatal("cover missing ETag")
	}
	if notMod := opdsReq(f.s, http.MethodGet, imgLink.Href, func(r *http.Request) {
		authHeader(r)
		r.Header.Set("If-None-Match", etag)
	}); notMod.Code != http.StatusNotModified {
		t.Fatalf("cover If-None-Match = %d, want 304", notMod.Code)
	}
	thumb := opdsReq(f.s, http.MethodGet, thumbLink.Href, authHeader)
	if thumb.Code != http.StatusOK || !strings.HasPrefix(thumb.Header().Get("Content-Type"), "image/") {
		t.Fatalf("thumbnail = %d ct=%q", thumb.Code, thumb.Header().Get("Content-Type"))
	}

	// 9. File downloads: EPUB (default), PDF (explicit version), CBZ, ETag 304, and Range 206.
	dlEPUB := opdsReq(f.s, http.MethodGet, acqLinks[0].Href, authHeader)
	if dlEPUB.Code != http.StatusOK || dlEPUB.Header().Get("Content-Type") != "application/epub+zip" ||
		!strings.Contains(dlEPUB.Header().Get("Content-Disposition"), "Dune.epub") ||
		!bytes.Equal(dlEPUB.Body.Bytes(), f.epubBytes) {
		t.Fatalf("EPUB download mismatch: code=%d ct=%q cd=%q len=%d want=%d",
			dlEPUB.Code, dlEPUB.Header().Get("Content-Type"), dlEPUB.Header().Get("Content-Disposition"), dlEPUB.Body.Len(), len(f.epubBytes))
	}
	dlETag := dlEPUB.Header().Get("ETag")
	if dlETag == "" {
		t.Fatal("download missing ETag")
	}
	if notMod := opdsReq(f.s, http.MethodGet, acqLinks[0].Href, func(r *http.Request) {
		authHeader(r)
		r.Header.Set("If-None-Match", dlETag)
	}); notMod.Code != http.StatusNotModified {
		t.Fatalf("download If-None-Match = %d, want 304", notMod.Code)
	}
	ranged := opdsReq(f.s, http.MethodGet, acqLinks[0].Href, func(r *http.Request) {
		authHeader(r)
		r.Header.Set("Range", "bytes=0-15")
	})
	if ranged.Code != http.StatusPartialContent || !bytes.Equal(ranged.Body.Bytes(), f.epubBytes[:16]) ||
		!strings.HasPrefix(ranged.Header().Get("Content-Range"), "bytes 0-15/") {
		t.Fatalf("Range download = %d cr=%q len=%d", ranged.Code, ranged.Header().Get("Content-Range"), ranged.Body.Len())
	}

	dlPDF := opdsReq(f.s, http.MethodGet, acqLinks[1].Href, authHeader)
	if dlPDF.Code != http.StatusOK || dlPDF.Header().Get("Content-Type") != "application/pdf" || !bytes.Equal(dlPDF.Body.Bytes(), f.pdfBytes) {
		t.Fatalf("PDF download = %d ct=%q len=%d", dlPDF.Code, dlPDF.Header().Get("Content-Type"), dlPDF.Body.Len())
	}

	dlCBZ := opdsReq(f.s, http.MethodGet, "/opds/items/"+f.cbzIssueID+"/download", authHeader)
	if dlCBZ.Code != http.StatusOK || dlCBZ.Header().Get("Content-Type") != "application/vnd.comicbook+zip" || !bytes.Equal(dlCBZ.Body.Bytes(), f.cbzBytes) {
		t.Fatalf("CBZ download = %d ct=%q len=%d", dlCBZ.Code, dlCBZ.Header().Get("Content-Type"), dlCBZ.Body.Len())
	}
}

func TestOPDSPermissionIsolation(t *testing.T) {
	t.Parallel()
	f := newOPDSFixture(t)
	ctx := context.Background()

	// Find the "spoilers" label tag ID so the child profile can block it.
	var tags Page[Tag]
	if w := call(t, f.s, http.MethodGet, "/v1/tags?kind=label", f.ownerToken, nil, &tags); w.Code != http.StatusOK || len(tags.Items) == 0 {
		t.Fatalf("list label tags = %d items=%+v", w.Code, tags.Items)
	}
	blockedLabelID := tags.Items[0].ID

	// Create a restricted child profile: only Books library (not Private Archive or Comics),
	// max rating age 13 (hides Adult Novel), and blocked label "spoilers" (hides Blocked Tale).
	var child Profile
	if w := call(t, f.s, http.MethodPost, "/v1/profiles", f.ownerToken, ProfileCreate{Name: "Kid"}, &child); w.Code != http.StatusOK {
		t.Fatalf("create child profile = %d: %s", w.Code, w.Body.String())
	}
	edit := map[string]any{
		"maxRatingAge":   13,
		"allowUnrated":   false,
		"allLibraries":   false,
		"libraries":      []string{f.booksLib.PublicID},
		"blockedLabels":  []string{blockedLabelID},
		"allowDownloads": true,
	}
	if w := call(t, f.s, http.MethodPut, "/v1/profiles/"+child.ID+"/restrictions", f.ownerToken, edit, nil); w.Code != http.StatusOK {
		t.Fatalf("set child restrictions = %d: %s", w.Code, w.Body.String())
	}

	// Create a profile-scoped personal access token bound to the child profile, and also select
	// the child profile on a Bearer session to verify both auth paths enforce identical isolation.
	r := newRequest(http.MethodPost, "/v1/me/tokens", f.ownerToken, KeyCreate{
		Name:      "KidKobo",
		Scopes:    []string{"read"},
		ProfileID: child.ID,
	})
	r.Header.Set("Idempotency-Key", db.NewID("idem"))
	w := serve(f.s, r)
	if w.Code != http.StatusOK {
		t.Fatalf("create child token = %d: %s", w.Code, w.Body.String())
	}
	var kidKey KeyCreated
	jsonInto(w, &kidKey)

	var childSess Session
	if w := call(t, f.s, http.MethodPost, "/v1/profiles/"+child.ID+"/select", signIn(t, f.s, 1).Session.AccessToken, ProfileSelect{}, &childSess); w.Code != http.StatusOK {
		t.Fatalf("select child profile = %d: %s", w.Code, w.Body.String())
	}

	checkChild := func(t *testing.T, authFn func(*http.Request)) {
		t.Helper()
		// Root only lists Books, never Private Archive or Comics.
		root := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds", authFn), opds.NavigationType)
		for _, e := range root.Entries {
			if e.Title == "Private Archive" || e.Title == "Comics" {
				t.Fatalf("restricted profile saw forbidden library %q in root", e.Title)
			}
		}

		// Direct access to restricted library returns 404.
		if w := opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.restrictedLib.PublicID, authFn); w.Code != http.StatusNotFound {
			t.Fatalf("restricted library = %d, want 404", w.Code)
		}

		// Books library hides Adult Novel (age rating) and Blocked Tale (blocked label).
		booksFeed := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.booksLib.PublicID, authFn), opds.AcquisitionType)
		for _, e := range booksFeed.Entries {
			if e.Title == "Adult Novel" || e.Title == "Blocked Tale" || e.Title == "Secret Folio" {
				t.Fatalf("restricted profile saw hidden book %q in library feed", e.Title)
			}
		}
		if len(booksFeed.Entries) != 3 {
			t.Fatalf("child books count = %d, want 3 (Dune, Amber Chronicles, Zephyr)", len(booksFeed.Entries))
		}

		// Authors facet hides authors whose only titles are restricted.
		authorsFeed := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.booksLib.PublicID+"/authors", authFn), opds.NavigationType)
		for _, e := range authorsFeed.Entries {
			if e.Title == "Mature Writer" {
				t.Fatalf("restricted profile saw author %q of hidden adult book", e.Title)
			}
		}

		// Recent and Search never leak restricted library, age-restricted, or label-blocked titles.
		recent := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/recent", authFn), opds.AcquisitionType)
		for _, e := range recent.Entries {
			if e.Title == "Adult Novel" || e.Title == "Blocked Tale" || e.Title == "Secret Folio" || strings.HasPrefix(e.Title, "Saga") {
				t.Fatalf("restricted profile saw hidden book %q in recent feed", e.Title)
			}
		}
		for _, q := range []string{"Secret", "Adult", "Blocked"} {
			sr := parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/search?q="+q, authFn), opds.AcquisitionType)
			if len(sr.Entries) != 0 {
				t.Fatalf("search(%q) leaked %d hidden entries to restricted profile", q, len(sr.Entries))
			}
		}

		// Covers and downloads of hidden items return 404.
		for _, hiddenID := range []string{f.secretBookID, f.adultBookID, f.blockedBookID, f.cbzIssueID} {
			if w := opdsReq(f.s, http.MethodGet, "/opds/items/"+hiddenID+"/cover", authFn); w.Code != http.StatusNotFound {
				t.Fatalf("cover for hidden %s = %d, want 404", hiddenID, w.Code)
			}
			if w := opdsReq(f.s, http.MethodGet, "/opds/items/"+hiddenID+"/download", authFn); w.Code != http.StatusNotFound {
				t.Fatalf("download for hidden %s = %d, want 404", hiddenID, w.Code)
			}
		}

		// Permitted book cover and download still succeed.
		if w := opdsReq(f.s, http.MethodGet, "/opds/items/"+f.epubBookID+"/cover", authFn); w.Code != http.StatusOK {
			t.Fatalf("permitted cover = %d, want 200", w.Code)
		}
		if w := opdsReq(f.s, http.MethodGet, "/opds/items/"+f.epubBookID+"/download", authFn); w.Code != http.StatusOK {
			t.Fatalf("permitted download = %d, want 200", w.Code)
		}
	}

	t.Run("profile-scoped-pat", func(t *testing.T) {
		checkChild(t, func(r *http.Request) { r.SetBasicAuth("api-key", kidKey.Secret) })
	})
	t.Run("bearer-child-profile", func(t *testing.T) {
		checkChild(t, func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+childSess.AccessToken) })
	})

	// Turning off allowDownloads on the child profile refuses /download with 403 while browsing stays allowed.
	if w := call(t, f.s, http.MethodPut, "/v1/profiles/"+child.ID+"/restrictions", f.ownerToken,
		map[string]any{"allowDownloads": false}, nil); w.Code != http.StatusOK {
		t.Fatalf("disable child downloads = %d: %s", w.Code, w.Body.String())
	}
	_ = ctx
	kidAuth := func(r *http.Request) { r.SetBasicAuth("api-key", kidKey.Secret) }
	parseFeed(t, opdsReq(f.s, http.MethodGet, "/opds/libraries/"+f.booksLib.PublicID, kidAuth), opds.AcquisitionType)
	if w := opdsReq(f.s, http.MethodGet, "/opds/items/"+f.epubBookID+"/download", kidAuth); w.Code != http.StatusForbidden {
		t.Fatalf("download with allowDownloads=false = %d, want 403", w.Code)
	}
}
