package scan_test

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/scan"
)

// age makes a file look as if it was last written an hour ago, long since copied.
func (f *fixture) age(rel string) {
	f.t.Helper()
	at := time.Now().Add(-time.Hour)
	if err := os.Chtimes(filepath.Join(f.root, filepath.FromSlash(rel)), at, at); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) storedSize(folder, name string) int64 {
	f.t.Helper()
	stored, err := f.d.Folder(ctx, f.lib.Paths[0].ID, folder)
	if err != nil {
		f.t.Fatal(err)
	}
	return stored.Files[name].Size
}

// overwrite changes a file without changing the time of its folder, as the rest of a copy does.
func (f *fixture) overwrite(rel string, size int) {
	f.t.Helper()
	full := filepath.Join(f.root, filepath.FromSlash(rel))
	folder, err := os.Stat(filepath.Dir(full))
	if err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(full, make([]byte, size), 0o644); err != nil {
		f.t.Fatal(err)
	}
	if now, err := os.Stat(filepath.Dir(full)); err != nil || !now.ModTime().Equal(folder.ModTime()) {
		f.t.Fatalf("the folder's time moved: %v", err)
	}
}

// A scan catches a file halfway through being copied in. Finishing the copy does not touch the
// folder, and the next scan by schedule still finds the whole file.
func TestAFileCaughtMidCopyIsReadAgainByTheNextScheduledScan(t *testing.T) {
	const rel = "Copied (2020)/Copied (2020).mkv"
	f := newFixture(t, db.LibraryMovies)
	f.write(rel)
	src := &countingSource{Local: scan.Local{Root: f.root}, lists: map[string]int{}}
	f.s.Source = func(string) scan.Source { return src }
	f.scan()
	f.overwrite(rel, 10_000)
	f.s.Scheduled = true
	f.scan()
	if size := f.storedSize("Copied (2020)", "Copied (2020).mkv"); size != 10_000 {
		t.Fatalf("stored size is %d, want 10000", size)
	}
	// Once the file has been left alone the folder is stored with its time and passed over.
	f.age(rel)
	f.scan()
	listed := src.lists["Copied (2020)"]
	f.scan()
	if src.lists["Copied (2020)"] != listed {
		t.Fatal("a folder whose files are settled was listed again")
	}
}

// A change heard in a folder has it listed whatever its time says: a film replaced in place,
// long after it was copied, changes the file and not the folder.
func TestAFolderAChangeWasHeardInIsListed(t *testing.T) {
	const rel = "Replaced (2020)/Replaced (2020).mkv"
	f := newFixture(t, db.LibraryMovies)
	f.write(rel)
	f.age(rel)
	f.scan()
	f.overwrite(rel, 10_000)
	f.s.Scheduled = true
	for _, c := range []struct {
		name  string
		heard map[string]bool
		size  int64
	}{
		{"in another folder", map[string]bool{filepath.Join(f.root, "Elsewhere"): true}, f.storedSize("Replaced (2020)", "Replaced (2020).mkv")},
		{"in this folder", map[string]bool{filepath.Join(f.root, "Replaced (2020)"): true}, 10_000},
	} {
		f.s.Heard = c.heard
		f.scan()
		if size := f.storedSize("Replaced (2020)", "Replaced (2020).mkv"); size != c.size {
			t.Errorf("heard %s: stored size is %d, want %d", c.name, size, c.size)
		}
	}
	// A change whose folder is not known has every folder listed.
	f.overwrite(rel, 20_000)
	f.s.Heard = map[string]bool{"": true}
	f.scan()
	if size := f.storedSize("Replaced (2020)", "Replaced (2020).mkv"); size != 20_000 {
		t.Errorf("heard somewhere: stored size is %d, want 20000", size)
	}
}
