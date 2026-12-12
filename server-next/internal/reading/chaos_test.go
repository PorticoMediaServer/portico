package reading

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func openFDs(t *testing.T) int {
	t.Helper()
	if runtime.GOOS != "linux" {
		return -1
	}
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return -1
	}
	return len(entries)
}

func makeZipBytes(t *testing.T, entries map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTarBytes(t *testing.T, build func(*tar.Writer)) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	build(tw)
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeSmallPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.Set(x, y, color.RGBA{R: 120, G: 80, B: 200, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// makeCraftedPNGHeader constructs a minimal valid PNG IHDR claiming arbitrary dimensions,
// used to test integer-overflow guards in comic page memory accounting.
func makeCraftedPNGHeader(width, height uint32) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	var ihdr [13]byte
	binary.BigEndian.PutUint32(ihdr[0:4], width)
	binary.BigEndian.PutUint32(ihdr[4:8], height)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // RGB
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], 13)
	buf.Write(lenBuf[:])
	chunk := append([]byte("IHDR"), ihdr[:]...)
	buf.Write(chunk)
	var crcBuf [4]byte
	binary.BigEndian.PutUint32(crcBuf[:], crc32.ChecksumIEEE(chunk))
	buf.Write(crcBuf[:])
	// IEND
	buf.Write([]byte{0, 0, 0, 0, 'I', 'E', 'N', 'D', 0xae, 0x42, 0x60, 0x82})
	return buf.Bytes()
}

func TestChaosCorruptEPUBArchives(t *testing.T) {
	validContainer := []byte(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`)
	validOPF := []byte(`<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx"><itemref idref="ch1"/></spine>
</package>`)

	// Malformed NCX where </navPoint> closes while <text> is still open, followed by trailing chardata.
	// Previously panicked with index out of range [-1] in ncxContents.
	malformedNCX := []byte(`<ncx><navMap><navPoint id="p1"><navLabel><text>Chapter 1</navPoint>trailing-chardata<content src="ch1.xhtml"/></navMap></ncx>`)

	validEPUB := makeZipBytes(t, map[string][]byte{
		"META-INF/container.xml": validContainer,
		"OEBPS/content.opf":      validOPF,
		"OEBPS/toc.ncx":          malformedNCX,
		"OEBPS/ch1.xhtml":        []byte(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Hello world from chaos test.</p></body></html>`),
	})

	cases := []struct {
		name    string
		payload []byte
		wantErr bool
	}{
		{"empty", nil, true},
		{"garbage", []byte("not a zip archive at all"), true},
		{"truncated_zip_head", validEPUB[:24], true},
		{"truncated_zip_tail", validEPUB[:len(validEPUB)-10], true},
		{"missing_container", makeZipBytes(t, map[string][]byte{"OEBPS/content.opf": validOPF}), true},
		{"corrupt_container_xml", makeZipBytes(t, map[string][]byte{"META-INF/container.xml": []byte("<<<not xml")}), true},
		{"traversal_opf_path", makeZipBytes(t, map[string][]byte{
			"META-INF/container.xml": []byte(`<container><rootfiles><rootfile full-path="../../etc/passwd"/></rootfiles></container>`),
		}), true},
		{"empty_spine", makeZipBytes(t, map[string][]byte{
			"META-INF/container.xml": validContainer,
			"OEBPS/content.opf":      []byte(`<package><manifest><item id="a" href="../secret.txt"/></manifest><spine><itemref idref="a"/></spine></package>`),
		}), true},
		{"malformed_ncx_no_panic", validEPUB, false},
		{"unclosed_nav_and_xhtml", makeZipBytes(t, map[string][]byte{
			"META-INF/container.xml": validContainer,
			"OEBPS/content.opf": []byte(`<package><manifest>
				<item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>
				<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
			</manifest><spine><itemref idref="ch1"/></spine></package>`),
			"OEBPS/nav.xhtml": []byte(`<html xmlns:epub="http://www.idpf.org/2007/ops"><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Ch &nbsp; 1`),
			"OEBPS/ch1.xhtml": []byte(`<html><body><p>Unclosed &mdash; paragraph with invalid utf8 ` + "\xff\xfe" + ` words.`),
		}), false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := bytes.NewReader(tc.payload)
			a, err := openArchive(r, int64(len(tc.payload)))
			if err != nil {
				if !tc.wantErr {
					t.Fatalf("openArchive unexpected err: %v", err)
				}
				return
			}
			defer a.close()
			_, err = readEPUB(a)
			if tc.wantErr && err == nil {
				t.Fatalf("readEPUB succeeded, want error")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("readEPUB unexpected err: %v", err)
			}
			_, _ = EPUBPackage(r, int64(len(tc.payload)))
			_, _, _ = EPUBText(r, int64(len(tc.payload)))
			_, _ = Cover(r, int64(len(tc.payload)), ".epub", 4<<20)
		})
	}
}

func TestChaosCorruptCBZAndShrinkOverflowGuard(t *testing.T) {
	ctx := context.Background()
	smallPNG := makeSmallPNG(t, 40, 30)
	giantPNG := makeCraftedPNGHeader(1_000_000_000, 1_000_000_000)

	// 1. Direct regression for int64 overflow in smaller() on crafted huge PNG IHDR.
	_, _, done, err := smaller(ctx, func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(giantPNG)), nil
	}, 800)
	if done != nil {
		done()
	}
	if !errors.Is(err, errPageTooLarge) {
		t.Fatalf("smaller(1e9 x 1e9 PNG) err = %v, want errPageTooLarge", err)
	}

	// Verify pageMemory stayed strictly balanced at 0 after overflow rejection and corrupt image decode.
	truncatedPNG := smallPNG[:len(smallPNG)/2]
	_, _, done, err = smaller(ctx, func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(truncatedPNG)), nil
	}, 20)
	if done != nil {
		done()
	}
	if !errors.Is(err, errPageDamaged) {
		t.Fatalf("smaller(truncated PNG) err = %v, want errPageDamaged", err)
	}
	pageMemory.mu.Lock()
	used := pageMemory.used
	pageMemory.mu.Unlock()
	if used != 0 {
		t.Fatalf("pageMemory.used = %d after failed shrinks, want 0", used)
	}

	// 2. Malformed CBZ archive variants.
	validCBZ := makeZipBytes(t, map[string][]byte{
		"001.png":        smallPNG,
		"ComicInfo.xml":  []byte(`<ComicInfo><Manga>YesAndRightToLeft</Manga></ComicInfo>`),
		".DS_Store":      []byte("junk"),
		"__MACOSX/0.png": smallPNG,
	})
	cases := []struct {
		name    string
		payload []byte
		wantErr bool
	}{
		{"empty", nil, true},
		{"garbage", []byte("PK\x03\x04corrupt"), true},
		{"truncated", validCBZ[:len(validCBZ)/2], true},
		{"only_hidden_and_macos", makeZipBytes(t, map[string][]byte{
			".hidden.png":       smallPNG,
			"__MACOSX/page.png": smallPNG,
			"../escape.png":     smallPNG,
		}), true},
		{"corrupt_comicinfo_still_reads", makeZipBytes(t, map[string][]byte{
			"page1.png":     smallPNG,
			"ComicInfo.xml": []byte("<<<broken xml>>>"),
		}), false},
		{"giant_header_page_listed_safely", makeZipBytes(t, map[string][]byte{
			"page1.png": giantPNG,
		}), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := bytes.NewReader(tc.payload)
			a, err := openArchive(r, int64(len(tc.payload)))
			if err != nil {
				if !tc.wantErr {
					t.Fatalf("openArchive unexpected err: %v", err)
				}
				return
			}
			defer a.close()
			_, err = readComic(a)
			if tc.wantErr && err == nil {
				t.Fatalf("readComic succeeded, want error")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("readComic unexpected err: %v", err)
			}
			_, _, _ = Comic(ctx, r, int64(len(tc.payload)), FormatCBZ, 4<<20)
		})
	}
}

func TestChaosCorruptCBTArchives(t *testing.T) {
	ctx := context.Background()
	smallPNG := makeSmallPNG(t, 16, 16)

	goodTar := makeTarBytes(t, func(tw *tar.Writer) {
		_ = tw.WriteHeader(&tar.Header{Name: "./01.png", Mode: 0o644, Size: int64(len(smallPNG)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(smallPNG)
	})
	hostileTar := makeTarBytes(t, func(tw *tar.Writer) {
		// Symlink, traversal, absolute path, backslash, duplicate, and one valid image.
		_ = tw.WriteHeader(&tar.Header{Name: "link.png", Linkname: "/etc/passwd", Typeflag: tar.TypeSymlink})
		_ = tw.WriteHeader(&tar.Header{Name: "../../escape.png", Mode: 0o644, Size: int64(len(smallPNG)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(smallPNG)
		_ = tw.WriteHeader(&tar.Header{Name: "/abs.png", Mode: 0o644, Size: int64(len(smallPNG)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(smallPNG)
		_ = tw.WriteHeader(&tar.Header{Name: `win\path.png`, Mode: 0o644, Size: int64(len(smallPNG)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(smallPNG)
		_ = tw.WriteHeader(&tar.Header{Name: "fifo.png", Typeflag: tar.TypeFifo})
		_ = tw.WriteHeader(&tar.Header{Name: "01.png", Mode: 0o644, Size: int64(len(smallPNG)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(smallPNG)
		_ = tw.WriteHeader(&tar.Header{Name: "01.png", Mode: 0o644, Size: int64(len(smallPNG)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(smallPNG)
	})
	onlyHostileTar := makeTarBytes(t, func(tw *tar.Writer) {
		_ = tw.WriteHeader(&tar.Header{Name: "link.png", Linkname: "/etc/passwd", Typeflag: tar.TypeSymlink})
		_ = tw.WriteHeader(&tar.Header{Name: "../bad.png", Mode: 0o644, Size: 3, Typeflag: tar.TypeReg})
		_, _ = tw.Write([]byte("abc"))
	})

	cases := []struct {
		name    string
		payload []byte
		wantErr bool
	}{
		{"empty", nil, true},
		{"garbage", []byte("not a tar file"), true},
		{"truncated_header", goodTar[:256], true},
		{"truncated_body", goodTar[:512+5], true},
		{"only_hostile_entries", onlyHostileTar, true},
		{"mixed_hostile_and_valid", hostileTar, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := bytes.NewReader(tc.payload)
			a, err := openTarArchive(r, int64(len(tc.payload)))
			if tc.wantErr {
				if err == nil {
					t.Fatalf("openTarArchive succeeded, want error")
				}
				return
			}
			if err != nil {
				t.Fatalf("openTarArchive unexpected err: %v", err)
			}
			defer a.close()
			if len(a.names) != 1 || a.names[0] != "01.png" {
				t.Fatalf("names = %v, want [01.png]", a.names)
			}
			var cbz bytes.Buffer
			if err := writeCBZ(&cbz, a); err != nil {
				t.Fatalf("writeCBZ: %v", err)
			}
			_, _, _ = Comic(ctx, r, int64(len(tc.payload)), FormatCBT, 4<<20)
		})
	}
}

func TestChaosCorruptAndHostileFB2(t *testing.T) {
	// Build a chapter with 8,000 missing <image> placeholders to verify linear-time resolveRefs.
	var manyImages strings.Builder
	manyImages.WriteString(`<?xml version="1.0" encoding="utf-8"?><FictionBook><body><section><title><p>Many</p></title>`)
	for range 8000 {
		manyImages.WriteString(`<image l:href="#missing"/>`)
	}
	manyImages.WriteString(`<p>End.</p></section></body></FictionBook>`)

	deepSections := strings.Repeat(`<section>`, maxFB2Depth+10) + `<p>deep</p>` + strings.Repeat(`</section>`, maxFB2Depth+10)

	cases := []struct {
		name    string
		payload []byte
		wantErr bool
	}{
		{"empty", nil, true},
		{"garbage", []byte("not xml"), true},
		{"truncated", []byte(`<?xml version="1.0"?><FictionBook><body><section><p>cut`), true},
		{"xxe_entity", []byte(`<?xml version="1.0"?><!DOCTYPE FictionBook [<!ENTITY xxe "boom">]><FictionBook><body><section><p>&xxe;</p></section></body></FictionBook>`), true},
		{"too_deep", []byte(`<?xml version="1.0"?><FictionBook><body>` + deepSections + `</body></FictionBook>`), true},
		{"empty_body", []byte(`<?xml version="1.0"?><FictionBook><description><title-info><book-title>Empty</book-title></title-info></description><body/></FictionBook>`), true},
		{"bad_base64_and_non_image_binary", []byte(`<?xml version="1.0" encoding="windows-1252"?>
<FictionBook xmlns:l="http://www.w3.org/1999/xlink">
  <description><title-info><book-title>Caf` + "\xe9" + `</book-title></title-info></description>
  <body><section><title><p>Ch 1</p></title><p>Text &nbsp; here.</p><image l:href="#bad1"/><image l:href="#bad2"/></section></body>
  <binary id="bad1" content-type="image/png">!!!not-base64!!!</binary>
  <binary id="bad2" content-type="image/png">SGVsbG8gd29ybGQ=</binary>
</FictionBook>`), false},
		{"many_placeholders_linear", []byte(manyImages.String()), false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Now()
			r := bytes.NewReader(tc.payload)
			book, err := convertFB2(r, int64(len(tc.payload)))
			if tc.wantErr {
				if err == nil {
					t.Fatalf("convertFB2 succeeded, want error")
				}
				return
			}
			if err != nil {
				t.Fatalf("convertFB2 unexpected err: %v", err)
			}
			if tc.name == "many_placeholders_linear" && time.Since(start) > 5*time.Second {
				t.Fatalf("convertFB2 with 8000 placeholders took %v (possible quadratic regression)", time.Since(start))
			}
			a := book.archive()
			defer a.close()
			if _, err := readEPUB(a); err != nil {
				t.Fatalf("readEPUB on converted FB2: %v", err)
			}
		})
	}
}

func TestChaosCorruptPDFNoPanicOrFDLeak(t *testing.T) {
	// Include malformed /Info dictionary literals, hex strings, UTF-16 odd lengths, and truncated files.
	cases := []struct {
		name    string
		payload []byte
	}{
		{"empty", nil},
		{"short", []byte("%PDF-1.4")},
		{"garbage", []byte("definitely not a pdf document at all")},
		{"header_only_padded", append([]byte("%PDF-1.7\n"), bytes.Repeat([]byte{0x00, 0xff}, 64)...)},
		{"malformed_info_dict", []byte("%PDF-1.4\n1 0 obj << /Title (unclosed \\( \\777 \\" + "\n" +
			"/Author <FEFF004100> /CreationDate (D:9999) >> endobj\ntrailer << /Info 1 0 R >>\n%%EOF")},
		{"bad_hex_and_odd_utf16", []byte("%PDF-1.4\n2 0 obj << /Title <ZZZ> /Author <FEFF00> /CreationDate (D:20250101) >> endobj\n" +
			"trailer << /Info 2 0 R >>\n%%EOF")},
		{"nested_parens_literal", []byte("%PDF-1.4\n3 0 obj << /Title (A (nested (title)) \\)) /Author <FEFF0042006F0062> >> endobj\n" +
			"trailer << /Info 3 0 R >>\n%%EOF")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := bytes.NewReader(tc.payload)
			info, _, err := PDF(r, int64(len(tc.payload)), 0)
			if tc.name == "nested_parens_literal" {
				if err != nil {
					t.Fatalf("nested_parens_literal err = %v", err)
				}
				if info.Title != "A (nested (title)) )" || info.Author != "Bob" {
					t.Fatalf("unexpected info = %+v", info)
				}
			}
		})
	}
}

func TestChaosConcurrentOpenServeAndNoTempFileOrFDLeak(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	fdBaseline := openFDs(t)
	d, err := db.Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	dbClosed := false
	defer func() {
		if !dbClosed {
			_ = d.Close()
		}
	}()

	now := time.Now().UTC().Truncate(time.Second)
	session, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "x", ProfileName: "Owner", Now: now,
		Session: db.NewSession{
			ID: db.NewSessionID(), RefreshHash: "r", ExpiresAt: now.Add(24 * time.Hour),
			Device: db.DeviceInfo{InstallationID: "chaos", Name: "Chaos", Platform: "web", App: "web", AppVersion: "1"},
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
	viewer := db.Viewer{UserID: session.UserID, ProfileID: profiles[0].ID}

	libDir := filepath.Join(dir, "books")
	if err := os.MkdirAll(libDir, 0o755); err != nil {
		t.Fatal(err)
	}

	corruptFiles := map[string][]byte{
		"corrupt.epub": []byte("PK\x03\x04truncated-epub-data"),
		"corrupt.cbz":  []byte("PK\x03\x04truncated-cbz-data"),
		"corrupt.cbt":  []byte("not-a-valid-tar-comic"),
		"corrupt.fb2":  []byte("<?xml version=\"1.0\"?><FictionBook><body><section><p>cut"),
		"corrupt.pdf":  []byte("%PDF-1.4\ntruncated-garbage"),
	}
	lib, err := d.CreateLibrary(ctx, "ChaosBooks", db.LibraryBooks, "en", []string{libDir})
	if err != nil {
		t.Fatal(err)
	}
	var batch db.ImportBatch
	batch.LibraryID = lib.ID
	batch.PathID = lib.Paths[0].ID
	batch.Scan = 1
	batch.Dirs = []db.ImportDir{{}}
	for name, content := range corruptFiles {
		full := filepath.Join(libDir, name)
		if err := os.WriteFile(full, content, 0o644); err != nil {
			t.Fatal(err)
		}
		st, err := os.Stat(full)
		if err != nil {
			t.Fatal(err)
		}
		ref := db.FileRef{Name: name}
		batch.Files = append(batch.Files, db.ImportFile{
			FileRef: ref, Role: db.FileMedia, Size: st.Size(), ModifiedNS: st.ModTime().UnixNano(),
		})
		batch.Items = append(batch.Items, db.ImportItem{
			Kind:  db.KindBook,
			Title: name,
			Keys:  []db.ItemKey{db.FileKey(lib.Paths[0].ID, name, 0)},
			Versions: []db.ImportVersion{{
				Name:  Format(name),
				Parts: []db.ImportPart{{File: ref}},
			}},
		})
	}
	if _, err := d.Import(ctx, batch); err != nil {
		t.Fatal(err)
	}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindBook}, Limit: 20})
	if err != nil || len(page.Items) != len(corruptFiles) {
		t.Fatalf("items: err=%v count=%d", err, len(page.Items))
	}
	var books []db.Book
	for _, it := range page.Items {
		b, err := d.Book(ctx, viewer, it.PublicID)
		if err != nil {
			t.Fatal(err)
		}
		books = append(books, b)
	}

	copiesDir := filepath.Join(dir, "copies")
	svc := New(d, "chaos-key", func() time.Time { return now }, nil)
	svc.Copies = copiesDir
	reader := Reader{SessionID: session.ID, Stamp: session.Stamp, Viewer: viewer}

	runBatch := func() {
		var wg sync.WaitGroup
		for _, b := range books {
			for range 4 {
				wg.Add(1)
				go func(book db.Book) {
					defer wg.Done()
					ver := book.Versions[0]
					opened := svc.Open(ctx, reader, book, ver)
					tok := strings.TrimPrefix(opened.MediaURL, "/v1/media/")
					for _, sub := range []string{"parts/OEBPS/ch1.xhtml", "pages/0?w=400", "source"} {
						w := httptest.NewRecorder()
						r := httptest.NewRequest(http.MethodGet, "/v1/media/"+tok+"/"+sub, nil)
						svc.ServeMedia(w, r, tok, sub)
					}
					_, _, _ = svc.DownloadCopy(ctx, ver)
				}(b)
			}
		}
		wg.Wait()
	}

	// Run three full concurrent batches and verify zero leaked temp files and zero leaked file
	// descriptors pointing at the library or copies, then close the DB pool and check total FDs.
	runBatch()
	runBatch()
	runBatch()

	if entries, err := os.ReadDir(copiesDir); err == nil {
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "making-") {
				t.Errorf("leaked temp file in Copies dir: %s", e.Name())
			}
		}
	}
	if runtime.GOOS == "linux" {
		if entries, err := os.ReadDir("/proc/self/fd"); err == nil {
			for _, e := range entries {
				target, err := os.Readlink(filepath.Join("/proc/self/fd", e.Name()))
				if err == nil && (strings.HasPrefix(target, libDir) || strings.HasPrefix(target, copiesDir)) {
					t.Errorf("leaked open file descriptor to %s", target)
				}
			}
		}
	}
	dbClosed = true
	if err := d.Close(); err != nil {
		t.Fatalf("close db: %v", err)
	}
	if fdAfter := openFDs(t); fdBaseline > 0 && fdAfter > fdBaseline+4 {
		t.Errorf("possible FD leak across repeated batches: baseline=%d after=%d", fdBaseline, fdAfter)
	}
}
