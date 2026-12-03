package reading

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image/color"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/localmetadata"
)

func sampleFB2(t *testing.T, coverBytes []byte) []byte {
	t.Helper()
	b64 := base64.StdEncoding.EncodeToString(coverBytes)
	return []byte(fmt.Sprintf(`<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <genre>sf</genre>
      <author>
        <first-name>Arkady</first-name>
        <last-name>Strugatsky</last-name>
      </author>
      <author>
        <first-name>Boris</first-name>
        <last-name>Strugatsky</last-name>
      </author>
      <book-title>Roadside Picnic</book-title>
      <annotation><p>An alien visitation leaves mysterious Zones behind.</p></annotation>
      <date value="1972-01-01">1972</date>
      <coverpage><image l:href="#cover.png"/></coverpage>
      <lang>en</lang>
      <sequence name="Zone Cycle" number="1"/>
    </title-info>
    <publish-info>
      <publisher>Macmillan</publisher>
      <year>1977</year>
      <isbn>978-0026151702</isbn>
    </publish-info>
  </description>
  <body>
    <section id="ch1">
      <title><p>Chapter One</p></title>
      <epigraph><p>You must make good out of evil.</p><text-author>Robert Penn Warren</text-author></epigraph>
      <p>Red Schuhart stepped carefully into the <emphasis>Zone</emphasis> before sunrise while carrying a bag of rusty nuts,
        a <a l:href="#note1">footnote</a>, and an <a l:href="javascript:alert(1)">unsafe</a> link across the quiet gravel road.</p>
      <script>alert("xss")</script>
      <image l:href="#cover.png"/>
      <section>
        <title><p>Part 1.1</p></title>
        <p>Nested section prose with <strong>bold</strong> text.</p>
      </section>
    </section>
    <section id="ch2">
      <title><p>Chapter Two</p></title>
      <p>The second chapter continues the story.</p>
    </section>
  </body>
  <body name="notes">
    <section id="note1">
      <title><p>Note 1</p></title>
      <p>An explanatory note.</p>
    </section>
  </body>
  <binary id="cover.png" content-type="image/png">%s</binary>
</FictionBook>`, b64))
}

func TestFB2ConversionMetadataCoverAndSanitization(t *testing.T) {
	coverPNG := testPNG(t, 40, 60, color.RGBA{R: 50, G: 120, B: 200, A: 255})
	raw := sampleFB2(t, coverPNG)
	r := bytes.NewReader(raw)
	sz := int64(len(raw))

	if !isFB2(r, sz) {
		t.Fatal("isFB2 returned false")
	}

	// OPF metadata via EPUBPackage -> localmetadata.EPUBPackage.
	pkg, err := EPUBPackage(r, sz)
	if err != nil {
		t.Fatalf("EPUBPackage: %v", err)
	}
	meta, err := localmetadata.EPUBPackage(pkg)
	if err != nil {
		t.Fatalf("localmetadata.EPUBPackage: %v", err)
	}
	if meta["album"] != "Roadside Picnic" || meta["series"] != "Zone Cycle" || meta["series_position"] != "1" {
		t.Fatalf("metadata = %+v", meta)
	}
	if !strings.Contains(meta["author"], "Arkady Strugatsky") || !strings.Contains(meta["author"], "Boris Strugatsky") {
		t.Fatalf("authors = %q", meta["author"])
	}
	if meta["publisher"] != "Macmillan" || !strings.Contains(meta["description"], "alien visitation") {
		t.Fatalf("publisher/description = %+v", meta)
	}

	// Cover extraction via reading.Cover.
	gotCover, err := Cover(r, sz, ".fb2", 1<<20)
	if err != nil || !bytes.Equal(gotCover, coverPNG) {
		t.Fatalf("Cover: err=%v len=%d want %d", err, len(gotCover), len(coverPNG))
	}

	// Word count and opening lines via EPUBText.
	words, opening, err := EPUBText(r, sz)
	if err != nil || words < 15 || !strings.Contains(opening, "Red Schuhart") {
		t.Fatalf("EPUBText: words=%d opening=%q err=%v", words, opening, err)
	}

	// Virtual EPUB structure and XHTML sanitization.
	book, err := convertFB2(r, sz)
	if err != nil {
		t.Fatalf("convertFB2: %v", err)
	}
	ep, err := readEPUB(book.archive())
	if err != nil {
		t.Fatalf("readEPUB: %v", err)
	}
	if len(ep.spine) != 3 {
		t.Fatalf("spine = %v, want 3 parts (ch1, ch2, note1)", ep.spine)
	}
	if len(ep.contents) < 3 {
		t.Fatalf("contents = %+v, want >= 3 entries", ep.contents)
	}
	ch1 := string(book.docs["part0000.xhtml"])
	if strings.Contains(ch1, "<script") || strings.Contains(ch1, "javascript:") {
		t.Fatalf("unsanitized script/javascript in chapter: %s", ch1)
	}
	if !strings.Contains(ch1, `<img src="img0000.png" alt=""/>`) {
		t.Fatalf("missing resolved inline image in chapter: %s", ch1)
	}
	if !strings.Contains(ch1, `<a href="part0002.xhtml#note1">footnote</a>`) {
		t.Fatalf("missing resolved cross-part note link: %s", ch1)
	}
}

func TestFB2RejectsXXEAndMalformedInput(t *testing.T) {
	xxe := []byte(`<?xml version="1.0"?>
<!DOCTYPE FictionBook [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
]>
<FictionBook><body><section><p>&xxe;</p></section></body></FictionBook>`)
	if _, err := convertFB2(bytes.NewReader(xxe), int64(len(xxe))); err == nil {
		t.Fatal("expected XXE / DTD ENTITY payload to be rejected")
	}

	for _, bad := range []string{
		"",
		"not xml at all",
		"<html><body><p>wrong root</p></body></html>",
		"<FictionBook><description/></FictionBook>",
		"<FictionBook><body><section><p>unclosed",
	} {
		if _, err := convertFB2(bytes.NewReader([]byte(bad)), int64(len(bad))); err == nil {
			t.Fatalf("expected error for malformed input %q", bad)
		}
	}
}

func TestFB2OpenServeAndOfflineEPUBCopy(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	d, err := db.Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	now := time.Now().UTC().Truncate(time.Second)
	session, _ := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "x", ProfileName: "Owner", Now: now,
		Session: db.NewSession{
			ID: db.NewSessionID(), RefreshHash: "r", ExpiresAt: now.Add(24 * time.Hour),
			Device: db.DeviceInfo{InstallationID: "test", Name: "Test", Platform: "web", App: "web", AppVersion: "1"},
		},
	})
	profiles, _ := d.Profiles(ctx, session.UserID)
	session, _ = d.SelectProfile(ctx, db.ProfileSelection{UserID: session.UserID, SessionID: session.ID, ProfileID: profiles[0].ID, Now: now})
	v := db.Viewer{UserID: session.UserID, ProfileID: profiles[0].ID}

	libDir := filepath.Join(dir, "books")
	os.MkdirAll(libDir, 0o755)
	coverPNG := testPNG(t, 40, 60, color.RGBA{R: 80, G: 40, B: 180, A: 255})
	fb2Path := filepath.Join(libDir, "picnic.fb2")
	os.WriteFile(fb2Path, sampleFB2(t, coverPNG), 0o644)
	info, _ := os.Stat(fb2Path)
	lib, _ := d.CreateLibrary(ctx, "Books", db.LibraryBooks, "en", []string{libDir})
	ref := db.FileRef{Name: "picnic.fb2"}
	if _, err := d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1,
		Dirs:  []db.ImportDir{{}},
		Files: []db.ImportFile{{FileRef: ref, Role: db.FileMedia, Size: info.Size(), ModifiedNS: info.ModTime().UnixNano()}},
		Items: []db.ImportItem{{
			Kind: db.KindBook, Title: "Roadside Picnic",
			Keys:     []db.ItemKey{db.FileKey(lib.Paths[0].ID, "picnic.fb2", 0)},
			Versions: []db.ImportVersion{{Name: "fb2", Parts: []db.ImportPart{{File: ref}}}},
		}},
	}); err != nil {
		t.Fatal(err)
	}
	page, _ := d.Items(ctx, v, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindBook}, Limit: 1})
	book, _ := d.Book(ctx, v, page.Items[0].PublicID)

	svc := New(d, "test-fb2-key", func() time.Time { return now }, nil)
	svc.Copies = filepath.Join(dir, "copies")
	opened := svc.Open(ctx, Reader{SessionID: session.ID, Stamp: session.Stamp, Viewer: v}, book, book.Versions[0])
	if opened.Problem != nil || opened.Format != FormatEPUB || len(opened.Spine) != 3 {
		t.Fatalf("Open fb2: problem=%v format=%q spine=%v", opened.Problem, opened.Format, opened.Spine)
	}

	token := opened.MediaURL[len("/v1/media/"):]
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, opened.MediaURL+"/parts/part0000.xhtml", nil)
	svc.ServeMedia(w, r, token, "parts/part0000.xhtml")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "Red Schuhart") {
		t.Fatalf("ServeMedia fb2 part: code=%d body=%s", w.Code, w.Body.String())
	}

	cp, ok, err := svc.DownloadCopy(ctx, book.Versions[0])
	if err != nil || !ok || cp.Container != FormatEPUB {
		t.Fatalf("DownloadCopy fb2 = %+v, %v, %v", cp, ok, err)
	}
	zr, err := zip.OpenReader(cp.Path)
	if err != nil {
		t.Fatalf("open generated epub: %v", err)
	}
	defer zr.Close()
	if len(zr.File) < 5 {
		t.Fatalf("epub entries = %d, want >= 5", len(zr.File))
	}
}
