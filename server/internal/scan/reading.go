package scan

import (
	"fmt"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/localmetadata"
	"github.com/PorticoMediaServer/portico/server/internal/reading"
	"github.com/PorticoMediaServer/portico/server/internal/sorttext"
)

// bookUnits turns a book library's folder into books. Each file is a book; two formats of one
// book, with the same name in the same folder, are two versions of it. Details come from the
// book's own file (an EPUB's package document), then from an OPF file beside the book
// (Calibre's metadata.opf, or one with the book's name), which the owner keeps and so wins;
// otherwise the name is the title and a folder above is the author.
func (r *run) bookUnits(f *folder) []unit {
	runs := datedIssueRuns(f)
	byName := map[string][]*found{}
	for _, file := range f.media {
		name := stem(file.entry.Name)
		byName[name] = append(byName[name], file)
	}
	var units []unit
	for _, file := range f.media {
		if !file.touched() && !r.rereads(file) && !f.sidecarChanged(stem(file.entry.Name), true) {
			continue
		}
		images := r.readingPictures(f, file, true)
		d, embedded, read := r.embedded(file, len(images) == 0)
		if len(images) == 0 {
			images = embedded
		}
		if r.rereads(file) && !read {
			// A changed file that cannot be read now (still being copied, or cut short) says
			// nothing about the book: it keeps what it has until a scan can read it.
			continue
		}
		if r.lib.Options.Depth != db.DepthFiles {
			for _, sidecar := range []string{path.Join(f.rel, "metadata.opf"), strings.TrimSuffix(file.rel, path.Ext(file.rel)) + ".opf"} {
				if raw, err := r.small(sidecar, 256<<10); err == nil {
					if more, err := localmetadata.OPF(raw); err == nil {
						d.overlay(more)
					}
				}
			}
		}
		name := cleanName(file.entry.Name)
		publication, date, group, index := r.namedPeriodical(d, file.rel, runs)
		authors := d.names("authors", "author")
		if len(authors) == 0 && publication == db.PublicationBook {
			// Author/Title/file and Author/file: the folder at the top is the author.
			if top, _, nested := strings.Cut(file.rel, "/"); nested {
				authors = []string{top}
			}
			// "Title - Author" is how Calibre names the file.
			if title, author, ok := strings.Cut(name, " - "); ok && len(authors) == 1 && fold(author) == fold(authors[0]) {
				name = title
			}
		}
		bookTitle := firstOf(d["album"], name)
		keys := []db.ItemKey{db.FileKey(r.path.ID, file.rel, 0)}
		// Unchanged formats are not imported again, but their file keys still identify the
		// book a later format belongs to, even when only its EPUB carries an author or title.
		for _, other := range byName[stem(file.entry.Name)] {
			if other != file {
				keys = append(keys, db.FileKey(r.path.ID, other.rel, 0))
			}
		}
		item := db.ImportItem{Kind: db.KindBook, Title: bookTitle, Year: d.year(), Summary: d["description"], Tags: readingTags(d),
			Credits:  credits(db.RoleAuthor, authors),
			Keys:     append(keys, db.ItemKey{Kind: db.KeyName, Key: "book|" + fold(bookTitle) + "|" + fold(strings.Join(authors, ","))}),
			Versions: []db.ImportVersion{{Name: strings.TrimPrefix(strings.ToLower(path.Ext(file.rel)), "."), Parts: []db.ImportPart{{File: file.ref()}}}}}
		given(&item, fieldIf(d["album"] != "", db.FieldTitle), fieldIf(d.year() > 0, db.FieldYear), fieldIf(d["description"] != "", db.FieldSummary),
			fieldIf(len(genreTags(d)) > 0, db.FieldGenres), fieldIf(d["publisher"] != "", db.FieldStudios),
			fieldIf(len(d.names("authors", "author")) > 0, db.FieldCredits))
		if isbn := d["isbn"]; isbn != "" {
			item.ExternalIDs = []db.ExternalID{{Provider: "isbn", ID: isbn}}
		}
		if n, err := strconv.Atoi(d["word_count"]); err == nil {
			item.WordCount = &n
		}
		if opening, extracted := d["opening_lines"]; extracted {
			item.OpeningLines = &opening
		}
		item.Images = images
		item.Reread = r.rereads(file) || publication != db.PublicationBook
		item.Publication, item.ReleaseDate, item.IndexNumber = publication, date, index
		// A magazine issue's volume and number from its name ("Vol. 4, No. 9"), both or neither,
		// unless its own file numbers it.
		if publication != db.PublicationBook && number(d["series_position"]) == 0 {
			if volume, n := volumeNumber(name); n > 0 {
				item.ParentIndex, item.IndexNumber = &volume, &n
			}
		}
		given(&item, fieldIf(date != "", db.FieldReleaseDate))
		u := unit{files: []*found{file}}
		if series := firstOf(d["series"], group); series != "" {
			seriesKey := db.ItemKey{Kind: db.KeyName, Key: "series|" + fold(series)}
			item.ExtraOf, item.ExtraKind = []db.ItemKey{seriesKey}, db.RelationSeriesMember
			if position := number(d["series_position"]); position > 0 {
				item.IndexNumber = &position
			}
			u.items = append(u.items, db.ImportItem{Kind: db.KindSeries, Title: series, Keys: []db.ItemKey{seriesKey}})
		}
		u.items = append(u.items, item)
		units = append(units, u)
	}
	return units
}

var nameReplacer = strings.NewReplacer("_", " ", ".", " ")

// cleanName is a file's name as a title: no extension, dots and underscores as spaces.
func cleanName(name string) string {
	name = strings.TrimSuffix(name, path.Ext(name))
	return strings.Join(strings.Fields(nameReplacer.Replace(name)), " ")
}

// issueNumber finds the issue number at the end of a comic's name: "Saga 012", "Saga #12",
// "Saga 012 (2013)", "Saga v02". A four-digit number in brackets is a year.
var issueNumber = regexp.MustCompile(`(?i)(?:^|[ #_.-])(?:#|v|vol\.? ?|issue ?)?(\d{1,4})(?: ?\([^)]*\))*$`)

// comicUnits turns a comic library's folder into comics. The files of a folder are the issues
// of one series, named after the folder and numbered from their names. A file at the top of
// the library is a comic by itself. A folder of pictures is one comic: see imagePages.
func (r *run) comicUnits(f *folder) []unit {
	if pages := imagePages(f); pages != nil {
		return r.imageComic(f, pages)
	}
	var units []unit
	seriesImages := r.readingPictures(f, nil, true)
	sort.SliceStable(f.media, func(i, j int) bool { return natural(f.media[i].rel) < natural(f.media[j].rel) })
	for n, file := range f.media {
		if !file.touched() && !r.rereads(file) && !f.sidecarChanged(stem(file.entry.Name), true) {
			continue
		}
		name := cleanName(file.entry.Name)
		version := db.ImportVersion{Parts: []db.ImportPart{{File: file.ref()}}}
		u := unit{files: []*found{file}}
		// A comic's own ComicInfo.xml gives its title, date, summary, writers and genres. A
		// changed comic that cannot be read now keeps what it has.
		images := r.readingPictures(f, file, f.rel == "")
		seriesFallback := n == 0 && len(seriesImages) == 0
		d, embedded, read := r.embedded(file, len(images) == 0 || seriesFallback)
		if len(images) == 0 {
			images = embedded
		}
		if seriesFallback {
			seriesImages = embedded
		}
		if r.rereads(file) && !read {
			continue
		}
		publication, date, group, _ := r.namedPeriodical(d, file.rel, nil)
		title := firstOf(d["album"], name)
		if f.rel == "" {
			comic := db.ImportItem{Kind: db.KindComic, Title: title, Versions: []db.ImportVersion{version},
				Keys: []db.ItemKey{db.FileKey(r.path.ID, file.rel, 0), {Kind: db.KeyName, Key: "comic|" + fold(name)}}}
			comicDetails(&comic, d)
			comic.Publication, comic.ReleaseDate = publication, date
			given(&comic, fieldIf(date != "", db.FieldReleaseDate))
			comic.Images = images
			comic.Reread = r.rereads(file)
			u.items = []db.ImportItem{comic}
			units = append(units, u)
			continue
		}
		series := firstOf(d["series"], group, cleanName(path.Base(f.rel)))
		issue := db.ImportItem{Kind: db.KindIssue, Title: title, ParentRow: 1, Versions: []db.ImportVersion{version},
			Keys: []db.ItemKey{db.FileKey(r.path.ID, file.rel, 0)}, ChildKey: "issue|" + fold(name)}
		comicDetails(&issue, d)
		issue.Publication, issue.ReleaseDate = publication, date
		given(&issue, fieldIf(date != "", db.FieldReleaseDate))
		issue.Images = images
		issue.Reread = r.rereads(file)
		namedDate, _ := issueDateName(name)
		if n := number(d["series_position"]); n > 0 {
			issue.IndexNumber, issue.ChildKey = &n, fmt.Sprintf("i%d", n)
		} else if m := issueNumber.FindStringSubmatch(name); m != nil && (publication == db.PublicationBook || namedDate == "") {
			n, _ := strconv.Atoi(m[1])
			issue.IndexNumber, issue.ChildKey = &n, fmt.Sprintf("i%d", n)
		}
		// A magazine issue's volume and number, for its card ("Vol. 4, No. 9"), both from its name
		// unless its own file numbers it. Its key is left as it was, so an issue already in the
		// library keeps its place and reading state.
		if volume, n := volumeNumber(name); n > 0 && publication != db.PublicationBook && number(d["series_position"]) == 0 {
			issue.ParentIndex, issue.IndexNumber = &volume, &n
		}
		seriesKeys := []db.ItemKey{{Kind: db.KeyName, Key: "series|" + fold(series)}}
		if d["series"] == "" {
			seriesKeys = append(seriesKeys, db.FolderKey(r.path.ID, f.rel))
		}
		u.items = []db.ImportItem{{Kind: db.KindSeries, Title: series, Images: seriesImages, Keys: seriesKeys}, issue}
		units = append(units, u)
	}
	return units
}

// artworkName is a picture's name, without its extension, when it is artwork for whatever is
// in its folder and not a page.
var artworkName = regexp.MustCompile(`(?i)^(poster|folder|fanart|backdrop|background|logo|banner|thumb|clearart|landscape)$|-(poster|fanart|logo|banner|thumb)$`)

// imagePages are the pages of a folder that is a comic made of pictures, in reading order, or
// nil for a folder that is not one. Such a folder is told apart from artwork kept beside
// something else in three ways: it is in a comics library; nothing else in it is a comic
// (beside a .cbz or .pdf, pictures are that comic's artwork); and at least two of its pictures
// are not named as artwork is (poster, folder, fanart and the like), so a series folder that
// holds only "folder.jpg" and its issues' folders is not a one-page comic. Pages are in the
// natural order of their names (2 before 10), with a picture named "cover" first.
func imagePages(f *folder) []*found {
	if len(f.media) > 0 || f.rel == "" {
		return nil
	}
	var pages []*found
	real := 0
	for _, file := range f.files {
		if file.role != db.FileArtwork || file.problem != db.ProblemNone {
			continue
		}
		stem := strings.TrimSuffix(file.entry.Name, path.Ext(file.entry.Name))
		if !artworkName.MatchString(stem) {
			real++
		}
		pages = append(pages, file)
	}
	if real < 2 {
		return nil
	}
	order := func(file *found) string {
		stem := strings.TrimSuffix(file.entry.Name, path.Ext(file.entry.Name))
		if strings.EqualFold(stem, "cover") {
			return ""
		}
		return sorttext.Key(stem, stem, "")
	}
	sort.SliceStable(pages, func(i, j int) bool { return order(pages[i]) < order(pages[j]) })
	return pages
}

// imageComic is the one comic a folder of pictures is: an issue of the series its parent
// folder names, or a comic by itself when the folder is at the top of the library. Its one
// version has a part for every page, in reading order, so whoever serves the pages reads
// them from the scanner's own list and never lists the folder.
func (r *run) imageComic(f *folder, pages []*found) []unit {
	touched := false
	for _, page := range pages {
		touched = touched || page.state != same
		page.role = db.FileMedia
	}
	if !touched {
		return nil
	}
	version := db.ImportVersion{Name: "images", Whole: true}
	for _, page := range pages {
		version.Parts = append(version.Parts, db.ImportPart{File: page.ref()})
	}
	name := cleanName(path.Base(f.rel) + ".")
	u := unit{files: pages}
	// Its first page (a picture named "cover" when there is one) is its cover.
	var cover []db.ImportImage
	if image, ok := r.picture(pages[0], db.ImageCover); ok {
		cover = []db.ImportImage{image}
	}
	parent := path.Dir(f.rel)
	if parent == "." {
		u.items = []db.ImportItem{{Kind: db.KindComic, Title: name, Versions: []db.ImportVersion{version}, Images: cover,
			Keys: []db.ItemKey{db.FolderKey(r.path.ID, f.rel), {Kind: db.KeyName, Key: "comic|" + fold(name)}}}}
		return []unit{u}
	}
	series := cleanName(path.Base(parent) + ".")
	issue := db.ImportItem{Kind: db.KindIssue, Title: name, ParentRow: 1, Versions: []db.ImportVersion{version}, Images: cover,
		Keys: []db.ItemKey{db.FolderKey(r.path.ID, f.rel)}, ChildKey: "issue|" + fold(name)}
	if m := issueNumber.FindStringSubmatch(name); m != nil {
		n, _ := strconv.Atoi(m[1])
		issue.IndexNumber, issue.ChildKey = &n, fmt.Sprintf("i%d", n)
	}
	u.items = []db.ImportItem{{Kind: db.KindSeries, Title: series,
		Keys: []db.ItemKey{{Kind: db.KeyName, Key: "series|" + fold(series)}, db.FolderKey(r.path.ID, parent)}}, issue}
	return []unit{u}
}

// readingPictures uses the usual sidecar names, retaining only the cover for a reading title.
// A nil file asks for the folder's own cover, used by a comic series.
func (r *run) readingPictures(f *folder, file *found, alone bool) []db.ImportImage {
	name := ""
	if file != nil {
		name = stem(file.entry.Name)
	}
	var covers []db.ImportImage
	for _, image := range r.pictures(f.art(name, alone), name, db.ImagePoster, alone, false) {
		if image.Role == db.ImagePoster {
			image.Role = db.ImageCover
			covers = append(covers, image)
		}
	}
	return covers
}

// embedded reads a book's details from inside its own file: an EPUB's package document, a
// comic's ComicInfo.xml (10-reading rule 8). What the file says is recorded as the file's own,
// so a provider never replaces it. A library scanned for names only gives none, and the book
// keeps what its name and folders say. read is false when the file could not be read at all
// (it will not open, or is not a whole archive): that says nothing about the book.
func (r *run) embedded(file *found, wantCover bool) (d details, images []db.ImportImage, read bool) {
	d = details{}
	ext := strings.ToLower(path.Ext(file.rel))
	pdf := ext == ".pdf"
	// A MOBI, AZW3 or FB2 is read as the EPUB it is rebuilt into (reading.EPUBPackage and the rest).
	ebook := ext == ".epub" || ext == ".mobi" || ext == ".azw3" || ext == ".fb2"
	if r.lib.Options.Depth == db.DepthFiles || !ebook && ext != ".cbz" && ext != ".cbr" && ext != ".cb7" && ext != ".cbt" && !pdf {
		return d, nil, true
	}
	// A CBR or CB7 is read whole to find anything in it, which on remote storage means
	// fetching the whole file: there it is read only by a library scanned completely. Not read
	// is not "says nothing": a changed one keeps what an earlier complete scan read from it.
	if (ext == ".cbr" || ext == ".cb7") && r.path.RemoteID != 0 && r.lib.Options.Depth != db.DepthComplete {
		return d, nil, false
	}
	opened, err := r.src.Open(r.ctx, file.rel)
	if err != nil {
		r.unreadable(file.rel, err)
		return d, nil, false
	}
	defer opened.Close()
	f := &watched{File: opened}
	defer func() {
		if r.unreadable(file.rel, f.failed) {
			read = false
		}
	}()
	if pdf {
		// Extract PDF /Info metadata (title, author, year) and, when needed, draw its first page cover.
		coverLimit := int64(0)
		if wantCover && r.s.Pictures != nil {
			coverLimit = maxPicture
		}
		if info, raw, err := reading.PDF(f, f.Size(), coverLimit); err == nil {
			if info.Title != "" {
				d["album"] = info.Title
			}
			if info.Author != "" {
				d["author"] = info.Author
			}
			if info.Year != "" {
				d["year"] = info.Year
			}
			if len(raw) > 0 {
				images = r.embeddedCover(file, raw)
			}
		}
		return d, images, true
	}
	var more map[string]string
	if ebook {
		raw, err := reading.EPUBPackage(f, f.Size())
		if err != nil {
			return d, nil, false
		}
		more, _ = localmetadata.EPUBPackage(raw)
		if more == nil {
			more = map[string]string{}
		}
		if r.path.RemoteID == 0 || r.lib.Options.Depth == db.DepthComplete {
			if words, opening, err := reading.EPUBText(f, f.Size()); err == nil {
				more["word_count"] = strconv.Itoa(words)
				more["opening_lines"] = opening
			}
		}
	} else {
		limit := int64(0)
		if wantCover && r.s.Pictures != nil {
			limit = maxPicture
		}
		raw, cover, err := reading.Comic(r.ctx, f, f.Size(), strings.TrimPrefix(ext, "."), limit)
		if err != nil {
			return d, nil, false
		}
		if raw != nil {
			more, _ = localmetadata.ComicInfo(raw)
		}
		d.overlay(more)
		return d, r.embeddedCover(file, cover), true
	}
	d.overlay(more)
	if wantCover && r.s.Pictures != nil {
		if raw, err := reading.Cover(f, f.Size(), ext, maxPicture); err == nil {
			images = r.embeddedCover(file, raw)
		}
	}
	return d, images, true
}

// embeddedCover stores a cover read from inside a book's own file.
func (r *run) embeddedCover(file *found, raw []byte) []db.ImportImage {
	image, ok := r.pictureData(raw, db.ImageCover, db.ImageFromEmbedded)
	if !ok {
		return nil
	}
	ref := file.ref()
	image.File = &ref
	return []db.ImportImage{image}
}

// rereads reports whether a book or comic file changed where it is (it was edited, or its details
// rewritten): what it says now brings its title up to date, where neither a match nor a person's
// edit has taken those details over.
func (r *run) rereads(file *found) bool {
	ext := strings.ToLower(path.Ext(file.rel))
	return file.state == changed && r.lib.Options.Depth != db.DepthFiles &&
		(ext == ".epub" || ext == ".mobi" || ext == ".azw3" || ext == ".fb2" || ext == ".cbz" || ext == ".cbr" || ext == ".cb7" || ext == ".cbt" || ext == ".pdf")
}

// comicDetails puts what a comic's ComicInfo.xml said on its item, as the file's own.
func comicDetails(item *db.ImportItem, d details) {
	writers := d.names("authors", "author")
	artists := d.names("artists", "artist")
	allCredits := append(credits(db.RoleAuthor, writers), credits(db.RoleArtist, artists)...)
	tags := readingTags(d)
	for _, arc := range d.names("story_arcs", "story_arc") {
		tags = append(tags, db.TagName{Kind: db.TagLabel, Name: arc})
	}
	item.Year, item.Summary, item.Tags, item.Credits = d.year(), d["description"], tags, allCredits
	if rating := strings.TrimSpace(d["content_rating"]); rating != "" {
		item.ContentRating = rating
	}
	if vol := number(d["volume"]); vol > 0 && item.ParentIndex == nil {
		item.ParentIndex = &vol
	}
	given(item, fieldIf(d["album"] != "", db.FieldTitle), fieldIf(d.year() > 0, db.FieldYear), fieldIf(d["description"] != "", db.FieldSummary),
		fieldIf(len(genreTags(d)) > 0, db.FieldGenres), fieldIf(d["publisher"] != "", db.FieldStudios), fieldIf(len(allCredits) > 0, db.FieldCredits),
		fieldIf(item.ContentRating != "", db.FieldContentRating))
}

// issue reads the file's own publication and date before names supply missing facts.
func issue(d details) (int, string) {
	publication, _ := db.ParsePublication(d["publication"])
	date := d["date"]
	if len(date) >= 10 {
		date = date[:10]
	}
	if parsed, _ := issueDateName(date); parsed == date && date != "" && (len(date) == 10 || publication == db.PublicationMagazine) {
		return publication, date
	}
	return publication, ""
}

// readingTags are a book's or comic's genres and, from its own file, its publisher (a studio,
// as a film's studio is): a magazine's archive names its publisher from its issues.
func readingTags(d details) []db.TagName {
	tags := genreTags(d)
	if publisher := strings.TrimSpace(d["publisher"]); publisher != "" {
		tags = append(tags, db.TagName{Kind: db.TagStudio, Name: publisher})
	}
	return tags
}

// volumeNumbers finds a magazine issue's volume and number in its name: "Vol. 4, No. 9",
// "Volume 4 Number 9", "v04n09". Both are needed; a number alone stays the issue's index.
var volumeNumbers = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(?:^|[^a-z])vol(?:ume)?\.? ?(\d{1,4})[ ,._-]*(?:no|nr|num(?:ber)?|issue|#)\.? ?(\d{1,4})(?:[^0-9]|$)`),
	regexp.MustCompile(`(?i)(?:^|[^a-z0-9])v(\d{1,4})[ ._-]?n(\d{1,4})(?:[^0-9]|$)`),
}

func volumeNumber(name string) (volume, number int) {
	for _, pattern := range volumeNumbers {
		if m := pattern.FindStringSubmatch(name); m != nil {
			volume, _ = strconv.Atoi(m[1])
			number, _ = strconv.Atoi(m[2])
			if volume > 0 && number > 0 {
				return volume, number
			}
		}
	}
	return 0, 0
}
