package playqueue

import (
	"context"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
)

type countingPlayback struct {
	mu        sync.Mutex
	created   int
	dropped   int
	committed int
	live      map[*playback.Prepared]bool
	prepareFn func(ctx context.Context, itemID string)
}

func newCountingPlayback() *countingPlayback {
	return &countingPlayback{live: map[*playback.Prepared]bool{}}
}

func (c *countingPlayback) Prepare(ctx context.Context, _ playback.Caller, itemID, _ string) (*playback.Prepared, error) {
	if c.prepareFn != nil {
		c.prepareFn(ctx, itemID)
	}
	p := &playback.Prepared{ItemID: itemID}
	c.mu.Lock()
	c.created++
	c.live[p] = true
	c.mu.Unlock()
	return p, nil
}

func (c *countingPlayback) Drop(p *playback.Prepared) {
	c.mu.Lock()
	if c.live[p] {
		delete(c.live, p)
		c.dropped++
	}
	c.mu.Unlock()
}

func (c *countingPlayback) Get(id string, _ db.Viewer, _ int64) (playback.Session, error) {
	return playback.Session{ID: id}, nil
}

func (c *countingPlayback) Start(_ context.Context, in playback.StartInput) (playback.Session, bool, bool, error) {
	c.mu.Lock()
	if in.Prepared != nil && c.live[in.Prepared] {
		delete(c.live, in.Prepared)
		c.committed++
	}
	c.mu.Unlock()
	return playback.Session{ID: "sess_" + in.Key}, true, true, nil
}

func (c *countingPlayback) counts() (created, committed, dropped, leaked int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.created, c.committed, c.dropped, len(c.live)
}

func seedQueueEnv(t *testing.T, itemCount int) (*db.DB, Caller, db.Library) {
	t.Helper()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })

	owner, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "hash", ProfileName: "Owner", Now: now,
		Session: db.NewSession{
			ID: db.NewSessionID(), RefreshHash: "ref", ExpiresAt: now.Add(time.Hour),
			Device: db.DeviceInfo{InstallationID: "inst1", Name: "Web", Platform: "web", App: "web", AppVersion: "1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, owner.UserID)
	if err != nil || len(profiles) == 0 {
		t.Fatalf("profiles: %+v %v", profiles, err)
	}
	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	files := make([]db.ImportFile, 0, itemCount)
	items := make([]db.ImportItem, 0, itemCount)
	for i := range itemCount {
		ref := db.FileRef{Dir: "", Name: fmt.Sprintf("movie_%03d.mkv", i+1)}
		files = append(files, db.ImportFile{
			FileRef:    ref,
			Role:       db.FileMedia,
			Size:       1024,
			ModifiedNS: int64(i + 1),
			Container:  "matroska",
			DurationMS: 60_000,
		})
		items = append(items, db.ImportItem{
			Kind:     db.KindMovie,
			Title:    fmt.Sprintf("Movie %03d", i+1),
			Keys:     []db.ItemKey{{Kind: db.KeyName, Key: fmt.Sprintf("movie-%03d", i+1)}},
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}},
		})
	}
	if _, err := d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{RelPath: ""}},
		Files:     files,
		Items:     items,
	}); err != nil {
		t.Fatal(err)
	}
	caller := Caller{
		Viewer:   db.Viewer{UserID: owner.UserID, ProfileID: profiles[0].ID},
		SignInID: owner.ID,
	}
	return d, caller, lib
}

// Concurrent PrepareNext calls on the same queue must never leak an overwritten stream:
// every prepared stream is either committed or dropped.
func TestConcurrentPrepareNextDoesNotLeakStreams(t *testing.T) {
	d, caller, lib := seedQueueEnv(t, 6)
	now := func() time.Time { return time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC) }
	pb := newCountingPlayback()

	// Force the first two concurrent Prepare calls to overlap before returning.
	var entered atomic.Int32
	bothIn := make(chan struct{})
	pb.prepareFn = func(_ context.Context, _ string) {
		if entered.Add(1) == 2 {
			close(bothIn)
		}
		select {
		case <-bothIn:
		case <-time.After(200 * time.Millisecond):
		}
	}

	svc := New(d, nil, now)
	svc.playback = pb

	ctx := context.Background()
	q, err := svc.Create(ctx, caller, CreateInput{
		Source: QueueSource{View: &QueueView{Library: lib.PublicID, Kinds: []string{"movie"}}},
		Key:    "q1", Hash: "q1",
	})
	if err != nil {
		t.Fatal(err)
	}

	const workers = 12
	var wg sync.WaitGroup
	tokens := make(chan string, workers)
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			prep, err := svc.PrepareNext(ctx, caller, q.PublicID, "sess0")
			if err == nil {
				tokens <- prep.Token
			}
		}()
	}
	wg.Wait()
	close(tokens)

	// Commit whichever token survived (at most one), then delete the queue to drop any remaining prepared entry.
	var lastToken string
	for tok := range tokens {
		lastToken = tok
	}
	if lastToken != "" {
		_, _, _ = svc.CommitNext(ctx, caller, q.PublicID, lastToken)
	}
	if err := svc.Delete(ctx, caller, q.PublicID); err != nil {
		t.Fatal(err)
	}

	created, committed, dropped, leaked := pb.counts()
	if created == 0 {
		t.Fatal("expected Prepare to be invoked")
	}
	if leaked != 0 || created != committed+dropped {
		t.Fatalf("stream leak: created=%d committed=%d dropped=%d leaked=%d", created, committed, dropped, leaked)
	}
}

// Concurrent Advance and PrepareNext when Remaining < RefillBelow must never refill from the
// same selection cursor twice and append duplicate items.
func TestConcurrentAdvanceAndPrepareNextNeverDoubleRefills(t *testing.T) {
	prevFill, prevBelow := Fill, RefillBelow
	Fill, RefillBelow = 5, 4
	t.Cleanup(func() { Fill, RefillBelow = prevFill, prevBelow })

	const totalItems = 18
	d, caller, lib := seedQueueEnv(t, totalItems)
	now := func() time.Time { return time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC) }
	pb := newCountingPlayback()
	svc := New(d, nil, now)
	svc.playback = pb

	ctx := context.Background()
	q, err := svc.Create(ctx, caller, CreateInput{
		Source:  QueueSource{View: &QueueView{Library: lib.PublicID, Kinds: []string{"movie"}}},
		Shuffle: true,
		Key:     "qrefill", Hash: "qrefill",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Repeatedly race Advance("next") and PrepareNext while the queue crosses the refill threshold.
	for step := range 8 {
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			_, _ = svc.Advance(ctx, caller, q.PublicID, 0, "next", 0, 0, "")
		}()
		go func() {
			defer wg.Done()
			_, _ = svc.PrepareNext(ctx, caller, q.PublicID, fmt.Sprintf("s%d", step))
		}()
		go func() {
			defer wg.Done()
			_, _ = svc.PrepareNext(ctx, caller, q.PublicID, fmt.Sprintf("s%d_b", step))
		}()
		wg.Wait()
	}

	entries, cur, err := d.QueueEntries(ctx, caller.Viewer, q.PublicID, 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) > totalItems {
		t.Fatalf("queue refilled duplicates: got %d entries for %d library items (total=%d)", len(entries), totalItems, cur.Total)
	}
	seen := make(map[string]bool, len(entries))
	for _, e := range entries {
		if seen[e.Item.PublicID] {
			t.Fatalf("duplicate item %s in single shuffle pass (%d entries total)", e.Item.PublicID, len(entries))
		}
		seen[e.Item.PublicID] = true
	}

	// Clean up any remaining prepared stream and verify zero leaks.
	if err := svc.Delete(ctx, caller, q.PublicID); err != nil {
		t.Fatal(err)
	}
	created, committed, dropped, leaked := pb.counts()
	if leaked != 0 || created != committed+dropped {
		t.Fatalf("stream leak after refill race: created=%d committed=%d dropped=%d leaked=%d", created, committed, dropped, leaked)
	}
}
