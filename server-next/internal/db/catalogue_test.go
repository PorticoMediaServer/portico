package db_test

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/seed"
	"github.com/PorticoMediaServer/portico/server-next/internal/sorttext"
)

var ctx = context.Background()

type libraryTemplate struct {
	dir     string
	viewers []db.Viewer
}

type libraryTemplateEntry struct {
	once sync.Once
	tpl  libraryTemplate
	err  error
}

var (
	libraryTemplatesMu  sync.Mutex
	libraryTemplateRoot string
	libraryTemplates    = map[int]*libraryTemplateEntry{}
)

func TestMain(m *testing.M) {
	code := m.Run()
	if libraryTemplateRoot != "" {
		_ = os.RemoveAll(libraryTemplateRoot)
	}
	os.Exit(code)
}

func copyDBDir(t *testing.T, srcDir, dstDir string) {
	t.Helper()
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		data, err := os.ReadFile(filepath.Join(srcDir, entry.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dstDir, entry.Name()), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func getLibraryTemplate(t *testing.T, items int) libraryTemplate {
	t.Helper()
	libraryTemplatesMu.Lock()
	if libraryTemplateRoot == "" {
		root, err := os.MkdirTemp("", "portico-db-test-tpl-*")
		if err != nil {
			libraryTemplatesMu.Unlock()
			t.Fatal(err)
		}
		libraryTemplateRoot = root
	}
	root := libraryTemplateRoot
	entry := libraryTemplates[items]
	if entry == nil {
		entry = &libraryTemplateEntry{}
		libraryTemplates[items] = entry
	}
	libraryTemplatesMu.Unlock()

	entry.once.Do(func() {
		tplDir := filepath.Join(root, strconv.Itoa(items))
		if err := os.MkdirAll(tplDir, 0o700); err != nil {
			entry.err = err
			return
		}
		d, err := db.Open(ctx, filepath.Join(tplDir, "main.db"))
		if err != nil {
			entry.err = err
			return
		}
		d.SkipDiskSync()
		if _, err := seed.Import(ctx, d, seed.Config{Seed: 7, Items: items}, nil); err != nil {
			d.Close()
			entry.err = err
			return
		}
		viewers, err := seed.Profiles(ctx, d, 10)
		if err != nil {
			d.Close()
			entry.err = err
			return
		}
		if err := d.Close(); err != nil {
			entry.err = err
			return
		}
		entry.tpl = libraryTemplate{dir: tplDir, viewers: viewers}
	})
	if entry.err != nil {
		t.Fatal(entry.err)
	}
	return entry.tpl
}

// library is a small seeded database with ten profiles, three of them restricted.
type library struct {
	d       *db.DB
	cfg     seed.Config
	viewers []db.Viewer
	all     db.Viewer // sees everything
	libs    []db.Library
}

func raceItems(n, underRace int) int {
	if db.RaceEnabled {
		return underRace
	}
	return n
}

func newLibrary(t *testing.T, items int) *library {
	t.Helper()
	tpl := getLibraryTemplate(t, items)
	dir := t.TempDir()
	copyDBDir(t, tpl.dir, dir)
	d, err := db.Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	d.SkipDiskSync()
	t.Cleanup(func() { d.Close() })
	viewers := slices.Clone(tpl.viewers)
	l := &library{d: d, cfg: seed.Config{Seed: 7, Items: items}, viewers: viewers, all: viewers[0]}
	if l.libs, err = d.Libraries(ctx, l.all); err != nil || len(l.libs) != 4 {
		t.Fatalf("libraries: %d, %v", len(l.libs), err)
	}
	return l
}

// everything pages through a whole list and fails if a row repeats.
func everything(t *testing.T, d *db.DB, v db.Viewer, q db.ItemQuery) []db.Item {
	t.Helper()
	var out []db.Item
	seen := map[string]bool{}
	for {
		page, err := d.Items(ctx, v, q)
		if err != nil {
			t.Fatalf("%+v: %v", q, err)
		}
		for _, item := range page.Items {
			if seen[item.PublicID] {
				t.Fatalf("%+v: %s (%s) was sent twice", q, item.PublicID, item.Title)
			}
			seen[item.PublicID] = true
		}
		out = append(out, page.Items...)
		if page.NextCursor == "" {
			return out
		}
		q.Cursor = page.NextCursor
	}
}

// The seeder's output passes SQLite's checks, holds the awkward cases it promises, and
// importing the same tree again writes nothing: every folder, file and item is found by its key.
func TestImportIsSoundAndRepeatable(t *testing.T) {
	t.Parallel()
	items, stateItems, minStateRows := 3000, 300, 2000
	if db.RaceEnabled {
		items, stateItems, minStateRows = 1500, 150, 1000
	}
	l := newLibrary(t, items)
	if rows, err := seed.State(ctx, l.d, l.viewers, stateItems, 7); err != nil || rows < minStateRows {
		t.Fatalf("seeding state wrote %d rows: %v", rows, err)
	}
	if err := l.d.Check(ctx); err != nil {
		t.Fatal(err)
	}
	again, err := seed.Import(ctx, l.d, l.cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	if again.RowsWritten != 0 || again.ItemsNew != 0 || again.FilesNew != 0 || again.FilesChanged != 0 || again.Files == 0 {
		t.Fatalf("a second import of the same tree changed something: %+v", again)
	}

	var twoVersions, split, twoEpisodes, cue bool
	shared := map[int64]int{} // how many items play a range of the same file
	for _, lib := range l.libs {
		for _, item := range everything(t, l.d, l.all, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{seed.LeafKind(lib.Kind)}, Limit: 200}) {
			detail, err := l.d.Item(ctx, l.all, item.PublicID)
			if err != nil {
				t.Fatal(err)
			}
			if len(detail.Versions) == 0 || len(detail.Versions[0].Parts) == 0 {
				t.Fatalf("%s %q has nothing to play", item.Kind, item.Title)
			}
			twoVersions = twoVersions || len(detail.Versions) == 2
			split = split || len(detail.Versions[0].Parts) == 2
			if part := detail.Versions[0].Parts[0]; part.StartMS != nil {
				shared[part.FileID]++
				twoEpisodes = twoEpisodes || item.Kind == db.KindEpisode && shared[part.FileID] == 2
				cue = cue || item.Kind == db.KindTrack && shared[part.FileID] > 2
			}
		}
	}
	if !twoVersions || !split || !twoEpisodes || !cue {
		t.Fatalf("missing a case: two versions %v, split film %v, two episodes in a file %v, cue album %v", twoVersions, split, twoEpisodes, cue)
	}
}

// Every sort, in both directions, sends each row exactly once, in order, and the total is the
// real count. Films without a release date come last either way.
func TestPagingSendsEveryRowOnceInOrder(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, raceItems(1500, 600))
	films := l.libs[0].PublicID
	want := len(everything(t, l.d, l.all, db.ItemQuery{Library: films, Kinds: []db.ItemKind{db.KindMovie}, Limit: 200}))
	if want != l.cfg.Leaves(db.LibraryMovies) {
		t.Fatalf("%d films listed, %d made", want, l.cfg.Leaves(db.LibraryMovies))
	}
	for _, sort := range []string{db.SortTitle, db.SortAdded, db.SortYear, db.SortRelease} {
		for _, desc := range []bool{false, true} {
			q := db.ItemQuery{Library: films, Kinds: []db.ItemKind{db.KindMovie}, Sort: sort, Desc: desc, Limit: 37, WithTotal: true}
			page, err := l.d.Items(ctx, l.all, q)
			if err != nil {
				t.Fatal(err)
			}
			rows := everything(t, l.d, l.all, q)
			if len(rows) != want || page.Total != want {
				t.Errorf("sort %s desc %v: %d rows, total %d, want %d", sort, desc, len(rows), page.Total, want)
			}
			key := func(i db.Item) int64 {
				switch sort {
				case db.SortAdded:
					return i.AddedAt
				case db.SortYear:
					return int64(i.Year)
				}
				return 0
			}
			undated := false
			for n := 1; n < len(rows); n++ {
				if a, b := key(rows[n-1]), key(rows[n]); !desc && a > b || desc && a < b {
					t.Fatalf("sort %s desc %v: row %d is out of order", sort, desc, n)
				}
				if sort == db.SortRelease {
					if undated && rows[n].ReleaseDate != "" {
						t.Fatalf("sort release desc %v: a dated film came after an undated one", desc)
					}
					undated = undated || rows[n].ReleaseDate == ""
				}
			}
		}
	}
	// A season lists its episodes in episode order by default.
	shows := everything(t, l.d, l.all, db.ItemQuery{Library: l.libs[1].PublicID, Kinds: []db.ItemKind{db.KindShow}})
	seasons := everything(t, l.d, l.all, db.ItemQuery{Parent: shows[0].PublicID})
	episodes := everything(t, l.d, l.all, db.ItemQuery{Parent: seasons[0].PublicID, Limit: 4})
	for n, episode := range episodes {
		if episode.IndexNumber == nil || *episode.IndexNumber != n+1 {
			t.Fatalf("episode %d of the first season is numbered %v", n+1, episode.IndexNumber)
		}
	}
}

var ratingAges = map[string]int{"G": 0, "PG": 8, "PG-13": 13, "R": 17, "NC-17": 18}

// A restricted profile never receives a restricted title: not in a list, a total, a detail, a
// person's page or a person's count, over a few thousand random queries. What each profile may
// see is worked out here from what the unrestricted profile sees, not by the query under test.
func TestRestrictedProfileNeverReceivesARestrictedTitle(t *testing.T) {
	defer db.SetRareTag(2000)
	l := newLibrary(t, 3000)
	byRating, byLibrary := l.viewers[9], l.viewers[8]
	// One show suitable for 13 has every episode rated R on its own, as an NFO file can say.
	// A profile limited to 13 must then not meet the show or its seasons either.
	emptyShow, adult := "", 17
	for _, lib := range l.libs {
		if lib.Kind != db.LibraryShows {
			continue
		}
		for _, show := range everything(t, l.d, byRating, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindShow}, Limit: 200}) {
			episodes := everything(t, l.d, l.all, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindEpisode}, Limit: 200})
			for _, episode := range episodes {
				if episode.RootID == show.ID {
					if err := l.d.ApplyDetails(ctx, db.Background, episode.ID, db.ItemDetails{ContentRating: "R", RatingAge: &adult}); err != nil {
						t.Fatal(err)
					}
				}
			}
			emptyShow = show.PublicID
			break
		}
	}
	if emptyShow == "" {
		t.Fatal("the test library has no show a profile limited to 13 may see")
	}

	type fact struct {
		item    db.Item
		library string
		rating  string
		labels  []string
		people  []string
		genres  []string        // its own and those of the title it belongs to
		under   map[string]bool // for a show, season, artist or album: the playable titles in it
	}
	type listedItem struct {
		libKind string
		item    db.Item
	}
	var allListed []listedItem
	for _, lib := range l.libs {
		for _, kind := range []db.ItemKind{db.KindMovie, db.KindShow, db.KindSeason, db.KindEpisode, db.KindArtist, db.KindAlbum, db.KindTrack, db.KindBook} {
			for _, item := range everything(t, l.d, l.all, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{kind}, Limit: 200}) {
				allListed = append(allListed, listedItem{libKind: lib.Kind, item: item})
			}
		}
	}
	details := make([]db.ItemDetail, len(allListed))
	detailErrs := make([]error, len(allListed))
	detailWorkers := max(1, min(4, runtime.GOMAXPROCS(0)))
	var detailWG sync.WaitGroup
	for w := range detailWorkers {
		detailWG.Add(1)
		go func(worker int) {
			defer detailWG.Done()
			for i := worker; i < len(allListed); i += detailWorkers {
				details[i], detailErrs[i] = l.d.Item(ctx, l.all, allListed[i].item.PublicID)
			}
		}(w)
	}
	detailWG.Wait()

	facts := map[string]*fact{}
	var ids, people []string
	for i, entry := range allListed {
		if detailErrs[i] != nil {
			t.Fatal(detailErrs[i])
		}
		item := entry.item
		detail := details[i]
		f := &fact{item: item, library: entry.libKind, rating: detail.ContentRating, under: map[string]bool{}}
		for _, tag := range detail.Tags {
			if tag.Kind == db.TagLabel {
				f.labels = append(f.labels, tag.PublicID)
			}
			if tag.Kind == db.TagGenre {
				f.genres = append(f.genres, tag.Name)
			}
		}
		for _, credit := range detail.Credits {
			f.people = append(f.people, credit.PersonID)
			people = append(people, credit.PersonID)
		}
		if detail.Root != nil { // a show's rating and labels cover its seasons and episodes
			root := facts[detail.Root.PublicID]
			if f.rating == "" { // unless it has a rating of its own
				f.rating = root.rating
			}
			f.labels = append(f.labels, root.labels...)
			f.genres = append(f.genres, root.genres...)
		}
		// A label on a season or an album covers what is in it, like one on the show or artist.
		if detail.Parent != nil && (detail.Root == nil || detail.Parent.PublicID != detail.Root.PublicID) {
			f.labels = append(f.labels, facts[detail.Parent.PublicID].labels...)
		}
		facts[item.PublicID] = f
		ids = append(ids, item.PublicID)
		if item.Kind.Playable() {
			for _, holder := range []*db.ItemRef{detail.Parent, detail.Root} {
				if holder != nil {
					facts[holder.PublicID].under[item.PublicID] = true
				}
			}
		}
	}
	// The third profile has a label blocked that some show carries, so its episodes must go too.
	var blocked string
	for _, f := range facts {
		if f.item.Kind == db.KindShow && len(f.labels) > 0 {
			blocked = f.labels[0]
		}
	}
	if blocked == "" {
		t.Fatal("the test library has no labelled show")
	}
	// It also has blocked a label that every album of some artist carries, but not the artist,
	// so the artist is left with nothing the profile may see.
	var emptying string
	for _, f := range facts {
		if f.item.Kind != db.KindArtist || len(f.labels) > 0 || len(f.under) == 0 {
			continue
		}
		var common []string
		for id := range f.under {
			labels := facts[id].labels
			if common == nil {
				common = slices.Clone(labels)
			}
			common = slices.DeleteFunc(common, func(label string) bool { return !slices.Contains(labels, label) })
		}
		if len(common) > 0 {
			emptying = common[0]
		}
	}
	if emptying == "" {
		t.Fatal("the test library has no artist whose albums all carry one label")
	}
	byLabel, err := l.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "no-label", BlockedTags: []string{blocked, emptying}})
	if err != nil {
		t.Fatal(err)
	}
	// A fourth has a rating limit but is allowed titles with no rating.
	age := 13
	byRatingOrNone, err := l.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "unrated-too", MaxRatingAge: &age, AllowUnrated: true})
	if err != nil {
		t.Fatal(err)
	}
	// A holder is allowed when it is allowed itself and holds nothing, or holds a playable
	// title that is allowed.
	var own func(v db.Viewer, f *fact) bool
	allowed := func(v db.Viewer, f *fact) bool {
		if !own(v, f) {
			return false
		}
		for id := range f.under {
			if own(v, facts[id]) {
				return true
			}
		}
		return len(f.under) == 0
	}
	own = func(v db.Viewer, f *fact) bool {
		switch v {
		case byRatingOrNone:
			age, rated := ratingAges[f.rating]
			return !rated || age <= 13
		case byRating:
			age, rated := ratingAges[f.rating]
			return rated && age <= 13
		case byLibrary:
			return f.library == db.LibraryMovies || f.library == db.LibraryMusic
		case byLabel:
			return !slices.Contains(f.labels, blocked) && !slices.Contains(f.labels, emptying)
		}
		return true
	}
	// The rule has something to check: the show above, and the artist.
	if f := facts[emptyShow]; !own(byRating, f) || allowed(byRating, f) {
		t.Fatal("the show whose episodes are all rated R is not left empty for the profile limited to 13")
	}
	emptiedByLabel := false
	for _, f := range facts {
		emptiedByLabel = emptiedByLabel || own(byLabel, f) && !allowed(byLabel, f)
	}
	if !emptiedByLabel {
		t.Fatal("no holder has every title under a blocked label, so the test checks nothing of it")
	}
	titles := func(v db.Viewer, person string) (n int) {
		for _, f := range facts {
			if allowed(v, f) && slices.Contains(f.people, person) {
				n++
			}
		}
		return n
	}

	// The genre choices of a whole library and kind are counted from indexes, with what a
	// profile may not see taken away. They must equal a count made title by title.
	for _, v := range []db.Viewer{l.all, byRating, byRatingOrNone, byLibrary, byLabel} {
		for _, lib := range l.libs {
			for _, kind := range []db.ItemKind{db.KindMovie, db.KindShow, db.KindEpisode, db.KindArtist, db.KindAlbum, db.KindTrack, db.KindBook} {
				want := map[string]int{}
				for _, f := range facts {
					if f.library == lib.Kind && f.item.Kind == kind && allowed(v, f) {
						genres := slices.Clone(f.genres)
						slices.Sort(genres)
						for _, genre := range slices.Compact(genres) {
							want[genre]++
						}
					}
				}
				got, err := l.d.Facets(ctx, v, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{kind}}, db.FacetGenre)
				if err != nil && !errors.Is(err, db.ErrNotFound) { // not found: a library this profile may not open
					t.Fatal(err)
				}
				if len(got) != len(want) {
					t.Fatalf("genre choices of %s kind %d: %d, want %d", lib.Kind, kind, len(got), len(want))
				}
				for _, choice := range got {
					if choice.Count != want[choice.Label] {
						t.Fatalf("genre %q of %s kind %d: %d, want %d", choice.Label, lib.Kind, kind, choice.Count, want[choice.Label])
					}
				}
			}
		}
	}

	viewers := []db.Viewer{byRating, byRatingOrNone, byLibrary, byLabel}
	for _, v := range viewers {
		hidden := 0
		for _, f := range facts {
			if !allowed(v, f) {
				hidden++
			}
		}
		if hidden == 0 || hidden == len(facts) {
			t.Fatalf("the test library hides %d of %d titles from a restricted profile; it should hide some", hidden, len(facts))
		}
	}
	everythingErr := func(v db.Viewer, q db.ItemQuery) ([]db.Item, error) {
		var out []db.Item
		seen := map[string]bool{}
		for {
			page, err := l.d.Items(ctx, v, q)
			if err != nil {
				return nil, fmt.Errorf("%+v: %w", q, err)
			}
			for _, item := range page.Items {
				if seen[item.PublicID] {
					return nil, fmt.Errorf("%+v: %s (%s) was sent twice", q, item.PublicID, item.Title)
				}
				seen[item.PublicID] = true
			}
			out = append(out, page.Items...)
			if page.NextCursor == "" {
				return out, nil
			}
			q.Cursor = page.NextCursor
		}
	}
	yes, no := true, false
	queriesPerPass := 600
	if db.RaceEnabled {
		queriesPerPass = 150
	}
	// Common tags and rare tags are read by different statements; run both paths across all four
	// read-only viewers concurrently to utilize SQLite's read pool under -race.
	for pass, rare := range []int{1, 2000} {
		db.SetRareTag(rare)
		errs := make([]error, len(viewers))
		var wg sync.WaitGroup
		for idx, v := range viewers {
			wg.Add(1)
			go func(vi int, v db.Viewer) {
				defer wg.Done()
				r := rand.New(rand.NewPCG(uint64(1+pass*10+vi), uint64(2+vi)))
				for range queriesPerPass {
					id := ids[r.IntN(len(ids))]
					f := facts[id]
					switch r.IntN(4) {
					case 0: // detail
						_, err := l.d.Item(ctx, v, id)
						if allowed(v, f) != (err == nil) || err != nil && !errors.Is(err, db.ErrNotFound) {
							errs[vi] = fmt.Errorf("detail of %q (allowed %v): %v", f.item.Title, allowed(v, f), err)
							return
						}
					case 1: // a person and their count
						person := people[r.IntN(len(people))]
						got, err := l.d.Person(ctx, v, person)
						want := titles(v, person)
						if got.Titles != want || (want == 0) != errors.Is(err, db.ErrNotFound) {
							errs[vi] = fmt.Errorf("person %s: %d titles, %v; want %d", person, got.Titles, err, want)
							return
						}
						if want == 0 {
							// Someone the profile may not know of has no list of titles either.
							if _, err := l.d.Items(ctx, v, db.ItemQuery{Person: person}); !errors.Is(err, db.ErrNotFound) {
								errs[vi] = fmt.Errorf("the titles of hidden person %s: %v, want not found", person, err)
								return
							}
							continue
						}
						items, err := everythingErr(v, db.ItemQuery{Person: person})
						if err != nil {
							errs[vi] = err
							return
						}
						for _, item := range items {
							if !allowed(v, facts[item.PublicID]) {
								errs[vi] = fmt.Errorf("a person's titles included restricted %q", item.Title)
								return
							}
						}
					default: // a list with random filters, and its total
						lib := l.libs[r.IntN(len(l.libs))]
						q := db.ItemQuery{Library: lib.PublicID, Limit: 1 + r.IntN(60), WithTotal: true, Desc: r.IntN(2) == 0,
							Sort: []string{db.SortTitle, db.SortAdded, db.SortYear, db.SortRelease}[r.IntN(4)]}
						kinds := map[string][]db.ItemKind{db.LibraryMovies: {db.KindMovie}, db.LibraryShows: {db.KindShow, db.KindSeason, db.KindEpisode},
							db.LibraryMusic: {db.KindArtist, db.KindAlbum, db.KindTrack}, db.LibraryBooks: {db.KindBook}}[lib.Kind]
						q.Kinds = kinds[r.IntN(len(kinds)):][:1]
						matches := func(f *fact) bool { return f.library == lib.Kind && f.item.Kind == q.Kinds[0] }
						switch r.IntN(6) {
						case 0:
							if len(f.genres) > 0 {
								genre := f.genres[0]
								q.Genre = genre
								inner := matches
								matches = func(f *fact) bool { return inner(f) && slices.Contains(f.genres, genre) }
							}
						case 1:
							q.YearFrom, q.YearTo = 1980, 2005
							inner := matches
							matches = func(f *fact) bool { return inner(f) && f.item.Year >= 1980 && f.item.Year <= 2005 }
						case 2:
							q.Watched = []*bool{&yes, &no}[r.IntN(2)]
						case 3:
							q.Favorite = &no
						case 4:
							q.Resolution = []string{"sd", "720p", "1080p", "4k"}[r.IntN(4)]
						}
						page, err := l.d.Items(ctx, v, q)
						if hidden := v == byLibrary && lib.Kind != db.LibraryMovies && lib.Kind != db.LibraryMusic; hidden {
							if !errors.Is(err, db.ErrNotFound) {
								errs[vi] = fmt.Errorf("list of a hidden library %+v: %v, want not found", q, err)
								return
							}
							continue
						}
						if err != nil {
							errs[vi] = err
							return
						}
						for _, item := range page.Items {
							if !allowed(v, facts[item.PublicID]) {
								errs[vi] = fmt.Errorf("list %+v included restricted %q", q, item.Title)
								return
							}
						}
						want, exact := 0, q.Watched == nil && q.Resolution == ""
						for _, f := range facts {
							if matches(f) && allowed(v, f) {
								want++
							}
						}
						if exact && page.Total != want || page.Total > want {
							errs[vi] = fmt.Errorf("list %+v: total %d, but the profile may see %d", q, page.Total, want)
							return
						}
					}
				}
			}(idx, v)
		}
		wg.Wait()
		for _, err := range errs {
			if err != nil {
				t.Fatal(err)
			}
		}
	}
}

func position(ms int64) *int64 { return &ms }

func state(t *testing.T, d *db.DB, v db.Viewer, item string, edit db.StateEdit) db.State {
	t.Helper()
	s, _, err := d.SetState(ctx, v, item, edit)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// The later edit wins field by field, by when each edit was made and not by when it arrived;
// a progress report never undoes a later deliberate mark; a repeat changes nothing.
func TestStateLaterEditWinsFieldByField(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 300)
	v, yes, no := l.all, true, false
	films := everything(t, l.d, v, db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}})
	film := films[0].PublicID

	// A phone marks it a favourite now. Then a tablet syncs an edit it made an hour ago while
	// offline: not a favourite, and on My List. Each field keeps its later edit.
	state(t, l.d, v, film, db.StateEdit{Favorite: &yes})
	s := state(t, l.d, v, film, db.StateEdit{Favorite: &no, InList: &yes, Ago: time.Hour})
	if !s.Favorite || !s.InList {
		t.Fatalf("after an older offline edit: favourite %v, on My List %v; want both", s.Favorite, s.InList)
	}
	// An edit made half an hour ago is later than the one made an hour ago.
	if s = state(t, l.d, v, film, db.StateEdit{InList: &no, Ago: 30 * time.Minute}); s.InList {
		t.Fatal("a later offline edit did not replace an earlier one")
	}

	// Watched now; then playback progress from ten minutes ago arrives late. It must not make
	// the film unwatched or bring a resume point back.
	state(t, l.d, v, film, db.StateEdit{Watched: &yes})
	s = state(t, l.d, v, film, db.StateEdit{PositionMS: position(60_000), Ago: 10 * time.Minute})
	if !s.Watched || s.PositionMS != 0 {
		t.Fatalf("late progress undid a deliberate mark: watched %v, position %d", s.Watched, s.PositionMS)
	}
	// Progress reported after the mark is a rewatch: the position moves and watched stays.
	if s = state(t, l.d, v, film, db.StateEdit{PositionMS: position(90_000)}); !s.Watched || s.PositionMS != 90_000 {
		t.Fatalf("progress after a mark: watched %v, position %d", s.Watched, s.PositionMS)
	}
	// Unwatched with a resume point, sent twice: the same state both times.
	edit := db.StateEdit{Watched: &no, PositionMS: position(5_000)}
	first, second := state(t, l.d, v, film, edit), state(t, l.d, v, film, edit)
	if first.Watched || first.PositionMS != 5_000 || second.Watched != first.Watched || second.PositionMS != first.PositionMS {
		t.Fatalf("a repeated edit changed the state: %+v then %+v", first, second)
	}

	// Music has play counts, not watched; and an edit older than the server keeps is refused.
	track := everything(t, l.d, v, db.ItemQuery{Library: l.libs[2].PublicID, Kinds: []db.ItemKind{db.KindTrack}, Limit: 1})[0].PublicID
	if _, _, err := l.d.SetState(ctx, v, track, db.StateEdit{Watched: &yes}); !errors.Is(err, db.ErrInvalid) {
		t.Fatalf("watched on a track: %v", err)
	}
	if _, _, err := l.d.SetState(ctx, v, film, db.StateEdit{Favorite: &yes, Ago: 36 * 24 * time.Hour}); !errors.Is(err, db.ErrInvalid) {
		t.Fatalf("an edit made 36 days ago: %v", err)
	}
	rating := 11
	if _, _, err := l.d.SetState(ctx, v, film, db.StateEdit{Rating: &rating}); !errors.Is(err, db.ErrInvalid) {
		t.Fatalf("a rating of 11: %v", err)
	}
	if _, _, err := l.d.SetState(ctx, v, film, db.StateEdit{Watched: &yes, PositionMS: position(5)}); !errors.Is(err, db.ErrInvalid) {
		t.Fatalf("watched with a position: %v", err)
	}
	// Each change was announced to this profile's open screens.
	changes, reread, head, err := l.d.Changes(ctx, 0, 100000)
	if err != nil || reread || len(changes) == 0 || changes[len(changes)-1].ID != head {
		t.Fatalf("changes: %d rows, reread %v, %v", len(changes), reread, err)
	}
	if last := changes[len(changes)-1]; last.Topic != db.TopicState || last.ProfileID != v.ProfileID {
		t.Fatalf("the last change is %+v, want this profile's state", last)
	}
}

// Marking a show watched marks its episodes in one go, and the undo token puts back exactly
// what was there, except where an episode has been edited since.
func TestStateOnAShowSetsItsEpisodesAndUndoes(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 600)
	v, yes := l.all, true
	shows := everything(t, l.d, v, db.ItemQuery{Library: l.libs[1].PublicID, Kinds: []db.ItemKind{db.KindShow}})
	var show db.Item
	for _, s := range shows {
		if s.Leaves >= 4 {
			show = s
			break
		}
	}
	episodes := func() []db.Item {
		var out []db.Item
		for _, season := range everything(t, l.d, v, db.ItemQuery{Parent: show.PublicID}) {
			out = append(out, everything(t, l.d, v, db.ItemQuery{Parent: season.PublicID})...)
		}
		return out
	}
	before := episodes()
	state(t, l.d, v, before[0].PublicID, db.StateEdit{Watched: &yes})                // already watched
	state(t, l.d, v, before[1].PublicID, db.StateEdit{PositionMS: position(30_000)}) // part-way

	s, undo, err := l.d.SetState(ctx, v, show.PublicID, db.StateEdit{Watched: &yes})
	if err != nil || !s.Watched || undo == "" {
		t.Fatalf("marking the show: watched %v, undo %q, %v", s.Watched, undo, err)
	}
	for _, episode := range episodes() {
		if !episode.State.Watched || episode.State.PositionMS != 0 {
			t.Fatalf("episode %q after marking the show: %+v", episode.Title, episode.State)
		}
	}
	listed, err := l.d.Items(ctx, v, db.ItemQuery{Library: l.libs[1].PublicID, Kinds: []db.ItemKind{db.KindShow}, Watched: &yes, Limit: 200})
	if err != nil || len(listed.Items) != 1 || listed.Items[0].PublicID != show.PublicID {
		t.Fatalf("the watched filter on shows found %d shows, %v", len(listed.Items), err)
	}

	// Another profile cannot use the token, and marking a watched show again offers nothing.
	if err := l.d.UndoState(ctx, l.viewers[1], undo); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("another profile's undo: %v", err)
	}
	if _, undo, _ = l.d.SetState(ctx, v, show.PublicID, db.StateEdit{Watched: &yes}); undo != "" {
		t.Fatal("marking an already watched show offered an undo for nothing")
	}
}

// Undo puts back exactly what each track held before the mark, except a track that has been
// edited since: that later edit stands. A token works once.
func TestUndoPutsBackWhatWasThere(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 600)
	v, yes := l.all, true
	var album string // a season with at least four episodes
	var tracks []db.Item
	for _, season := range everything(t, l.d, v, db.ItemQuery{Library: l.libs[1].PublicID, Kinds: []db.ItemKind{db.KindSeason}}) {
		if tracks = everything(t, l.d, v, db.ItemQuery{Parent: season.PublicID}); len(tracks) >= 4 {
			album = season.PublicID
			break
		}
	}
	state(t, l.d, v, tracks[0].PublicID, db.StateEdit{Watched: &yes})
	state(t, l.d, v, tracks[1].PublicID, db.StateEdit{PositionMS: position(30_000)})

	_, undo, err := l.d.SetState(ctx, v, album, db.StateEdit{Watched: &yes})
	if err != nil || undo == "" {
		t.Fatalf("marking the season: undo %q, %v", undo, err)
	}
	time.Sleep(2 * time.Millisecond)
	state(t, l.d, v, tracks[2].PublicID, db.StateEdit{Watched: &yes}) // played again after the mark
	if err := l.d.UndoState(ctx, v, undo); err != nil {
		t.Fatal(err)
	}
	after := everything(t, l.d, v, db.ItemQuery{Parent: album})
	if !after[0].State.Watched || after[1].State.Watched || after[1].State.PositionMS != 30_000 ||
		!after[2].State.Watched || after[3].State.Watched {
		t.Fatalf("after undo: %+v, %+v, %+v, %+v", after[0].State, after[1].State, after[2].State, after[3].State)
	}
	if err := l.d.UndoState(ctx, v, undo); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("a used undo token: %v", err)
	}
}

// Home shows what was started and not finished, and the newest titles. The feed tells a viewer
// only about things it may see and its own state, and tells a reader that fell too far behind
// to read everything again.
func TestHomeRowsAndEvents(t *testing.T) {
	l := newLibrary(t, 600)
	v, limited, yes := l.all, l.viewers[9], true
	films := everything(t, l.d, v, db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}})
	state(t, l.d, v, films[0].PublicID, db.StateEdit{PositionMS: position(60_000)})
	state(t, l.d, v, films[1].PublicID, db.StateEdit{PositionMS: position(60_000)})
	state(t, l.d, v, films[1].PublicID, db.StateEdit{Watched: &yes})
	row, err := l.d.ContinueWatching(ctx, v)
	if err != nil || len(row) != 1 || row[0].PublicID != films[0].PublicID {
		t.Fatalf("continue watching: %d items, %v; want only the unfinished film", len(row), err)
	}
	if other, _ := l.d.ContinueWatching(ctx, limited); len(other) != 0 {
		t.Fatal("another profile's progress showed on this profile's Home")
	}
	recent, err := l.d.RecentlyAdded(ctx, limited)
	if err != nil || len(recent) == 0 {
		t.Fatalf("recently added: %d items, %v", len(recent), err)
	}
	kinds := map[db.ItemKind]bool{}
	for _, item := range recent {
		kinds[item.Kind] = true
		if _, err := l.d.Item(ctx, limited, item.PublicID); err != nil {
			t.Fatalf("recently added showed %q, which the profile may not open: %v", item.Title, err)
		}
	}
	if kinds[db.KindEpisode] || kinds[db.KindTrack] || !kinds[db.KindMovie] {
		t.Fatalf("recently added should hold whole titles, films among them: %v", kinds)
	}
	if everyone, _ := l.d.RecentlyAdded(ctx, v); !kinds[db.KindMovie] || len(everyone) != 40 {
		t.Fatalf("recently added for the unrestricted profile has %d titles", len(everyone))
	}
	// A library's landing page has the same rows for that library alone: titles from it and
	// no other, and nothing from a library the profile may not open.
	byLibrary := l.viewers[8]
	for _, lib := range l.libs {
		if row, _ := l.d.ContinueIn(ctx, v, lib.PublicID); (lib.PublicID == l.libs[0].PublicID) != (len(row) == 1) {
			t.Fatalf("continue watching of %s has %d titles; only the films library has the unfinished film", lib.Kind, len(row))
		}
		for _, who := range []db.Viewer{v, limited, byLibrary} {
			recent, err := l.d.RecentlyAddedIn(ctx, who, lib.PublicID)
			if err != nil {
				t.Fatal(err)
			}
			opens := who != byLibrary || lib.Kind == db.LibraryMovies || lib.Kind == db.LibraryMusic
			if who == v && len(recent) == 0 || !opens && len(recent) > 0 {
				t.Fatalf("recently added of %s for profile %d: %d titles", lib.Kind, who.ProfileID, len(recent))
			}
			for _, item := range recent {
				if item.LibraryID != lib.PublicID {
					t.Fatalf("recently added of %s held %q from another library", lib.Kind, item.Title)
				}
				if _, err := l.d.Item(ctx, who, item.PublicID); err != nil {
					t.Fatalf("recently added of %s showed %q, which the profile may not open: %v", lib.Kind, item.Title, err)
				}
			}
		}
	}

	events, next, reread, err := l.d.Events(ctx, limited, 0, 100_000)
	head, _ := l.d.ChangesHead(ctx)
	if err != nil || reread || next != head || len(events) == 0 {
		t.Fatalf("events: %d, next %d of %d, reread %v, %v", len(events), next, head, reread, err)
	}
	for _, e := range events {
		if e.Topic == db.TopicState {
			t.Fatal("a profile heard about another profile's state")
		}
		if e.Topic == db.TopicItem {
			if _, err := l.d.Item(ctx, limited, e.PublicID); err != nil {
				t.Fatalf("a profile heard about an item it may not open: %v", err)
			}
		}
	}
	mine, _, _, _ := l.d.Events(ctx, v, 0, 100_000)
	if last := mine[len(mine)-1]; last.Topic != db.TopicState || last.PublicID != films[1].PublicID {
		t.Fatalf("the profile's own last event is %+v, want its state on the second film", last)
	}

	// Once old changes are pruned, a reader still at the start is told to read everything again.
	db.SetChangesKeepRows(10)
	defer db.SetChangesKeepRows(200_000)
	if _, err := l.d.PruneChanges(ctx); err != nil {
		t.Fatal(err)
	}
	if _, _, reread, _ = l.d.Events(ctx, v, 0, 100); !reread {
		t.Fatal("a cursor older than the oldest kept change was not told to reread")
	}
	if events, _, reread, _ = l.d.Events(ctx, v, head-3, 100); reread || len(events) != 3 {
		t.Fatalf("a recent cursor after pruning: %d events, reread %v", len(events), reread)
	}
}

// A list opens at any position with the items a reader paging from the start would find
// there, in every sort and direction, across the titles with no year, for a restricted
// profile too; and the letter rail's counts add up to where each letter begins.
func TestAListOpensAtAnyPositionAndByLetter(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 900)
	for _, who := range []db.Viewer{l.all, l.viewers[9], l.viewers[7]} {
		for _, sort := range []string{db.SortTitle, db.SortYear, db.SortRelease, db.SortAdded} {
			for _, desc := range []bool{false, true} {
				q := db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Sort: sort, Desc: desc, Limit: 7}
				whole := everything(t, l.d, who, q)
				for _, at := range []int{0, 1, 6, 7, len(whole) / 2, len(whole) - 8, len(whole) - 1, len(whole), len(whole) + 5} {
					q.At, q.WithTotal = at, true
					page, err := l.d.Items(ctx, who, q)
					if err != nil {
						t.Fatal(err)
					}
					want := whole[min(at, len(whole)):min(at+7, len(whole))]
					if len(page.Items) != len(want) || page.Total != len(whole) || (page.NextCursor != "") != (at+7 < len(whole)) {
						t.Fatalf("%s desc=%v at %d of %d: %d items, total %d, cursor %q", sort, desc, at, len(whole), len(page.Items), page.Total, page.NextCursor)
					}
					for n := range want {
						if page.Items[n].PublicID != want[n].PublicID {
							t.Fatalf("%s desc=%v at %d: item %d is %q, want %q", sort, desc, at, n, page.Items[n].Title, want[n].Title)
						}
					}
					// The page after it carries on from there, like any other.
					if page.NextCursor != "" {
						next, err := l.d.Items(ctx, who, db.ItemQuery{Library: q.Library, Kinds: q.Kinds, Sort: sort, Desc: desc, Limit: 7, Cursor: page.NextCursor})
						if err != nil || next.Items[0].PublicID != whole[at+7].PublicID {
							t.Fatalf("%s desc=%v: the page after position %d starts wrong (%v)", sort, desc, at, err)
						}
					}
				}
			}
		}
		q := db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}}
		whole := everything(t, l.d, who, q)
		rail, err := l.d.Facets(ctx, who, q, db.FacetLetter)
		if err != nil || len(rail) < 5 {
			t.Fatalf("the letter rail has %d letters: %v", len(rail), err)
		}
		position := 0
		for _, letter := range rail {
			if got := sorttext.Letter(sorttext.Key(whole[position].Title, "", "")); got != letter.Value {
				t.Fatalf("position %d is under %q, and the rail says %q begins there", position, got, letter.Value)
			}
			position += letter.Count
		}
		if position != len(whole) {
			t.Fatalf("the rail counts %d titles of %d", position, len(whole))
		}
	}
	first, err := l.d.Items(ctx, l.all, db.ItemQuery{Library: l.libs[0].PublicID, Limit: 1})
	if err != nil || first.NextCursor == "" {
		t.Fatalf("first page: %v", err)
	}
	if _, err := l.d.Items(ctx, l.all, db.ItemQuery{Library: l.libs[0].PublicID, At: 3, Cursor: first.NextCursor}); !errors.Is(err, db.ErrInvalid) {
		t.Fatalf("a position with a cursor: %v", err)
	}
}

// The sorts with no index of their own still send every row exactly once, in order, with the
// rows that have no value last either way, for a restricted profile too. A random order is
// one order while it is paged and another the next time it is asked for.
func TestEverySortPagesEveryRowOnce(t *testing.T) {
	t.Parallel()
	l := newLibrary(t, 900)
	v, limited, yes := l.all, l.viewers[9], true
	films := db.ItemQuery{Library: l.libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}}
	whole := everything(t, l.d, v, films)
	// Some state of the viewer's own to sort by: ratings, plays and one film played twice.
	for n, film := range whole[:40] {
		rating := 1 + n%10
		state(t, l.d, v, film.PublicID, db.StateEdit{Rating: &rating})
		if n%2 == 0 {
			state(t, l.d, v, film.PublicID, db.StateEdit{Watched: &yes})
		}
	}
	value := map[string]func(db.Item) (float64, bool){
		db.SortDuration:        func(i db.Item) (float64, bool) { return float64(i.DurationMS), i.DurationMS != 0 },
		db.SortCommunityRating: func(i db.Item) (float64, bool) { return i.CommunityRating, i.CommunityRating != 0 },
		db.SortUserRating: func(i db.Item) (float64, bool) {
			if i.State.Rating == nil {
				return 0, false
			}
			return float64(*i.State.Rating), true
		},
	}
	for _, who := range []db.Viewer{v, limited} {
		q := films
		want := len(everything(t, l.d, who, q))
		for _, sort := range []string{db.SortDuration, db.SortCommunityRating, db.SortCriticRating, db.SortUserRating, db.SortLastPlayed,
			db.SortPlayCount, db.SortResolution, db.SortLatest, db.SortRandom} {
			for _, desc := range []bool{false, true} {
				q.Sort, q.Desc, q.Limit = sort, desc, 23
				rows := everything(t, l.d, who, q)
				if len(rows) != want {
					t.Fatalf("sort %s desc %v: %d rows of %d", sort, desc, len(rows), want)
				}
				of, known := value[sort]
				ended := false // the rows with no value have begun
				for n := 1; known && n < len(rows); n++ {
					a, hasA := of(rows[n-1])
					b, hasB := of(rows[n])
					switch {
					case !hasB:
						ended = true
					case ended || !hasA:
						t.Fatalf("sort %s desc %v: row %d has a value after a row with none", sort, desc, n)
					case !desc && a > b || desc && a < b:
						t.Fatalf("sort %s desc %v: row %d is out of order (%v then %v)", sort, desc, n, a, b)
					}
				}
			}
		}
		// Rated films first when sorting by the viewer's own rating, highest first.
		q.Sort, q.Desc, q.Limit = db.SortUserRating, true, 5
		if who == v {
			if top, _ := l.d.Items(ctx, who, q); top.Items[0].State.Rating == nil || *top.Items[0].State.Rating != 10 {
				t.Fatalf("the highest rated film is not first: %+v", top.Items[0].State)
			}
		}
		// Random: the second time is a different order of the same films.
		q.Sort, q.Desc, q.Limit = db.SortRandom, false, 50
		first, again := everything(t, l.d, who, q), everything(t, l.d, who, q)
		same := 0
		for n := range first {
			if first[n].PublicID == again[n].PublicID {
				same++
			}
		}
		if same > len(first)/2 {
			t.Fatalf("two random orders agree in %d of %d places", same, len(first))
		}
	}
	if _, err := l.d.Items(ctx, v, db.ItemQuery{Library: films.Library, Sort: "size"}); !errors.Is(err, db.ErrInvalid) {
		t.Fatalf("an unknown sort: %v", err)
	}
}
