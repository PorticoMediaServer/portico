package reading

import (
	"encoding/xml"
	"fmt"
	"sort"
	"strings"
)

func (p *fb2Parser) finish() *fb2Book {
	docs := map[string][]byte{}
	var parts []string
	var contents []mobiContents

	for _, ch := range p.chapters {
		body := p.resolveRefs(ch.html, ch.part)
		xhtmlDoc := fmt.Sprintf(`<?xml version="1.0" encoding="utf-8"?>`+"\n"+
			`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>%s</title></head><body>%s</body></html>`,
			escapeXML(firstNonEmpty(ch.title, p.meta.title, "Book")), body)
		docs[ch.part] = []byte(xhtmlDoc)
		parts = append(parts, ch.part)
		contents = append(contents, ch.toc...)
	}

	coverFile := ""
	if p.meta.coverID != "" {
		if bin, ok := p.binaries[p.meta.coverID]; ok {
			coverFile = bin.fileName
		}
	}
	if coverFile == "" && len(p.binOrder) > 0 {
		// Fall back to first binary only if its id looks like a cover.
		for _, id := range p.binOrder {
			if strings.Contains(strings.ToLower(id), "cover") {
				coverFile = p.binaries[id].fileName
				break
			}
		}
	}

	var opf strings.Builder
	opf.WriteString(`<?xml version="1.0" encoding="utf-8"?>` + "\n" +
		`<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">` +
		`<metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">`)
	title := firstNonEmpty(p.meta.title, "Untitled")
	identifier := "urn:portico:fb2"
	if p.meta.isbn != "" {
		identifier = "urn:isbn:" + p.meta.isbn
	}
	fmt.Fprintf(&opf, `<dc:title>%s</dc:title><dc:identifier id="id">%s</dc:identifier>`, escapeXML(title), escapeXML(identifier))
	for _, a := range p.meta.authors {
		if name := a.display(); name != "" {
			fmt.Fprintf(&opf, `<dc:creator opf:role="aut">%s</dc:creator>`, escapeXML(name))
		}
	}
	if p.meta.publisher != "" {
		fmt.Fprintf(&opf, `<dc:publisher>%s</dc:publisher>`, escapeXML(p.meta.publisher))
	}
	if p.meta.annotation != "" {
		fmt.Fprintf(&opf, `<dc:description>%s</dc:description>`, escapeXML(p.meta.annotation))
	}
	if date := firstNonEmpty(p.meta.date, p.meta.pubYear); date != "" {
		fmt.Fprintf(&opf, `<dc:date>%s</dc:date>`, escapeXML(date))
	}
	if p.meta.lang != "" {
		fmt.Fprintf(&opf, `<dc:language>%s</dc:language>`, escapeXML(p.meta.lang))
	}
	for _, g := range p.meta.genres {
		fmt.Fprintf(&opf, `<dc:subject>%s</dc:subject>`, escapeXML(g))
	}
	if p.meta.series != "" {
		fmt.Fprintf(&opf, `<meta name="calibre:series" content="%s"/>`, escapeXML(p.meta.series))
		if p.meta.seriesNum != "" {
			fmt.Fprintf(&opf, `<meta name="calibre:series_index" content="%s"/>`, escapeXML(p.meta.seriesNum))
		}
	}
	if coverFile != "" {
		opf.WriteString(`<meta name="cover" content="cover"/>`)
	}
	opf.WriteString(`</metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`)
	names := []string{"META-INF/container.xml", "content.opf", "toc.ncx"}
	for i, name := range parts {
		fmt.Fprintf(&opf, `<item id="p%d" href="%s" media-type="application/xhtml+xml"/>`, i, name)
	}
	names = append(names, parts...)

	var binFiles []fb2Binary
	for _, id := range p.binOrder {
		binFiles = append(binFiles, p.binaries[id])
	}
	sort.Slice(binFiles, func(i, j int) bool { return binFiles[i].fileName < binFiles[j].fileName })
	for i, bin := range binFiles {
		id := fmt.Sprintf("r%d", i)
		props := ""
		if bin.fileName == coverFile {
			id = "cover"
			props = ` properties="cover-image"`
		}
		fmt.Fprintf(&opf, `<item id="%s" href="%s" media-type="%s"%s/>`, id, bin.fileName, bin.mime, props)
		docs[bin.fileName] = bin.data
		names = append(names, bin.fileName)
	}
	opf.WriteString(`</manifest><spine toc="ncx">`)
	for i := range parts {
		fmt.Fprintf(&opf, `<itemref idref="p%d"/>`, i)
	}
	opf.WriteString(`</spine></package>`)

	var ncx strings.Builder
	fmt.Fprintf(&ncx, `<?xml version="1.0" encoding="utf-8"?>`+"\n"+
		`<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head/><docTitle><text>%s</text></docTitle><navMap>`, escapeXML(title))
	open := 0
	for i, c := range contents {
		if i >= maxContents {
			break
		}
		depth := min(c.depth, open)
		for ; open > depth; open-- {
			ncx.WriteString(`</navPoint>`)
		}
		fmt.Fprintf(&ncx, `<navPoint id="n%d" playOrder="%d"><navLabel><text>%s</text></navLabel><content src="%s"/>`,
			i, i+1, escapeXML(c.title), escapeXML(c.href))
		open++
	}
	for ; open > 0; open-- {
		ncx.WriteString(`</navPoint>`)
	}
	ncx.WriteString(`</navMap></ncx>`)

	docs["META-INF/container.xml"] = []byte(`<?xml version="1.0" encoding="utf-8"?>` + "\n" +
		`<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>` +
		`<rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`)
	docs["content.opf"] = []byte(opf.String())
	docs["toc.ncx"] = []byte(ncx.String())
	return &fb2Book{names: names, docs: docs}
}

func replacePlaceholders(s, prefix, suffix string, resolve func(id string) string) string {
	if !strings.Contains(s, prefix) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	rest := s
	for {
		at := strings.Index(rest, prefix)
		if at < 0 {
			b.WriteString(rest)
			break
		}
		b.WriteString(rest[:at])
		afterPrefix := rest[at+len(prefix):]
		end := strings.Index(afterPrefix, suffix)
		if end < 0 {
			b.WriteString(rest[at:])
			break
		}
		b.WriteString(resolve(afterPrefix[:end]))
		rest = afterPrefix[end+len(suffix):]
	}
	return b.String()
}

func (p *fb2Parser) resolveRefs(xhtml, currentPart string) string {
	// Resolve <img src="fb2bin:ID" alt=""/> placeholders in linear time.
	xhtml = replacePlaceholders(xhtml, `<img src="fb2bin:`, `" alt=""/>`, func(id string) string {
		if bin, ok := p.binaries[id]; ok {
			return fmt.Sprintf(`<img src="%s" alt=""/>`, bin.fileName)
		}
		return ""
	})
	// Resolve <a href="fb2ref:ID"> placeholders to cross-part or local anchors in linear time.
	xhtml = replacePlaceholders(xhtml, `<a href="fb2ref:`, `">`, func(id string) string {
		target := "#" + id
		if dest, ok := p.anchorPart[id]; ok && dest != currentPart {
			target = dest + "#" + id
		}
		return fmt.Sprintf(`<a href="%s">`, target)
	})
	return xhtml
}

func attrValue(attrs []xml.Attr, local string) string {
	for _, a := range attrs {
		if strings.EqualFold(a.Name.Local, local) {
			return a.Value
		}
	}
	return ""
}

func safeXMLID(s string) string {
	s = strings.TrimSpace(s)
	if len(s) == 0 || len(s) > 128 {
		return ""
	}
	for i, c := range s {
		valid := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' ||
			(i > 0 && ((c >= '0' && c <= '9') || c == '-' || c == '.'))
		if !valid {
			return ""
		}
	}
	return s
}

func escapeXML(s string) string {
	var out strings.Builder
	xml.EscapeText(&out, []byte(xmlText(s)))
	return out.String()
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
