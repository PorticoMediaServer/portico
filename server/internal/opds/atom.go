// Package opds implements an OPDS 1.2 Atom XML catalog endpoint so dedicated e-ink and comic
// readers can browse, search and download books and comics directly from Portico.
package opds

import (
	"bytes"
	"encoding/xml"
	"path"
	"strings"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/reading"
)

const (
	// Prefix is the mount point for all OPDS routes outside the JSON /v1 API.
	Prefix = "/opds"

	// DefaultPageSize is the number of entries returned per feed page when limit is omitted.
	DefaultPageSize = 50
	// MaxPageSize bounds client-requested page sizes.
	MaxPageSize = 200

	// AtomNS, DCNS, OPDSNS and OpenSearchNS are the XML namespaces declared on OPDS documents.
	AtomNS       = "http://www.w3.org/2005/Atom"
	DCNS         = "http://purl.org/dc/terms/"
	OPDSNS       = "http://opds-spec.org/2010/catalog"
	OpenSearchNS = "http://a9.com/-/spec/opensearch/1.1/"

	// Media types defined by OPDS 1.2 and OpenSearch 1.1.
	NavigationType  = "application/atom+xml;profile=opds-catalog;kind=navigation"
	AcquisitionType = "application/atom+xml;profile=opds-catalog;kind=acquisition"
	OpenSearchType  = "application/opensearchdescription+xml"

	// Standard OPDS 1.2 link relations.
	RelSelf        = "self"
	RelStart       = "start"
	RelSearch      = "search"
	RelFirst       = "first"
	RelPrevious    = "previous"
	RelNext        = "next"
	RelSubsection  = "subsection"
	RelSortNew     = "http://opds-spec.org/sort/new"
	RelFacet       = "http://opds-spec.org/facet"
	RelAcquisition = "http://opds-spec.org/acquisition"
	RelImage       = "http://opds-spec.org/image"
	RelThumbnail   = "http://opds-spec.org/image/thumbnail"
)

// Feed is an OPDS 1.2 Atom XML feed (navigation or acquisition).
type Feed struct {
	XMLName   xml.Name `xml:"feed"`
	Xmlns     string   `xml:"xmlns,attr"`
	XmlnsDC   string   `xml:"xmlns:dc,attr,omitempty"`
	XmlnsOPDS string   `xml:"xmlns:opds,attr,omitempty"`
	ID        string   `xml:"id"`
	Title     string   `xml:"title"`
	Updated   string   `xml:"updated"`
	Author    *Author  `xml:"author,omitempty"`
	Links     []Link   `xml:"link"`
	Entries   []Entry  `xml:"entry"`
}

// Entry is one navigation link or downloadable publication in an OPDS feed.
type Entry struct {
	Title    string   `xml:"title"`
	ID       string   `xml:"id"`
	Updated  string   `xml:"updated"`
	Authors  []Author `xml:"author,omitempty"`
	Language string   `xml:"dc:language,omitempty"`
	Issued   string   `xml:"dc:issued,omitempty"`
	Summary  *Text    `xml:"summary,omitempty"`
	Content  *Text    `xml:"content,omitempty"`
	Links    []Link   `xml:"link"`
}

// Author names a person or organization in Atom XML.
type Author struct {
	Name string `xml:"name"`
}

// Text is an Atom text construct with an explicit type attribute.
type Text struct {
	Type string `xml:"type,attr,omitempty"`
	Body string `xml:",chardata"`
}

// Link is an Atom/OPDS hypermedia link.
type Link struct {
	Rel         string `xml:"rel,attr"`
	Href        string `xml:"href,attr"`
	Type        string `xml:"type,attr,omitempty"`
	Title       string `xml:"title,attr,omitempty"`
	Length      int64  `xml:"length,attr,omitempty"`
	FacetGroup  string `xml:"opds:facetGroup,attr,omitempty"`
	ActiveFacet bool   `xml:"opds:activeFacet,attr,omitempty"`
}

// OpenSearchDescription is the OpenSearch 1.1 document advertised by OPDS feeds.
type OpenSearchDescription struct {
	XMLName        xml.Name        `xml:"OpenSearchDescription"`
	Xmlns          string          `xml:"xmlns,attr"`
	ShortName      string          `xml:"ShortName"`
	Description    string          `xml:"Description"`
	InputEncoding  string          `xml:"InputEncoding"`
	OutputEncoding string          `xml:"OutputEncoding"`
	URLs           []OpenSearchURL `xml:"Url"`
}

// OpenSearchURL describes the search feed URI template.
type OpenSearchURL struct {
	Type     string `xml:"type,attr"`
	Template string `xml:"template,attr"`
}

// MarshalXML encodes an Atom or OpenSearch struct with an XML 1.0 UTF-8 declaration.
func MarshalXML(doc any) ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteString(xml.Header)
	enc := xml.NewEncoder(&buf)
	enc.Indent("", "  ")
	if err := enc.Encode(doc); err != nil {
		return nil, err
	}
	buf.WriteByte('\n')
	return buf.Bytes(), nil
}

// MIMEType returns the OPDS acquisition MIME type for a book or comic filename.
func MIMEType(fileName string) string {
	switch strings.TrimPrefix(strings.ToLower(path.Ext(fileName)), ".") {
	case reading.FormatEPUB:
		return "application/epub+zip"
	case reading.FormatPDF:
		return "application/pdf"
	case reading.FormatCBZ:
		return "application/vnd.comicbook+zip"
	case reading.FormatCBR:
		return "application/vnd.comicbook-rar"
	case reading.FormatCB7:
		return "application/x-7z-compressed"
	case reading.FormatCBT:
		return "application/vnd.comicbook+tar"
	case reading.FormatMOBI:
		return "application/x-mobipocket-ebook"
	case reading.FormatAZW3, "kf8":
		return "application/vnd.amazon.ebook"
	case reading.FormatFB2:
		return "application/x-fictionbook+xml"
	default:
		return "application/octet-stream"
	}
}

// formatPreference orders downloadable formats so primary acquisition links favor portable
// reflowable ebooks and standard comic archives.
var formatPreference = []string{
	reading.FormatEPUB,
	reading.FormatCBZ,
	reading.FormatCBR,
	reading.FormatPDF,
	reading.FormatFB2,
	reading.FormatAZW3,
	reading.FormatMOBI,
	reading.FormatCBT,
	reading.FormatCB7,
}

func formatRank(fileName string) int {
	ext := strings.TrimPrefix(strings.ToLower(path.Ext(fileName)), ".")
	for idx, f := range formatPreference {
		if ext == f {
			return idx
		}
	}
	return len(formatPreference)
}

// OrderDownloadVersions filters out folder-of-images comics (which have no single archive file)
// and returns downloadable versions with the preferred primary format first.
func OrderDownloadVersions(versions []db.OPDSVersion) []db.OPDSVersion {
	out := make([]db.OPDSVersion, 0, len(versions))
	for _, v := range versions {
		if v.Name == db.ImageVersion || v.FileID == 0 {
			continue
		}
		out = append(out, v)
	}
	if len(out) <= 1 {
		return out
	}
	bestIdx := 0
	bestRank := formatRank(out[0].FileName)
	for i := 1; i < len(out); i++ {
		if r := formatRank(out[i].FileName); r < bestRank {
			bestIdx, bestRank = i, r
		}
	}
	if bestIdx > 0 {
		best := out[bestIdx]
		copy(out[1:bestIdx+1], out[0:bestIdx])
		out[0] = best
	}
	return out
}

// ChooseBookVersion picks the downloadable db.BookVersion for /opds/items/{id}/download.
// When versionID is empty, it selects the highest-priority single-file version.
func ChooseBookVersion(versions []db.BookVersion, versionID string) (db.BookVersion, bool) {
	if versionID != "" {
		for _, v := range versions {
			if v.PublicID == versionID && v.Name != db.ImageVersion && v.FileID != 0 {
				return v, true
			}
		}
		return db.BookVersion{}, false
	}
	var best db.BookVersion
	bestRank := len(formatPreference) + 1
	found := false
	for _, v := range versions {
		if v.Name == db.ImageVersion || v.FileID == 0 {
			continue
		}
		if r := formatRank(v.FileName); !found || r < bestRank {
			best, bestRank, found = v, r, true
		}
	}
	return best, found
}
