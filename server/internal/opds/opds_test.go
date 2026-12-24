package opds

import (
	"encoding/xml"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

func TestMIMEType(t *testing.T) {
	t.Parallel()
	cases := map[string]string{
		"book.epub":             "application/epub+zip",
		"BOOK.EPUB":             "application/epub+zip",
		"manual.pdf":            "application/pdf",
		"issue.cbz":             "application/vnd.comicbook+zip",
		"issue.cbr":             "application/vnd.comicbook-rar",
		"issue.cb7":             "application/x-7z-compressed",
		"issue.cbt":             "application/vnd.comicbook+tar",
		"novel.mobi":            "application/x-mobipocket-ebook",
		"novel.azw3":            "application/vnd.amazon.ebook",
		"story.fb2":             "application/x-fictionbook+xml",
		"unknown.txt":           "application/octet-stream",
		"/books/nested/one.cbz": "application/vnd.comicbook+zip",
	}
	for file, want := range cases {
		if got := MIMEType(file); got != want {
			t.Errorf("MIMEType(%q) = %q, want %q", file, got, want)
		}
	}
}

func TestVersionSelection(t *testing.T) {
	t.Parallel()
	versions := []db.OPDSVersion{
		{PublicID: "v_img", Name: db.ImageVersion, FileID: 1, FileName: "page1.png", Size: 100},
		{PublicID: "v_pdf", FileID: 2, FileName: "book.pdf", Size: 200},
		{PublicID: "v_epub", FileID: 3, FileName: "book.epub", Size: 150},
	}
	ordered := OrderDownloadVersions(versions)
	if len(ordered) != 2 {
		t.Fatalf("OrderDownloadVersions returned %d versions, want 2", len(ordered))
	}
	if ordered[0].PublicID != "v_epub" || ordered[1].PublicID != "v_pdf" {
		t.Fatalf("OrderDownloadVersions order = %+v, want epub then pdf", ordered)
	}

	bookVersions := []db.BookVersion{
		{PublicID: "v_img", Name: db.ImageVersion, FileID: 1, FileName: "page1.png"},
		{PublicID: "v_pdf", FileID: 2, FileName: "book.pdf"},
		{PublicID: "v_epub", FileID: 3, FileName: "book.epub"},
	}
	if chosen, ok := ChooseBookVersion(bookVersions, ""); !ok || chosen.PublicID != "v_epub" {
		t.Fatalf("ChooseBookVersion default = (%+v, %v), want v_epub", chosen, ok)
	}
	if chosen, ok := ChooseBookVersion(bookVersions, "v_pdf"); !ok || chosen.PublicID != "v_pdf" {
		t.Fatalf("ChooseBookVersion explicit = (%+v, %v), want v_pdf", chosen, ok)
	}
	if _, ok := ChooseBookVersion(bookVersions, "v_img"); ok {
		t.Fatal("ChooseBookVersion accepted folder-of-images version")
	}
	if _, ok := ChooseBookVersion(bookVersions, "missing"); ok {
		t.Fatal("ChooseBookVersion accepted unknown version")
	}
}

func TestFeedXMLMarshalAndEscaping(t *testing.T) {
	t.Parallel()
	feed := Feed{
		Xmlns:     AtomNS,
		XmlnsDC:   DCNS,
		XmlnsOPDS: OPDSNS,
		ID:        "urn:portico:opds:srv_1:library:lib_1",
		Title:     `Books & Comics <Special> "Edition"`,
		Updated:   "2026-01-02T03:04:05Z",
		Author:    &Author{Name: "Portico"},
		Links: []Link{
			{Rel: RelSelf, Href: "/opds/libraries/lib_1", Type: AcquisitionType},
			{Rel: RelFacet, Href: "/opds/libraries/lib_1/authors", Title: "By Author", Type: NavigationType, FacetGroup: "Browse", ActiveFacet: true},
		},
		Entries: []Entry{{
			Title:    `Tom & Jerry <Vol. 1> "Deluxe"`,
			ID:       "urn:portico:opds:srv_1:item:itm_1",
			Updated:  "2026-01-02T03:04:05Z",
			Authors:  []Author{{Name: `O'Reilly & <Friends>`}},
			Language: "en",
			Issued:   "2024-05-01",
			Summary:  &Text{Type: "text", Body: "A <great> story & more."},
			Links: []Link{
				{Rel: RelImage, Href: "/opds/items/itm_1/cover", Type: "image/jpeg"},
				{Rel: RelAcquisition, Href: "/opds/items/itm_1/download", Type: "application/epub+zip", Length: 4096},
			},
		}},
	}
	raw, err := MarshalXML(feed)
	if err != nil {
		t.Fatalf("MarshalXML: %v", err)
	}
	text := string(raw)
	if !strings.HasPrefix(text, xml.Header) {
		t.Fatalf("missing XML header: %q", text[:40])
	}
	if !strings.Contains(text, "<dc:language>en</dc:language>") || !strings.Contains(text, "<dc:issued>2024-05-01</dc:issued>") {
		t.Fatalf("missing Dublin Core elements in XML:\n%s", text)
	}
	if !strings.Contains(text, `opds:facetGroup="Browse"`) {
		t.Fatalf("missing opds:facetGroup in XML:\n%s", text)
	}

	// Verify strict namespace-aware XML decoding round-trips escaped strings cleanly.
	var decoded struct {
		XMLName xml.Name `xml:"http://www.w3.org/2005/Atom feed"`
		ID      string   `xml:"http://www.w3.org/2005/Atom id"`
		Title   string   `xml:"http://www.w3.org/2005/Atom title"`
		Entries []struct {
			Title    string `xml:"http://www.w3.org/2005/Atom title"`
			Language string `xml:"http://purl.org/dc/terms/ language"`
			Issued   string `xml:"http://purl.org/dc/terms/ issued"`
			Summary  string `xml:"http://www.w3.org/2005/Atom summary"`
			Authors  []struct {
				Name string `xml:"http://www.w3.org/2005/Atom name"`
			} `xml:"http://www.w3.org/2005/Atom author"`
			Links []struct {
				Rel    string `xml:"rel,attr"`
				Href   string `xml:"href,attr"`
				Type   string `xml:"type,attr"`
				Length int64  `xml:"length,attr"`
			} `xml:"http://www.w3.org/2005/Atom link"`
		} `xml:"http://www.w3.org/2005/Atom entry"`
	}
	if err := xml.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("xml.Unmarshal failed: %v\n%s", err, text)
	}
	if decoded.Title != feed.Title {
		t.Errorf("decoded feed title = %q, want %q", decoded.Title, feed.Title)
	}
	if len(decoded.Entries) != 1 {
		t.Fatalf("decoded %d entries, want 1", len(decoded.Entries))
	}
	got := decoded.Entries[0]
	if got.Title != feed.Entries[0].Title || got.Language != "en" || got.Issued != "2024-05-01" || got.Summary != "A <great> story & more." {
		t.Errorf("decoded entry mismatch: %+v", got)
	}
	if len(got.Authors) != 1 || got.Authors[0].Name != `O'Reilly & <Friends>` {
		t.Errorf("decoded authors = %+v", got.Authors)
	}
	if len(got.Links) != 2 || got.Links[1].Length != 4096 || got.Links[1].Type != "application/epub+zip" {
		t.Errorf("decoded links = %+v", got.Links)
	}
}

func TestMethodAndAuthChallenge(t *testing.T) {
	t.Parallel()
	srv := &Server{
		ServerID: func() string { return "srv_test" },
		Name:     func() string { return "Home" },
		Now:      func() time.Time { return time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC) },
	}
	// Non-GET/HEAD rejected with 405 and Allow header.
	w := httptest.NewRecorder()
	srv.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/opds", nil))
	if w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("POST /opds = %d (Allow=%q), want 405", w.Code, w.Header().Get("Allow"))
	}

	// Nil Authenticate callback challenges with Basic realm.
	w = httptest.NewRecorder()
	srv.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/opds", nil))
	if w.Code != http.StatusUnauthorized || w.Header().Get("WWW-Authenticate") != BasicAuthChallenge {
		t.Fatalf("unauthenticated GET /opds = %d (WWW-Authenticate=%q)", w.Code, w.Header().Get("WWW-Authenticate"))
	}

	// Rate-limited refusal carries Retry-After.
	srv.Authenticate = func(*http.Request) (db.Viewer, error) {
		return db.Viewer{}, &HTTPError{Status: http.StatusTooManyRequests, Message: "slow down", RetryAfter: 1500 * time.Millisecond}
	}
	w = httptest.NewRecorder()
	srv.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/opds", nil))
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "2" {
		t.Fatalf("429 response = %d (Retry-After=%q), want 429 and Retry-After=2", w.Code, w.Header().Get("Retry-After"))
	}
}
