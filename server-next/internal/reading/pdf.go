package reading

import (
	"bytes"
	"context"
	"encoding/binary"
	"image/jpeg"
	"io"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/requests"
	"github.com/klippa-app/go-pdfium/webassembly"
	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/experimental"

	"github.com/PorticoMediaServer/portico/server-next/internal/hostlimits"
)

// PDFInfo holds the document metadata extracted from a PDF's /Info dictionary.
type PDFInfo struct {
	Title  string
	Author string
	Year   string
}

// A PDF's cover is its first page, drawn (area 4 rules 39 and 40), as Kavita and Calibre do it:
// a scan, a magazine cover, a vector title page and a page of text all get one. The page is
// drawn by PDFium compiled to WebAssembly and run inside this server by wazero: no outside
// tool and no cgo. An untrusted file is drawn in WebAssembly's sandbox, with its memory capped
// and a deadline that stops it, so a hostile or broken PDF only fails, and keeps the cover the
// app draws (rule 45).
const (
	pdfCoverWidth, pdfCoverHeight = 1000, 1500
	pdfDeadline                   = 30 * time.Second
	pdfMemoryPages                = 4096 // 64 KiB each: 256 MiB for PDFium's memory
	pdfIdle                       = 5 * time.Minute
)

// The PDFium module is compiled the first time a cover is wanted (a few seconds, and a few
// hundred megabytes for that moment), kept compiled in the cache folder for later starts, and
// let go of when no cover has been drawn for a while.
var pdfRenderer struct {
	sync.Mutex
	pool  pdfium.Pool
	idle  *time.Timer
	cache string
}

// UsePDFCache sets the folder the compiled PDFium module is kept in, so that a later start
// does not compile it again. Without one it is compiled each time the server first needs it.
func UsePDFCache(dir string) {
	pdfRenderer.Lock()
	pdfRenderer.cache = dir
	pdfRenderer.Unlock()
}

// pdfPoolSettings chooses PDFium's WebAssembly memory ceiling, idle lifetime, and execution
// engine from the host memory cap. On tightly constrained hosts, the interpreter avoids the
// ~250 MiB spike from compiling PDFium's WASM module to native code in-process.
func pdfPoolSettings(memory int64) (pages uint32, idle time.Duration, interpret bool) {
	if memory > 0 && memory <= 768<<20 {
		return 2048, 45 * time.Second, true
	}
	if memory > 0 && memory < 2<<30 {
		return 3072, 2 * time.Minute, false
	}
	return pdfMemoryPages, pdfIdle, false
}

func pdfPool() (pdfium.Pool, error) {
	pdfRenderer.Lock()
	defer pdfRenderer.Unlock()
	pages, idle, interpret := pdfPoolSettings(hostlimits.EffectiveMemoryBytes())
	if pdfRenderer.pool == nil {
		var config wazero.RuntimeConfig
		if interpret {
			config = wazero.NewRuntimeConfigInterpreter()
		} else {
			config = wazero.NewRuntimeConfig()
		}
		config = config.WithCoreFeatures(api.CoreFeaturesV2 | experimental.CoreFeaturesExceptionHandling).
			WithMemoryLimitPages(pages).WithCloseOnContextDone(true)
		if !interpret && pdfRenderer.cache != "" {
			if cache, err := wazero.NewCompilationCacheWithDir(pdfRenderer.cache); err == nil {
				config = config.WithCompilationCache(cache)
			}
		}
		pool, err := webassembly.Init(webassembly.Config{MinIdle: 1, MaxIdle: 1, MaxTotal: 1, RuntimeConfig: config})
		if err != nil {
			return nil, err
		}
		pdfRenderer.pool = pool
		// Compiling took far more memory than drawing needs: give it back now.
		debug.FreeOSMemory()
	}
	if pdfRenderer.idle != nil {
		pdfRenderer.idle.Stop()
	}
	pdfRenderer.idle = time.AfterFunc(idle, func() {
		pdfRenderer.Lock()
		defer pdfRenderer.Unlock()
		if pdfRenderer.pool != nil {
			pdfRenderer.pool.Close()
			pdfRenderer.pool = nil
			debug.FreeOSMemory()
		}
	})
	return pdfRenderer.pool, nil
}

// PDF reads a PDF's /Info metadata (title, author, year) and, when coverLimit > 0, renders its
// first page as a JPEG of at most coverLimit bytes in a single PDFium session. For metadata-only
// scans it uses a fast pure-Go /Info parser first and falls back to PDFium-WASM when the /Info
// dictionary lives inside a compressed object stream.
func PDF(r io.ReaderAt, size, coverLimit int64) (PDFInfo, []byte, error) {
	if size < 16 {
		return PDFInfo{}, nil, errDamaged
	}
	var magic [5]byte
	if _, err := r.ReadAt(magic[:], 0); err != nil || string(magic[:]) != "%PDF-" {
		return PDFInfo{}, nil, errDamaged
	}
	quick, hasInfoRef := pdfInfoQuick(r, size)
	if coverLimit <= 0 && (quick.Title != "" || quick.Author != "" || quick.Year != "" || !hasInfoRef) {
		return quick, nil, nil
	}
	info, cover, err := pdfiumRead(r, size, coverLimit)
	if err != nil {
		// Preserve extracted /Info metadata if cover rendering failed (e.g. broken page 0
		// or password-protected pages with readable /Info dictionary).
		if quick.Title != "" || quick.Author != "" || quick.Year != "" {
			return quick, nil, nil
		}
		if info.Title != "" || info.Author != "" || info.Year != "" {
			return info, nil, nil
		}
		return quick, nil, err
	}
	if info.Title == "" {
		info.Title = quick.Title
	}
	if info.Author == "" {
		info.Author = quick.Author
	}
	if info.Year == "" {
		info.Year = quick.Year
	}
	return info, cover, nil
}

// pdfCover draws a PDF's first page as a JPEG of at most limit bytes. A file PDFium cannot
// open or draw, or one that takes longer than the deadline, has no cover.
func pdfCover(r io.ReaderAt, size, limit int64) ([]byte, error) {
	_, cover, err := pdfiumRead(r, size, limit)
	return cover, err
}

func pdfiumRead(r io.ReaderAt, size, limit int64) (PDFInfo, []byte, error) {
	pool, err := pdfPool()
	if err != nil {
		return PDFInfo{}, nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), pdfDeadline)
	defer cancel()
	instance, err := pool.GetInstanceWithContext(ctx)
	if err != nil {
		return PDFInfo{}, nil, err
	}
	type result struct {
		info  PDFInfo
		cover []byte
		err   error
	}
	done := make(chan result, 1)
	go func() {
		info, cover, err := readPDFDocument(instance, r, size, limit)
		done <- result{info, cover, err}
	}()
	select {
	case d := <-done:
		instance.Close()
		return d.info, d.cover, d.err
	case <-ctx.Done():
		// Stops the drawing where it is, and throws that PDFium away.
		instance.Kill()
		return PDFInfo{}, nil, errDamaged
	}
}

func readPDFDocument(instance pdfium.Pdfium, r io.ReaderAt, size, limit int64) (PDFInfo, []byte, error) {
	doc, err := instance.OpenDocument(&requests.OpenDocument{FileReader: io.NewSectionReader(r, 0, size), FileReaderSize: size})
	if err != nil {
		return PDFInfo{}, nil, errDamaged
	}
	defer instance.FPDF_CloseDocument(&requests.FPDF_CloseDocument{Document: doc.Document})
	meta := func(tag string) string {
		res, err := instance.FPDF_GetMetaText(&requests.FPDF_GetMetaText{Document: doc.Document, Tag: tag})
		if err != nil || res == nil {
			return ""
		}
		return cleanPDFText(res.Value)
	}
	info := PDFInfo{
		Title:  meta("Title"),
		Author: meta("Author"),
		Year:   pdfDateYear(meta("CreationDate")),
	}
	if limit <= 0 {
		return info, nil, nil
	}
	page, err := instance.RenderPageInPixels(&requests.RenderPageInPixels{Width: pdfCoverWidth, Height: pdfCoverHeight,
		Page: requests.Page{ByIndex: &requests.PageByIndex{Document: doc.Document, Index: 0}}})
	if err != nil {
		return info, nil, errDamaged
	}
	defer page.Cleanup()
	var out bytes.Buffer
	if err := jpeg.Encode(&out, page.Result.Image, &jpeg.Options{Quality: 85}); err != nil || int64(out.Len()) > limit {
		return info, nil, nil
	}
	return info, out.Bytes(), nil
}

var (
	pdfInfoRefPattern = regexp.MustCompile(`/Info\s+(\d+)\s+(\d+)\s+R\b`)
	pdfYearPattern    = regexp.MustCompile(`(?:^|D:)(\d{4})`)
)

// pdfInfoQuick reads a classic (uncompressed) PDF /Info dictionary directly from bounded reads
// without spinning up PDFium-WASM. hasInfoRef reports whether an /Info reference or xref stream
// was present so callers know if PDFium fallback is worthwhile.
func pdfInfoQuick(r io.ReaderAt, size int64) (info PDFInfo, hasInfoRef bool) {
	tailLen := min(size, int64(64<<10))
	tail := make([]byte, tailLen)
	n, err := r.ReadAt(tail, size-tailLen)
	if err != nil && err != io.EOF || n == 0 {
		return PDFInfo{}, false
	}
	tail = tail[:n]
	matches := pdfInfoRefPattern.FindAllSubmatch(tail, -1)
	if len(matches) == 0 {
		// Compressed cross-reference streams (/Type /XRef) may hold /Info inside a stream.
		return PDFInfo{}, bytes.Contains(tail, []byte("/XRef"))
	}
	hasInfoRef = true
	last := matches[len(matches)-1]
	objHeader := append(append(append([]byte{}, last[1]...), ' '), last[2]...)
	objHeader = append(objHeader, []byte(" obj")...)
	dict := findPDFObjectDict(r, size, tail, objHeader)
	if len(dict) == 0 {
		return PDFInfo{}, true
	}
	info.Title = cleanPDFText(pdfDictString(dict, "Title"))
	info.Author = cleanPDFText(pdfDictString(dict, "Author"))
	info.Year = pdfDateYear(pdfDictString(dict, "CreationDate"))
	return info, true
}

func findPDFObjectDict(r io.ReaderAt, size int64, tail, header []byte) []byte {
	extract := func(buf []byte) []byte {
		at := bytes.LastIndex(buf, header)
		if at < 0 {
			return nil
		}
		rest := buf[at+len(header):]
		start := bytes.Index(rest, []byte("<<"))
		if start < 0 || start > 64 {
			return nil
		}
		rest = rest[start:]
		end := bytes.Index(rest, []byte("endobj"))
		if end > 0 {
			rest = rest[:end]
		}
		return rest
	}
	if dict := extract(tail); dict != nil {
		return dict
	}
	if size <= int64(len(tail)) {
		return nil
	}
	// Some PDFs place the /Info object near the start of the file.
	headLen := min(size, int64(64<<10))
	head := make([]byte, headLen)
	if n, err := r.ReadAt(head, 0); (err == nil || err == io.EOF) && n > 0 {
		return extract(head[:n])
	}
	return nil
}

func pdfDictString(dict []byte, key string) string {
	needle := []byte("/" + key)
	for at := 0; at < len(dict); {
		idx := bytes.Index(dict[at:], needle)
		if idx < 0 {
			return ""
		}
		pos := at + idx + len(needle)
		if pos >= len(dict) {
			return ""
		}
		// Ensure key boundary (whitespace or value delimiter).
		c := dict[pos]
		if c != ' ' && c != '\t' && c != '\r' && c != '\n' && c != '(' && c != '<' {
			at = pos
			continue
		}
		for pos < len(dict) && (dict[pos] == ' ' || dict[pos] == '\t' || dict[pos] == '\r' || dict[pos] == '\n') {
			pos++
		}
		if pos >= len(dict) {
			return ""
		}
		if dict[pos] == '(' {
			return decodePDFLiteral(dict[pos+1:])
		}
		if dict[pos] == '<' && (pos+1 >= len(dict) || dict[pos+1] != '<') {
			return decodePDFHex(dict[pos+1:])
		}
		at = pos
	}
	return ""
}

func decodePDFLiteral(b []byte) string {
	var raw []byte
	depth := 1
	for i := 0; i < len(b) && len(raw) < 4096; i++ {
		c := b[i]
		if c == '\\' && i+1 < len(b) {
			i++
			switch b[i] {
			case 'n':
				raw = append(raw, '\n')
			case 'r':
				raw = append(raw, '\r')
			case 't':
				raw = append(raw, '\t')
			case 'b':
				raw = append(raw, '\b')
			case 'f':
				raw = append(raw, '\f')
			case '(', ')', '\\':
				raw = append(raw, b[i])
			case '\r':
				if i+1 < len(b) && b[i+1] == '\n' {
					i++
				}
			case '\n':
			default:
				if b[i] >= '0' && b[i] <= '7' {
					val := int(b[i] - '0')
					for k := 0; k < 2 && i+1 < len(b) && b[i+1] >= '0' && b[i+1] <= '7'; k++ {
						i++
						val = val*8 + int(b[i]-'0')
					}
					raw = append(raw, byte(val))
				} else {
					raw = append(raw, b[i])
				}
			}
			continue
		}
		if c == '(' {
			depth++
		} else if c == ')' {
			depth--
			if depth == 0 {
				break
			}
		}
		raw = append(raw, c)
	}
	return decodePDFBytes(raw)
}

func decodePDFHex(b []byte) string {
	end := bytes.IndexByte(b, '>')
	if end < 0 {
		return ""
	}
	var nibbles []byte
	for _, c := range b[:end] {
		switch {
		case c >= '0' && c <= '9':
			nibbles = append(nibbles, c-'0')
		case c >= 'a' && c <= 'f':
			nibbles = append(nibbles, c-'a'+10)
		case c >= 'A' && c <= 'F':
			nibbles = append(nibbles, c-'A'+10)
		case c == ' ' || c == '\t' || c == '\r' || c == '\n':
		default:
			return ""
		}
		if len(nibbles) >= 8192 {
			break
		}
	}
	if len(nibbles)%2 == 1 {
		nibbles = append(nibbles, 0)
	}
	raw := make([]byte, len(nibbles)/2)
	for i := range raw {
		raw[i] = nibbles[2*i]<<4 | nibbles[2*i+1]
	}
	return decodePDFBytes(raw)
}

// pdfDocHigh maps PDFDocEncoding bytes 0x80..0xA0 (PDF 1.7 Annex D.2) to Unicode.
var pdfDocHigh = [...]rune{
	0x2022, 0x2020, 0x2021, 0x2026, 0x2014, 0x2013, 0x0192, 0x2044,
	0x2039, 0x203a, 0x2212, 0x2030, 0x201e, 0x201c, 0x201d, 0x2018,
	0x2019, 0x201a, 0x2122, 0xfb01, 0xfb02, 0x0141, 0x0152, 0x0160,
	0x0178, 0x017d, 0x0131, 0x0142, 0x0153, 0x0161, 0x017e, 0xfffd,
	0x20ac,
}

func decodePDFBytes(raw []byte) string {
	if len(raw) >= 2 && raw[0] == 0xFE && raw[1] == 0xFF {
		body := raw[2:]
		units := make([]uint16, len(body)/2)
		for i := range units {
			units[i] = binary.BigEndian.Uint16(body[2*i:])
		}
		return string(utf16.Decode(units))
	}
	if len(raw) >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
		return string(raw[3:])
	}
	if utf8.Valid(raw) {
		return string(raw)
	}
	var b strings.Builder
	b.Grow(len(raw))
	for _, c := range raw {
		switch {
		case c < 0x80:
			b.WriteByte(c)
		case c <= 0xa0:
			b.WriteRune(pdfDocHigh[c-0x80])
		default:
			b.WriteRune(rune(c))
		}
	}
	return b.String()
}

func cleanPDFText(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if len([]rune(s)) > maxTitle {
		s = string([]rune(s)[:maxTitle])
	}
	return s
}

func pdfDateYear(s string) string {
	m := pdfYearPattern.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return ""
	}
	year, err := strconv.Atoi(m[1])
	if err != nil || year < 1000 || year > 2999 {
		return ""
	}
	return m[1]
}
