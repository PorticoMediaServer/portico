package db

import (
	"context"
	"database/sql"
	"log/slog"
	"path/filepath"
	"testing"
	"time"
)

func TestToRefreshIncludesMusicAlbums(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	if err := CheckSchema(ctx, d.read); err != nil {
		t.Fatalf("CheckSchema: %v", err)
	}

	lib, err := d.CreateLibrary(ctx, "Music", LibraryMusic, "en", []string{"/media/music"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.Import(ctx, ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1,
		Items: []ImportItem{
			{Kind: KindArtist, Title: "Boards of Canada", Keys: []ItemKey{{Kind: KeyName, Key: "artist-boc"}}},
			{Kind: KindAlbum, Title: "Geogaddi", ParentRow: 1, ChildKey: "geogaddi", Keys: []ItemKey{{Kind: KeyName, Key: "album-geo"}}},
		},
	}); err != nil {
		t.Fatal(err)
	}

	var albumID int64
	if err := d.read.QueryRowContext(ctx, `SELECT id FROM items WHERE kind = ?`, KindAlbum).Scan(&albumID); err != nil {
		t.Fatal(err)
	}
	if err := d.ApplyDetails(ctx, Background, albumID, ItemDetails{
		Match:       MatchFound,
		Title:       "Geogaddi",
		ExternalIDs: []ExternalID{{Provider: "musicbrainz", ID: "rel-geo"}},
	}); err != nil {
		t.Fatal(err)
	}

	items, err := d.ToRefresh(ctx, lib.ID, time.Now().Add(time.Minute).UnixMilli(), nil, 50)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, it := range items {
		if it.ID == albumID && it.Kind == KindAlbum {
			found = true
		}
	}
	if !found {
		t.Fatalf("ToRefresh skipped matched music album (id=%d): got %+v", albumID, items)
	}
}

func TestSearchIndexSkipsUnchangedSeasonFanout(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	d, err := Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	d.StartSearch(filepath.Join(dir, "search.db"), slog.New(slog.DiscardHandler))
	defer d.Close()

	lib, err := d.CreateLibrary(ctx, "Shows", LibraryShows, "en", []string{"/media/shows"})
	if err != nil {
		t.Fatal(err)
	}
	s1, e1, e2 := 1, 1, 2
	if _, err := d.Import(ctx, ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1,
		Items: []ImportItem{
			{Kind: KindShow, Title: "Starlight", Keys: []ItemKey{{Kind: KeyName, Key: "show-1"}}},
			{Kind: KindSeason, Title: "Season 1", IndexNumber: &s1, ParentRow: 1, ChildKey: "s1"},
			{Kind: KindEpisode, Title: "Pilot", IndexNumber: &e1, ParentIndex: &s1, ParentRow: 2, ChildKey: "e1"},
			{Kind: KindEpisode, Title: "Second", IndexNumber: &e2, ParentIndex: &s1, ParentRow: 2, ChildKey: "e2"},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := d.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}

	var seasonID int64
	var seasonPub string
	var seasonRev int64
	if err := d.read.QueryRowContext(ctx, `SELECT id, public_id, revision FROM items WHERE kind = ?`, KindSeason).Scan(&seasonID, &seasonPub, &seasonRev); err != nil {
		t.Fatal(err)
	}

	// Touch the season row (simulating episode count/availability update) without changing labels.
	before := d.search.seasonFanouts.Load()
	for range 3 {
		if err := d.write(ctx, Background, func(tx *sql.Tx) error {
			now := time.Now().UnixMilli()
			if _, err := tx.Exec(`UPDATE items SET updated_at = ? WHERE id = ?`, now, seasonID); err != nil {
				return err
			}
			return appendChange(tx, Change{At: now, Topic: TopicItem, Op: OpUpdated, RefID: seasonID, LibraryID: lib.ID})
		}); err != nil {
			t.Fatal(err)
		}
		if err := d.SearchCaughtUp(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if got := d.search.seasonFanouts.Load() - before; got != 0 {
		t.Fatalf("unchanged season updates triggered %d episode fan-outs; want 0", got)
	}

	// Adding a TagLabel on the season MUST trigger episode fan-out.
	labels := []string{"kids-block"}
	if _, err := d.EditMetadata(ctx, seasonPub, seasonRev, MetadataEdit{Labels: &labels}); err != nil {
		t.Fatal(err)
	}
	if err := d.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	if got := d.search.seasonFanouts.Load() - before; got != 1 {
		t.Fatalf("labeled season update triggered %d fan-outs; want 1", got)
	}

	// Subsequent season touch with the same label must NOT fan out again.
	if err := d.write(ctx, Background, func(tx *sql.Tx) error {
		now := time.Now().UnixMilli()
		if _, err := tx.Exec(`UPDATE items SET updated_at = ? WHERE id = ?`, now, seasonID); err != nil {
			return err
		}
		return appendChange(tx, Change{At: now, Topic: TopicItem, Op: OpUpdated, RefID: seasonID, LibraryID: lib.ID})
	}); err != nil {
		t.Fatal(err)
	}
	if err := d.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	if got := d.search.seasonFanouts.Load() - before; got != 1 {
		t.Fatalf("same-label season update triggered %d fan-outs; want 1", got)
	}
}

func TestImportExtraSubtypePersistedInExtraJSON(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	lib, err := d.CreateLibrary(ctx, "Movies", LibraryMovies, "en", []string{"/media/movies"})
	if err != nil {
		t.Fatal(err)
	}
	filmKey := FolderKey(lib.Paths[0].ID, "Blade Runner (1982)")
	if _, err := d.Import(ctx, ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1,
		Items: []ImportItem{
			{Kind: KindMovie, Title: "Blade Runner", Keys: []ItemKey{filmKey}},
			{Kind: KindExtra, Title: "Making Of", Keys: []ItemKey{{Kind: KeyName, Key: "extra-making-of"}},
				ExtraOf: []ItemKey{filmKey}, ExtraKind: RelationExtra, ExtraSubtype: "featurette"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	var extraType string
	if err := d.read.QueryRowContext(ctx, `SELECT ifnull(extra ->> '$.extraType', '') FROM items WHERE kind = ?`, KindExtra).Scan(&extraType); err != nil {
		t.Fatal(err)
	}
	if extraType != "featurette" {
		t.Fatalf("items.extra $.extraType = %q, want featurette", extraType)
	}
}
