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

func TestSQLiteWALNormalCoveringImageIndexesAndParameterizedHotPaths(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	d.read.SetMaxOpenConns(1)

	// 1. PRAGMA synchronous must be NORMAL (1) in WAL mode.
	var syncMode int
	var journalMode string
	if err := d.writeConn.QueryRowContext(ctx, `PRAGMA synchronous`).Scan(&syncMode); err != nil {
		t.Fatal(err)
	}
	if err := d.writeConn.QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&journalMode); err != nil {
		t.Fatal(err)
	}
	if syncMode != 1 || !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("WAL/sync = %s / %d, want wal / 1 (NORMAL)", journalMode, syncMode)
	}

	// Seed movies, shows, seasons, episodes, images, people, collections, and playlists.
	moviesLib, err := d.CreateLibrary(ctx, "Movies", LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	showsLib, err := d.CreateLibrary(ctx, "Shows", LibraryShows, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	mb := ImportBatch{LibraryID: moviesLib.ID, PathID: moviesLib.Paths[0].ID, Scan: 1, Dirs: []ImportDir{{}}}
	for n := range 10 {
		title := fmt.Sprintf("Film %02d", n)
		mb.Items = append(mb.Items, ImportItem{
			Kind:    KindMovie,
			Title:   title,
			AddedAt: now - int64(n)*1000,
			Keys:    []ItemKey{{Kind: KeyName, Key: title}},
			Tags:    []TagName{{Kind: TagGenre, Name: "Sci-Fi"}},
			Images: []ImportImage{
				{Role: ImagePoster, Source: ImageFromFile, FileHash: fmt.Sprintf("%032x", n+1), Width: 1000, Height: 1500},
				{Role: ImageBackdrop, Source: ImageFromFile, FileHash: fmt.Sprintf("%032x", n+101), Width: 1920, Height: 1080},
			},
		})
	}
	if _, err := d.Import(ctx, mb); err != nil {
		t.Fatal(err)
	}
	one, two := 1, 2
	sb := ImportBatch{LibraryID: showsLib.ID, PathID: showsLib.Paths[0].ID, Scan: 1, Dirs: []ImportDir{{}}}
	for s := range 3 {
		sk := ItemKey{Kind: KeyName, Key: fmt.Sprintf("show-%d", s)}
		s1k := ItemKey{Kind: KeyName, Key: fmt.Sprintf("show-%d-s1", s)}
		sb.Items = append(sb.Items,
			ImportItem{
				Kind: KindShow, Title: fmt.Sprintf("Show %d", s), AddedAt: now, Keys: []ItemKey{sk},
				Images: []ImportImage{{Role: ImageLogo, Source: ImageFromFile, FileHash: fmt.Sprintf("%032x", 500+s), Width: 1200, Height: 480}},
			},
			ImportItem{Kind: KindSeason, Parent: &sk, IndexNumber: &one, Title: "Season 1", AddedAt: now, Keys: []ItemKey{s1k}},
			ImportItem{Kind: KindEpisode, Parent: &s1k, IndexNumber: &one, ParentIndex: &one, Title: "Ep 1", AddedAt: now, Keys: []ItemKey{{Kind: KeyName, Key: fmt.Sprintf("show-%d-e1", s)}}},
			ImportItem{Kind: KindEpisode, Parent: &s1k, IndexNumber: &two, ParentIndex: &one, Title: "Ep 2", AddedAt: now, Keys: []ItemKey{{Kind: KeyName, Key: fmt.Sprintf("show-%d-e2", s)}}},
		)
	}
	if _, err := d.Import(ctx, sb); err != nil {
		t.Fatal(err)
	}
	v, err := d.CreateSeedProfile(ctx, SeedProfile{Name: "owner"})
	if err != nil {
		t.Fatal(err)
	}

	// 2. EXPLAIN QUERY PLAN: selectedImages must use COVERING INDEX images_item_selected with NO TEMP B-TREE FOR ORDER BY.
	conn, err := d.read.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	imgPlan := hotPathExplainPlan(t, conn,
		`SELECT im.item_id, im.id, im.role, ifnull(im.file_hash, ''), ifnull(im.width, 0),
			ifnull(im.height, 0), ifnull(im.placeholder, '')
		FROM json_each(@ids) j CROSS JOIN images im ON im.item_id = j.value
		WHERE im.item_id IS NOT NULL AND im.selected = 1`,
		sql.Named("ids", "[1,2,3]"))
	if !strings.Contains(imgPlan, "COVERING INDEX images_item_selected") {
		t.Fatalf("selectedImages did not use covering index images_item_selected: %s", imgPlan)
	}
	if strings.Contains(imgPlan, "TEMP B-TREE FOR ORDER BY") {
		t.Fatalf("selectedImages regressed to TEMP B-TREE FOR ORDER BY: %s", imgPlan)
	}

	personImgPlan := hotPathExplainPlan(t, conn,
		`SELECT id, role, ifnull(file_hash, ''), ifnull(width, 0), ifnull(height, 0), ifnull(placeholder, '')
		FROM images WHERE person_id = ? AND person_id IS NOT NULL AND selected = 1`, 1)
	if !strings.Contains(personImgPlan, "COVERING INDEX images_person_selected") {
		t.Fatalf("Person images did not use covering index images_person_selected: %s", personImgPlan)
	}
	conn.Close()

	// 3. Statement cache reuse across distinct show parents, playlists, and guide channel batches.
	shows, err := d.Items(ctx, v, ItemQuery{Library: showsLib.PublicID, Kinds: []ItemKind{KindShow}})
	if err != nil || len(shows.Items) != 3 {
		t.Fatalf("shows: %d %v", len(shows.Items), err)
	}
	// Warm with show 0, then shows 1 & 2 must cause 0 statement cache misses.
	if _, err := d.Items(ctx, v, ItemQuery{Parent: shows.Items[0].PublicID, Kinds: []ItemKind{KindSeason}}); err != nil {
		t.Fatal(err)
	}
	_, _, missBefore := keptStats(t, d)
	for _, sh := range shows.Items[1:] {
		if _, err := d.Items(ctx, v, ItemQuery{Parent: sh.PublicID, Kinds: []ItemKind{KindSeason}}); err != nil {
			t.Fatal(err)
		}
	}
	_, _, missAfter := keptStats(t, d)
	if missAfter != missBefore {
		t.Fatalf("Items(Parent=...) across different shows had %d statement cache misses, want 0", missAfter-missBefore)
	}

	// Playlists: ListEntries across distinct lists must reuse statements.
	movies, err := d.Items(ctx, v, ItemQuery{Library: moviesLib.PublicID, Kinds: []ItemKind{KindMovie}})
	if err != nil || len(movies.Items) < 4 {
		t.Fatalf("movies: %d %v", len(movies.Items), err)
	}
	l1, err := d.CreateList(ctx, v, NewList{Kind: ListPlaylist, Name: "P1", Items: []string{movies.Items[0].PublicID, movies.Items[1].PublicID}}, "", "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	l2, err := d.CreateList(ctx, v, NewList{Kind: ListPlaylist, Name: "P2", Items: []string{movies.Items[2].PublicID, movies.Items[3].PublicID}}, "", "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.ListEntries(ctx, v, ItemQuery{List: l1.PublicID}); err != nil {
		t.Fatal(err)
	}
	_, _, missBefore = keptStats(t, d)
	if _, err := d.ListEntries(ctx, v, ItemQuery{List: l2.PublicID}); err != nil {
		t.Fatal(err)
	}
	_, _, missAfter = keptStats(t, d)
	if missAfter != missBefore {
		t.Fatalf("ListEntries across distinct playlists had %d statement cache misses, want 0", missAfter-missBefore)
	}

	// GuideForChannels must reuse prepared SQL with json_each(@wanted) across different batches.
	base := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	if err := d.ReplaceSourceGuide(ctx, 1, func(add func(GuideProgramme) error) error {
		for _, ch := range []string{"c1", "c2", "c3"} {
			if err := add(GuideProgramme{GuideKey: ch, StartsAt: base, EndsAt: base.Add(time.Hour), ProgrammeKey: ch + "-p1", Title: "Show " + ch}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	gotGuide, err := d.GuideForChannels(ctx, []LiveChannel{
		{Kind: ChannelFromSource, GuideSource: 1, GuideKey: "c1"},
		{Kind: ChannelFromSource, GuideSource: 1, GuideKey: "c2"},
		{Kind: ChannelFromSource, GuideSource: 1, GuideKey: "c3"},
	}, base.Add(10*time.Minute), base.Add(2*time.Hour), 4)
	if err != nil || len(gotGuide) != 3 || len(gotGuide[0]) != 1 || gotGuide[2][0].Title != "Show c3" {
		t.Fatalf("GuideForChannels: %+v %v", gotGuide, err)
	}

	// 4. ItemRelated single-TX bundle returns consistent results.
	bundle, err := d.ItemRelated(ctx, v, movies.Items[0].PublicID, 12)
	if err != nil {
		t.Fatalf("ItemRelated: %v", err)
	}
	if len(bundle.TitleRows) == 0 {
		t.Fatalf("ItemRelated expected genre TitleRow for movies sharing Sci-Fi, got none")
	}

	// 5. HomeCollectionsByIDs returns requested visible nonempty collections in a single TX.
	colA, err := d.CreateCollection(ctx, NewCollection{Viewer: v, Library: moviesLib.PublicID, Title: "Alpha", Items: []string{movies.Items[0].PublicID}})
	if err != nil {
		t.Fatal(err)
	}
	colB, err := d.CreateCollection(ctx, NewCollection{Viewer: v, Library: moviesLib.PublicID, Title: "Beta", Items: []string{movies.Items[1].PublicID}})
	if err != nil {
		t.Fatal(err)
	}
	foundCols, err := d.HomeCollectionsByIDs(ctx, v, []string{colA, colB, "missing"})
	if err != nil || len(foundCols) != 2 {
		t.Fatalf("HomeCollectionsByIDs = %+v %v, want 2", foundCols, err)
	}

	// 6. EpisodeContexts attaches the root show's selected logo + dimensions.
	epPage, err := d.Items(ctx, v, ItemQuery{Parent: shows.Items[0].PublicID, Kinds: []ItemKind{KindEpisode}})
	if err != nil || len(epPage.Items) == 0 {
		t.Fatalf("episodes: %d %v", len(epPage.Items), err)
	}
	ctxs, err := d.EpisodeContexts(ctx, v, []string{epPage.Items[0].PublicID})
	if err != nil {
		t.Fatal(err)
	}
	ec, ok := ctxs[epPage.Items[0].PublicID]
	if !ok || ec.Logo == nil || ec.Logo.Width != 1200 || ec.Logo.Height != 480 {
		t.Fatalf("EpisodeContexts logo = %+v, want 1200x480 logo", ec.Logo)
	}
}
