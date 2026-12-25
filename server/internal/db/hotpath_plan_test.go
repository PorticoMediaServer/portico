package db

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func hotPathExplainPlan(t *testing.T, conn *sql.Conn, query string, args ...any) string {
	t.Helper()
	rows, err := conn.QueryContext(t.Context(), "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatalf("explain %s: %v", query, err)
	}
	defer rows.Close()
	var parts []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		parts = append(parts, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(parts, "; ")
}

func keptStatementsList(t *testing.T, conn *sql.Conn) []string {
	t.Helper()
	var out []string
	if err := conn.Raw(func(c any) error {
		for e := c.(*keptConn).used.Front(); e != nil; e = e.Next() {
			out = append(out, e.Value.(*keptStatement).text)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

func keptStats(t *testing.T, d *DB) (kept, hits, misses int64) {
	t.Helper()
	conn, err := d.read.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.Raw(func(c any) error {
		kc := c.(*keptConn)
		kept = int64(kc.used.Len())
		hits = kc.hits
		misses = kc.misses
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return kept, hits, misses
}

// Hot query plans must keep using dedicated indexes without falling back to full table scans,
// automatic indexes, or temp B-tree sorts on library sorts, Continue rows, Popular, facets,
// and Live TV lookups.
func TestHotPathQueryPlans(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	d.read.SetMaxOpenConns(1)

	moviesLib, err := d.CreateLibrary(ctx, "Movies", LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	showsLib, err := d.CreateLibrary(ctx, "Shows", LibraryShows, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	musicLib, err := d.CreateLibrary(ctx, "Music", LibraryMusic, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}

	// Seed a dense rated movie library (60 rated movies), a show library with episodes
	// (populating last_child_added_at), and a sparse music library (600 unrated tracks + 4 rated).
	now := time.Now().UnixMilli()
	pg := 12
	mb := ImportBatch{LibraryID: moviesLib.ID, PathID: moviesLib.Paths[0].ID, Scan: 1, Dirs: []ImportDir{{}}}
	for n := range 60 {
		title := fmt.Sprintf("Movie %03d", n)
		mb.Items = append(mb.Items, ImportItem{
			Kind: KindMovie, Title: title, AddedAt: now - int64(n)*1000,
			ContentRating: "PG", RatingAge: &pg,
			Tags: []TagName{{Kind: TagGenre, Name: "Drama"}, {Kind: TagGenre, Name: "Action"}},
			Keys: []ItemKey{{Kind: KeyName, Key: title}},
		})
	}
	if _, err := d.Import(ctx, mb); err != nil {
		t.Fatal(err)
	}

	sb := ImportBatch{LibraryID: showsLib.ID, PathID: showsLib.Paths[0].ID, Scan: 1, Dirs: []ImportDir{{}}}
	one := 1
	for n := range 10 {
		sk := ItemKey{Kind: KeyName, Key: fmt.Sprintf("show-%d", n)}
		sek := ItemKey{Kind: KeyName, Key: fmt.Sprintf("season-%d", n)}
		ek := ItemKey{Kind: KeyName, Key: fmt.Sprintf("ep-%d", n)}
		sb.Items = append(sb.Items,
			ImportItem{Kind: KindShow, Title: fmt.Sprintf("Show %02d", n), AddedAt: now - 100000, ContentRating: "TV-PG", RatingAge: &pg, Keys: []ItemKey{sk}},
			ImportItem{Kind: KindSeason, Parent: &sk, IndexNumber: &one, Title: "Season 1", AddedAt: now - 100000, Keys: []ItemKey{sek}},
			ImportItem{Kind: KindEpisode, Parent: &sek, IndexNumber: &one, ParentIndex: &one, Title: "Pilot", AddedAt: now - int64(n)*1000, Keys: []ItemKey{ek}},
		)
	}
	if _, err := d.Import(ctx, sb); err != nil {
		t.Fatal(err)
	}

	mub := ImportBatch{LibraryID: musicLib.ID, PathID: musicLib.Paths[0].ID, Scan: 1, Dirs: []ImportDir{{}}}
	ak := ItemKey{Kind: KeyName, Key: "artist-1"}
	alk := ItemKey{Kind: KeyName, Key: "album-1"}
	mub.Items = append(mub.Items,
		ImportItem{Kind: KindArtist, Title: "Artist 1", AddedAt: now, Keys: []ItemKey{ak}},
		ImportItem{Kind: KindAlbum, Parent: &ak, Title: "Album 1", AddedAt: now, Keys: []ItemKey{alk}},
	)
	for n := range 600 {
		tk := ItemKey{Kind: KeyName, Key: fmt.Sprintf("track-%04d", n)}
		it := ImportItem{Kind: KindTrack, Parent: &alk, Title: fmt.Sprintf("Track %04d", n), AddedAt: now - int64(n)*100, Keys: []ItemKey{tk}}
		if n < 4 {
			it.ContentRating = "G"
			it.RatingAge = &pg
		}
		mub.Items = append(mub.Items, it)
	}
	if _, err := d.Import(ctx, mub); err != nil {
		t.Fatal(err)
	}

	twelve := 12
	unres, err := d.CreateSeedProfile(ctx, SeedProfile{Name: "unres"})
	if err != nil {
		t.Fatal(err)
	}
	rated, err := d.CreateSeedProfile(ctx, SeedProfile{Name: "rated", MaxRatingAge: &twelve})
	if err != nil {
		t.Fatal(err)
	}

	// Execute the hot-path reads so their exact prepared SQL lands in keptConn.
	if _, err := d.Items(ctx, unres, ItemQuery{Library: showsLib.PublicID, Kinds: []ItemKind{KindShow}, Sort: SortLatest, Desc: true, Limit: 24}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Items(ctx, rated, ItemQuery{Library: showsLib.PublicID, Kinds: []ItemKind{KindShow}, Sort: SortLatest, Desc: true, Limit: 24}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Items(ctx, rated, ItemQuery{Library: moviesLib.PublicID, Kinds: []ItemKind{KindMovie}, Sort: SortTitle, Limit: 24}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Items(ctx, rated, ItemQuery{Library: musicLib.PublicID, Kinds: []ItemKind{KindTrack}, Sort: SortTitle, Limit: 24}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ContinueWatching(ctx, unres); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Facets(ctx, unres, ItemQuery{Library: moviesLib.PublicID, Kinds: []ItemKind{KindMovie}}, FacetGenre); err != nil {
		t.Fatal(err)
	}
	if _, err := d.HomeRowFacets(ctx, unres, "recently_added", ItemQuery{}, FacetGenre); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ReadLiveFilters(ctx, unres, true); err != nil {
		t.Fatal(err)
	}
	if _, err := d.LiveChannelsByGuideKeys(ctx, unres, true, []GuideKey{{SourceID: 1, GuideKey: "ch1"}}, 50); err != nil {
		t.Fatal(err)
	}
	if _, err := d.HomeRowItems(ctx, unres, "popular", ItemQuery{Limit: 24, HomeAt: time.Now()}); err != nil {
		t.Fatal(err)
	}

	conn, err := d.read.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	stmts := keptStatementsList(t, conn)

	var foundLatest, foundDenseRatedTitle, foundSparseRatedTrack, foundContinue, foundPlayedAgain, foundGenreFacet, foundLiveLibFilter, foundGuideLookup, foundSharedPlay bool
	for _, s := range stmts {
		switch {
		case strings.HasPrefix(s, "SELECT i.id, i.last_child_added_at FROM items i ") && strings.Contains(s, "IS NOT NULL"):
			foundLatest = true
			plan := hotPathExplainPlan(t, conn, s, sql.Named("viewer_profile", unres.ProfileID), sql.Named("page_limit", 25))
			if !strings.Contains(plan, "INDEX items_by_latest") || strings.Contains(plan, "TEMP B-TREE FOR ORDER BY") {
				t.Errorf("SortLatest plan regressed:\n%s\n%s", s, plan)
			}
		case strings.HasPrefix(s, "SELECT i.id, i.sort_title FROM items i ") && strings.Contains(s, fmt.Sprintf("i.library_id IN (%d)", moviesLib.ID)) && strings.Contains(s, "rating_age <= 12"):
			foundDenseRatedTitle = true
			plan := hotPathExplainPlan(t, conn, s, sql.Named("viewer_profile", rated.ProfileID), sql.Named("page_limit", 25))
			if !strings.Contains(plan, "INDEX items_by_title") || strings.Contains(plan, "TEMP B-TREE FOR ORDER BY") {
				t.Errorf("dense rating-limited SortTitle fell back to temp sort:\n%s\n%s", s, plan)
			}
		case strings.HasPrefix(s, "SELECT i.id, i.sort_title FROM items i INDEXED BY items_by_rating") && strings.Contains(s, fmt.Sprintf("i.library_id IN (%d)", musicLib.ID)):
			foundSparseRatedTrack = true
		case strings.Contains(s, "FROM user_item_state s ") && strings.Contains(s, "CROSS JOIN items i ON i.id = s.item_id") &&
			strings.Contains(s, "s.position_ms > 0 OR s.position_text IS NOT NULL"):
			// Titles started again after they were finished are outside the in-progress index and
			// have one of their own, so neither read walks the titles that are simply finished.
			// The planner picks each index by itself: the hint only keeps it from changing its mind.
			index, hint := "INDEX user_item_state_in_progress", ""
			if strings.Contains(s, "s.played = 1") {
				foundPlayedAgain = true
				index, hint = "INDEX user_item_state_played_again", "INDEXED BY user_item_state_played_again "
			} else {
				foundContinue = true
			}
			for _, query := range []string{s, strings.Replace(s, hint, "", 1)} {
				plan := hotPathExplainPlan(t, conn, query, sql.Named("viewer_profile", unres.ProfileID), sql.Named("since", int64(0)), sql.Named("limit", 40))
				if !strings.Contains(plan, index) || strings.Contains(plan, "TEMP B-TREE") {
					t.Errorf("ContinueWatching did not read in order from %s:\n%s\n%s", index, query, plan)
				}
			}
		case strings.Contains(s, "WITH c(tag, n) AS MATERIALIZED"):
			foundGenreFacet = true
			plan := hotPathExplainPlan(t, conn, s, sql.Named("viewer_profile", unres.ProfileID))
			if strings.Contains(plan, "AUTOMATIC COVERING INDEX") {
				t.Errorf("Facets/Genre built an automatic covering index:\n%s\n%s", s, plan)
			}
		case strings.Contains(s, "FROM library_channels l CROSS JOIN channels c ON c.id = l.channel_id"):
			foundLiveLibFilter = true
			plan := hotPathExplainPlan(t, conn, s, sql.Named("owner", true), sql.Named("profile", unres.ProfileID))
			if strings.Contains(plan, "SCAN c") || strings.Contains(plan, "SEARCH c USING INDEX channels_by_name") {
				t.Errorf("ReadLiveFilters scanned channels instead of library_channels:\n%s\n%s", s, plan)
			}
		case strings.Contains(s, "c.guide_source_id = json_extract(k.value, '$[0]')"):
			foundGuideLookup = true
			plan := hotPathExplainPlan(t, conn, s, sql.Named("keys", `[[1,"ch1"]]`), sql.Named("profile", unres.ProfileID), sql.Named("owner", true), sql.Named("limit", 50))
			if !strings.Contains(plan, "INDEX channels_guide") {
				t.Errorf("LiveChannelsByGuideKeys did not use channels_guide:\n%s\n%s", s, plan)
			}
		case strings.Contains(s, PrefShareActivity):
			foundSharedPlay = true
			plan := hotPathExplainPlan(t, conn, s, sql.Named("since", int64(0)), sql.Named("as_of", now))
			if !strings.Contains(plan, "INDEX preferences_shared_activity") {
				t.Errorf("sharedPlay did not use preferences_shared_activity:\n%s\n%s", s, plan)
			}
		}
	}
	conn.Close()
	for name, ok := range map[string]bool{
		"SortLatest": foundLatest, "dense rated SortTitle": foundDenseRatedTitle,
		"sparse rated track": foundSparseRatedTrack, "ContinueWatching": foundContinue, "ContinueWatching played again": foundPlayedAgain,
		"Facets/Genre": foundGenreFacet, "ReadLiveFilters": foundLiveLibFilter,
		"LiveChannelsByGuideKeys": foundGuideLookup, "sharedPlay": foundSharedPlay,
	} {
		if !ok {
			t.Errorf("expected query %q was not observed in keptConn", name)
		}
	}

	// Verify sparse Facets/Letter uses a single GROUP BY query instead of 52 per-letter queries.
	_, hitsBefore, missesBefore := keptStats(t, d)
	if _, err := d.Facets(ctx, rated, ItemQuery{Library: musicLib.PublicID, Kinds: []ItemKind{KindTrack}}, FacetLetter); err != nil {
		t.Fatal(err)
	}
	_, hitsAfter, missesAfter := keptStats(t, d)
	if queries := (hitsAfter - hitsBefore) + (missesAfter - missesBefore); queries > 8 {
		t.Errorf("sparse Facets/Letter ran %d statements, want <= 8", queries)
	}
}

// The index of titles being played again holds those and nothing else. A finished title, and
// above all a finished book, which keeps the place that finished it, must stay out of it: Home
// would otherwise read everything a profile has finished.
func TestPlayedAgainIndexLeavesOutFinishedTitles(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	v, err := d.CreateSeedProfile(ctx, SeedProfile{Name: "viewer"})
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]string{}
	for _, l := range []struct {
		kind  string
		item  ItemKind
		names []string
	}{
		{LibraryMovies, KindMovie, []string{"Film finished", "Film started", "Film again", "Film finished twice"}},
		{LibraryBooks, KindBook, []string{"Book finished", "Book marked", "Book started", "Book again", "Book finished twice"}},
	} {
		lib, err := d.CreateLibrary(ctx, l.kind, l.kind, "en", []string{t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		b := ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []ImportDir{{}}}
		for _, name := range l.names {
			b.Items = append(b.Items, ImportItem{Kind: l.item, Title: name, Keys: []ItemKey{{Kind: KeyName, Key: name}}})
		}
		if _, err := d.Import(ctx, b); err != nil {
			t.Fatal(err)
		}
		page, err := d.Items(ctx, v, ItemQuery{Library: lib.PublicID, Kinds: []ItemKind{l.item}})
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range page.Items {
			ids[item.Title] = item.PublicID
		}
	}

	yes, position := true, int64(60_000)
	place, end := `{"progression":0.4}`, `{"progression":1,"atEnd":true}`
	watched, at := StateEdit{Watched: &yes}, StateEdit{PositionMS: &position}
	reading, finishes := StateEdit{PositionText: &place}, StateEdit{PositionText: &end}
	ago := time.Hour
	for _, edit := range []struct {
		title string
		StateEdit
	}{
		{"Film finished", at}, {"Film finished", watched},
		{"Film started", at},
		{"Film again", watched}, {"Film again", at},
		{"Film finished twice", watched}, {"Film finished twice", at}, {"Film finished twice", watched},
		{"Book finished", reading}, {"Book finished", finishes},
		{"Book marked", reading}, {"Book marked", watched},
		{"Book started", reading},
		{"Book again", finishes}, {"Book again", reading},
		{"Book finished twice", finishes}, {"Book finished twice", reading}, {"Book finished twice", finishes},
	} {
		ago -= time.Minute
		edit.Ago = ago
		if _, _, err := d.SetState(ctx, v, ids[edit.title], edit.StateEdit); err != nil {
			t.Fatalf("%s: %v", edit.title, err)
		}
	}
	var kept int
	if err := d.read.QueryRowContext(ctx, `SELECT count(*) FROM user_item_state WHERE played = 1 AND position_text IS NOT NULL`).Scan(&kept); err != nil || kept != 3 {
		t.Fatalf("%d finished books keep a place, %v; want 3", kept, err)
	}
	// A query's own conditions would hide a row that should not be in the index, so ask ANALYZE:
	// the first number it stores for an index is how many entries that index has.
	for index, want := range map[string]string{"user_item_state_played_again": "2", "user_item_state_in_progress": "2"} {
		var stat string
		if _, err := d.writeConn.ExecContext(ctx, `ANALYZE `+index); err != nil {
			t.Fatal(err)
		}
		if err := d.writeConn.QueryRowContext(ctx, `SELECT stat FROM sqlite_stat1 WHERE idx = ?`, index).Scan(&stat); err != nil {
			t.Fatal(err)
		}
		if entries, _, _ := strings.Cut(stat, " "); entries != want {
			t.Errorf("%s holds %s titles, want %s", index, entries, want)
		}
	}
	for _, row := range []struct {
		read func(context.Context, Viewer) ([]Item, error)
		want string
	}{{d.ContinueWatching, "Film again, Film started"}, {d.ContinueReading, "Book again, Book started"}} {
		items, err := row.read(ctx, v)
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, item := range items {
			names = append(names, item.Title)
		}
		if got := strings.Join(names, ", "); got != row.want {
			t.Errorf("in progress are %q, want %q", got, row.want)
		}
	}
}

// Batched hot paths must stay O(1) in query count and reuse prepared statements across
// different seeds, ids, and bursts.
func TestHotPathBatchingAndStatementCache(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	d.read.SetMaxOpenConns(1)

	lib, err := d.CreateLibrary(ctx, "Movies", LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	mb := ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []ImportDir{{}}}
	for n := range 40 {
		title := fmt.Sprintf("Film %02d", n)
		mb.Items = append(mb.Items, ImportItem{
			Kind: KindMovie, Title: title, AddedAt: now - int64(n)*1000,
			Keys: []ItemKey{{Kind: KeyName, Key: title}},
		})
	}
	if _, err := d.Import(ctx, mb); err != nil {
		t.Fatal(err)
	}
	v, err := d.CreateSeedProfile(ctx, SeedProfile{Name: "owner"})
	if err != nil {
		t.Fatal(err)
	}
	page, err := d.Items(ctx, v, ItemQuery{Library: lib.PublicID, Kinds: []ItemKind{KindMovie}, Limit: 40})
	if err != nil || len(page.Items) != 40 {
		t.Fatalf("seed movies: %d %v", len(page.Items), err)
	}
	itemPubs := make([]string, len(page.Items))
	for n, it := range page.Items {
		itemPubs[n] = it.PublicID
	}

	// Create 15 populated playlists + 5 saved views.
	for n := range 15 {
		if _, err := d.CreateList(ctx, v, NewList{Kind: ListPlaylist, Name: fmt.Sprintf("Playlist %02d", n), Items: itemPubs[n : n+6]}, "", "", time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	for n := range 5 {
		if _, err := d.CreateList(ctx, v, NewList{Kind: ListSavedView, Name: fmt.Sprintf("View %02d", n), Library: lib.PublicID, Query: "kind=movie"}, "", "", time.Now()); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Lists(20) must load covers in O(1) statements, not O(N) per list.
	_, h0, m0 := keptStats(t, d)
	lists, _, err := d.Lists(ctx, v, "", "", 50)
	if err != nil || len(lists) != 20 {
		t.Fatalf("Lists: %d %v", len(lists), err)
	}
	_, h1, m1 := keptStats(t, d)
	if q := (h1 - h0) + (m1 - m0); q > 10 {
		t.Errorf("Lists(20) ran %d queries, want <= 10 (batched covers)", q)
	}
	for _, l := range lists {
		if l.Kind == ListPlaylist && len(l.Covers) != 4 {
			t.Errorf("playlist %s has %d covers, want 4", l.Name, len(l.Covers))
		}
		if l.Kind == ListSavedView && len(l.Covers) != 0 {
			t.Errorf("saved view %s has %d covers, want 0", l.Name, len(l.Covers))
		}
	}

	// 2. SortRandom must reuse prepared statements across repeated invocations with new seeds.
	if _, err := d.Items(ctx, v, ItemQuery{Library: lib.PublicID, Kinds: []ItemKind{KindMovie}, Sort: SortRandom, Limit: 10}); err != nil {
		t.Fatal(err)
	}
	_, _, mBefore := keptStats(t, d)
	for range 5 {
		if _, err := d.Items(ctx, v, ItemQuery{Library: lib.PublicID, Kinds: []ItemKind{KindMovie}, Sort: SortRandom, Limit: 10}); err != nil {
			t.Fatal(err)
		}
	}
	_, _, mAfter := keptStats(t, d)
	if mAfter != mBefore {
		t.Errorf("SortRandom caused %d statement cache misses across 5 seeds, want 0", mAfter-mBefore)
	}

	// 3. Events burst must stay O(1) queries with zero cache misses on repeat.
	head, err := d.ChangesHead(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.write(ctx, User, func(tx *sql.Tx) error {
		for _, it := range page.Items {
			if err := appendChange(tx, Change{At: now, Topic: TopicItem, Op: OpUpdated, RefID: it.ID, LibraryID: lib.ID}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	// Warm once.
	ev, _, _, err := d.Events(ctx, v, head, 100)
	if err != nil || len(ev) != 40 {
		t.Fatalf("Events warm: %d %v", len(ev), err)
	}
	_, h0, m0 = keptStats(t, d)
	ev, _, _, err = d.Events(ctx, v, head, 100)
	if err != nil || len(ev) != 40 {
		t.Fatalf("Events second: %d %v", len(ev), err)
	}
	_, h1, m1 = keptStats(t, d)
	if m1 != m0 {
		t.Errorf("Events(40) had %d statement cache misses, want 0", m1-m0)
	}
	if q := (h1 - h0) + (m1 - m0); q > 6 {
		t.Errorf("Events(40) ran %d queries, want <= 6", q)
	}
}

// MatchSourceProgrammes caches now/next programmes across searches and invalidates cleanly
// on guide replacement, deletion, and clock transitions across programme boundaries.
func TestMatchSourceProgrammesCacheAndBoundaries(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	base := time.Date(2026, 11, 10, 12, 0, 0, 0, time.UTC)
	adult := 18
	pg := 12
	writeGuide := func(progs []GuideProgramme) {
		t.Helper()
		if err := d.ReplaceSourceGuide(ctx, 1, func(add func(GuideProgramme) error) error {
			for _, p := range progs {
				if err := add(p); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	writeGuide([]GuideProgramme{
		{GuideKey: "ch1", StartsAt: base.Add(-30 * time.Minute), EndsAt: base.Add(30 * time.Minute), ProgrammeKey: "p1", Title: "Morning News", RatingAge: &pg},
		{GuideKey: "ch1", StartsAt: base.Add(30 * time.Minute), EndsAt: base.Add(90 * time.Minute), ProgrammeKey: "p2", Title: "Noon Drama", RatingAge: &adult},
		{GuideKey: "ch1", StartsAt: base.Add(90 * time.Minute), EndsAt: base.Add(150 * time.Minute), ProgrammeKey: "p3", Title: "Afternoon Special", RatingAge: &pg},
	})

	// Now and next match; third programme does not; rating limit hides Noon Drama.
	hits, err := d.MatchSourceProgrammes(ctx, base, "morning", &pg)
	if err != nil || len(hits) != 1 || hits[GuideKey{1, "ch1"}].Title != "Morning News" {
		t.Fatalf("now match: %+v %v", hits, err)
	}
	hits, err = d.MatchSourceProgrammes(ctx, base, "noon", &pg)
	if err != nil || len(hits) != 0 {
		t.Fatalf("rating limit leaked adult programme: %+v %v", hits, err)
	}
	hits, err = d.MatchSourceProgrammes(ctx, base, "noon", nil)
	if err != nil || len(hits) != 1 {
		t.Fatalf("unrestricted next match: %+v %v", hits, err)
	}
	hits, err = d.MatchSourceProgrammes(ctx, base, "afternoon", nil)
	if err != nil || len(hits) != 0 {
		t.Fatalf("third programme matched now/next: %+v %v", hits, err)
	}

	// Advancing clock past Morning News's end exposes Afternoon Special as next.
	hits, err = d.MatchSourceProgrammes(ctx, base.Add(30*time.Minute), "afternoon", &pg)
	if err != nil || len(hits) != 1 || hits[GuideKey{1, "ch1"}].Title != "Afternoon Special" {
		t.Fatalf("boundary advance did not refresh cache: %+v %v", hits, err)
	}

	// Replacing guide immediately invalidates cached snapshot.
	writeGuide([]GuideProgramme{
		{GuideKey: "ch1", StartsAt: base.Add(-10 * time.Minute), EndsAt: base.Add(50 * time.Minute), ProgrammeKey: "p4", Title: "Breaking Update"},
	})
	hits, err = d.MatchSourceProgrammes(ctx, base, "breaking", nil)
	if err != nil || len(hits) != 1 || hits[GuideKey{1, "ch1"}].Title != "Breaking Update" {
		t.Fatalf("replace did not invalidate cache: %+v %v", hits, err)
	}
	hits, err = d.MatchSourceProgrammes(ctx, base, "morning", nil)
	if err != nil || len(hits) != 0 {
		t.Fatalf("stale programme survived replace: %+v %v", hits, err)
	}

	// Dropping channel guide invalidates cache.
	if err := d.DropChannelGuide(ctx, 1, "ch1"); err != nil {
		t.Fatal(err)
	}
	hits, err = d.MatchSourceProgrammes(ctx, base, "breaking", nil)
	if err != nil || len(hits) != 0 {
		t.Fatalf("stale programme survived drop: %+v %v", hits, err)
	}
}

// SummarizePlays must aggregate top people, top titles (including removed user/item rows),
// and local-time weekday/hour buckets in one pass.
func TestSummarizePlaysSinglePass(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	t1 := time.Date(2026, 6, 15, 14, 30, 0, 0, time.Local) // Monday 14:xx
	t2 := time.Date(2026, 6, 16, 20, 15, 0, 0, time.Local) // Tuesday 20:xx
	if err := d.write(ctx, User, func(tx *sql.Tx) error {
		for _, q := range []string{
			`INSERT INTO users (id, public_id, username, role, all_libraries, created_at, updated_at) VALUES (1, 'usr_1', 'alice', 'owner', 1, 0, 0)`,
			`INSERT INTO libraries (id, public_id, name, kind, created_at, updated_at) VALUES (1, 'lib_1', 'Movies', 'movies', 0, 0)`,
			`INSERT INTO items (id, public_id, library_id, kind, title, sort_title, added_at, updated_at) VALUES (10, 'itm_10', 1, 1, 'Alpha', 'alpha', 0, 0)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
		rows := []struct {
			ev, acc, title string
			sub            any
			uid, iid       any
			at, watched    int64
		}{
			{"e1", "alice", "Alpha", nil, 1, 10, t1.UnixMilli(), 1000},
			{"e2", "alice", "Alpha", nil, 1, 10, t1.Add(time.Minute).UnixMilli(), 2000},
			{"e3", "ghost", "Deleted Film", "Sub", nil, nil, t2.UnixMilli(), 500},
		}
		for _, r := range rows {
			if _, err := tx.Exec(`INSERT INTO play_history (profile_name, account_name, client_event_id, played_at, watched_ms, item_kind, title, subtitle, user_id, item_id, library_id)
				VALUES ('p', ?, ?, ?, ?, 1, ?, ?, ?, ?, 1)`, r.acc, r.ev, r.at, r.watched, r.title, r.sub, r.uid, r.iid); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	sum, err := d.SummarizePlays(ctx, PlayQuery{Asker: 1})
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.People) != 2 || sum.People[0].ID != "usr_1" || sum.People[0].Plays != 2 || sum.People[0].WatchedMS != 3000 ||
		sum.People[1].Name != "ghost" || sum.People[1].ID != "" || sum.People[1].Plays != 1 {
		t.Fatalf("unexpected people summary: %+v", sum.People)
	}
	if len(sum.Titles) != 2 || sum.Titles[0].ID != "itm_10" || sum.Titles[0].Plays != 2 ||
		sum.Titles[1].Name != "Deleted Film" || sum.Titles[1].Detail != "Sub" || sum.Titles[1].ID != "" {
		t.Fatalf("unexpected titles summary: %+v", sum.Titles)
	}
	if sum.Busiest[int(t1.Weekday())][t1.Hour()] != 2 || sum.Busiest[int(t2.Weekday())][t2.Hour()] != 1 {
		t.Fatalf("unexpected busiest buckets: mon14=%d tue20=%d",
			sum.Busiest[int(t1.Weekday())][t1.Hour()], sum.Busiest[int(t2.Weekday())][t2.Hour()])
	}
}
