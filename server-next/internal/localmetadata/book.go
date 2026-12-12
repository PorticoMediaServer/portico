package localmetadata

import (
	"bytes"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// A book's details as its own file gives them: an EPUB's package document, a comic's
// ComicInfo.xml. They are read into the same fields as a sidecar's.

// metadataElement finds a package document's <metadata>…</metadata>, with or without a prefix.
var metadataElement = regexp.MustCompile(`(?s)<(?:[A-Za-z_][\w.-]*:)?metadata[\s>].*?</(?:[A-Za-z_][\w.-]*:)?metadata\s*>`)

// EPUBPackage reads an EPUB's own package document. Only its metadata is read: in a long book
// the list of parts after it can be larger than a document read here may be.
func EPUBPackage(raw []byte) (map[string]string, error) {
	if len(raw) > 64<<10 {
		meta := metadataElement.Find(raw)
		if meta == nil {
			return nil, errors.New("no metadata in the package")
		}
		raw = meta
	}
	out, err := parseOPF(raw)
	if err != nil {
		return nil, err
	}
	// dc:type, when it says magazine or newspaper. The parser above has the document already
	// checked; read again for this one list.
	if root, err := parseAudioXML(raw); err == nil {
		var types []string
		for _, node := range root.all("type") {
			types = append(types, node.text)
		}
		if p := explicitPublication(types); p != "" {
			out["publication"] = p
		}
	}
	return out, nil
}

// explicitPublication is "magazine" or "newspaper" when every value the file gives says that one,
// and "" otherwise: a book, a value it does not know, or values that disagree.
func explicitPublication(values []string) string {
	found := ""
	for _, v := range values {
		v = strings.ToLower(strings.TrimSpace(v))
		if v == "" {
			continue
		}
		if v != "magazine" && v != "newspaper" || found != "" && found != v {
			return ""
		}
		found = v
	}
	return found
}

// ComicInfo reads a comic's ComicInfo.xml: its title, series, volume and number, writers and
// artists (penciller, inker, colorist), story arc, age rating, manga reading direction,
// double-page indicators, summary, date, genres and publisher.
func ComicInfo(raw []byte) (map[string]string, error) {
	// Element names are read in lower case.
	root, err := parseAudioXML(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")))
	if err != nil {
		return nil, err
	}
	if root.name != "comicinfo" {
		return nil, errors.New("not ComicInfo")
	}
	out := map[string]string{"album": root.first("title"), "series": root.first("series"), "series_position": root.first("number"),
		"description": root.first("summary"), "publisher": root.first("publisher")}
	if volume := strings.TrimSpace(root.first("volume")); volume != "" {
		out["volume"] = volume
	}
	if year := root.first("year"); len(year) == 4 {
		out["date"] = year
		if month := root.first("month"); len(month) > 0 && len(month) <= 2 {
			out["date"] = year + "-" + strings.Repeat("0", 2-len(month)) + month
		}
	}
	writers := uniqueAudioNames(strings.Split(root.first("writer"), ","))
	if len(writers) > 0 {
		out["author"] = strings.Join(writers, "; ")
		out["authors"] = audioList(writers)
	}
	pencillers := uniqueAudioNames(strings.Split(root.first("penciller"), ","))
	if len(pencillers) > 0 {
		out["pencillers"] = audioList(pencillers)
	}
	inkers := uniqueAudioNames(strings.Split(root.first("inker"), ","))
	if len(inkers) > 0 {
		out["inkers"] = audioList(inkers)
	}
	colorists := uniqueAudioNames(strings.Split(root.first("colorist"), ","))
	if len(colorists) > 0 {
		out["colorists"] = audioList(colorists)
	}
	var allArtists []string
	allArtists = append(allArtists, pencillers...)
	allArtists = append(allArtists, inkers...)
	allArtists = append(allArtists, colorists...)
	if artists := uniqueAudioNames(allArtists); len(artists) > 0 {
		out["artist"] = strings.Join(artists, "; ")
		out["artists"] = audioList(artists)
	}
	if storyArc := strings.TrimSpace(root.first("storyarc")); storyArc != "" {
		out["story_arc"] = storyArc
		if arcs := uniqueAudioNames(strings.Split(storyArc, ",")); len(arcs) > 0 {
			out["story_arcs"] = audioList(arcs)
		}
	}
	if ageRating := strings.TrimSpace(root.first("agerating")); ageRating != "" && !strings.EqualFold(ageRating, "Unknown") {
		out["content_rating"] = ageRating
	}
	if manga := strings.TrimSpace(root.first("manga")); manga != "" {
		out["manga"] = manga
		if strings.EqualFold(manga, "Yes") || strings.EqualFold(manga, "YesAndRightToLeft") {
			out["direction"] = "rtl"
		}
	}
	if doublePages := comicInfoDoublePages(root); len(doublePages) > 0 {
		parts := make([]string, len(doublePages))
		for i, page := range doublePages {
			parts[i] = strconv.Itoa(page)
		}
		out["double_pages"] = strings.Join(parts, ",")
	}
	if genres := uniqueAudioNames(strings.Split(root.first("genre"), ",")); len(genres) > 0 {
		out["genres"] = audioList(genres)
	}
	if day := root.first("day"); out["date"] != "" && len(out["date"]) == 7 && len(day) > 0 && len(day) <= 2 {
		out["date"] += "-" + strings.Repeat("0", 2-len(day)) + day
	}
	var formats []string
	for _, node := range root.all("format") {
		formats = append(formats, node.text)
	}
	if p := explicitPublication(formats); p != "" {
		out["publication"] = p
	}
	return out, nil
}

func comicInfoDoublePages(root *audioNode) []int {
	var pages []int
	seen := map[int]bool{}
	for _, pagesNode := range root.all("pages") {
		for _, pageNode := range pagesNode.children {
			if pageNode.name != "page" {
				continue
			}
			isDouble := strings.EqualFold(strings.TrimSpace(pageNode.attrs["doublepage"]), "true")
			if !isDouble {
				for _, token := range strings.FieldsFunc(pageNode.attrs["type"], func(r rune) bool { return r == ',' || r == ' ' || r == '\t' }) {
					if strings.EqualFold(token, "DoublePage") {
						isDouble = true
						break
					}
				}
			}
			if !isDouble {
				continue
			}
			idx, err := strconv.Atoi(strings.TrimSpace(pageNode.attrs["image"]))
			if err != nil || idx < 0 || seen[idx] {
				continue
			}
			seen[idx] = true
			pages = append(pages, idx)
		}
	}
	slices.Sort(pages)
	return pages
}
