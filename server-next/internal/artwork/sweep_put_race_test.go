package artwork

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func tinyPNG(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 8, 8))); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// Concurrent PutSized and Sweep on aged hashes must never leave a hash that PutSized reported
// as stored missing from disk.
func TestSweepVsPutSizedRaceKeepsCommittedArtwork(t *testing.T) {
	s := New(t.TempDir())
	raw := tinyPNG(t)
	old := time.Now().Add(-2 * time.Hour)

	const count = 24
	ids := make([]string, count)
	for i := range count {
		ids[i] = fmt.Sprintf("%016x", i+1)
		if _, _, err := s.PutSized(ids[i], raw, Artwork); err != nil {
			t.Fatal(err)
		}
		for _, suffix := range []string{"small", "large", "ambient-v1", "ambient-v2"} {
			_ = os.Chtimes(s.place(ids[i], suffix), old, old)
		}
	}

	var (
		wg        sync.WaitGroup
		committed sync.Map
		sweeping  atomic.Bool
	)
	sweeping.Store(true)

	// Sweep repeatedly using a stale DB snapshot where none of the hashes are listed as used.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for range 8 {
			_, err := s.Sweep(context.Background(), time.Now().Add(-time.Hour), func(string) bool {
				return false
			})
			if err != nil {
				t.Errorf("sweep failed: %v", err)
			}
			time.Sleep(time.Millisecond)
		}
		sweeping.Store(false)
	}()

	// Concurrently re-store half the hashes while Sweep runs, then record them as committed.
	for i := 0; i < count; i += 2 {
		id := ids[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			for sweeping.Load() {
				if _, _, err := s.PutSized(id, raw, Artwork); err != nil {
					t.Errorf("PutSized(%s): %v", id, err)
					return
				}
				committed.Store(id, true)
			}
			// Final commit after sweep loop to also exercise post-sweep re-put.
			if _, _, err := s.PutSized(id, raw, Artwork); err != nil {
				t.Errorf("final PutSized(%s): %v", id, err)
				return
			}
			committed.Store(id, true)
		}()
	}
	wg.Wait()

	// Run one more Sweep with a stale snapshot: every committed hash has a fresh mtime
	// (updated under lockID) so it must survive Sweep.
	if _, err := s.Sweep(context.Background(), time.Now().Add(-time.Hour), func(string) bool {
		return false
	}); err != nil {
		t.Fatal(err)
	}

	committed.Range(func(k, _ any) bool {
		id := k.(string)
		if _, _, err := s.Read(id, 0, 0); err != nil {
			t.Errorf("committed hash %s missing large variant: %v", id, err)
		}
		if _, _, err := s.Read(id, 100, 0); err != nil {
			t.Errorf("committed hash %s missing small variant: %v", id, err)
		}
		return true
	})

	// Uncommitted aged hashes should have been swept.
	for i := 1; i < count; i += 2 {
		if _, _, err := s.Read(ids[i], 0, 0); !errors.Is(err, ErrNotFound) {
			t.Errorf("uncommitted aged hash %s survived sweep: %v", ids[i], err)
		}
	}
}

// Aged orphan .large / .ambient-v1 / .ambient-v2 files lacking a sibling .small must be
// collected by Sweep, while fresh orphans (e.g., an in-flight write) are preserved.
func TestSweepRemovesOrphanedLargeAndAmbientFiles(t *testing.T) {
	s := New(t.TempDir())
	raw := tinyPNG(t)

	const (
		agedOrphan  = "aaaa000000000001"
		freshOrphan = "bbbb000000000002"
		activeID    = "cccc000000000003"
	)
	if _, _, err := s.PutSized(activeID, raw, Artwork); err != nil {
		t.Fatal(err)
	}

	old := time.Now().Add(-2 * time.Hour)
	for _, suffix := range []string{"large", "ambient-v1", "ambient-v2"} {
		p := s.place(agedOrphan, suffix)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
	}
	for _, suffix := range []string{"large", "ambient-v2"} {
		p := s.place(freshOrphan, suffix)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	removed, err := s.Sweep(context.Background(), time.Now().Add(-time.Hour), func(id string) bool {
		return id == activeID
	})
	if err != nil {
		t.Fatal(err)
	}
	if removed != 1 {
		t.Fatalf("removed = %d, want 1 orphaned group", removed)
	}
	for _, suffix := range []string{"large", "ambient-v1", "ambient-v2"} {
		if _, err := os.Stat(s.place(agedOrphan, suffix)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("aged orphan %s still exists: %v", suffix, err)
		}
	}
	for _, suffix := range []string{"large", "ambient-v2"} {
		if _, err := os.Stat(s.place(freshOrphan, suffix)); err != nil {
			t.Errorf("fresh orphan %s was removed prematurely: %v", suffix, err)
		}
	}
	if _, _, err := s.Read(activeID, 0, 0); err != nil {
		t.Errorf("active artwork lost: %v", err)
	}
}
