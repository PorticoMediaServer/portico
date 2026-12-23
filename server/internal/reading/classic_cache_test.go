package reading

import (
	"archive/zip"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func onePage(ctx context.Context, out *os.File) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	zw := zip.NewWriter(out)
	w, err := zw.Create("page1.png")
	if err != nil {
		return err
	}
	if _, err := w.Write([]byte("page")); err != nil {
		return err
	}
	return zw.Close()
}

func rawComic(context.Context) (*bookFile, error) {
	raw := []byte("comic")
	return &bookFile{at: bytes.NewReader(raw), size: int64(len(raw)), close: func() {}}, nil
}

// The reader who first asked for a comic closes the app while it is being unpacked. Another
// who asked for it meanwhile still gets it, from the same unpacking.
func TestAReaderWhoLeavesDoesNotEndTheUnpacking(t *testing.T) {
	cache := newClassicCBZCache(0, 0)
	began, leave := make(chan struct{}), make(chan struct{})
	made := 0
	cache.convert = func(ctx context.Context, _ *bookFile, _ string, out *os.File) error {
		made++
		close(began)
		<-leave
		return onePage(ctx, out)
	}
	dir := t.TempDir()
	first, stop := context.WithCancel(context.Background())
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		if a, err := cache.open(first, dir, "comic", rawComic, FormatCBZ); err == nil {
			a.close()
		}
	}()
	<-began
	second := make(chan error, 1)
	go func() {
		a, err := cache.open(context.Background(), dir, "comic", rawComic, FormatCBZ)
		if err == nil {
			a.close()
		}
		second <- err
	}()
	time.Sleep(20 * time.Millisecond) // the second is waiting for the first
	stop()
	close(leave)
	if err := <-second; err != nil {
		t.Fatalf("the reader who stayed: %v", err)
	}
	<-firstDone
	if made != 1 {
		t.Fatalf("unpacked %d times", made)
	}
}

// Comics unpacked by an earlier run of the server are removed: no index names them any more.
func TestUnpackedComicsOfAnEarlierRunAreRemoved(t *testing.T) {
	copies := t.TempDir()
	folder := filepath.Join(copies, classicFolder)
	if err := os.MkdirAll(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	old, kept := filepath.Join(folder, "comic-1234.cbz"), filepath.Join(folder, "someone-elses.txt")
	for _, name := range []string{old, kept} {
		if err := os.WriteFile(name, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	s := New(nil, "key", time.Now, nil)
	s.Copies = copies
	if err := s.PruneCopies(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Errorf("the old comic is still there: %v", err)
	}
	if _, err := os.Stat(kept); err != nil {
		t.Errorf("a file the server did not make was removed: %v", err)
	}
	// One unpacked by this run stays.
	s.classics.convert = func(ctx context.Context, _ *bookFile, _ string, out *os.File) error { return onePage(ctx, out) }
	a, err := s.classics.open(context.Background(), copies, "comic", rawComic, FormatCBZ)
	if err != nil {
		t.Fatal(err)
	}
	a.close()
	if err := s.PruneCopies(context.Background()); err != nil {
		t.Fatal(err)
	}
	left, _ := filepath.Glob(filepath.Join(folder, "comic-*.cbz"))
	if len(left) != 1 {
		t.Fatalf("this run's comics: %v", left)
	}
}
