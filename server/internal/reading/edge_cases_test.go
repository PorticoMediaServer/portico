package reading

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"testing"
)

func TestZipDecompressionBombStoppedAtDeclaredSize(t *testing.T) {
	// Build a real deflate ZIP whose payload is 1 MiB of zeroes, then tamper the
	// local & central-directory uncompressed-size fields to claim only 64 bytes.
	var raw bytes.Buffer
	zw := zip.NewWriter(&raw)
	w, err := zw.Create("page001.jpg")
	if err != nil {
		t.Fatal(err)
	}
	payload := bytes.Repeat([]byte("A"), 1<<20)
	if _, err := w.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	b := raw.Bytes()
	// Patch uncompressed size to 64 in both local header and central directory, and clear
	// the streaming data-descriptor flag (bit 3) while copying compressed size & CRC into
	// the local header so archive/zip opens the entry cleanly and starts inflating.
	const fakeSize uint32 = 64
	if binary.LittleEndian.Uint32(b[0:4]) != 0x04034b50 {
		t.Fatal("unexpected zip local header")
	}
	cd := bytes.Index(b, []byte{0x50, 0x4b, 0x01, 0x02})
	if cd < 0 {
		t.Fatal("missing central directory header")
	}
	b[6] &^= 0x08
	b[cd+8] &^= 0x08
	copy(b[14:22], b[cd+16:cd+24]) // CRC-32 and compressed size
	binary.LittleEndian.PutUint32(b[22:26], fakeSize)
	binary.LittleEndian.PutUint32(b[cd+24:cd+28], fakeSize)

	a, err := openArchive(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatalf("openArchive: %v", err)
	}
	rc, err := a.entries["page001.jpg"].Open()
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer rc.Close()
	buf, err := io.ReadAll(rc)
	if !errors.Is(err, errDamaged) {
		t.Fatalf("expected errDamaged from zip bomb, got len=%d err=%v", len(buf), err)
	}
	if len(buf) > int(fakeSize) {
		t.Fatalf("decompressed %d bytes past declared limit %d", len(buf), fakeSize)
	}
	if _, err := a.read("page001.jpg", 1<<20); !errors.Is(err, errDamaged) {
		t.Fatalf("archive.read on zip bomb: got %v, want errDamaged", err)
	}

	// Entry declaring UncompressedSize64 > maxPartSize must be rejected before inflating.
	oversized := append([]byte(nil), b...)
	binary.LittleEndian.PutUint32(oversized[22:26], maxPartSize+1)
	binary.LittleEndian.PutUint32(oversized[cd+24:cd+28], maxPartSize+1)
	aBig, err := openArchive(bytes.NewReader(oversized), int64(len(oversized)))
	if err != nil {
		t.Fatalf("openArchive oversized: %v", err)
	}
	if rcBig, err := aBig.entries["page001.jpg"].Open(); !errors.Is(err, errDamaged) {
		if rcBig != nil {
			rcBig.Close()
		}
		t.Fatalf("oversized entry Open() = %v, want errDamaged", err)
	}
}

func TestComicSmallerDimensionOverflowRejected(t *testing.T) {
	// Craft a valid PNG signature + IHDR claiming 1,000,000,000 x 1,000,000,000 pixels:
	// image/png.DecodeConfig accepts it (< (1<<63-1)/8), while 12*W*H overflows int64
	// to a negative number without overflow checks before pageMemory.take().
	pngHeader := syntheticPNGHeader(1_000_000_000, 1_000_000_000)
	open := func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(pngHeader)), nil
	}
	_, _, done, err := smaller(context.Background(), open, 1200)
	if done != nil {
		done()
	}
	if !errors.Is(err, errPageTooLarge) {
		t.Fatalf("expected errPageTooLarge for huge PNG dimensions, got %v", err)
	}
}

func syntheticPNGHeader(width, height uint32) []byte {
	var b bytes.Buffer
	b.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	var ihdr [13]byte
	binary.BigEndian.PutUint32(ihdr[0:4], width)
	binary.BigEndian.PutUint32(ihdr[4:8], height)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // RGB
	binary.Write(&b, binary.BigEndian, uint32(len(ihdr)))
	b.WriteString("IHDR")
	b.Write(ihdr[:])
	crc := crc32.ChecksumIEEE(append([]byte("IHDR"), ihdr[:]...))
	binary.Write(&b, binary.BigEndian, crc)
	return b.Bytes()
}

func TestEPUBCoverFallbackSkipsXHTMLAndMatchesHrefOrCoverID(t *testing.T) {
	makeEPUB := func(opf string, files map[string][]byte) []byte {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		write := func(name string, body []byte) {
			w, err := zw.Create(name)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := w.Write(body); err != nil {
				t.Fatal(err)
			}
		}
		write("META-INF/container.xml", []byte(
			`<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">`+
				`<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
		))
		write("OEBPS/content.opf", []byte(opf))
		for k, v := range files {
			write(k, v)
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	jpegBytes := []byte("\xff\xd8\xff\xe0fake-jpeg-cover")

	// Case 1: <meta name="cover"> points at an XHTML page, while properties="cover-image" names the JPEG.
	opf1 := `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">` +
		`<metadata><meta name="cover" content="cover-xhtml"/></metadata>` +
		`<manifest><item id="cover-xhtml" href="cover.xhtml" media-type="application/xhtml+xml"/>` +
		`<item id="img1" href="images/front.jpg" media-type="image/jpeg" properties="cover-image"/></manifest></package>`
	epub1 := makeEPUB(opf1, map[string][]byte{
		"OEBPS/cover.xhtml":      []byte("<html><body>Cover</body></html>"),
		"OEBPS/images/front.jpg": jpegBytes,
	})
	got, err := Cover(bytes.NewReader(epub1), int64(len(epub1)), ".epub", 1<<20)
	if err != nil || !bytes.Equal(got, jpegBytes) {
		t.Fatalf("case 1 cover = %q (err=%v), want jpeg bytes", got, err)
	}

	// Case 2: <meta name="cover" content="images/cover.jpg"/> specifies href rather than item ID.
	opf2 := `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0">` +
		`<metadata><meta name="cover" content="images/cover.jpg"/></metadata>` +
		`<manifest><item id="item-99" href="images/cover.jpg" media-type="image/jpeg"/></manifest></package>`
	epub2 := makeEPUB(opf2, map[string][]byte{"OEBPS/images/cover.jpg": jpegBytes})
	got, err = Cover(bytes.NewReader(epub2), int64(len(epub2)), ".epub", 1<<20)
	if err != nil || !bytes.Equal(got, jpegBytes) {
		t.Fatalf("case 2 cover = %q (err=%v), want jpeg bytes", got, err)
	}

	// Case 3: No <meta name="cover"> or properties="cover-image", fallback to manifest image id="cover".
	opf3 := `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0">` +
		`<metadata></metadata><manifest><item id="cover" href="front.jpg" media-type="image/jpeg"/></manifest></package>`
	epub3 := makeEPUB(opf3, map[string][]byte{"OEBPS/front.jpg": jpegBytes})
	got, err = Cover(bytes.NewReader(epub3), int64(len(epub3)), ".epub", 1<<20)
	if err != nil || !bytes.Equal(got, jpegBytes) {
		t.Fatalf("case 3 cover = %q (err=%v), want jpeg bytes", got, err)
	}
}

func TestComicEntryCaseInsensitiveComicInfoXML(t *testing.T) {
	for _, name := range []string{"ComicInfo.xml", "comicinfo.xml", "COMICINFO.XML"} {
		if !comicEntry(name) {
			t.Errorf("comicEntry(%q) = false, want true", name)
		}
	}
}

func TestPDFDecodeBytesPDFDocEncodingAndMetadataFallback(t *testing.T) {
	// PDFDocEncoding high bytes: 0x84 em-dash, 0x90 right single quote, 0xA0 euro, 0xE9 e-acute.
	raw := []byte{'C', 'a', 'f', 0xe9, ' ', 0x84, ' ', 'J', 'o', 'e', 0x90, 's', ' ', 0xa0, '5'}
	if got, want := decodePDFBytes(raw), "Café — Joe’s €5"; got != want {
		t.Fatalf("decodePDFBytes = %q, want %q", got, want)
	}
	// Valid UTF-8 without BOM stays untouched.
	utf8Raw := []byte("日本語 — Café")
	if got := decodePDFBytes(utf8Raw); got != string(utf8Raw) {
		t.Fatalf("decodePDFBytes(utf8) = %q, want %q", got, string(utf8Raw))
	}

	// PDF with valid /Info dictionary and 0 pages (page 0 cannot render):
	// PDF() preserves Title/Author/Year instead of discarding metadata with errDamaged.
	var b bytes.Buffer
	b.WriteString("%PDF-1.4\n")
	objs := []string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [] /Count 0 >>",
		"<< /Title (Caf\xe9 Guide) /Author (Jos\xe9) /CreationDate (D:20240501120000Z) >>",
	}
	offsets := make([]int, len(objs))
	for i, obj := range objs {
		offsets[i] = b.Len()
		b.WriteString(string(rune('1'+i)) + " 0 obj\n" + obj + "\nendobj\n")
	}
	xref := b.Len()
	b.WriteString("xref\n0 4\n0000000000 65535 f \n")
	for _, off := range offsets {
		line := bytes.NewBuffer(nil)
		for d := 1000000000; d >= 1; d /= 10 {
			line.WriteByte(byte('0' + (off/d)%10))
		}
		b.WriteString(line.String() + " 00000 n \n")
	}
	b.WriteString("trailer\n<< /Size 4 /Root 1 0 R /Info 3 0 R >>\nstartxref\n")
	b.WriteString(string(rune('0'+xref/100)) + string(rune('0'+(xref/10)%10)) + string(rune('0'+xref%10)))
	b.WriteString("\n%%EOF\n")

	pdfBytes := b.Bytes()
	info, cover, err := PDF(bytes.NewReader(pdfBytes), int64(len(pdfBytes)), 1<<20)
	if err != nil {
		t.Fatalf("PDF with unrenderable page 0 failed instead of keeping /Info: %v", err)
	}
	if cover != nil {
		t.Fatalf("expected nil cover for 0-page PDF, got %d bytes", len(cover))
	}
	if info.Title != "Café Guide" || info.Author != "José" || info.Year != "2024" {
		t.Fatalf("PDF info = %+v, want Café Guide / José / 2024", info)
	}
}
