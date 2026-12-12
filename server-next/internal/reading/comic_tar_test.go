package reading

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

type tarItem struct {
	name     string
	typeflag byte
	linkname string
	body     []byte
}

func makeTar(t *testing.T, items []tarItem) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, it := range items {
		tf := it.typeflag
		if tf == 0 {
			tf = tar.TypeReg
		}
		hdr := &tar.Header{
			Name:     it.name,
			Mode:     0o644,
			Size:     int64(len(it.body)),
			Typeflag: tf,
			Linkname: it.linkname,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if len(it.body) > 0 {
			if _, err := tw.Write(it.body); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func testPNG(t *testing.T, w, h int, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestCBTTarComicParsingAndComicInfo(t *testing.T) {
	p1 := testPNG(t, 100, 120, color.RGBA{R: 220, G: 30, B: 30, A: 255})
	p2 := testPNG(t, 100, 120, color.RGBA{R: 30, G: 220, B: 30, A: 255})
	p10 := testPNG(t, 100, 120, color.RGBA{R: 30, G: 30, B: 220, A: 255})
	infoXML := []byte(`<ComicInfo><Title>Tar Issue</Title><Series>Tar Saga</Series><Number>3</Number><Manga>YesAndRightToLeft</Manga></ComicInfo>`)

	raw := makeTar(t, []tarItem{
		{name: "./page10.png", body: p10},
		{name: "./page2.png", body: p2},
		{name: "./page1.png", body: p1},
		{name: "./ComicInfo.xml", body: infoXML},
		{name: ".DS_Store", body: []byte("ignore")},
	})

	a, err := openTarArchive(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("openTarArchive: %v", err)
	}
	defer a.close()

	c, err := readComic(a)
	if err != nil {
		t.Fatalf("readComic: %v", err)
	}
	if c.direction != "rtl" {
		t.Fatalf("direction = %q, want rtl", c.direction)
	}
	wantPages := []string{"page1.png", "page2.png", "page10.png"}
	if len(c.pages) != len(wantPages) {
		t.Fatalf("pages = %v, want %v", c.pages, wantPages)
	}
	for i, want := range wantPages {
		if c.pages[i] != want {
			t.Fatalf("page[%d] = %q, want %q", i, c.pages[i], want)
		}
	}

	gotInfo, gotCover, err := Comic(context.Background(), bytes.NewReader(raw), int64(len(raw)), FormatCBT, 1<<20)
	if err != nil {
		t.Fatalf("Comic(): %v", err)
	}
	if !bytes.Equal(gotInfo, infoXML) {
		t.Fatalf("ComicInfo mismatch: %q", gotInfo)
	}
	if !bytes.Equal(gotCover, p1) {
		t.Fatalf("cover mismatch: got %d bytes, want %d", len(gotCover), len(p1))
	}
}

func TestCBTRejectsPathTraversalSymlinksAndTooManyEntries(t *testing.T) {
	p1 := testPNG(t, 20, 20, color.RGBA{R: 10, G: 20, B: 30, A: 255})

	// Tar containing only traversal, absolute path, symlink, and hardlink must fail.
	badOnly := makeTar(t, []tarItem{
		{name: "../escape.png", body: p1},
		{name: "/etc/passwd.png", body: p1},
		{name: `sub\bad.png`, body: p1},
		{name: "link.png", typeflag: tar.TypeSymlink, linkname: "/etc/passwd"},
		{name: "hard.png", typeflag: tar.TypeLink, linkname: "other.png"},
	})
	if a, err := openTarArchive(bytes.NewReader(badOnly), int64(len(badOnly))); err == nil {
		t.Fatalf("expected error for archive with only unsafe/non-regular entries, got %v", a.names)
	}

	// Mixed tar keeps only safe regular entries.
	mixed := makeTar(t, []tarItem{
		{name: "../escape.png", body: p1},
		{name: "symlink.png", typeflag: tar.TypeSymlink, linkname: "/etc/hosts"},
		{name: "safe/001.png", body: p1},
	})
	a, err := openTarArchive(bytes.NewReader(mixed), int64(len(mixed)))
	if err != nil {
		t.Fatalf("openTarArchive mixed: %v", err)
	}
	if len(a.names) != 1 || a.names[0] != "safe/001.png" {
		t.Fatalf("mixed names = %v, want [safe/001.png]", a.names)
	}

	// Archive with > maxEntries headers is rejected.
	var many bytes.Buffer
	tw := tar.NewWriter(&many)
	for i := range maxEntries + 1 {
		if err := tw.WriteHeader(&tar.Header{Name: fmt.Sprintf("f%05d.png", i), Mode: 0o644, Size: 0, Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
	}
	tw.Close()
	if _, err := openTarArchive(bytes.NewReader(many.Bytes()), int64(many.Len())); err == nil {
		t.Fatal("expected error for tar exceeding maxEntries")
	}
}

func TestCBTServeResizeAndOfflineCBZCopy(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	d, err := db.Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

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
	profiles, _ := d.Profiles(ctx, session.UserID)
	session, _ = d.SelectProfile(ctx, db.ProfileSelection{UserID: session.UserID, SessionID: session.ID, ProfileID: profiles[0].ID, Now: now})
	v := db.Viewer{UserID: session.UserID, ProfileID: profiles[0].ID}

	libDir := filepath.Join(dir, "comics")
	if err := os.MkdirAll(libDir, 0o755); err != nil {
		t.Fatal(err)
	}
	p1 := testPNG(t, 120, 80, color.RGBA{R: 200, G: 100, B: 50, A: 255})
	cbtRaw := makeTar(t, []tarItem{
		{name: "001.png", body: p1},
		{name: "ComicInfo.xml", body: []byte(`<ComicInfo><Title>Issue 1</Title></ComicInfo>`)},
	})
	cbtPath := filepath.Join(libDir, "issue1.cbt")
	if err := os.WriteFile(cbtPath, cbtRaw, 0o644); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(cbtPath)
	lib, err := d.CreateLibrary(ctx, "Comics", db.LibraryComics, "en", []string{libDir})
	if err != nil {
		t.Fatal(err)
	}
	ref := db.FileRef{Name: "issue1.cbt"}
	if _, err := d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1,
		Dirs:  []db.ImportDir{{}},
		Files: []db.ImportFile{{FileRef: ref, Role: db.FileMedia, Size: info.Size(), ModifiedNS: info.ModTime().UnixNano()}},
		Items: []db.ImportItem{{
			Kind: db.KindComic, Title: "Issue 1",
			Keys:     []db.ItemKey{db.FileKey(lib.Paths[0].ID, "issue1.cbt", 0)},
			Versions: []db.ImportVersion{{Name: "cbt", Parts: []db.ImportPart{{File: ref}}}},
		}},
	}); err != nil {
		t.Fatal(err)
	}
	page, _ := d.Items(ctx, v, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindComic}, Limit: 1})
	book, err := d.Book(ctx, v, page.Items[0].PublicID)
	if err != nil {
		t.Fatal(err)
	}

	svc := New(d, "test-cbt-key", func() time.Time { return now }, nil)
	svc.Copies = filepath.Join(dir, "copies")
	opened := svc.Open(ctx, Reader{SessionID: session.ID, Stamp: session.Stamp, Viewer: v}, book, book.Versions[0])
	if opened.Problem != nil || len(opened.Pages) != 1 || opened.Pages[0] != "001.png" {
		t.Fatalf("Open cbt: problem=%v pages=%v", opened.Problem, opened.Pages)
	}

	// Serve resized page ?w=60.
	token := opened.MediaURL[len("/v1/media/"):]
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, opened.MediaURL+"/pages/0?w=60", nil)
	svc.ServeMedia(w, r, token, "pages/0")
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("ServeMedia cbt resized: code=%d ct=%q body=%s", w.Code, w.Header().Get("Content-Type"), w.Body.String())
	}
	decoded, _, err := image.Decode(bytes.NewReader(w.Body.Bytes()))
	if err != nil || decoded.Bounds().Dx() != 60 || decoded.Bounds().Dy() != 40 {
		t.Fatalf("resized image err=%v bounds=%v", err, decoded)
	}

	// Offline download converts CBT -> CBZ.
	cp, ok, err := svc.DownloadCopy(ctx, book.Versions[0])
	if err != nil || !ok || cp.Container != FormatCBZ {
		t.Fatalf("DownloadCopy cbt = %+v, %v, %v", cp, ok, err)
	}
	zr, err := zip.OpenReader(cp.Path)
	if err != nil {
		t.Fatalf("open generated cbz: %v", err)
	}
	defer zr.Close()
	if len(zr.File) != 2 {
		t.Fatalf("cbz entries = %d, want 2 (001.png + ComicInfo.xml)", len(zr.File))
	}
}
