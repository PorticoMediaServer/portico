package prepare

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/settings"
)

type propertyPrepareFixture struct {
	d       *db.DB
	s       *Service
	folder  string
	film    db.Version
	item    db.PlaybackItem
	viewer  db.Viewer
	devices []int64
	recipes []string
	nowMS   atomic.Int64
}

func newPropertyPrepareFixture(t *testing.T) *propertyPrepareFixture {
	t.Helper()
	ctx := context.Background()
	mediaDir := t.TempDir()
	clip := filepath.Join(mediaDir, "movie.mkv")
	if err := os.WriteFile(clip, []byte("synthetic-prepare-media"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(clip)
	if err != nil {
		t.Fatal(err)
	}
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	libraryfile.ServerData = t.TempDir()

	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{mediaDir})
	if err != nil {
		t.Fatal(err)
	}
	_, err = d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Files: []db.ImportFile{{
			FileRef: db.FileRef{Name: "movie.mkv"}, Role: db.FileMedia, Size: info.Size(),
			ModifiedNS: info.ModTime().UnixNano(), Container: "matroska", DurationMS: 2000, Bitrate: 5_000_000,
			Streams: []db.Stream{
				{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080, BitDepth: 8},
				{Kind: db.StreamAudio, Codec: "aac", Channels: 2, SampleRate: 44100, Default: true},
			},
		}},
		Items: []db.ImportItem{{
			Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "movie"}}, Title: "Movie",
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "movie.mkv"}}}}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}

	baseTime := time.Now().Truncate(time.Second)
	owner, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "hash", ProfileName: "Owner", Now: baseTime,
		Session: db.NewSession{
			ID: db.NewSessionID(), RefreshHash: "refresh-1", ExpiresAt: baseTime.Add(24 * time.Hour),
			Device: db.DeviceInfo{InstallationID: "dev-1", Name: "Phone 1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	sess2, _, err := d.SignIn(ctx, db.SignInAttempt{
		UserID: owner.UserID, CheckedHash: "hash", PasswordOK: true, Now: baseTime,
		Session: db.NewSession{
			ID: db.NewSessionID(), RefreshHash: "refresh-2", ExpiresAt: baseTime.Add(24 * time.Hour),
			Device: db.DeviceInfo{InstallationID: "dev-2", Name: "Tablet 2"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, owner.UserID)
	if err != nil {
		t.Fatal(err)
	}
	viewer := db.Viewer{UserID: owner.UserID, ProfileID: profiles[0].ID}
	dev1, err := d.SessionDevice(ctx, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	dev2, err := d.SessionDevice(ctx, sess2.ID)
	if err != nil {
		t.Fatal(err)
	}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Sort: db.SortTitle})
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("failed to load synthetic movie: %v", err)
	}
	item, err := d.PlaybackItem(ctx, viewer, page.Items[0].PublicID)
	if err != nil {
		t.Fatal(err)
	}

	f := &propertyPrepareFixture{
		d:       d,
		folder:  t.TempDir(),
		film:    item.Versions[0].Version,
		item:    item,
		viewer:  viewer,
		devices: []int64{dev1.ID, dev2.ID},
	}
	f.nowMS.Store(baseTime.UnixMilli())

	store, _, err := settings.Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(Options{
		DB:       d,
		Folder:   f.folder,
		Settings: store,
		FFmpeg:   "/bin/sh",
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now:      func() time.Time { return time.UnixMilli(f.nowMS.Load()) },
	})
	if err != nil {
		t.Fatal(err)
	}
	f.s = s
	f.recipes = Recipes(f.film, db.KindMovie, "original")
	if len(f.recipes) < 3 {
		t.Fatalf("expected at least 3 video recipes for 1080p film, got %v", f.recipes)
	}
	return f
}

func (f *propertyPrepareFixture) now() time.Time {
	return time.UnixMilli(f.nowMS.Load())
}

func (f *propertyPrepareFixture) advance(d time.Duration) {
	f.nowMS.Add(d.Milliseconds())
}

type trackedCopy struct {
	prepared   db.Prepared
	state      string
	filePath   string
	fileBytes  []byte
	readyAt    time.Time
	lastUsedAt time.Time
	pins       []func()
	readers    []func()
	running    bool
	downloads  map[string]int64 // download publicID -> download row ID (waiting downloads)
}

func TestPrepareLifecycleInterleavingProperty(t *testing.T) {
	ctx := context.Background()

	for seedIdx := range uint64(3) {
		seed := 0x70001001 + seedIdx*4999
		rng := rand.New(rand.NewPCG(seed, seed^0x55aa55aa))
		f := newPropertyPrepareFixture(t)

		copies := map[int64]*trackedCopy{}
		recipes := f.recipes
		if len(recipes) > 4 {
			recipes = recipes[:4]
		}

		writeCopyFile := func(tc *trackedCopy) {
			data := []byte(fmt.Sprintf("payload-%s-%d", tc.prepared.PublicID, len(tc.fileBytes)+1))
			path := filepath.Join(f.folder, tc.prepared.PublicID+".mp4")
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatalf("seed %d write copy file: %v", seed, err)
			}
			tc.filePath = path
			tc.fileBytes = data
		}

		// verifyProtectedInvariants checks every pinned, active-reader, running, or
		// active-download copy is still present in DB and on disk.
		verifyProtectedInvariants := func(step int) {
			now := f.now()
			for id, tc := range copies {
				pinned := len(tc.pins) > 0
				reading := len(tc.readers) > 0
				running := tc.running || tc.state == db.PreparedPreparing
				hasDownload := len(tc.downloads) > 0
				withinRetention := tc.state == db.PreparedWaiting ||
					(tc.state == db.PreparedReady &&
						(now.Sub(tc.readyAt) < copyLife || now.Sub(tc.lastUsedAt) < copyFetched))
				mustExist := pinned || reading || running || (hasDownload && withinRetention)

				got, err := f.d.PreparedByID(ctx, id)
				if mustExist {
					if err != nil {
						t.Fatalf("seed %d step %d protected copy %d (%s) was deleted! "+
							"(pins=%d readers=%d running=%v downloads=%d state=%s): %v",
							seed, step, id, tc.prepared.PublicID,
							len(tc.pins), len(tc.readers), running, len(tc.downloads), tc.state, err)
					}
					if got.PublicID != tc.prepared.PublicID {
						t.Fatalf("seed %d step %d copy %d publicID changed: got %s want %s",
							seed, step, id, got.PublicID, tc.prepared.PublicID)
					}
					if tc.filePath != "" {
						raw, rerr := os.ReadFile(tc.filePath)
						if rerr != nil {
							t.Fatalf("seed %d step %d protected copy file %s missing: %v",
								seed, step, tc.filePath, rerr)
						}
						if !bytes.Equal(raw, tc.fileBytes) {
							t.Fatalf("seed %d step %d copy file %s content changed", seed, step, tc.filePath)
						}
					}
					for dlPub := range tc.downloads {
						_, titles, derr := f.d.DownloadOf(ctx, f.viewer.ProfileID, dlPub)
						if derr != nil || len(titles) != 1 || titles[0].Prepared == nil || titles[0].Prepared.ID != id {
							t.Fatalf("seed %d step %d active download %s lost prepared link %d: titles=%+v err=%v",
								seed, step, dlPub, id, titles, derr)
						}
					}
				} else if err == db.ErrNotFound {
					// Legitimately collected when unprotected: stop tracking it.
					delete(copies, id)
				} else if err != nil {
					t.Fatalf("seed %d step %d PreparedByID(%d): %v", seed, step, id, err)
				}
			}
		}

		pickTracked := func() *trackedCopy {
			if len(copies) == 0 {
				return nil
			}
			var ids []int64
			for id := range copies {
				ids = append(ids, id)
			}
			// Sort for deterministic selection.
			for i := 1; i < len(ids); i++ {
				for j := i; j > 0 && ids[j] < ids[j-1]; j-- {
					ids[j], ids[j-1] = ids[j-1], ids[j]
				}
			}
			return copies[ids[rng.IntN(len(ids))]]
		}

		for step := range 85 {
			op := rng.IntN(12)
			switch op {
			case 0, 1:
				// WantPinned for a recipe (creates or reuses + pins).
				recipe := recipes[rng.IntN(len(recipes))]
				p, unpin, err := f.s.WantPinned(ctx, f.film, db.KindMovie, recipe)
				if err != nil {
					t.Fatalf("seed %d step %d WantPinned(%s): %v", seed, step, recipe, err)
				}
				tc, exists := copies[p.ID]
				if !exists || tc.prepared.PublicID != p.PublicID {
					tc = &trackedCopy{
						prepared:   p,
						state:      p.State,
						lastUsedAt: f.now(),
						downloads:  map[string]int64{},
					}
					copies[p.ID] = tc
				} else {
					tc.lastUsedAt = f.now()
				}
				tc.pins = append(tc.pins, unpin)

			case 2:
				// Release one pin (and test idempotent double-call).
				tc := pickTracked()
				if tc == nil || len(tc.pins) == 0 {
					continue
				}
				idx := rng.IntN(len(tc.pins))
				unpin := tc.pins[idx]
				tc.pins = append(tc.pins[:idx], tc.pins[idx+1:]...)
				unpin()
				unpin()

			case 3:
				// CreateDownload referencing a pinned copy (mirrors production downloads.Create).
				tc := pickTracked()
				if tc == nil || len(tc.pins) == 0 {
					continue
				}
				devID := f.devices[rng.IntN(len(f.devices))]
				p := tc.prepared
				dl, created, err := f.d.CreateDownload(ctx, db.NewDownload{
					Viewer: f.viewer, DeviceID: devID, ItemPublicID: f.item.PublicID,
					Quality: p.Recipe, Selection: "all",
					Titles: []db.DownloadTitle{{ItemID: f.item.ID, MediaID: p.MediaID, Prepared: &p}},
				}, f.now())
				if err != nil {
					t.Fatalf("seed %d step %d CreateDownload: %v", seed, step, err)
				}
				if created {
					tc.downloads[dl.PublicID] = dl.ID
				}
				// Optionally release the pin right after download commits.
				if rng.IntN(2) == 0 && len(tc.pins) > 0 {
					unpin := tc.pins[0]
					tc.pins = tc.pins[1:]
					unpin()
				}

			case 4:
				// Simulate worker starting or finishing a waiting/preparing copy.
				tc := pickTracked()
				if tc == nil {
					continue
				}
				if tc.state == db.PreparedWaiting && !tc.running {
					f.s.mu.Lock()
					f.s.running[tc.prepared.ID] = &making{stop: func() {}, finished: make(chan struct{})}
					f.s.mu.Unlock()
					tc.running = true
					if rng.IntN(2) == 0 {
						if err := f.d.SetPreparedState(ctx, tc.prepared.ID, tc.prepared.PublicID, db.PreparedPreparing, ""); err != nil {
							t.Fatalf("seed %d step %d SetPreparedState: %v", seed, step, err)
						}
						tc.state = db.PreparedPreparing
					}
					writeCopyFile(tc)
				} else if tc.running {
					if tc.filePath == "" {
						writeCopyFile(tc)
					}
					now := f.now()
					if err := f.d.FinishPrepared(ctx, tc.prepared.ID, tc.prepared.PublicID, "mp4",
						int64(len(tc.fileBytes)), "hash-"+tc.prepared.PublicID, now); err != nil {
						t.Fatalf("seed %d step %d FinishPrepared: %v", seed, step, err)
					}
					f.s.mu.Lock()
					delete(f.s.running, tc.prepared.ID)
					f.s.mu.Unlock()
					tc.running = false
					tc.state = db.PreparedReady
					tc.readyAt = now
					tc.lastUsedAt = now
				}

			case 5:
				// Open ReadCopy handle on a ready copy (simulates HTTP download streaming).
				tc := pickTracked()
				if tc == nil || tc.state != db.PreparedReady {
					continue
				}
				closeRead, err := f.s.ReadCopy(ctx, tc.prepared.ID)
				if err != nil {
					t.Fatalf("seed %d step %d ReadCopy(%d): %v", seed, step, tc.prepared.ID, err)
				}
				tc.readers = append(tc.readers, closeRead)

			case 6:
				// Close an active ReadCopy handle (verifying file still readable right before close).
				tc := pickTracked()
				if tc == nil || len(tc.readers) == 0 {
					continue
				}
				if tc.filePath != "" {
					raw, err := os.ReadFile(tc.filePath)
					if err != nil || !bytes.Equal(raw, tc.fileBytes) {
						t.Fatalf("seed %d step %d reader lost file before closing: %v", seed, step, err)
					}
				}
				idx := rng.IntN(len(tc.readers))
				done := tc.readers[idx]
				tc.readers = append(tc.readers[:idx], tc.readers[idx+1:]...)
				done()
				done() // idempotent

			case 7:
				// Receive or delete an attached download.
				tc := pickTracked()
				if tc == nil || len(tc.downloads) == 0 {
					continue
				}
				var dlPub string
				var dlID int64
				for k, v := range tc.downloads {
					dlPub, dlID = k, v
					break
				}
				delete(tc.downloads, dlPub)
				if rng.IntN(2) == 0 {
					if _, err := f.d.ReceiveTitle(ctx, dlID, f.item.ID); err != nil {
						t.Fatalf("seed %d step %d ReceiveTitle: %v", seed, step, err)
					}
				} else {
					if _, err := f.d.DeleteDownload(ctx, f.viewer.ProfileID, dlPub); err != nil {
						t.Fatalf("seed %d step %d DeleteDownload: %v", seed, step, err)
					}
				}

			case 8:
				// Run Tidy.
				if err := f.s.Tidy(ctx); err != nil {
					t.Fatalf("seed %d step %d Tidy: %v", seed, step, err)
				}

			case 9:
				// Run Release on a tracked copy.
				tc := pickTracked()
				if tc == nil {
					continue
				}
				if err := f.s.Release(ctx, tc.prepared.ID); err != nil {
					t.Fatalf("seed %d step %d Release(%d): %v", seed, step, tc.prepared.ID, err)
				}

			case 10:
				// Run CachedCopies (both preview and empty=true).
				if _, err := f.s.CachedCopies(ctx, rng.IntN(2) == 0); err != nil {
					t.Fatalf("seed %d step %d CachedCopies: %v", seed, step, err)
				}

			case 11:
				// Advance virtual clock across short and >copyLife expiry intervals.
				jumps := []time.Duration{
					15 * time.Minute,
					2 * time.Hour,
					24 * time.Hour,
					50 * time.Hour,
				}
				f.advance(jumps[rng.IntN(len(jumps))])
			}

			verifyProtectedInvariants(step)
		}

		// Teardown: release all pins, readers, running markers, and downloads; verify clean collection.
		for _, tc := range copies {
			for _, unpin := range tc.pins {
				unpin()
			}
			for _, done := range tc.readers {
				done()
			}
			if tc.running {
				f.s.mu.Lock()
				delete(f.s.running, tc.prepared.ID)
				f.s.mu.Unlock()
				_ = f.d.SetPreparedState(ctx, tc.prepared.ID, tc.prepared.PublicID, db.PreparedWaiting, "")
			}
			for dlPub := range tc.downloads {
				_, _ = f.d.DeleteDownload(ctx, f.viewer.ProfileID, dlPub)
			}
		}
		f.advance(50 * time.Hour)
		if err := f.s.Tidy(ctx); err != nil {
			t.Fatalf("seed %d final Tidy: %v", seed, err)
		}

		f.s.mu.Lock()
		if len(f.s.pinned) != 0 || len(f.s.reading) != 0 || len(f.s.running) != 0 {
			f.s.mu.Unlock()
			t.Fatalf("seed %d leaked in-memory refcounts: pinned=%v reading=%v running=%v",
				seed, f.s.pinned, f.s.reading, f.s.running)
		}
		f.s.mu.Unlock()
	}
}

func TestPrepareConcurrentPinReadAndCleanupRaceProperty(t *testing.T) {
	ctx := context.Background()
	f := newPropertyPrepareFixture(t)

	// Prepare one ready copy for concurrent ReadCopy vs Tidy/Release/CachedCopies.
	readyRecipe := f.recipes[0]
	pReady, unpinInit, err := f.s.WantPinned(ctx, f.film, db.KindMovie, readyRecipe)
	if err != nil {
		t.Fatal(err)
	}
	readyBytes := []byte("concurrent-reader-protected-payload")
	readyPath := filepath.Join(f.folder, pReady.PublicID+".mp4")
	if err := os.WriteFile(readyPath, readyBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := f.d.FinishPrepared(ctx, pReady.ID, pReady.PublicID, "mp4", int64(len(readyBytes)), "h-ready", f.now()); err != nil {
		t.Fatal(err)
	}
	// Hold a ReadCopy handle throughout the concurrent storm so pReady must NEVER vanish.
	holdRead, err := f.s.ReadCopy(ctx, pReady.ID)
	if err != nil {
		t.Fatal(err)
	}
	unpinInit()
	defer holdRead()

	claimRecipe := f.recipes[1]
	stop := make(chan struct{})
	errCh := make(chan error, 8)
	var wg sync.WaitGroup

	// Goroutine 1: repeated WantPinned -> verify survives -> CreateDownload -> DeleteDownload -> unpin.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for range 30 {
			p, unpin, err := f.s.WantPinned(ctx, f.film, db.KindMovie, claimRecipe)
			if err != nil {
				errCh <- fmt.Errorf("WantPinned: %w", err)
				return
			}
			// While pinned, the row must never be deleted by concurrent Tidy/Release/CachedCopies.
			if got, err := f.d.PreparedByID(ctx, p.ID); err != nil || got.PublicID != p.PublicID {
				unpin()
				errCh <- fmt.Errorf("pinned copy vanished before CreateDownload: got=%+v err=%v", got, err)
				return
			}
			dl, _, err := f.d.CreateDownload(ctx, db.NewDownload{
				Viewer: f.viewer, DeviceID: f.devices[0], ItemPublicID: f.item.PublicID,
				Quality: p.Recipe, Selection: "all",
				Titles: []db.DownloadTitle{{ItemID: f.item.ID, MediaID: p.MediaID, Prepared: &p}},
			}, f.now())
			unpin()
			if err != nil {
				errCh <- fmt.Errorf("CreateDownload: %w", err)
				return
			}
			if _, titles, err := f.d.DownloadOf(ctx, f.viewer.ProfileID, dl.PublicID); err != nil ||
				len(titles) != 1 || titles[0].Prepared == nil || titles[0].Prepared.ID != p.ID {
				errCh <- fmt.Errorf("download lost prepared row: titles=%+v err=%v", titles, err)
				return
			}
			if _, err := f.d.DeleteDownload(ctx, f.viewer.ProfileID, dl.PublicID); err != nil {
				errCh <- fmt.Errorf("DeleteDownload: %w", err)
				return
			}
		}
		close(stop)
	}()

	// Goroutine 2: repeated nested ReadCopy + file read verification on pReady.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				done, err := f.s.ReadCopy(ctx, pReady.ID)
				if err != nil {
					errCh <- fmt.Errorf("nested ReadCopy failed while primary reader held: %w", err)
					return
				}
				raw, err := os.ReadFile(readyPath)
				done()
				if err != nil || !bytes.Equal(raw, readyBytes) {
					errCh <- fmt.Errorf("ready copy file damaged under reader: err=%v len=%d", err, len(raw))
					return
				}
			}
		}
	}()

	// Goroutine 3: aggressive concurrent Tidy + Release + CachedCopies(empty=true).
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				if err := f.s.Tidy(ctx); err != nil {
					errCh <- fmt.Errorf("Tidy: %w", err)
					return
				}
				if err := f.s.Release(ctx, pReady.ID); err != nil {
					errCh <- fmt.Errorf("Release: %w", err)
					return
				}
				if _, err := f.s.CachedCopies(ctx, true); err != nil {
					errCh <- fmt.Errorf("CachedCopies: %w", err)
					return
				}
			}
		}
	}()

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}
