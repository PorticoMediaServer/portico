package reading

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

func TestLRUCacheEvictsLeastRecentlyUsed(t *testing.T) {
	var evicted []string
	c := newLRU[string, int](3, func(k string, _ int) { evicted = append(evicted, k) })
	c.put("a", 1)
	c.put("b", 2)
	c.put("c", 3)
	// Access "a" so "b" becomes least recently used.
	if v, ok := c.get("a"); !ok || v != 1 {
		t.Fatalf("get a = %d, %v", v, ok)
	}
	c.put("d", 4)
	if len(evicted) != 1 || evicted[0] != "b" {
		t.Fatalf("evicted = %v, want [b]", evicted)
	}
	if _, ok := c.get("a"); !ok {
		t.Fatal("a should remain cached")
	}
	if _, ok := c.get("c"); !ok {
		t.Fatal("c should remain cached")
	}
	if _, ok := c.get("d"); !ok {
		t.Fatal("d should remain cached")
	}
	if c.len() != 3 {
		t.Fatalf("len = %d, want 3", c.len())
	}
}

func TestSmallerPeeksAndDecodesFromSingleOpenStream(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 120, 60))
	for y := 0; y < 60; y++ {
		for x := 0; x < 120; x++ {
			img.Set(x, y, color.RGBA{R: uint8(x * 2), G: 100, B: 200, A: 255})
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	var opens atomic.Int32
	open := func() (io.ReadCloser, error) {
		opens.Add(1)
		return io.NopCloser(bytes.NewReader(encoded.Bytes())), nil
	}
	out, contentType, done, err := smaller(context.Background(), open, 60)
	if err != nil {
		t.Fatalf("smaller: %v", err)
	}
	if done != nil {
		defer done()
	}
	if opens.Load() != 1 {
		t.Fatalf("open called %d times, want 1", opens.Load())
	}
	if contentType != "image/png" || len(out) == 0 {
		t.Fatalf("contentType=%q len=%d", contentType, len(out))
	}
	decoded, _, err := image.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Bounds().Dx() != 60 || decoded.Bounds().Dy() != 30 {
		t.Fatalf("resized bounds = %v, want 60x30", decoded.Bounds())
	}
}

func TestClassicCBZCacheConvertsOnceAndEvictsLRU(t *testing.T) {
	copiesDir := t.TempDir()
	cache := newClassicCBZCache(2, 64<<20)
	var conversions atomic.Int32
	cache.convert = func(_ context.Context, _ *bookFile, _ string, out *os.File) error {
		conversions.Add(1)
		zw := zip.NewWriter(out)
		for _, name := range []string{"page1.png", "page2.png"} {
			w, err := zw.Create(name)
			if err != nil {
				return err
			}
			if _, err := w.Write([]byte("png-bytes-" + name)); err != nil {
				return err
			}
		}
		return zw.Close()
	}
	dummy := []byte("classic-archive-bytes")
	openOne := func(key string) {
		a, err := cache.open(context.Background(), copiesDir, key, func(context.Context) (*bookFile, error) {
			return &bookFile{at: bytes.NewReader(dummy), size: int64(len(dummy)), close: func() {}}, nil
		}, FormatCBZ)
		if err != nil {
			t.Fatalf("open %s: %v", key, err)
		}
		defer a.close()
		c, err := readComic(a)
		if err != nil || len(c.pages) != 2 {
			t.Fatalf("comic %s: %v %v", key, c, err)
		}
	}
	// Opening the same key multiple times (simulating Open + page turns) converts only once.
	openOne("1:fpA")
	openOne("1:fpA")
	openOne("1:fpA")
	if got := conversions.Load(); got != 1 {
		t.Fatalf("conversions for repeated key = %d, want 1", got)
	}
	// Adding two more keys with capacity 2 evicts the least-recently-used key (2:fpB after touching 1:fpA).
	openOne("2:fpB")
	openOne("1:fpA")
	openOne("3:fpC")
	if got := conversions.Load(); got != 3 {
		t.Fatalf("conversions after 3 distinct keys = %d, want 3", got)
	}
	// 1:fpA was touched recently so it stays cached (no new conversion).
	openOne("1:fpA")
	if got := conversions.Load(); got != 3 {
		t.Fatalf("1:fpA should still be cached; conversions = %d", got)
	}
	// 2:fpB was evicted so opening it again triggers a conversion.
	openOne("2:fpB")
	if got := conversions.Load(); got != 4 {
		t.Fatalf("2:fpB should have been evicted; conversions = %d", got)
	}
}

func TestServiceComicCacheAndMangaYesRTL(t *testing.T) {
	svc := New(nil, "secret", time.Now, nil)
	var infoReads atomic.Int32
	a := &archive{
		names: []string{"002.jpg", "001.jpg", "ComicInfo.xml"},
		entries: map[string]*archiveEntry{
			"001.jpg": {UncompressedSize64: 4, Open: func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader([]byte("img1"))), nil }},
			"002.jpg": {UncompressedSize64: 4, Open: func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader([]byte("img2"))), nil }},
			"ComicInfo.xml": {UncompressedSize64: 42, Open: func() (io.ReadCloser, error) {
				infoReads.Add(1)
				return io.NopCloser(bytes.NewReader([]byte(`<ComicInfo><Manga>Yes</Manga></ComicInfo>`))), nil
			}},
		},
		close: func() {},
	}
	v := db.BookVersion{FileID: 42, Size: 100, ModifiedNS: 12345}
	first, err := svc.comic(v, a)
	if err != nil {
		t.Fatal(err)
	}
	if first.direction != "rtl" {
		t.Fatalf("Manga=Yes direction = %q, want rtl", first.direction)
	}
	second, err := svc.comic(v, a)
	if err != nil {
		t.Fatal(err)
	}
	if second != first || infoReads.Load() != 1 {
		t.Fatalf("expected cached comic with 1 ComicInfo read, got reads=%d", infoReads.Load())
	}
}

func TestPDFInfoExtraction(t *testing.T) {
	text := "BT /F1 24 Tf 20 150 Td (Hello) Tj ET"
	var b bytes.Buffer
	b.WriteString("%PDF-1.4\n")
	objects := []string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents 4 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>",
		fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(text), text),
		"<< /Title (The Portico Handbook) /Author (Ada Lovelace) /CreationDate (D:20240517120000Z) >>",
	}
	var offsets []int
	for i, obj := range objects {
		offsets = append(offsets, b.Len())
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", i+1, obj)
	}
	xref := b.Len()
	fmt.Fprintf(&b, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, off := range offsets {
		fmt.Fprintf(&b, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&b, "trailer\n<< /Size %d /Root 1 0 R /Info 5 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xref)
	raw := b.Bytes()

	info, cover, err := PDF(bytes.NewReader(raw), int64(len(raw)), 0)
	if err != nil {
		t.Fatalf("PDF metadata-only: %v", err)
	}
	if len(cover) != 0 {
		t.Fatalf("expected no cover when limit=0, got %d bytes", len(cover))
	}
	if info.Title != "The Portico Handbook" || info.Author != "Ada Lovelace" || info.Year != "2024" {
		t.Fatalf("PDFInfo = %+v", info)
	}

	info2, cover2, err := PDF(bytes.NewReader(raw), int64(len(raw)), 20<<20)
	if err != nil {
		t.Fatalf("PDF with cover: %v", err)
	}
	if len(cover2) == 0 {
		t.Fatal("expected rendered cover")
	}
	if info2.Title != "The Portico Handbook" || info2.Author != "Ada Lovelace" || info2.Year != "2024" {
		t.Fatalf("PDFInfo with cover = %+v", info2)
	}
}
