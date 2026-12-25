package db_test

import (
	"cmp"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// segmentTitlePlans are the plans of the four statements that read one title's versions, as
// the server runs them.
func segmentTitlePlans(t *testing.T, d *db.DB, library, title string) map[string]string {
	t.Helper()
	db.NewReader(d)
	if _, err := d.SegmentEntries(ctx, library, title, 0, 25); err != nil {
		t.Fatal(err)
	}
	if _, err := d.SegmentNeighbours(ctx, db.SegmentEntry{TopID: title}, "standard"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := d.SegmentCounts(ctx, library, title, "standard"); err != nil {
		t.Fatal(err)
	}
	const byTitle = "root_id=(SELECT id FROM items WHERE public_id=?)"
	return map[string]string{
		"entries":       db.KeptPlan(t, d, byTitle, "m.id>? ORDER BY +m.id"),
		"neighbours":    db.KeptPlan(t, d, byTitle, "ORDER BY CASE WHEN"),
		"file counts":   db.KeptPlan(t, d, byTitle, "FILTER(WHERE ?<>'off'"),
		"marker counts": db.KeptPlan(t, d, byTitle, "media_markers k"),
	}
}

// One title's versions are read from the title, whatever the planner's statistics say: with
// none, with ones taken when a library's first pass had stored only a few measurements and
// markers, and with ones that are right. Read any other way, each costs a read of the whole
// library or of every measurement in it, once for every episode a new one is compared with.
func TestSegmentsOfOneTitleAreReadFromTheTitle(t *testing.T) {
	t.Parallel()
	check := func(t *testing.T, d *db.DB, library, title, state string) {
		t.Helper()
		for name, plan := range segmentTitlePlans(t, d, library, title) {
			if !strings.Contains(plan, "INDEX items_descendants (root_id=?)") {
				t.Errorf("%s, %s: a show's episodes are not found by the show: %s", state, name, plan)
			}
			for _, step := range strings.Split(plan, "; ") {
				// t is the title's own items; everything else must be looked up from them.
				if strings.HasPrefix(step, "SCAN ") && step != "SCAN t" {
					t.Errorf("%s, %s: %q reads a whole table: %s", state, name, step, plan)
				}
				if strings.Contains(step, "(library_id=?") || strings.Contains(step, "BLOOM FILTER") || strings.Contains(step, "AUTOMATIC") {
					t.Errorf("%s, %s: %q reads more than the title: %s", state, name, step, plan)
				}
			}
		}
	}
	t.Run("no statistics", func(t *testing.T) {
		t.Parallel()
		d := openScaling(t)
		if n := db.Count(t, d, `SELECT count(*) FROM sqlite_master WHERE name = 'sqlite_stat1'`); n != 0 {
			t.Fatal("an empty database has statistics")
		}
		check(t, d, "library", "title", "no statistics")
	})
	t.Run("measured library", func(t *testing.T) {
		t.Parallel()
		l := newLibrary(t, 3000)
		shows := l.libs[slices.IndexFunc(l.libs, func(lib db.Library) bool { return lib.Kind == db.LibraryShows })]
		entries, err := l.d.SegmentEntries(ctx, shows.PublicID, "", 0, 1)
		if err != nil || len(entries) != 1 {
			t.Fatal(entries, err)
		}
		db.Exec(t, l.d, `INSERT INTO segment_analysis (media_id, source_key, mode, state, updated_at)
			SELECT id, '', 'standard', 'complete', 1 FROM media`)
		db.Exec(t, l.d, `INSERT INTO media_markers (media_id, kind, source, start_ms, end_ms) SELECT id, ?, ?, 0, 1 FROM media`,
			db.MarkerIntro, db.MarkerConfirmed)
		db.Exec(t, l.d, `ANALYZE`)
		check(t, l.d, shows.PublicID, entries[0].TopID, "right statistics")
		// What ANALYZE writes when the two tables have this few rows, one to a version.
		for _, rows := range []int{1, 2, 3, 5, 20} {
			db.Exec(t, l.d, `UPDATE sqlite_stat1 SET stat = CASE tbl WHEN 'segment_analysis' THEN ?1 ELSE ?1 || ' 1 1' END
				WHERE tbl IN ('segment_analysis', 'media_markers')`, rows)
			if n := db.Count(t, l.d, `SELECT count(*) FROM sqlite_stat1 WHERE tbl IN ('segment_analysis', 'media_markers') AND CAST(stat AS INTEGER) = ?`, rows); n != 2 {
				t.Fatalf("%d of the two tables have the statistics of %d rows", n, rows)
			}
			check(t, l.d, shows.PublicID, entries[0].TopID, fmt.Sprintf("statistics of %d rows", rows))
		}
	})
}

// segmentTree is a small library of shows and one of films with every shape a title can have.
type segmentTree struct {
	d                  *db.DB
	shows, films, more db.Library
}

func newSegmentTree(t *testing.T) segmentTree {
	t.Helper()
	tree := segmentTree{d: openScaling(t)}
	library := func(name, kind string) (db.Library, *db.ImportBatch) {
		t.Helper()
		lib, err := tree.d.CreateLibrary(ctx, name, kind, "en", []string{t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		return lib, &db.ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}}
	}
	// Adds an item under another ("" for none), with a version for each count of parts.
	add := func(b *db.ImportBatch, kind db.ItemKind, parent, title string, season, number int, versions ...int) {
		item := db.ImportItem{Kind: kind, Title: title, Keys: []db.ItemKey{{Kind: db.KeyName, Key: title}}}
		if parent != "" {
			item.Parent = &db.ItemKey{Kind: db.KeyName, Key: parent}
		}
		if number != 0 {
			item.IndexNumber = &number
		}
		if kind == db.KindEpisode {
			item.ParentIndex = &season
		}
		for v, parts := range versions {
			version := db.ImportVersion{Name: fmt.Sprintf("v%d", v)}
			for p := range parts {
				ref := db.FileRef{Name: fmt.Sprintf("%s v%d p%d.mkv", title, v, p)}
				b.Files = append(b.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: int64(1000 + len(b.Files)), ModifiedNS: 1, DurationMS: 60000})
				version.Parts = append(version.Parts, db.ImportPart{File: ref})
			}
			item.Versions = append(item.Versions, version)
		}
		b.Items = append(b.Items, item)
	}
	var shows, films, more *db.ImportBatch
	tree.shows, shows = library("Shows", db.LibraryShows)
	tree.films, films = library("Films", db.LibraryMovies)
	tree.more, more = library("More shows", db.LibraryShows)
	add(shows, db.KindShow, "", "Show", 0, 0)
	add(shows, db.KindShow, "", "Empty show", 0, 0)
	for season := 1; season <= 3; season++ {
		name := fmt.Sprintf("Season %d", season)
		add(shows, db.KindSeason, "Show", name, 0, season)
		for number := 1; number <= 5; number++ {
			versions := []int{1}
			if number == 3 {
				versions = []int{1, 2}
			}
			add(shows, db.KindEpisode, name, fmt.Sprintf("S%dE%d", season, number), season, number, versions...)
		}
	}
	add(shows, db.KindEpisode, "Show", "No season", 0, 9, 1)
	add(shows, db.KindEpisode, "", "Orphan", 1, 1, 1)
	add(films, db.KindMovie, "", "Film", 0, 0, 1, 3)
	add(films, db.KindMovie, "", "Other film", 0, 0, 1)
	add(films, db.KindMovie, "", "Missing film", 0, 0, 1)
	add(more, db.KindShow, "", "Second show", 0, 0)
	add(more, db.KindSeason, "Second show", "Second season", 0, 1)
	add(more, db.KindEpisode, "Second season", "Second episode", 1, 1, 1)
	for _, b := range []*db.ImportBatch{shows, films, more} {
		if _, err := tree.d.Import(ctx, *b); err != nil {
			t.Fatal(err)
		}
	}
	measure := []string{"complete", db.SegmentMeasured, "failed", "unsupported", "complete", "other mode", "changed file", ""}
	for _, lib := range []db.Library{tree.shows, tree.films, tree.more} {
		entries, err := tree.d.SegmentEntries(ctx, lib.PublicID, "", 0, 4096)
		if err != nil {
			t.Fatal(err)
		}
		for n, e := range entries {
			mode, state := "standard", measure[n%len(measure)]
			switch state {
			case "":
				continue
			case "other mode":
				mode, state = "thorough", "complete"
			}
			found := []db.SegmentMarker{{Kind: db.MarkerIntro, Source: db.MarkerConfirmed, StartMS: 1, EndMS: 2},
				{Kind: db.MarkerCredits, Source: db.MarkerFromAnalysis, StartMS: 3, EndMS: 4}}
			changed := state == "changed file"
			if changed {
				state = "complete"
			}
			if err := tree.d.SaveSegmentAnalysis(ctx, e, mode, state, "", []byte(`{}`), found); err != nil {
				t.Fatal(err)
			}
			if changed {
				db.Exec(t, tree.d, `UPDATE segment_analysis SET source_key = 'old' WHERE media_id = ?`, e.MediaID)
			}
			db.Exec(t, tree.d, `INSERT INTO media_markers (media_id, kind, source, start_ms, end_ms, dismissed) VALUES (?1, ?2, ?3, 5, 6, ?1 % 2), (?1, ?4, ?3, 0, 9, 0)`,
				e.MediaID, db.MarkerRecap, db.MarkerFromPerson, db.MarkerChapter)
		}
	}
	// Gone after they were measured: their markers are still counted, their files are not.
	db.Exec(t, tree.d, `UPDATE items SET missing_since_at = 1 WHERE title IN ('S1E2', 'Missing film')`)
	db.Exec(t, tree.d, `UPDATE files SET missing_since_at = 1 WHERE name = 'S2E2 v0 p0.mkv'`)
	return tree
}

// Every title has the versions, neighbours and counts that reading its whole library and
// keeping what is under the title gives.
func TestSegmentsOfOneTitleMatchTheLibraryWalk(t *testing.T) {
	t.Parallel()
	tree := newSegmentTree(t)
	d := tree.d
	walk := map[string][]db.SegmentEntry{} // by library, in version order
	for _, lib := range []db.Library{tree.shows, tree.films, tree.more} {
		entries, err := d.SegmentEntries(ctx, lib.PublicID, "", 0, 4096)
		if err != nil {
			t.Fatal(err)
		}
		walk[lib.PublicID] = entries
	}
	// How many versions each title has that can be measured. A season and an episode of a show
	// are not titles, and neither is an id that nothing has.
	for _, c := range []struct {
		title    string
		lib      db.Library
		versions int
	}{
		{"Show", tree.shows, 17}, {"Orphan", tree.shows, 1}, {"Empty show", tree.shows, 0}, {"Second show", tree.more, 1},
		{"Film", tree.films, 2}, {"Other film", tree.films, 1}, {"Missing film", tree.films, 0},
		{"Season 1", tree.shows, 0}, {"S1E1", tree.shows, 0}, {"No season", tree.shows, 0},
		{"", tree.films, 0}, {"", tree.shows, 0},
		{"Show", tree.more, 0}, {"Second show", tree.shows, 0}, {"Film", tree.shows, 0}, {"Orphan", tree.films, 0},
	} {
		id := "nothing-has-this-id"
		if c.title != "" {
			id = db.PublicID(t, d, c.title)
		}
		name := fmt.Sprintf("%q in %s", c.title, c.lib.Name)
		var want []db.SegmentEntry
		for _, e := range walk[c.lib.PublicID] {
			if e.TopID == id {
				want = append(want, e)
			}
		}
		if len(want) != c.versions {
			t.Fatalf("%s: the library has %d versions of it, want %d", name, len(want), c.versions)
		}
		for _, limit := range []int{1, 2, 5, 4096} {
			var got []db.SegmentEntry
			for after := int64(0); ; after = got[len(got)-1].MediaID {
				page, err := d.SegmentEntries(ctx, c.lib.PublicID, id, after, limit)
				if err != nil || len(page) > limit {
					t.Fatalf("%s: a page of %d after %d: %d, %v", name, limit, after, len(page), err)
				}
				if len(page) == 0 {
					break
				}
				got = append(got, page...)
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("%s: by pages of %d\n%+v\nwant\n%+v", name, limit, got, want)
			}
		}
		for _, mode := range []string{"standard", "thorough", "off"} {
			files, markers, err := d.SegmentCounts(ctx, c.lib.PublicID, id, mode)
			if err != nil {
				t.Fatal(err)
			}
			if expect := countSegments(want, mode); files != expect {
				t.Errorf("%s, %s: files %+v, want %+v", name, mode, files, expect)
			}
			if expect := markersUnder(t, d, c.lib.PublicID, id); markers != expect {
				t.Errorf("%s, %s: markers %+v, want %+v", name, mode, markers, expect)
			}
		}
	}
	for _, entries := range walk {
		for _, e := range entries {
			for _, mode := range []string{"standard", "thorough", "off"} {
				got, err := d.SegmentNeighbours(ctx, e, mode)
				if err != nil {
					t.Fatal(err)
				}
				if want := neighboursOf(e, entries, mode); !reflect.DeepEqual(got, want) {
					t.Errorf("%s v%s, %s: neighbours %v, want %v", e.Title, e.VersionName, mode, titlesOf(got), titlesOf(want))
				}
			}
		}
	}
	if got, err := d.SegmentNeighbours(ctx, db.SegmentEntry{TopID: "nothing-has-this-id"}, "standard"); err != nil || len(got) != 0 {
		t.Fatalf("a title that is not there has neighbours: %v, %v", titlesOf(got), err)
	}
}

// countSegments counts versions by state as SegmentCounts says it does.
func countSegments(entries []db.SegmentEntry, mode string) db.SegmentCounts {
	var c db.SegmentCounts
	for _, e := range entries {
		current := e.Mode == mode && e.SourceKey == e.Key()
		if mode != "off" && (!current || e.State == db.SegmentMeasured) {
			c.Pending++
		}
		if !current {
			continue
		}
		switch e.State {
		case "complete":
			c.Complete++
		case "failed":
			c.Failed++
		case "unsupported":
			c.Unsupported++
		case db.SegmentMeasured:
			c.Measured++
		}
	}
	return c
}

// markersUnder counts a title's markers by climbing from every marker to the top of its tree.
func markersUnder(t *testing.T, d *db.DB, library, title string) db.SegmentMarkerCounts {
	t.Helper()
	count := func(where string) int {
		return db.Count(t, d, `SELECT count(*) FROM media_markers k JOIN media m ON m.id = k.media_id JOIN items i ON i.id = m.item_id
			JOIN libraries l ON l.id = i.library_id LEFT JOIN items p ON p.id = i.parent_id LEFT JOIN items g ON g.id = p.parent_id
			WHERE coalesce(g.public_id, p.public_id, i.public_id) = ? AND l.public_id = ? AND k.kind <> ? AND `+where, title, library, db.MarkerChapter)
	}
	kept := func(source db.MarkerSource) int {
		return count(fmt.Sprintf("k.dismissed = 0 AND k.source = %d", source))
	}
	return db.SegmentMarkerCounts{Automatic: kept(db.MarkerConfirmed), Suggested: kept(db.MarkerFromAnalysis),
		Approved: kept(db.MarkerFromPerson), Dismissed: count("k.dismissed = 1")}
}

// neighboursOf are the eight measured versions of a title's other episodes nearest to one:
// its own season first, then the nearest numbers, then the older version.
func neighboursOf(e db.SegmentEntry, entries []db.SegmentEntry, mode string) []db.SegmentEntry {
	var out []db.SegmentEntry
	for _, n := range entries {
		if n.TopID == e.TopID && n.ItemID != e.ItemID && n.Mode == mode && (n.State == "complete" || n.State == db.SegmentMeasured) {
			out = append(out, n)
		}
	}
	far := func(n db.SegmentEntry) (int, int) {
		otherSeason := 0
		if n.Season != e.Season {
			otherSeason = 1
		}
		return otherSeason, max(n.Number-e.Number, e.Number-n.Number)
	}
	slices.SortFunc(out, func(a, b db.SegmentEntry) int {
		aSeason, aNumber := far(a)
		bSeason, bNumber := far(b)
		return cmp.Or(cmp.Compare(aSeason, bSeason), cmp.Compare(aNumber, bNumber), cmp.Compare(a.MediaID, b.MediaID))
	})
	return out[:min(8, len(out))]
}

func titlesOf(entries []db.SegmentEntry) []string {
	var out []string
	for _, e := range entries {
		out = append(out, e.Title+" "+e.VersionName)
	}
	return out
}
