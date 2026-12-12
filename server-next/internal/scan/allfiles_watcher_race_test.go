package scan

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/jobs"
)

type blockingSource struct {
	Local
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (s *blockingSource) List(ctx context.Context, rel string) ([]Entry, error) {
	s.once.Do(func() { close(s.started) })
	select {
	case <-s.release:
		return s.Local.List(ctx, rel)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Requesting a manual "Scan all files" while a scheduled incremental scan is running must
// return ErrScanBusy instead of silently absorbing the AllFiles intent.
func TestScanAllFilesReturnsBusyDuringScheduledIncrementalScan(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "Heat (1995).mkv"), []byte("film"), 0o600); err != nil {
		t.Fatal(err)
	}
	lib, err := d.CreateLibrary(ctx, "Films", db.LibraryMovies, "en", []string{root})
	if err != nil {
		t.Fatal(err)
	}

	bs := &blockingSource{started: make(chan struct{}), release: make(chan struct{})}
	runner := jobs.New(ctx, d, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer func() {
		cancel()
		runner.Wait(context.Background())
	}()
	m := NewManager(runner, &Scanner{
		DB: d,
		Source: func(r string) Source {
			bs.Local = Local{Root: r}
			return bs
		},
	})

	// Start a scheduled incremental scan (AllFiles: false).
	params, _ := json.Marshal(ScanParams{Scheduled: true, AllFiles: false})
	schedJob, err := runner.Start(ctx, db.JobScan, jobs.Request{
		Target: jobs.Target{Library: lib.PublicID},
		Params: params,
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-bs.started:
	case <-time.After(5 * time.Second):
		t.Fatal("scheduled incremental scan did not start")
	}

	// Manual "Scan All Files" must NOT silently join the incremental scan.
	if _, err := m.Scan(ctx, lib.PublicID, 1, true); !errors.Is(err, ErrScanBusy) {
		t.Fatalf("Scan(all=true) during incremental scan got %v, want ErrScanBusy", err)
	}

	// Ordinary incremental manual scan still joins the whole-library scan cleanly.
	joined, err := m.Scan(ctx, lib.PublicID, 1, false)
	if err != nil || joined.PublicID != schedJob.PublicID {
		t.Fatalf("incremental Scan(all=false) did not join active scan: %+v, %v", joined, err)
	}

	close(bs.release)
	runner.Wait(ctx)
}

// Shutting down Manager.Run during a heavy inotify event burst (exceeding the 256-entry
// changed buffer) and concurrent rewatch calls must exit promptly with no deadlock or FD race.
func TestWatcherShutdownUnderBurstNoDeadlockOrFDRace(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("folders are not watched on this system")
	}
	ctx := context.Background()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	root := t.TempDir()
	lib, err := d.CreateLibrary(ctx, "BurstLib", db.LibraryMovies, "en", []string{root})
	if err != nil {
		t.Fatal(err)
	}

	runCtx, stopRun := context.WithCancel(ctx)
	runner := jobs.New(runCtx, d, slog.New(slog.NewTextHandler(io.Discard, nil)))
	m := NewManager(runner, &Scanner{DB: d})

	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		m.Run(runCtx)
	}()

	// Wait until watcher is active and watching our folder.
	deadline := time.Now().Add(5 * time.Second)
	for {
		watched, _, ok := m.FolderSchedule(lib, lib.Paths[0])
		if ok && watched {
			break
		}
		if time.Now().After(deadline) {
			m.mu.Lock()
			hasWatcher, isRunning, wMap := m.watcher != nil, m.running, m.watched[lib.PublicID]
			m.mu.Unlock()
			stopRun()
			<-runDone
			t.Fatalf("watcher did not become ready (watched=%v ok=%v hasWatcher=%v running=%v mapWatched=%v noWatch=%v paths=%+v)",
				watched, ok, hasWatcher, isRunning, wMap, lib.Options.NoWatch, lib.Paths)
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Concurrently hammer rewatch while generating >300 filesystem events and cancelling Run.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := range 320 {
			p := filepath.Join(root, fmt.Sprintf("f_%03d.tmp", i))
			_ = os.WriteFile(p, []byte("x"), 0o600)
			if i == 150 {
				stopRun()
			}
		}
	}()
	go func() {
		defer wg.Done()
		for range 30 {
			m.rewatch(ctx, lib, false)
		}
	}()

	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		stopRun()
		t.Fatal("Manager.Run deadlocked during inotify burst shutdown")
	}
	wg.Wait()
	runner.Wait(context.Background())
}
