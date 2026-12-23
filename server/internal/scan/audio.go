package scan

import (
	"fmt"
	"path"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/PorticoMediaServer/portico/server/internal/audiotags"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/localmetadata"
	"github.com/PorticoMediaServer/portico/server/internal/naming"
)

// tagLed reports whether this library's titles come from inside its files (their tags), so a
// file that only moved has nothing new to say.
func (r *run) tagLed() bool {
	switch r.lib.Kind {
	case db.LibraryMusic, db.LibraryAudiobooks:
		return r.lib.Options.Depth != db.DepthFiles
	}
	return false
}

// tags reads a file's own tags: a small read from the start and end of the file, never the
// audio. With the file list only there are none. read is false when the file could not be read:
// that says nothing about it, and what it plays is left as it is until a scan can read it.
func (r *run) tags(file *found) (tags audiotags.Tags, read bool) {
	if r.lib.Options.Depth == db.DepthFiles {
		return audiotags.Tags{}, true
	}
	opened, err := r.src.Open(r.ctx, file.rel)
	if err != nil {
		return audiotags.Tags{}, !r.unreadable(file.rel, err)
	}
	defer opened.Close()
	f := &watched{File: opened}
	tags = audiotags.Read(f, f.Size())
	return tags, !r.unreadable(file.rel, f.failed)
}

// details are a file's tag values by name, one value each, cleaned to show on one line.
type details map[string]string

func tagDetails(tags audiotags.Tags) details {
	out := details{}
	for name, value := range tags.JSONValues() {
		if value = localmetadata.CleanAudioTag(name, value); value != "" {
			out[name] = value
		}
	}
	out.plainDescription()
	return out
}

// plainDescription keeps a description the file gave as plain text: many write HTML.
func (d details) plainDescription() {
	if v, ok := d["description"]; ok {
		d["description"] = localmetadata.PlainText(v)
	}
}

// overlay puts later, more deliberate details over these.
func (d details) overlay(more map[string]string) {
	if more["album_artist"] != "" && more["album_artists"] == "" {
		delete(d, "album_artists")
	}
	if more["genre"] != "" && more["genres"] == "" {
		delete(d, "genres")
	}
	for name, value := range more {
		if value != "" && !strings.HasPrefix(name, "_") {
			d[name] = value
		}
	}
	d.plainDescription()
}

func isCompilation(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes":
		return true
	}
	return false
}

// number reads "3" or "3/12".
func number(s string) int {
	s, _, _ = strings.Cut(s, "/")
	n, _ := strconv.Atoi(strings.TrimSpace(s))
	return n
}

func (d details) year() int {
	for _, name := range []string{"year", "date", "originaldate", "release_date"} {
		if value := d[name]; len(value) >= 4 {
			if year, err := strconv.Atoi(value[:4]); err == nil && year > 0 {
				return year
			}
		}
	}
	return 0
}

// names are the people a detail lists: the JSON list when there is one, else the joined text.
func (d details) names(list, joined string) []string {
	if names := localmetadata.Names(d[list]); len(names) > 0 {
		return names
	}
	var out []string
	for _, name := range strings.FieldsFunc(d[joined], func(r rune) bool { return r == ';' }) {
		if name = strings.TrimSpace(name); name != "" {
			out = append(out, name)
		}
	}
	return out
}

func credits(role db.CreditRole, names []string) []db.ImportCredit {
	var out []db.ImportCredit
	for _, name := range names {
		out = append(out, db.ImportCredit{Name: name, Role: role})
	}
	return out
}

func genreTags(d details) []db.TagName {
	var out []db.TagName
	for _, genre := range d.names("genres", "genre") {
		out = append(out, db.TagName{Kind: db.TagGenre, Name: genre})
	}
	return out
}

func ms(seconds float64) *int64 {
	n := int64(seconds*1000 + .5)
	return &n
}

// album is the artist and album one music file is in: from its tags, with the album's
// album.nfo over them and its folder's names under them. artistGiven says the files named
// the artist.
func (r *run) album(f *folder, folder string, lead *found, tags audiotags.Tags, d details) (artistItem, albumItem db.ImportItem, artistGiven bool) {
	read := lead.reading
	var listing []*found
	if folder == f.rel {
		listing = f.files
	}
	local := r.albumLocal(folder, listing)
	albumTags := details{}
	albumTags.overlay(d)
	albumTags.overlay(local.nfo)
	albumArtists := albumTags.names("album_artists", "album_artist")
	trackArtists := d.names("artists", "artist")
	if len(albumArtists) == 0 && isCompilation(albumTags["compilation"]) {
		albumArtists = []string{"Various Artists"}
	}
	var artist string
	var albumCreditNames []string
	switch {
	case len(albumArtists) > 0:
		artist, albumCreditNames = albumArtists[0], albumArtists
	case len(trackArtists) > 0:
		artist, albumCreditNames = trackArtists[0], trackArtists
	default:
		artist = firstOf(first(read.Artists), "Unknown Artist")
		albumCreditNames = []string{artist}
	}
	album := firstOf(albumTags["album"], first(read.Albums), "Unknown Album")
	artistGiven = len(albumArtists) > 0 || len(trackArtists) > 0
	artistItem = db.ImportItem{Kind: db.KindArtist, Title: artist, SortTitle: d["album_artist_sort"],
		Keys: []db.ItemKey{{Kind: db.KeyName, Key: "artist|" + fold(artist)}}}
	if artistFolder := path.Dir(folder); folder != "" && artistFolder != "." {
		// A compilation folder may contain several tagged artists; it must not join them.
		if fold(path.Base(artistFolder)) == fold(artist) {
			artistItem.Keys = append(artistItem.Keys, db.FolderKey(r.path.ID, artistFolder))
			artistItem.Images = r.artistPictures(artistFolder)
		}
	}
	// A title from tags never beats a provider's (rule 6): it names the artist, album or song
	// while it is unmatched or in a local-only library, and only album.nfo's is the files' own.
	given(&artistItem, fieldIf(local.nfo["album_artist"] != "", db.FieldTitle))
	if id := d["musicbrainz_albumartistid"]; id != "" {
		artistItem.Keys = append([]db.ItemKey{{Kind: db.KeyEmbedded, Key: "musicbrainz-artist:" + id}}, artistItem.Keys...)
		artistItem.ExternalIDs = []db.ExternalID{{Provider: "musicbrainz", ID: id}}
	}
	albumItem = db.ImportItem{Kind: db.KindAlbum, Title: album, SortTitle: d["album_sort"], Year: albumTags.year(), ParentRow: 1,
		ChildKey: "album|" + fold(album), Tags: genreTags(albumTags), Credits: credits(db.RoleArtist, albumCreditNames),
		Summary: albumTags["description"]}
	given(&albumItem, fieldIf(local.nfo["album"] != "", db.FieldTitle), fieldIf(albumItem.Year != 0, db.FieldYear), fieldIf(len(albumItem.Tags) > 0, db.FieldGenres),
		fieldIf(artistGiven, db.FieldCredits), fieldIf(albumItem.Summary != "", db.FieldSummary))
	if id := albumTags["musicbrainz_albumid"]; id != "" {
		albumItem.Keys = []db.ItemKey{{Kind: db.KeyEmbedded, Key: "musicbrainz-release:" + id}}
		albumItem.ExternalIDs = []db.ExternalID{{Provider: "musicbrainz", ID: id}}
	}
	// The folder names the album, with the album's name when the tags give one: a
	// compilation whose songs name different artists is one album, and songs of two albums
	// kept in one folder are two. The tags' name, not album.nfo's, so the key stays the same
	// when an album.nfo is added or changed.
	if folder != "" {
		albumItem.Keys = append(albumItem.Keys, albumFolderKey(r.path.ID, folder, d["album"]))
	}
	return artistItem, albumItem, artistGiven
}

// albumRereads re-read an album already stored whose album.nfo or cover picture beside its
// files was added, changed or removed: what they say now replaces what the album has, except
// what a person locked. Its first file's tags are read again for the rest. When a multi-disc
// album holds only disc subfolders, the change on the album folder is remembered until the
// walk enters its first disc subfolder.
func (r *run) albumRereads(f *folder) []unit {
	hasAlbumSidecarChange := func(names []string) bool {
		for _, name := range names {
			if name == "album.nfo" || coverNames[stem(name)] {
				return true
			}
		}
		return false
	}
	if len(f.media) == 0 {
		if !f.fresh && f.rel != "" && hasAlbumSidecarChange(f.changed) {
			r.albumSidecars[f.rel] = true
		}
		return nil
	}
	folder := albumFolder(f.media[0].rel)
	if folder == "" {
		return nil
	}
	switch {
	case folder == f.rel:
		if f.fresh || !hasAlbumSidecarChange(f.changed) {
			return nil
		}
	case r.albumSidecars[folder]:
		delete(r.albumSidecars, folder)
		delete(r.albums, folder)
	default:
		return nil
	}
	tags, read := r.tags(f.media[0])
	if !read {
		return nil
	}
	d := tagDetails(tags)
	_, album, _ := r.album(f, folder, f.media[0], tags, d)
	album.Images = r.albumCover(f, folder, tags)
	album.Keys, album.ParentRow, album.ChildKey, album.RereadLocal = []db.ItemKey{albumFolderKey(r.path.ID, folder, d["album"])}, 0, "", true
	return []unit{{items: []db.ImportItem{album}}}
}

// musicUnits turns a music library's folder into artists, albums and tracks: from each file's
// tags first, and from Artist/Album/01 - Track otherwise. One file with a cue sheet is an
// album whose tracks each play their own part of it.
func (r *run) musicUnits(f *folder) []unit {
	versions := r.versions(f, func(file *found) (string, bool) { return file.rel, true })
	var units []unit
	if f.rel != "" && len(f.media) == 0 && len(f.changed) > 0 && !f.fresh {
		images := r.artistPictures(f.rel)
		if len(images) > 0 {
			units = append(units, unit{items: []db.ImportItem{{Kind: db.KindArtist,
				Keys: []db.ItemKey{db.FolderKey(r.path.ID, f.rel)}, Images: images, RereadLocal: true}}})
		}
	}
	// Prefetch audio tags concurrently with a small bound while keeping unit creation order deterministic.
	type musicWork struct {
		v      *version
		sheet  *found
		reread bool
		tags   audiotags.Tags
		read   bool
	}
	var work []musicWork
	for _, v := range versions {
		lead := v.parts[0]
		sheet := r.cueSheet(f, lead)
		// A file changed where it is was most likely retagged: its title is read again.
		reread := lead.state == changed && r.tagLed()
		if lead.state != added && !reread && !(lead.state == moved && !r.tagLed()) && !v.sideTouched() && (sheet == nil || sheet.state == same) {
			continue
		}
		work = append(work, musicWork{v: v, sheet: sheet, reread: reread})
	}
	if len(work) == 1 {
		work[0].tags, work[0].read = r.tags(work[0].v.parts[0])
	} else if len(work) > 1 {
		sem := make(chan struct{}, min(8, max(2, runtime.NumCPU()), len(work)))
		var wg sync.WaitGroup
		for i := range work {
			sem <- struct{}{}
			wg.Add(1)
			go func(i int) {
				defer func() { <-sem; wg.Done() }()
				work[i].tags, work[i].read = r.tags(work[i].v.parts[0])
			}(i)
		}
		wg.Wait()
	}
	for _, item := range work {
		if !item.read {
			continue
		}
		v, sheet, reread, tags := item.v, item.sheet, item.reread, item.tags
		lead := v.parts[0]
		d := tagDetails(tags)
		read := lead.reading
		folder := albumFolder(lead.rel)
		disc := firstNumber(number(d["disc"]), first(read.DiscNumbers), 1)
		artistItem, albumItem, artistGiven := r.album(f, folder, lead, tags, d)
		artist := artistItem.Title
		artistItem.Reread, albumItem.Reread = reread, reread
		// The album's picture: one beside its songs or in its parent album folder (for
		// multi-disc albums), else the one inside this song.
		albumItem.Images = r.albumCover(f, folder, tags)
		u := unit{files: v.files(), items: []db.ImportItem{artistItem, albumItem}}
		trackArtistNames := d.names("artists", "artist")
		if len(trackArtistNames) == 0 {
			trackArtistNames = []string{artist}
		}
		trackArtists := credits(db.RoleArtist, trackArtistNames)
		var chapters []localmetadata.Chapter
		for _, c := range tags.CueTracks {
			chapters = append(chapters, localmetadata.Chapter{Title: c.Title, Start: c.Start, End: c.End})
		}
		if sheet != nil {
			u.files = append(u.files, sheet)
			if raw, err := r.small(sheet.rel, 256<<10); err == nil {
				if fromSheet, err := localmetadata.CueTracks(raw, lead.entry.Name, stem(sheet.entry.Name) == stem(lead.entry.Name)); err == nil {
					chapters = fromSheet
				}
			}
		}
		if len(chapters) >= 2 {
			// A whole album in one file: each track plays from its start to the next one's.
			for n, chapter := range chapters {
				part := db.ImportPart{File: lead.ref(), StartMS: ms(chapter.Start)}
				if n+1 < len(chapters) {
					part.EndMS = ms(chapters[n+1].Start)
				} else if chapter.End > chapter.Start {
					part.EndMS = ms(chapter.End)
				}
				track := n + 1
				item := db.ImportItem{Kind: db.KindTrack, Title: firstOf(chapter.Title, fmt.Sprintf("Track %d", track)),
					Year: albumItem.Year, IndexNumber: &track, ParentIndex: &disc, ParentRow: 2, ChildKey: fmt.Sprintf("d%dt%d", disc, track),
					Keys: []db.ItemKey{db.FileKey(r.path.ID, lead.rel, track)}, Credits: trackArtists, Reread: reread,
					Versions: []db.ImportVersion{{Parts: []db.ImportPart{part}}}}
				given(&item, fieldIf(item.Year != 0, db.FieldYear), fieldIf(artistGiven, db.FieldCredits))
				u.items = append(u.items, item)
			}
			units = append(units, u)
			continue
		}
		stored, keys := r.stored(v, false, 0)
		name, _ := title(lead)
		track := db.ImportItem{Kind: db.KindTrack, Title: firstOf(d["title"], name), SortTitle: d["title_sort"], Year: albumItem.Year,
			ParentIndex: &disc, ParentRow: 2, Keys: keys, Credits: trackArtists, Versions: []db.ImportVersion{stored}, Reread: reread}
		given(&track, fieldIf(track.Year != 0, db.FieldYear), fieldIf(artistGiven, db.FieldCredits))
		track.Lyrics = tagLyrics(tags)
		if n := firstNumber(number(d["track"]), first(read.TrackNumbers), 0); n > 0 {
			track.IndexNumber, track.ChildKey = &n, fmt.Sprintf("d%dt%d", disc, n)
		} else {
			track.ChildKey = "track|" + fold(track.Title)
		}
		if id := d["musicbrainz_trackid"]; id != "" {
			track.ExternalIDs = []db.ExternalID{{Provider: "musicbrainz", ID: id}}
		}
		u.items = append(u.items, track)
		units = append(units, u)
	}
	return units
}

func (v *version) sideTouched() bool {
	for _, file := range v.side {
		if file.state != same {
			return true
		}
	}
	return false
}

func firstOf(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func firstNumber(values ...int) int {
	for _, value := range values {
		if value > 0 {
			return value
		}
	}
	return 0
}

// albumFolder is the folder an album has to itself: the file's folder, or the one above a
// disc folder. A file at the top of the library has none.
func albumFolder(rel string) string {
	dir := path.Dir(rel)
	if _, disc := naming.DiscFolder(path.Base(dir)); disc {
		dir = path.Dir(dir)
	}
	if dir == "." {
		return ""
	}
	return dir
}

// cueSheet is the cue sheet that describes an audio file: one with the file's name, or, for
// the only audio file of its folder, one with the folder's name.
func (r *run) cueSheet(f *folder, audio *found) *found {
	ix := f.index()
	if sheet := ix.cues[stem(audio.entry.Name)]; sheet != nil {
		return sheet
	}
	if len(f.media) == 1 {
		return ix.folderCue
	}
	return nil
}

// bookFolderOf is the folder an audiobook has to itself: the file's folder, or the one above
// a disc folder.
func bookFolderOf(rel string) string {
	dir := path.Dir(rel)
	if _, disc := naming.AudiobookDiscFolder(path.Base(dir)); disc {
		dir = path.Dir(dir)
	}
	if dir == "." {
		return ""
	}
	return dir
}

// audiobookUnits turns an audiobook library's folder into books. A book is everything in its
// folder, as one title whose files are its parts in order, including the files of its disc
// folders. A file at the top of the library is a book by itself. Details come from the first
// file's tags, then desc.txt and reader.txt, an OPF file and Audiobookshelf's metadata.json,
// each over the one before; the folders (Author/Series/Book) fill in what is still unknown.
func (r *run) audiobookUnits(f *folder) []unit {
	if len(f.media) == 0 {
		// A folder above disc folders holds the book's pictures and no media: a change to
		// them reads the book again from its first disc folder, which the walk reaches next.
		if len(f.changed) > 0 && !f.fresh && f.rel != "" {
			r.bookPictures[f.rel] = true
		}
		return nil
	}
	book := bookFolderOf(f.media[0].rel)
	if book == "" {
		var units []unit
		for _, file := range f.media {
			if file.state == added || file.state == changed && r.tagLed() || file.state == moved && !r.tagLed() {
				units = append(units, r.audiobook(f, "", []*found{file}, nil)...)
			}
		}
		return units
	}
	touched := r.bookPictures[book]
	delete(r.bookPictures, book)
	for _, file := range f.files {
		touched = touched || file.state == added || file.state == changed && (file.role != db.FileMedia || r.tagLed()) || file.state == moved && !r.tagLed()
	}
	if !touched {
		return nil
	}
	// The book's files stored by earlier folders of this scan or by earlier scans come first
	// or after, by path: "Disc 1" before "Disc 2".
	parts := append([]*found(nil), f.media...)
	var earlier []db.FileRef
	if err := r.flush(); err != nil {
		return nil
	}
	for _, dir := range r.bookFolders(book, f.rel) {
		stored, err := r.s.DB.Folder(r.ctx, r.path.ID, dir)
		if err != nil || !stored.Known {
			continue
		}
		for name, file := range stored.Files {
			if file.Role == db.FileMedia && !file.Missing {
				earlier = append(earlier, db.FileRef{Dir: dir, Name: name})
			}
		}
	}
	return r.audiobook(f, book, parts, earlier)
}

// listedArtwork are the pictures in a folder other than the one being scanned.
func (r *run) listedArtwork(dir string) []*found {
	if r.s.Pictures == nil {
		return nil
	}
	entries, _ := r.src.List(r.ctx, dir)
	var files []*found
	for _, e := range entries {
		if !e.Dir && role(r.lib.Kind, e.Name) == db.FileArtwork {
			files = append(files, &found{entry: e, rel: path.Join(dir, e.Name), role: db.FileArtwork, state: added})
		}
	}
	return files
}

// bookFolders are the other folders that hold a book's files: the book's folder and its disc
// folders, without the one being scanned.
func (r *run) bookFolders(book, scanning string) []string {
	var out []string
	if book != scanning {
		out = append(out, book)
	}
	entries, err := r.src.List(r.ctx, book)
	if err != nil {
		return out
	}
	for _, e := range entries {
		if _, disc := naming.AudiobookDiscFolder(e.Name); e.Dir && disc && path.Join(book, e.Name) != scanning {
			out = append(out, path.Join(book, e.Name))
		}
	}
	return out
}

// audiobook is one book, or nothing when the file that names it cannot be read now.
func (r *run) audiobook(f *folder, book string, here []*found, elsewhere []db.FileRef) []unit {
	lead := here[0]
	for _, candidate := range here[1:] {
		if natural(candidate.rel) < natural(lead.rel) {
			lead = candidate
		}
	}
	tags, read := r.tags(lead)
	if !read {
		return nil
	}
	d := tagDetails(tags)
	var chapters []localmetadata.Chapter
	if book != "" && r.lib.Options.Depth != db.DepthFiles {
		for _, name := range []string{"desc.txt", "reader.txt", "metadata.opf", "metadata.json"} {
			raw, err := r.small(path.Join(book, name), 256<<10)
			if err != nil {
				continue
			}
			var more map[string]string
			switch name {
			case "metadata.opf":
				more, err = localmetadata.OPF(raw)
			case "metadata.json":
				more, chapters, err = localmetadata.Audiobookshelf(raw)
			default:
				more, err = localmetadata.BookText(name, raw)
			}
			if err == nil {
				d.overlay(more)
			}
		}
	}
	folders := naming.ReadAudiobookFolder(lead.rel)
	name, _ := title(lead)
	bookTitle := firstOf(d["album"], folders.Title, d["title"], name)
	authors := d.names("authors", "author")
	if len(authors) == 0 {
		authors = d.names("album_artists", "album_artist")
	}
	if len(authors) == 0 {
		authors = d.names("artists", "artist")
	}
	if len(authors) == 0 && folders.Author != "" {
		authors = []string{folders.Author}
	}
	narrators := d.names("narrators", "narrator")
	if len(narrators) == 0 {
		narrators = folders.Narrators
	}
	year := d.year()
	if year == 0 {
		year, _ = strconv.Atoi(folders.Year)
	}
	item := db.ImportItem{Kind: db.KindAudiobook, Title: bookTitle, Year: year, Summary: d["description"], Tags: genreTags(d),
		Credits: append(credits(db.RoleAuthor, authors), credits(db.RoleNarrator, narrators)...),
		Keys:    []db.ItemKey{{Kind: db.KeyName, Key: "audiobook|" + fold(bookTitle) + "|" + fold(strings.Join(authors, ","))}}}
	given(&item, fieldIf(d["album"] != "" || folders.Title == "" && d["title"] != "", db.FieldTitle), fieldIf(d.year() > 0, db.FieldYear),
		fieldIf(d["description"] != "", db.FieldSummary), fieldIf(len(item.Tags) > 0, db.FieldGenres),
		fieldIf(len(d.names("authors", "author"))+len(d.names("album_artists", "album_artist"))+len(d.names("artists", "artist")) > 0, db.FieldCredits))
	// A first file changed where it is was most likely retagged: the book is read again.
	item.Reread = lead.state == changed && r.tagLed()
	for _, scheme := range []string{"asin", "isbn"} {
		if id := firstOf(d[scheme]); id != "" {
			item.ExternalIDs = append(item.ExternalIDs, db.ExternalID{Provider: scheme, ID: id})
		}
	}
	if folders.ASIN != "" && d["asin"] == "" {
		item.ExternalIDs = append(item.ExternalIDs, db.ExternalID{Provider: "asin", ID: folders.ASIN})
	}
	if book != "" {
		item.Keys = append(item.Keys, db.FolderKey(r.path.ID, book))
	}
	if book != "" && book != f.rel {
		// The book is in disc folders: its pictures are in the folder above them.
		item.Images = r.pictures(r.listedArtwork(book), "", 0, true, false)
	}
	if len(item.Images) == 0 {
		item.Images = r.cover(f, book != "" && book == f.rel, tags)
	}

	// The parts in order: by path, which puts disc folders and numbered files right.
	refs := append([]db.FileRef(nil), elsewhere...)
	u := unit{}
	for _, file := range here {
		refs = append(refs, file.ref())
		u.files = append(u.files, file)
	}
	sort.Slice(refs, func(a, b int) bool {
		return natural(path.Join(refs[a].Dir, refs[a].Name)) < natural(path.Join(refs[b].Dir, refs[b].Name))
	})
	version := db.ImportVersion{}
	var fileKeys []db.ItemKey
	for _, ref := range refs {
		version.Parts = append(version.Parts, db.ImportPart{File: ref})
		fileKeys = append(fileKeys, db.FileKey(r.path.ID, path.Join(ref.Dir, ref.Name), 0))
	}
	item.Keys = append(fileKeys, item.Keys...)
	// Chapters: a cue sheet named after a single file, else Audiobookshelf's, else the file's own.
	if len(refs) == 1 {
		if sheet := r.cueSheet(f, lead); sheet != nil {
			u.files = append(u.files, sheet)
			if raw, err := r.small(sheet.rel, 256<<10); err == nil {
				if fromSheet, err := localmetadata.CueTracks(raw, lead.entry.Name, true); err == nil && len(fromSheet) > 0 {
					chapters = fromSheet
				}
			}
		}
		if len(chapters) == 0 {
			for _, c := range tags.Chapters {
				chapters = append(chapters, localmetadata.Chapter{Title: c.Title, Start: c.Start, End: c.End})
			}
		}
	}
	for n, chapter := range chapters {
		end := chapter.End
		if end <= chapter.Start && n+1 < len(chapters) {
			end = chapters[n+1].Start
		}
		if end < chapter.Start {
			end = chapter.Start
		}
		version.Markers = append(version.Markers, db.Marker{Kind: db.MarkerChapter, Source: db.MarkerFromFile,
			StartMS: *ms(chapter.Start), EndMS: *ms(end), Title: chapter.Title})
	}
	item.Versions = []db.ImportVersion{version}
	if series := firstOf(d["series"], folders.Series); series != "" {
		// A series is a title of its own that its books belong to.
		seriesKey := db.ItemKey{Kind: db.KeyName, Key: "series|" + fold(series)}
		item.ExtraOf, item.ExtraKind = []db.ItemKey{seriesKey}, db.RelationSeriesMember
		if position := number(firstOf(d["series_position"], folders.Sequence)); position > 0 {
			item.IndexNumber = &position
		}
		u.items = append(u.items, db.ImportItem{Kind: db.KindSeries, Title: series, Keys: []db.ItemKey{seriesKey}})
	}
	u.items = append(u.items, item)
	return []unit{u}
}

// natural pads the numbers in a path so "Part 2" sorts before "Part 10".
func natural(s string) string {
	var out strings.Builder
	digits := 0
	flush := func(end int) {
		if digits > 0 {
			out.WriteString(strings.Repeat("0", max(0, 8-digits)))
			out.WriteString(s[end-digits : end])
			digits = 0
		}
	}
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			digits++
			continue
		}
		flush(i)
		out.WriteByte(s[i])
	}
	flush(len(s))
	return strings.ToLower(out.String())
}

// albumFolderKey is the key that finds an album by its folder: the folder alone where the
// tags name no album, else the folder and the album's name.
func albumFolderKey(pathID int64, folder, album string) db.ItemKey {
	key := db.FolderKey(pathID, folder)
	if album != "" {
		key.Key += "|" + fold(album)
	}
	return key
}

// albumCover returns the album's cover artwork: from the current folder when the album's
// songs live directly in it, from the parent album folder when the songs live in disc
// subfolders (Artist/Album/Disc 1/01.flac -> Artist/Album/cover.jpg), else embedded art.
func (r *run) albumCover(f *folder, folder string, tags audiotags.Tags) []db.ImportImage {
	if folder != "" && folder != f.rel {
		if cover := r.albumLocal(folder, nil).cover; len(cover) > 0 {
			return cover
		}
	}
	return r.cover(f, folder == f.rel, tags)
}

// cover is the picture of an album or a book: a picture file in its own folder when own says
// the folder being scanned is that folder, else the front cover inside the audio file. The
// folder's picture files are read once for the folder, however many songs it holds.
func (r *run) cover(f *folder, own bool, tags audiotags.Tags) []db.ImportImage {
	if own {
		if found := r.ownPictures(f); len(found) > 0 {
			return found
		}
	}
	if r.s.Pictures == nil || len(tags.Pictures) == 0 {
		return nil
	}
	// Type 3 is the front cover; without one the first picture stands for the album.
	picture := tags.Pictures[0]
	for _, each := range tags.Pictures {
		if each.Type == 3 {
			picture = each
			break
		}
	}
	return r.songCover(f, picture.Data)
}
