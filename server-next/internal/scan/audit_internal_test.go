package scan

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func TestVersionOrderPreservesFourPlusParts(t *testing.T) {
	v := &version{}
	// Insert 11 parts in scrambled order to verify parallel slice sorting does not corrupt indices.
	order := []int{10, 2, 11, 1, 7, 4, 9, 3, 8, 5, 6}
	for _, n := range order {
		v.parts = append(v.parts, &found{rel: fmt.Sprintf("Movie - Part %d.mkv", n)})
		v.numbers = append(v.numbers, n)
	}
	v.order()
	for i := range 11 {
		wantNum := i + 1
		wantRel := fmt.Sprintf("Movie - Part %d.mkv", wantNum)
		if v.numbers[i] != wantNum || v.parts[i].rel != wantRel {
			t.Fatalf("index %d: got (%d, %q), want (%d, %q)", i, v.numbers[i], v.parts[i].rel, wantNum, wantRel)
		}
	}
}

func TestLocalListSkipsDanglingSymlinkAndReturnsPermissionError(t *testing.T) {
	root := t.TempDir()
	// Dangling symlink (fs.ErrNotExist) must be skipped cleanly.
	if err := os.Symlink(filepath.Join(root, "does-not-exist"), filepath.Join(root, "dangling.mkv")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "ok.mkv"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	src := Local{Root: root}
	entries, err := src.List(context.Background(), "")
	if err != nil {
		t.Fatalf("List with dangling symlink failed: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "ok.mkv" {
		t.Fatalf("entries = %+v, want [ok.mkv]", entries)
	}

	// Self-referential symlink loop (ELOOP) must also be skipped cleanly.
	if err := os.Symlink(filepath.Join(root, "loop.mkv"), filepath.Join(root, "loop.mkv")); err != nil {
		t.Fatal(err)
	}
	entries, err = src.List(context.Background(), "")
	if err != nil {
		t.Fatalf("List with symlink loop failed: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "ok.mkv" {
		t.Fatalf("entries after loop = %+v, want [ok.mkv]", entries)
	}
}

func TestMountAppearingAsNetworkShareDropsInotifyWatch(t *testing.T) {
	root := t.TempDir()
	d, err := db.Open(context.Background(), filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	lib, err := d.CreateLibrary(context.Background(), "Movies", db.LibraryMovies, "en", []string{root})
	if err != nil {
		t.Fatal(err)
	}

	orig := isNetworkShare
	netMount := false
	isNetworkShare = func(string) bool { return netMount }
	t.Cleanup(func() { isNetworkShare = orig })

	w := newWatcher()
	if w == nil {
		t.Skip("watcher unavailable")
	}
	defer w.close()

	m := &Manager{
		scanner:    &Scanner{DB: d},
		watcher:    w,
		running:    true,
		watched:    map[string]bool{lib.PublicID: true},
		watchRoots: map[string]map[string]string{lib.PublicID: {root: "1:1"}},
		pending:    map[string]bool{},
		stats:      map[string]Stats{},
	}

	// Initially local -> watched, every = 0 (watched in real time).
	watched, every, ok := m.FolderSchedule(lib, lib.Paths[0])
	if !ok || !watched || every != 0 {
		t.Fatalf("local FolderSchedule = (%v, %v, %v), want (true, 0, true)", watched, every, ok)
	}

	// Simulate NAS mount appearing over the mountpoint after boot.
	netMount = true
	watched, every, ok = m.FolderSchedule(lib, lib.Paths[0])
	if !ok || watched || every != networkEvery {
		t.Fatalf("mounted NAS FolderSchedule = (%v, %v, %v), want (false, %v, true)", watched, every, ok, networkEvery)
	}
	m.refreshMountWatch(context.Background(), lib)
	if m.watched[lib.PublicID] {
		t.Fatal("expected library watch dropped after network share mount appeared")
	}
	if len(m.watchRoots[lib.PublicID]) != 0 {
		t.Fatalf("expected watchRoots cleared after network mount detected, got %+v", m.watchRoots[lib.PublicID])
	}
}
