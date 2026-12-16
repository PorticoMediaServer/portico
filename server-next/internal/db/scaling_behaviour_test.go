package db_test

import (
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/seed"
)

func libraryOf(t *testing.T, l *library, kind string) db.Library {
	t.Helper()
	for _, lib := range l.libs {
		if lib.Kind == kind {
			return lib
		}
	}
	t.Fatalf("the test library has no %s library", kind)
	return db.Library{}
}

// The lists by file size and by own state, the resolution counts, the people of a library
// and the next-episode walk all read a copy kept beside the row they sort or count. Each
// copy must still say what its source says after everything that changes the source: an
// import, a version going missing, a split, a merge, and a change of rating.
func TestStoredCopiesFollowWhatTheyCopy(t *testing.T) {
	t.Parallel()
	items, stateItems := 1500, 400
	if db.RaceEnabled {
		items, stateItems = 600, 150
	}
	l := newLibrary(t, items)
	if _, err := seed.State(ctx, l.d, l.viewers, stateItems, 7); err != nil {
		t.Fatal(err)
	}
	check := func(when string) {
		t.Helper()
		wrong, set, err := db.CopiesNotKept(l.d)
		if err != nil {
			t.Fatal(err)
		}
		for name, bad := range wrong {
			if bad != 0 || set[name] == 0 {
				t.Fatalf("%s: %d rows of %s do not say what they copy; %d rows hold one at all", when, bad, name, set[name])
			}
		}
	}
	check("after the import")
	films := libraryOf(t, l, db.LibraryMovies)
	gone, split := false, false
	for _, film := range everything(t, l.d, l.all, db.ItemQuery{Library: films.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 200}) {
		detail, err := l.d.Item(ctx, l.all, film.PublicID)
		if err != nil {
			t.Fatal(err)
		}
		if len(detail.Versions) != 2 {
			continue
		}
		if !gone {
			if _, err := db.VersionGone(l.d, detail.Versions[0].PublicID); err != nil {
				t.Fatal(err)
			}
			gone = true
			check("after a version's file went missing")
			continue
		}
		if _, err := l.d.SplitVersion(ctx, detail.Versions[1].PublicID); err != nil {
			t.Fatal(err)
		}
		split = true
		check("after a version was split off")
		break
	}
	if !gone || !split {
		t.Fatal("the test library has fewer than two films with two versions")
	}
	shows := everything(t, l.d, l.all, db.ItemQuery{Library: libraryOf(t, l, db.LibraryShows).PublicID, Kinds: []db.ItemKind{db.KindShow}, Limit: 200})
	if len(shows) < 2 {
		t.Fatal("the test library has fewer than two shows")
	}
	for n := 0; n+1 < len(shows); n += 2 {
		if err := l.d.MergeItems(ctx, shows[n].PublicID, shows[n+1].PublicID); err != nil {
			t.Fatal(err)
		}
	}
	check("after shows were merged")
	// A film's rating changes: its credits carry the new age.
	film := everything(t, l.d, l.all, db.ItemQuery{Library: films.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 200})[0]
	doc, err := l.d.MetadataDocument(ctx, film.PublicID)
	if err != nil {
		t.Fatal(err)
	}
	rating := "NC-17"
	if doc.Fields[db.FieldContentRating] == rating {
		rating = "G"
	}
	if _, err := l.d.EditMetadata(ctx, film.PublicID, doc.Revision, db.MetadataEdit{ContentRating: &rating}); err != nil {
		t.Fatal(err)
	}
	check("after a film's rating was changed")
}

// The resolution counts are read from a column on each title. They must be the totals the
// resolution filter gives, title by title: a film with a 4K and a 1080p version counts in both.
func TestResolutionCountsAreTheFiltersTotals(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 1500)
	films := libraryOf(t, l, db.LibraryMovies)
	q := db.ItemQuery{Library: films.PublicID, Kinds: []db.ItemKind{db.KindMovie}}
	values, err := l.d.Facets(ctx, l.all, q, db.FacetResolution)
	if err != nil {
		t.Fatal(err)
	}
	if len(values) < 2 {
		t.Fatalf("the films have %d resolutions; the test needs several", len(values))
	}
	sum := 0
	for _, value := range values {
		filtered := q
		filtered.Resolution, filtered.Limit, filtered.WithTotal = value.Value, 1, true
		page, err := l.d.Items(ctx, l.all, filtered)
		if err != nil {
			t.Fatal(err)
		}
		if page.Total != value.Count {
			t.Errorf("%s: counted %d, and the filter lists %d", value.Value, value.Count, page.Total)
		}
		sum += value.Count
	}
	all := q
	all.Limit, all.WithTotal = 1, true
	page, err := l.d.Items(ctx, l.all, all)
	if err != nil {
		t.Fatal(err)
	}
	if sum <= page.Total {
		t.Fatalf("the counts add up to %d over %d films: no film counted in two resolutions, so the test proves nothing", sum, page.Total)
	}
}

// A whole library sorted by the viewer's own state is read from the state's side. It must
// list the same titles in the same order, page by page and in both directions, as the same
// list read the ordinary way: a year filter that leaves nothing out makes it that.
func TestOwnStateSortsListTheSameEitherWay(t *testing.T) {
	t.Parallel()
	items, stateItems := 1500, 600
	if db.RaceEnabled {
		items, stateItems = 600, 200
	}
	l := newLibrary(t, items)
	if _, err := seed.State(ctx, l.d, l.viewers, stateItems, 7); err != nil {
		t.Fatal(err)
	}
	films := libraryOf(t, l, db.LibraryMovies)
	all := everything(t, l.d, l.all, db.ItemQuery{Library: films.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 200})
	for n, film := range all {
		if n%3 == 0 {
			stars := 1 + n%10
			if _, _, err := l.d.SetState(ctx, l.all, film.PublicID, db.StateEdit{Rating: &stars}); err != nil {
				t.Fatal(err)
			}
		}
	}
	ids := func(items []db.Item) []string {
		out := make([]string, len(items))
		for n, item := range items {
			out[n] = item.PublicID
		}
		return out
	}
	for _, sort := range []string{db.SortPlayCount, db.SortLastPlayed, db.SortUserRating} {
		for _, desc := range []bool{false, true} {
			q := db.ItemQuery{Library: films.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Sort: sort, Desc: desc, Limit: 37}
			fromState := ids(everything(t, l.d, l.all, q))
			q.YearFrom = 1
			ordinary := ids(everything(t, l.d, l.all, q))
			if len(fromState) != len(all) {
				t.Fatalf("%s desc=%v: %d of %d films listed", sort, desc, len(fromState), len(all))
			}
			if !slices.Equal(fromState, ordinary) {
				t.Errorf("%s desc=%v: the list read from the state's side is not the ordinary list", sort, desc)
			}
		}
	}
}

// scanLibrary is a library with files in folders, written the way a scan writes them.
type scanLibrary struct {
	d   *db.DB
	lib db.Library
}

func newScanLibrary(t testing.TB, name string, d *db.DB, folders map[string]int) scanLibrary {
	t.Helper()
	lib, err := d.CreateLibrary(ctx, name, db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	batch := db.ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1}
	// A folder comes after the one it is in: the library's own folder first, then by path.
	names := []string{""}
	for folder := range folders {
		if folder != "" {
			names = append(names, folder)
		}
	}
	slices.Sort(names)
	for _, folder := range names {
		batch.Dirs = append(batch.Dirs, db.ImportDir{RelPath: folder})
		for n := range folders[folder] {
			ref := db.FileRef{Dir: folder, Name: fmt.Sprintf("Film %04d (2001).mkv", n)}
			title := fmt.Sprintf("%s %s %04d", name, folder, n)
			batch.Files = append(batch.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: int64(1000 + n), ModifiedNS: int64(n + 1), Unprobed: true})
			batch.Items = append(batch.Items, db.ImportItem{Kind: db.KindMovie, Title: title, Year: 2001,
				Keys:     []db.ItemKey{{Kind: db.KeyName, Key: title}},
				Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}}})
		}
	}
	if _, err := d.Import(ctx, batch); err != nil {
		t.Fatal(err)
	}
	return scanLibrary{d, lib}
}

func openScaling(t testing.TB) *db.DB {
	t.Helper()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	return d
}

// Scan all files forgets what every file of the library was read as, in steps that each
// start after the last: all of them, however many steps it takes, and no other library's.
func TestForgetProbesClearsTheLibraryAndNoOther(t *testing.T) {
	t.Parallel()
	d := openScaling(t)
	one := newScanLibrary(t, "One", d, map[string]int{"a": 700, "b": 650})
	two := newScanLibrary(t, "Two", d, map[string]int{"a": 30})
	db.Exec(t, d, `UPDATE files SET probed_at = 5`)
	if err := d.ForgetProbes(ctx, one.lib.ID); err != nil {
		t.Fatal(err)
	}
	read := func(lib db.Library) int {
		return db.Count(t, d, `SELECT count(*) FROM files f JOIN directories d ON d.id = f.directory_id JOIN library_paths p ON p.id = d.library_path_id
			WHERE p.library_id = ? AND f.probed_at IS NOT NULL`, lib.ID)
	}
	if left := read(one.lib); left != 0 {
		t.Fatalf("%d of the library's 1350 files are still marked as read", left)
	}
	if kept := read(two.lib); kept != 30 {
		t.Fatalf("the other library has %d of its 30 files marked as read", kept)
	}
}

// A folder that is gone takes its files and the folders under it, in steps: all of them,
// and nothing of the folder beside it whose name begins with its name.
func TestMarkFolderGoneTakesTheFolderAndWhatIsUnderIt(t *testing.T) {
	t.Parallel()
	d := openScaling(t)
	l := newScanLibrary(t, "Films", d, map[string]int{"": 3, "Films": 320, "Films/More": 310, "Films/More/Deep": 5, "Films (old)": 7, "Films-other": 4, "Films0": 2})
	if err := d.MarkFolderGone(ctx, l.lib.ID, l.lib.Paths[0].ID, "Films"); err != nil {
		t.Fatal(err)
	}
	present := func(folder string) int {
		return db.Count(t, d, `SELECT count(*) FROM files f JOIN directories d ON d.id = f.directory_id
			WHERE d.rel_path = ? AND f.missing_since_at IS NULL`, folder)
	}
	for folder, want := range map[string]int{"": 3, "Films": 0, "Films/More": 0, "Films/More/Deep": 0, "Films (old)": 7, "Films-other": 4, "Films0": 2} {
		if got := present(folder); got != want {
			t.Errorf("%q has %d files present, want %d", folder, got, want)
		}
	}
	if missing := db.Count(t, d, `SELECT count(*) FROM files WHERE missing_since_at IS NOT NULL`); missing != 635 {
		t.Errorf("%d files are marked missing, want the 635 under the folder", missing)
	}
	if available := db.Count(t, d, `SELECT count(*) FROM items WHERE available = 1`); available != 16 {
		t.Errorf("%d titles are still available, want the 16 outside the folder", available)
	}
}

// The candidates for "this file moved" are read for a folder's new files together: each size
// and time gets its own, at most three of them, and only this library's.
func TestSameFilesAnswersEachStamp(t *testing.T) {
	t.Parallel()
	d := openScaling(t)
	l := newScanLibrary(t, "Films", d, map[string]int{"a": 5, "b": 5, "c": 5, "d": 5})
	other := newScanLibrary(t, "Other", d, map[string]int{"a": 5})
	// Every folder's file n has the same size and time: four candidates for each stamp.
	stamps := []db.FileStamp{{Size: 1000, ModifiedNS: 1}, {Size: 1003, ModifiedNS: 4}, {Size: 1000, ModifiedNS: 1}, {Size: 77, ModifiedNS: 77}}
	found, err := d.SameFiles(ctx, l.lib.ID, stamps)
	if err != nil {
		t.Fatal(err)
	}
	for _, stamp := range stamps[:2] {
		if len(found[stamp]) != 3 {
			t.Errorf("%+v: %d candidates, want 3 of the 4", stamp, len(found[stamp]))
		}
		for _, place := range found[stamp] {
			if place.PathID != l.lib.Paths[0].ID {
				t.Errorf("%+v: a candidate from another library: %+v", stamp, place)
			}
		}
	}
	if len(found[stamps[3]]) != 0 {
		t.Errorf("a size and time no file has found %+v", found[stamps[3]])
	}
	_ = other
	if has, err := d.HasMediaFiles(ctx, l.lib.ID); err != nil || !has {
		t.Fatalf("a library with files: %v, %v", has, err)
	}
	empty, err := d.CreateLibrary(ctx, "Empty", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if has, err := d.HasMediaFiles(ctx, empty.ID); err != nil || has {
		t.Fatalf("a library without files: %v, %v", has, err)
	}
}

// A file read for the first time is announced, so an open app shows its length and tracks.
// Read again and found exactly as it was, it is not: Scan all files would otherwise send
// every app and the search index to read the whole library again for nothing.
func TestProbeFoundUnchangedIsNotAnnounced(t *testing.T) {
	t.Parallel()
	d := openScaling(t)
	l := newScanLibrary(t, "Films", d, map[string]int{"a": 3})
	files, err := d.UnprobedFiles(ctx, l.lib.ID, 0, 10)
	if err != nil || len(files) != 3 {
		t.Fatalf("unread files: %d, %v", len(files), err)
	}
	probe := func(durationMS int64) []db.Probe {
		var out []db.Probe
		for _, file := range files {
			out = append(out, db.Probe{FileID: file.ID, Size: file.Size, ModifiedNS: file.ModifiedNS, Container: "matroska", DurationMS: durationMS,
				Streams:  []db.Stream{{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080}, {Kind: db.StreamAudio, Codec: "aac", Channels: 2}},
				Chapters: []db.Marker{{StartMS: 0, EndMS: 1000, Title: "One"}}})
		}
		return out
	}
	announced := func() int {
		return db.Count(t, d, `SELECT count(*) FROM changes WHERE topic = ? AND op = ?`, db.TopicItem, db.OpUpdated)
	}
	before := announced()
	if err := d.StoreProbes(ctx, probe(60_000)); err != nil {
		t.Fatal(err)
	}
	first := announced()
	if first-before != 3 {
		t.Fatalf("the first reading announced %d of the 3 titles", first-before)
	}
	time.Sleep(2 * time.Millisecond) // a later clock, so only what was read can differ
	if err := d.StoreProbes(ctx, probe(60_000)); err != nil {
		t.Fatal(err)
	}
	if again := announced(); again != first {
		t.Fatalf("a reading that found nothing changed announced %d titles", again-first)
	}
	if err := d.StoreProbes(ctx, probe(61_000)); err != nil {
		t.Fatal(err)
	}
	if changed := announced(); changed-first != 3 {
		t.Fatalf("a reading that found another length announced %d of the 3 titles", changed-first)
	}
}
