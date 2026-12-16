package db_test

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// A search.db left over from before a restore (or from another database) is never adopted
// or served, even when the restored/branched database's changes head is at or above the
// stale search.db cursor.
func TestSearchDiscardsStaleIndexAfterRestoredOrBranchedDB(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	mainPath := filepath.Join(dir, "main.db")
	searchPath := filepath.Join(dir, "search.db")
	backupPath := filepath.Join(t.TempDir(), "backup.db")

	openWithSearch := func(path string) *db.DB {
		t.Helper()
		d, err := db.Open(ctx, path)
		if err != nil {
			t.Fatal(err)
		}
		d.StartSearch(searchPath, slog.New(slog.DiscardHandler))
		return d
	}

	d := openWithSearch(mainPath)
	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{"/media/movies"})
	if err != nil {
		t.Fatal(err)
	}
	v, err := d.CreateSeedProfile(ctx, db.SeedProfile{Name: "viewer"})
	if err != nil {
		t.Fatal(err)
	}
	addMovie := func(target *db.DB, l db.Library, keyName, title string) {
		t.Helper()
		_, err := target.Import(ctx, db.ImportBatch{
			LibraryID: l.ID,
			PathID:    l.Paths[0].ID,
			Scan:      1,
			Items:     []db.ImportItem{{Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyFolder, Key: keyName}}, Title: title}},
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	addMovie(d, lib, "before", "BeforeBackup")
	if err := d.BackupTo(ctx, backupPath, nil); err != nil {
		t.Fatal(err)
	}
	// Advance main.db and search.db past the backup snapshot.
	addMovie(d, lib, "after", "AfterBackup")
	if err := d.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	staleHead, err := d.ChangesHead(ctx)
	if err != nil {
		t.Fatal(err)
	}
	found, err := d.Search(ctx, v, db.SearchQuery{Text: "afterbackup"})
	if err != nil || len(found.Groups[0].Items) != 1 {
		t.Fatalf("before restore, search for AfterBackup = %+v, %v", found, err)
	}
	d.Close()

	// Simulate restoring the backup while search.db from the newer state remains on disk.
	raw, err := os.ReadFile(backupPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		os.Remove(mainPath + suffix)
	}
	if err := os.WriteFile(mainPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	// Open the restored DB, run Restored (rotating db.epoch), and advance its changes head
	// past the stale search.db cursor BEFORE starting search.
	d, err = db.Open(ctx, mainPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Restored(ctx, nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	addMovie(d, lib, "branch1", "BranchedOne")
	addMovie(d, lib, "branch2", "BranchedTwo")
	newHead, err := d.ChangesHead(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if newHead < staleHead {
		t.Fatalf("expected restored DB changes head %d >= stale search cursor %d", newHead, staleHead)
	}

	// Starting search must reject the stale search.db immediately in adopt() and rebuild.
	d.StartSearch(searchPath, slog.New(slog.DiscardHandler))
	// Any search right after StartSearch must either report unavailable (while rebuilding)
	// or already reflect the rebuilt DB — never return the stale pre-restore title.
	if res, err := d.Search(ctx, v, db.SearchQuery{Text: "afterbackup"}); err == nil && len(res.Groups[0].Items) > 0 {
		t.Fatalf("stale pre-restore search.db served AfterBackup: %+v", res.Groups[0].Items)
	} else if err != nil && !errors.Is(err, db.ErrSearchUnavailable) {
		t.Fatalf("unexpected error while rebuilding: %v", err)
	}

	if err := d.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"beforebackup", "branchedone", "branchedtwo"} {
		res, err := d.Search(ctx, v, db.SearchQuery{Text: want})
		if err != nil || len(res.Groups[0].Items) != 1 {
			t.Errorf("after rebuild, search %q = %+v, %v", want, res, err)
		}
	}
	if res, err := d.Search(ctx, v, db.SearchQuery{Text: "afterbackup"}); err != nil || len(res.Groups[0].Items) != 0 {
		t.Errorf("after rebuild, stale AfterBackup still found: %+v, %v", res, err)
	}

	// Rotating the epoch while search is already running triggers a rebuild through follow().
	if err := d.Restored(ctx, nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	addMovie(d, lib, "branch3", "BranchedThree")
	if err := d.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	if res, err := d.Search(ctx, v, db.SearchQuery{Text: "branchedthree"}); err != nil || len(res.Groups[0].Items) != 1 {
		t.Errorf("after live epoch rotation, search BranchedThree = %+v, %v", res, err)
	}
	d.Close()

	// A completely separate database with changes.head >= cursor must also discard the stale
	// search.db from the first database without calling Restored.
	otherDir := t.TempDir()
	otherMain := filepath.Join(otherDir, "main.db")
	other, err := db.Open(ctx, otherMain)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	otherLib, err := other.CreateLibrary(ctx, "Other", db.LibraryMovies, "en", []string{"/media/other"})
	if err != nil {
		t.Fatal(err)
	}
	otherViewer, err := other.CreateSeedProfile(ctx, db.SeedProfile{Name: "other"})
	if err != nil {
		t.Fatal(err)
	}
	for _, title := range []string{"FreshOne", "FreshTwo", "FreshThree", "FreshFour", "FreshFive"} {
		addMovie(other, otherLib, title, title)
	}
	other.StartSearch(searchPath, slog.New(slog.DiscardHandler))
	if err := other.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	if res, err := other.Search(ctx, otherViewer, db.SearchQuery{Text: "branchedone"}); err != nil || len(res.Groups[0].Items) != 0 {
		t.Errorf("separate DB served stale title from first DB's search.db: %+v, %v", res, err)
	}
	if res, err := other.Search(ctx, otherViewer, db.SearchQuery{Text: "freshfive"}); err != nil || len(res.Groups[0].Items) != 1 {
		t.Errorf("separate DB did not index its own title: %+v, %v", res, err)
	}
}
