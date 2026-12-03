package reading

import (
	"bytes"
	"encoding/base64"
	"encoding/xml"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/text/encoding/charmap"
)

// FormatFB2 is a FictionBook 2.0 XML ebook, rebuilt in pure Go as an in-memory virtual EPUB
// so the EPUB reader, table of contents, cover extraction, word count and offline downloads
// work through the exact same pipeline as EPUB, MOBI and AZW3.
const FormatFB2 = "fb2"

const (
	maxFB2FileSize     = 64 << 20
	maxFB2Sections     = 2048
	maxFB2Binaries     = 2048
	maxFB2DecodedBytes = 64 << 20
	maxFB2Depth        = 128
	maxFB2Tokens       = 2_000_000
	maxFB2PartBytes    = 8 << 20
)

func fb2Format(format string) bool { return format == FormatFB2 }

// isFB2 reports whether a file looks like a FictionBook 2.0 XML document.
func isFB2(r io.ReaderAt, size int64) bool {
	if size < 16 || size > maxFB2FileSize {
		return false
	}
	var head [1024]byte
	n, err := r.ReadAt(head[:min(int64(len(head)), size)], 0)
	if err != nil && err != io.EOF {
		return false
	}
	s := bytes.TrimPrefix(head[:n], []byte{0xef, 0xbb, 0xbf})
	s = bytes.TrimLeftFunc(s, unicode.IsSpace)
	return (bytes.HasPrefix(s, []byte("<?xml")) || bytes.HasPrefix(s, []byte("<FictionBook"))) &&
		bytes.Contains(s, []byte("<FictionBook"))
}

// fb2Book is a parsed FictionBook rebuilt as a virtual EPUB archive in memory.
type fb2Book struct {
	names []string
	docs  map[string][]byte
}

func (b *fb2Book) archive() *archive {
	a := &archive{entries: make(map[string]*archiveEntry, len(b.names)), names: b.names, close: func() {}}
	for _, name := range b.names {
		doc := b.docs[name]
		a.entries[name] = &archiveEntry{
			UncompressedSize64: uint64(len(doc)),
			Open:               func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(doc)), nil },
		}
	}
	return a
}

type fb2Author struct {
	first, middle, last, nick string
}

func (a fb2Author) display() string {
	var parts []string
	for _, p := range []string{a.first, a.middle, a.last} {
		if p = strings.TrimSpace(p); p != "" {
			parts = append(parts, p)
		}
	}
	if len(parts) > 0 {
		return strings.Join(parts, " ")
	}
	return strings.TrimSpace(a.nick)
}

type fb2Meta struct {
	title      string
	authors    []fb2Author
	annotation string
	genres     []string
	lang       string
	date       string
	publisher  string
	pubYear    string
	isbn       string
	series     string
	seriesNum  string
	coverID    string
}

type fb2Chapter struct {
	part  string
	title string
	html  string
	toc   []mobiContents
	ids   []string
}

type fb2Binary struct {
	fileName string
	mime     string
	data     []byte
}

// convertFB2 parses a FictionBook 2.0 XML file safely and builds a virtual EPUB.
func convertFB2(r io.ReaderAt, size int64) (book *fb2Book, err error) {
	defer func() {
		if recover() != nil {
			book, err = nil, errDamaged
		}
	}()
	if size <= 0 || size > maxFB2FileSize {
		return nil, errDamaged
	}
	raw := make([]byte, size)
	if n, err := r.ReadAt(raw, 0); (err != nil && err != io.EOF) || int64(n) != size {
		return nil, errDamaged
	}
	d := newFB2Decoder(raw)
	p := &fb2Parser{
		d:          d,
		binaries:   map[string]fb2Binary{},
		anchorPart: map[string]string{},
	}
	if err := p.parse(); err != nil {
		return nil, err
	}
	if len(p.chapters) == 0 {
		return nil, errDamaged
	}
	return p.finish(), nil
}

func newFB2Decoder(raw []byte) *xml.Decoder {
	d := xml.NewDecoder(bytes.NewReader(raw))
	d.Strict = false
	d.Entity = xml.HTMLEntity
	d.CharsetReader = fb2CharsetReader
	return d
}

func fb2CharsetReader(charset string, input io.Reader) (io.Reader, error) {
	switch strings.ToLower(strings.TrimSpace(charset)) {
	case "", "utf-8", "utf8", "us-ascii", "ascii":
		return input, nil
	case "windows-1251", "cp1251", "cp-1251":
		return charmap.Windows1251.NewDecoder().Reader(input), nil
	case "windows-1252", "cp1252", "cp-1252":
		return charmap.Windows1252.NewDecoder().Reader(input), nil
	case "iso-8859-1", "latin1", "latin-1":
		return charmap.ISO8859_1.NewDecoder().Reader(input), nil
	case "koi8-r", "koi8r":
		return charmap.KOI8R.NewDecoder().Reader(input), nil
	default:
		return input, nil
	}
}

type fb2Parser struct {
	d          *xml.Decoder
	tokens     int
	depth      int
	meta       fb2Meta
	chapters   []fb2Chapter
	binaries   map[string]fb2Binary
	binOrder   []string
	decoded    int64
	anchorPart map[string]string
	secCounter int
}

func (p *fb2Parser) nextToken() (xml.Token, error) {
	p.tokens++
	if p.tokens > maxFB2Tokens {
		return nil, errDamaged
	}
	tok, err := p.d.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case xml.Directive:
		// Refuse custom DTD ENTITY declarations (XXE / billion-laughs payloads).
		if bytes.Contains(bytes.ToUpper(t), []byte("ENTITY")) {
			return nil, errDamaged
		}
	case xml.StartElement:
		p.depth++
		if p.depth > maxFB2Depth {
			return nil, errDamaged
		}
	case xml.EndElement:
		p.depth = max(p.depth-1, 0)
	}
	return tok, nil
}

func (p *fb2Parser) parse() error {
	foundRoot := false
	for {
		tok, err := p.nextToken()
		if err == io.EOF {
			break
		}
		if err != nil {
			return errDamaged
		}
		start, ok := tok.(xml.StartElement)
		if !ok {
			continue
		}
		if !foundRoot {
			if !strings.EqualFold(start.Name.Local, "FictionBook") {
				return errDamaged
			}
			foundRoot = true
			continue
		}
		switch strings.ToLower(start.Name.Local) {
		case "description":
			if err := p.parseDescription(); err != nil {
				return err
			}
		case "body":
			if err := p.parseBody(attrValue(start.Attr, "name")); err != nil {
				return err
			}
		case "binary":
			if err := p.parseBinary(start.Attr); err != nil {
				return err
			}
		default:
			if err := p.skipElement(); err != nil {
				return err
			}
		}
	}
	if !foundRoot {
		return errDamaged
	}
	return nil
}

func (p *fb2Parser) skipElement() error {
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch tok.(type) {
		case xml.StartElement:
			nesting++
		case xml.EndElement:
			nesting--
		}
	}
	return nil
}

func (p *fb2Parser) readPlainText(limit int) (string, error) {
	var b strings.Builder
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return "", errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			nesting++
			if b.Len() > 0 && b.Len() < limit && (strings.EqualFold(t.Name.Local, "p") || strings.EqualFold(t.Name.Local, "v") || strings.EqualFold(t.Name.Local, "empty-line")) {
				b.WriteByte(' ')
			}
		case xml.EndElement:
			nesting--
		case xml.CharData:
			if b.Len() < limit {
				remain := limit - b.Len()
				if len(t) > remain {
					b.Write(t[:remain])
				} else {
					b.Write(t)
				}
			}
		}
	}
	return strings.Join(strings.Fields(xmlText(b.String())), " "), nil
}

func (p *fb2Parser) parseDescription() error {
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch strings.ToLower(t.Name.Local) {
			case "title-info":
				if err := p.parseTitleInfo(); err != nil {
					return err
				}
			case "publish-info":
				if err := p.parsePublishInfo(); err != nil {
					return err
				}
			default:
				if err := p.skipElement(); err != nil {
					return err
				}
			}
		case xml.EndElement:
			nesting--
		}
	}
	return nil
}

func (p *fb2Parser) parseTitleInfo() error {
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch strings.ToLower(t.Name.Local) {
			case "book-title":
				s, err := p.readPlainText(4096)
				if err != nil {
					return err
				}
				if p.meta.title == "" && s != "" {
					p.meta.title = s
				}
			case "author":
				a, err := p.parseAuthor()
				if err != nil {
					return err
				}
				if a.display() != "" {
					p.meta.authors = append(p.meta.authors, a)
				}
			case "annotation":
				s, err := p.readPlainText(16384)
				if err != nil {
					return err
				}
				if p.meta.annotation == "" && s != "" {
					p.meta.annotation = s
				}
			case "genre":
				s, err := p.readPlainText(256)
				if err != nil {
					return err
				}
				if s != "" && len(p.meta.genres) < 32 {
					p.meta.genres = append(p.meta.genres, s)
				}
			case "lang":
				s, err := p.readPlainText(64)
				if err != nil {
					return err
				}
				if p.meta.lang == "" && s != "" {
					p.meta.lang = s
				}
			case "date":
				val := strings.TrimSpace(attrValue(t.Attr, "value"))
				s, err := p.readPlainText(128)
				if err != nil {
					return err
				}
				if p.meta.date == "" {
					if val != "" {
						p.meta.date = val
					} else {
						p.meta.date = s
					}
				}
			case "sequence":
				if p.meta.series == "" {
					if name := strings.TrimSpace(attrValue(t.Attr, "name")); name != "" {
						p.meta.series = name
						p.meta.seriesNum = strings.TrimSpace(attrValue(t.Attr, "number"))
					}
				}
				if err := p.skipElement(); err != nil {
					return err
				}
			case "coverpage":
				if err := p.parseCoverpage(); err != nil {
					return err
				}
			default:
				if err := p.skipElement(); err != nil {
					return err
				}
			}
		case xml.EndElement:
			nesting--
		}
	}
	return nil
}

func (p *fb2Parser) parseAuthor() (fb2Author, error) {
	var a fb2Author
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return a, errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			s, err := p.readPlainText(512)
			if err != nil {
				return a, err
			}
			switch strings.ToLower(t.Name.Local) {
			case "first-name":
				a.first = s
			case "middle-name":
				a.middle = s
			case "last-name":
				a.last = s
			case "nickname":
				a.nick = s
			}
		case xml.EndElement:
			nesting--
		}
	}
	return a, nil
}

func (p *fb2Parser) parseCoverpage() error {
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if strings.EqualFold(t.Name.Local, "image") && p.meta.coverID == "" {
				if href := strings.TrimPrefix(strings.TrimSpace(attrValue(t.Attr, "href")), "#"); href != "" {
					p.meta.coverID = href
				}
			}
			if err := p.skipElement(); err != nil {
				return err
			}
		case xml.EndElement:
			nesting--
		}
	}
	return nil
}

func (p *fb2Parser) parsePublishInfo() error {
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch strings.ToLower(t.Name.Local) {
			case "publisher":
				s, err := p.readPlainText(512)
				if err != nil {
					return err
				}
				if p.meta.publisher == "" && s != "" {
					p.meta.publisher = s
				}
			case "year":
				s, err := p.readPlainText(32)
				if err != nil {
					return err
				}
				if p.meta.pubYear == "" && s != "" {
					p.meta.pubYear = s
				}
			case "isbn":
				s, err := p.readPlainText(128)
				if err != nil {
					return err
				}
				if p.meta.isbn == "" && s != "" {
					p.meta.isbn = s
				}
			default:
				if err := p.skipElement(); err != nil {
					return err
				}
			}
		case xml.EndElement:
			nesting--
		}
	}
	return nil
}

func (p *fb2Parser) parseBinary(attrs []xml.Attr) error {
	id := strings.TrimSpace(attrValue(attrs, "id"))
	var b64 strings.Builder
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			nesting++
		case xml.EndElement:
			nesting--
		case xml.CharData:
			if int64(b64.Len()+len(t)) > maxPartSize*2 {
				return errDamaged
			}
			b64.Write(t)
		}
	}
	if id == "" || len(p.binaries) >= maxFB2Binaries {
		return nil
	}
	if _, seen := p.binaries[id]; seen {
		return nil
	}
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, b64.String())
	raw, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil {
		// Some FB2 files omit base64 padding.
		raw, err = base64.RawStdEncoding.DecodeString(strings.TrimRight(cleaned, "="))
	}
	if err != nil || len(raw) == 0 || int64(len(raw)) > maxPartSize {
		return nil
	}
	if p.decoded+int64(len(raw)) > maxFB2DecodedBytes {
		return nil
	}
	ext, mimeType := detectFB2Image(raw)
	if ext == "" {
		return nil
	}
	p.decoded += int64(len(raw))
	name := fmt.Sprintf("img%04d.%s", len(p.binOrder), ext)
	p.binaries[id] = fb2Binary{fileName: name, mime: mimeType, data: raw}
	p.binOrder = append(p.binOrder, id)
	return nil
}

func detectFB2Image(head []byte) (ext, mimeType string) {
	switch {
	case bytes.HasPrefix(head, []byte{0xff, 0xd8, 0xff}):
		return "jpg", "image/jpeg"
	case bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n")):
		return "png", "image/png"
	case bytes.HasPrefix(head, []byte("GIF87a")), bytes.HasPrefix(head, []byte("GIF89a")):
		return "gif", "image/gif"
	case len(head) >= 12 && string(head[:4]) == "RIFF" && string(head[8:12]) == "WEBP":
		return "webp", "image/webp"
	default:
		return "", ""
	}
}

func (p *fb2Parser) parseBody(bodyName string) error {
	var intro strings.Builder
	var introTitle string
	var introIDs []string
	flushIntro := func() {
		if strings.TrimSpace(intro.String()) == "" || len(p.chapters) >= maxFB2Sections {
			intro.Reset()
			introTitle = ""
			introIDs = nil
			return
		}
		part := fmt.Sprintf("part%04d.xhtml", len(p.chapters))
		title := introTitle
		if title == "" {
			title = bodyName
		}
		var toc []mobiContents
		if title != "" {
			toc = []mobiContents{{title: title, href: part, depth: 0}}
		}
		for _, id := range introIDs {
			p.anchorPart[id] = part
		}
		p.chapters = append(p.chapters, fb2Chapter{part: part, title: title, html: intro.String(), toc: toc, ids: introIDs})
		intro.Reset()
		introTitle = ""
		introIDs = nil
	}

	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			tag := strings.ToLower(t.Name.Local)
			if tag == "section" {
				flushIntro()
				if err := p.parseTopSection(t.Attr); err != nil {
					return err
				}
				continue
			}
			if tag == "title" {
				text, rendered, err := p.renderTitle(1)
				if err != nil {
					return err
				}
				if introTitle == "" {
					introTitle = text
				}
				intro.WriteString(rendered)
				continue
			}
			if err := p.renderNode(&intro, t, 0, "", nil, &introIDs); err != nil {
				return err
			}
		case xml.EndElement:
			nesting--
		}
	}
	flushIntro()
	return nil
}

func (p *fb2Parser) parseTopSection(attrs []xml.Attr) error {
	if len(p.chapters) >= maxFB2Sections {
		return p.skipElement()
	}
	part := fmt.Sprintf("part%04d.xhtml", len(p.chapters))
	var out strings.Builder
	var toc []mobiContents
	var ids []string
	secTitle := ""
	idAttr := safeXMLID(attrValue(attrs, "id"))
	if idAttr != "" {
		ids = append(ids, idAttr)
		p.anchorPart[idAttr] = part
		fmt.Fprintf(&out, `<section id="%s">`, escapeXML(idAttr))
	} else {
		out.WriteString(`<section>`)
	}
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			tag := strings.ToLower(t.Name.Local)
			if tag == "title" && secTitle == "" {
				text, rendered, err := p.renderTitle(1)
				if err != nil {
					return err
				}
				secTitle = text
				if secTitle != "" {
					href := part
					if idAttr != "" {
						href += "#" + idAttr
					}
					toc = append(toc, mobiContents{title: secTitle, href: href, depth: 0})
				}
				out.WriteString(rendered)
				continue
			}
			if err := p.renderNode(&out, t, 1, part, &toc, &ids); err != nil {
				return err
			}
		case xml.EndElement:
			nesting--
		}
	}
	out.WriteString(`</section>`)
	p.chapters = append(p.chapters, fb2Chapter{part: part, title: secTitle, html: out.String(), toc: toc, ids: ids})
	return nil
}

func (p *fb2Parser) renderTitle(level int) (string, string, error) {
	text, err := p.readPlainText(maxTitle)
	if err != nil {
		return "", "", err
	}
	if text == "" {
		return "", "", nil
	}
	h := min(max(level, 1), 6)
	return text, fmt.Sprintf("<h%d>%s</h%d>", h, escapeXML(text), h), nil
}

func (p *fb2Parser) renderNode(out *strings.Builder, start xml.StartElement, secDepth int, part string, toc *[]mobiContents, ids *[]string) error {
	if out.Len() > maxFB2PartBytes {
		return p.skipElement()
	}
	tag := strings.ToLower(start.Name.Local)
	idAttr := safeXMLID(attrValue(start.Attr, "id"))
	if idAttr != "" && ids != nil {
		*ids = append(*ids, idAttr)
		if part != "" {
			p.anchorPart[idAttr] = part
		}
	}
	idHTML := ""
	if idAttr != "" {
		idHTML = fmt.Sprintf(` id="%s"`, escapeXML(idAttr))
	}

	switch tag {
	case "script", "style", "iframe", "object", "embed":
		return p.skipElement()
	case "empty-line":
		out.WriteString(`<br/>`)
		return p.skipElement()
	case "image":
		href := strings.TrimPrefix(strings.TrimSpace(attrValue(start.Attr, "href")), "#")
		if href != "" {
			// Placeholder rewritten once all <binary> sections have been read.
			fmt.Fprintf(out, `<img src="fb2bin:%s" alt=""/>`, escapeXML(href))
		}
		return p.skipElement()
	case "section":
		anchor := idAttr
		if anchor == "" {
			p.secCounter++
			anchor = fmt.Sprintf("sec%d", p.secCounter)
		}
		fmt.Fprintf(out, `<section id="%s">`, escapeXML(anchor))
		seenTitle := false
		nesting := 1
		for nesting > 0 {
			tok, err := p.nextToken()
			if err != nil {
				return errDamaged
			}
			switch t := tok.(type) {
			case xml.StartElement:
				childTag := strings.ToLower(t.Name.Local)
				if childTag == "title" && !seenTitle {
					seenTitle = true
					text, rendered, err := p.renderTitle(secDepth + 1)
					if err != nil {
						return err
					}
					if text != "" && toc != nil && part != "" {
						*toc = append(*toc, mobiContents{title: text, href: part + "#" + anchor, depth: min(secDepth, maxContentDepth)})
					}
					out.WriteString(rendered)
					continue
				}
				if err := p.renderNode(out, t, secDepth+1, part, toc, ids); err != nil {
					return err
				}
			case xml.EndElement:
				nesting--
			}
		}
		out.WriteString(`</section>`)
		return nil
	case "title":
		_, rendered, err := p.renderTitle(secDepth + 1)
		if err != nil {
			return err
		}
		out.WriteString(rendered)
		return nil
	}

	openTag, closeTag := fb2ElementTags(tag, start.Attr, idHTML)
	out.WriteString(openTag)
	nesting := 1
	for nesting > 0 {
		tok, err := p.nextToken()
		if err != nil {
			return errDamaged
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if err := p.renderNode(out, t, secDepth, part, toc, ids); err != nil {
				return err
			}
		case xml.CharData:
			if out.Len() < maxFB2PartBytes {
				out.WriteString(escapeXML(string(t)))
			}
		case xml.EndElement:
			nesting--
		}
	}
	out.WriteString(closeTag)
	return nil
}

func fb2ElementTags(tag string, attrs []xml.Attr, idHTML string) (string, string) {
	switch tag {
	case "p":
		return "<p" + idHTML + ">", "</p>"
	case "subtitle":
		return "<h3" + idHTML + ">", "</h3>"
	case "emphasis":
		return "<em>", "</em>"
	case "strong":
		return "<strong>", "</strong>"
	case "strikethrough":
		return "<del>", "</del>"
	case "sup":
		return "<sup>", "</sup>"
	case "sub":
		return "<sub>", "</sub>"
	case "code":
		return "<code>", "</code>"
	case "epigraph", "cite":
		return "<blockquote" + idHTML + ">", "</blockquote>"
	case "text-author":
		return `<p class="author"` + idHTML + ">", "</p>"
	case "poem", "stanza":
		return "<div" + idHTML + ">", "</div>"
	case "v":
		return "<p" + idHTML + ">", "</p>"
	case "table":
		return "<table" + idHTML + ">", "</table>"
	case "tr":
		return "<tr>", "</tr>"
	case "th", "td":
		extra := ""
		for _, k := range []string{"colspan", "rowspan"} {
			if n, err := strconv.Atoi(strings.TrimSpace(attrValue(attrs, k))); err == nil && n > 0 && n <= 100 {
				extra += fmt.Sprintf(` %s="%d"`, k, n)
			}
		}
		return "<" + tag + extra + ">", "</" + tag + ">"
	case "a":
		href := strings.TrimSpace(attrValue(attrs, "href"))
		if strings.HasPrefix(href, "#") {
			if target := safeXMLID(strings.TrimPrefix(href, "#")); target != "" {
				return fmt.Sprintf(`<a href="fb2ref:%s">`, escapeXML(target)), "</a>"
			}
		} else if strings.HasPrefix(href, "https://") || strings.HasPrefix(href, "http://") {
			return fmt.Sprintf(`<a href="%s">`, escapeXML(href)), "</a>"
		}
		return "<span>", "</span>"
	default:
		return "", ""
	}
}
