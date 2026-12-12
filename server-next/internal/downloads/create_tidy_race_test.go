package downloads

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/prepare"
	"github.com/PorticoMediaServer/portico/server-next/internal/settings"
)

type raceRig struct {
	d       *db.DB
	prep    *prepare.Service
	svc     *Service
	viewer  db.Viewer
	items   []string
	mediaID []int64
	folder  string
}

func newRaceRig(t *testing.T, itemCount int) *raceRig {
	t.Helper()
	ctx := context.Background()
	mediaDir := t.TempDir()
	libraryfile.ServerData = t.TempDir()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })

	lib, err := d.CreateLibrary(ctx, "Films", db.LibraryMovies, "en", []string{mediaDir})
	if err != nil {
		t.Fatal(err)
	}
	var files []db.ImportFile
	var items []db.ImportItem
	for i := range itemCount {
		name := fmt.Sprintf("film-%d.mkv", i)
		path := filepath.Join(mediaDir, name)
		if err := os.WriteFile(path, []byte("synthetic-film"), 0o600); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, db.ImportFile{
			FileRef: db.FileRef{Name: name}, Role: db.FileMedia, Size: info.Size(),
			ModifiedNS: info.ModTime().UnixNano(), Container: "matroska", DurationMS: 2000, Bitrate: 3_000_000,
			Streams: []db.Stream{
				{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080, BitDepth: 8},
				{Kind: db.StreamAudio, Codec: "aac", Channels: 2, SampleRate: 44100, Default: true},
			},
		})
		items = append(items, db.ImportItem{
			Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: name}}, Title: fmt.Sprintf("Film %d", i),
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: name}}}}},
		})
	}
	if _, err := d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Files: files, Items: items,
	}); err != nil {
		t.Fatal(err)
	}

	owner, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "owner-hash", ProfileName: "Owner", Now: time.Now(),
		Session: db.NewSession{
			RefreshHash: "owner-refresh", ExpiresAt: time.Now().Add(time.Hour),
			Device: db.DeviceInfo{InstallationID: "owner-dev", Name: "Owner Phone"},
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

	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Sort: db.SortTitle})
	if err != nil || len(page.Items) != itemCount {
		t.Fatalf("imported %d items, want %d (err=%v)", len(page.Items), itemCount, err)
	}
	var itemIDs []string
	var mediaIDs []int64
	for _, it := range page.Items {
		itemIDs = append(itemIDs, it.PublicID)
		pb, err := d.PlaybackItem(ctx, viewer, it.PublicID)
		if err != nil {
			t.Fatal(err)
		}
		mediaIDs = append(mediaIDs, pb.Versions[0].Version.MediaID())
	}

	store, _, err := settings.Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}
	prepFolder := t.TempDir()
	prep, err := prepare.New(prepare.Options{
		DB:       d,
		Folder:   prepFolder,
		Settings: store,
		FFmpeg:   "/bin/sh",
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now:      time.Now,
	})
	if err != nil {
		t.Fatal(err)
	}
	svc := &Service{DB: d, Prepare: prep, Settings: store, Now: time.Now}
	return &raceRig{d: d, prep: prep, svc: svc, viewer: viewer, items: itemIDs, mediaID: mediaIDs, folder: prepFolder}
}

func (r *raceRig) newDevice(t *testing.T, idx int) int64 {
	t.Helper()
	ctx := context.Background()
	sess, _, err := r.d.SignIn(ctx, db.SignInAttempt{
		UserID:      r.viewer.UserID,
		CheckedHash: "owner-hash",
		PasswordOK:  true,
		Now:         time.Now(),
		Session: db.NewSession{
			ID:          int64(idx + 10),
			RefreshHash: fmt.Sprintf("refresh-%d", idx),
			ExpiresAt:   time.Now().Add(time.Hour),
			Device:      db.DeviceInfo{InstallationID: fmt.Sprintf("inst-%d", idx), Name: fmt.Sprintf("Dev %d", idx)},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	dev, err := r.d.SessionDevice(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	return dev.ID
}

// TestConcurrentCreateTidyAndReleaseNeverNullsPreparedID stresses downloads.Create
// concurrently with prepare.Tidy, prepare.Release, prepare.ReadCopy, and CachedCopies
// to verify that active and newly created download_items never lose their prepared_id
// or have live ready files deleted under them.
func TestConcurrentCreateTidyAndReleaseNeverNullsPreparedID(t *testing.T) {
	const itemCount = 4
	rig := newRaceRig(t, itemCount)
	ctx := context.Background()

	// Seed ready copies + files on disk for half the items so Release and Tidy actively
	// race on ready copies as well as freshly wanted waiting copies.
	for i := range itemCount {
		p, err := rig.d.WantPrepared(ctx, rig.mediaID[i], "240p", 10, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if i%2 == 0 {
			if err := rig.d.FinishPrepared(ctx, p.ID, p.PublicID, "mp4", 4, "deadbeef", time.Now()); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(rig.folder, p.PublicID+".mp4"), []byte("data"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}

	const deviceCount = 24
	devices := make([]int64, deviceCount)
	for i := range deviceCount {
		devices[i] = rig.newDevice(t, i)
	}

	var stop atomic.Bool
	var bgWG sync.WaitGroup

	// Continuous Tidy loop.
	bgWG.Add(1)
	go func() {
		defer bgWG.Done()
		for !stop.Load() {
			if err := rig.prep.Tidy(ctx); err != nil {
				t.Errorf("Tidy failed: %v", err)
				return
			}
		}
	}()

	// Continuous Release + CachedCopies loop racing against Create.
	bgWG.Add(1)
	go func() {
		defer bgWG.Done()
		for !stop.Load() {
			for _, mid := range rig.mediaID {
				if p, err := rig.d.FindPrepared(ctx, mid, "240p"); err == nil {
					if err := rig.prep.Release(ctx, p.ID); err != nil {
						t.Errorf("Release failed: %v", err)
						return
					}
				}
			}
			if _, err := rig.prep.CachedCopies(ctx, true); err != nil {
				t.Errorf("CachedCopies failed: %v", err)
				return
			}
		}
	}()

	// Concurrent ReadCopy loop verifying files of pinned ready copies never vanish mid-read.
	bgWG.Add(1)
	go func() {
		defer bgWG.Done()
		for !stop.Load() {
			for _, mid := range rig.mediaID {
				p, err := rig.d.FindPrepared(ctx, mid, "240p")
				if err != nil || p.State != db.PreparedReady {
					continue
				}
				release, err := rig.prep.ReadCopy(ctx, p.ID)
				if err != nil {
					continue
				}
				if _, err := os.Stat(filepath.Join(rig.folder, p.PublicID+".mp4")); err != nil {
					release()
					t.Errorf("ready copy file %s disappeared while ReadCopy held pin: %v", p.PublicID, err)
					return
				}
				release()
			}
		}
	}()

	// Concurrent Create & Received workers.
	var activeMu sync.Mutex
	var activeDownloads []string

	var workerWG sync.WaitGroup
	for w := range 4 {
		workerWG.Add(1)
		go func(worker int) {
			defer workerWG.Done()
			for i := worker; i < deviceCount; i += 4 {
				itemPub := rig.items[i%itemCount]
				dl, created, err := rig.svc.Create(ctx, Ask{
					Viewer:    rig.viewer,
					DeviceID:  devices[i],
					Item:      itemPub,
					Quality:   "240p",
					Selection: "all",
				})
				if err != nil {
					t.Errorf("Create (dev=%d item=%s) failed: %v", i, itemPub, err)
					return
				}
				if !created {
					t.Errorf("expected created=true for dev=%d", i)
					return
				}
				_, titles, err := rig.d.DownloadOf(ctx, rig.viewer.ProfileID, dl.PublicID)
				if err != nil {
					t.Errorf("DownloadOf(%s): %v", dl.PublicID, err)
					return
				}
				if len(titles) != 1 || titles[0].Prepared == nil {
					t.Errorf("newly created download %s lost prepared_id: %+v", dl.PublicID, titles)
					return
				}
				// Half the downloads simulate immediate device completion + Release while
				// the other half stay active and must never lose prepared_id.
				if i%3 == 0 {
					if err := rig.svc.Received(ctx, rig.viewer, dl, titles[0]); err != nil {
						t.Errorf("Received(%s): %v", dl.PublicID, err)
						return
					}
				} else {
					activeMu.Lock()
					activeDownloads = append(activeDownloads, dl.PublicID)
					activeMu.Unlock()
				}
			}
		}(w)
	}
	workerWG.Wait()
	stop.Store(true)
	bgWG.Wait()

	// Final invariant check: every active (non-received) download still has a live prepared_id.
	for _, pubID := range activeDownloads {
		_, titles, err := rig.d.DownloadOf(ctx, rig.viewer.ProfileID, pubID)
		if err != nil {
			t.Fatalf("final DownloadOf(%s): %v", pubID, err)
		}
		if len(titles) != 1 || titles[0].Prepared == nil {
			t.Fatalf("active download %s has nil Prepared after concurrent Tidy/Release: %+v", pubID, titles)
		}
		if _, err := rig.d.PreparedByID(ctx, titles[0].Prepared.ID); err != nil {
			t.Fatalf("active download %s references missing prepared row %d: %v", pubID, titles[0].Prepared.ID, err)
		}
	}
}

func TestConcurrentKeepNextSyncAndTidyNeverNullsPreparedID(t *testing.T) {
	rig := newRaceRig(t, 1)
	ctx := context.Background()

	showDir := t.TempDir()
	lib, err := rig.d.CreateLibrary(ctx, "Shows", db.LibraryShows, "en", []string{showDir})
	if err != nil {
		t.Fatal(err)
	}
	one := 1
	batch := db.ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Items: []db.ImportItem{
			{Kind: db.KindShow, Keys: []db.ItemKey{{Kind: db.KeyFolder, Key: "show"}}, Title: "Show"},
			{
				Kind: db.KindSeason, Keys: []db.ItemKey{{Kind: db.KeyName, Key: "show/1"}},
				Parent: &db.ItemKey{Kind: db.KeyFolder, Key: "show"}, Title: "Season 1", IndexNumber: &one,
			},
		},
	}
	const episodeCount = 8
	for n := 1; n <= episodeCount; n++ {
		name := fmt.Sprintf("e%d.mkv", n)
		if err := os.WriteFile(filepath.Join(showDir, name), []byte("episode"), 0o600); err != nil {
			t.Fatal(err)
		}
		num := n
		batch.Files = append(batch.Files, db.ImportFile{
			FileRef: db.FileRef{Name: name}, Role: db.FileMedia, Size: 7, Container: "matroska",
			DurationMS: 60_000, Streams: []db.Stream{
				{Kind: db.StreamVideo, Codec: "h264", Width: 640, Height: 360},
				{Kind: db.StreamAudio, Codec: "aac", Channels: 2, SampleRate: 44100, Default: true},
			},
		})
		batch.Items = append(batch.Items, db.ImportItem{
			Kind: db.KindEpisode, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: name}},
			Parent: &db.ItemKey{Kind: db.KeyName, Key: "show/1"}, Title: fmt.Sprintf("Episode %d", n),
			IndexNumber: &num, ParentIndex: &one,
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: name}}}}},
		})
	}
	if _, err := rig.d.Import(ctx, batch); err != nil {
		t.Fatal(err)
	}
	shows, err := rig.d.Items(ctx, rig.viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindShow}, Sort: db.SortTitle})
	if err != nil || len(shows.Items) != 1 {
		t.Fatalf("show import: %+v err=%v", shows.Items, err)
	}
	showID := shows.Items[0].PublicID

	devID := rig.newDevice(t, 99)
	dl, _, err := rig.svc.Create(ctx, Ask{
		Viewer:    rig.viewer,
		DeviceID:  devID,
		Item:      showID,
		Quality:   "240p",
		Selection: "next",
		KeepNext:  2,
	})
	if err != nil {
		t.Fatal(err)
	}

	var stop atomic.Bool
	var bgWG sync.WaitGroup
	bgWG.Add(1)
	go func() {
		defer bgWG.Done()
		for !stop.Load() {
			if err := rig.prep.Tidy(ctx); err != nil {
				t.Errorf("Tidy: %v", err)
				return
			}
		}
	}()

	watched := true
	for step := range episodeCount - 2 {
		_, titles, err := rig.d.DownloadOf(ctx, rig.viewer.ProfileID, dl.PublicID)
		if err != nil {
			t.Fatalf("step %d DownloadOf: %v", step, err)
		}
		if len(titles) != 2 {
			t.Fatalf("step %d titles=%d, want 2", step, len(titles))
		}
		for _, title := range titles {
			if title.Prepared == nil {
				t.Fatalf("step %d title %s lost prepared_id", step, title.ItemPublicID)
			}
		}
		if _, _, err := rig.d.SetState(ctx, rig.viewer, titles[0].ItemPublicID, db.StateEdit{Watched: &watched}); err != nil {
			t.Fatalf("step %d SetState: %v", step, err)
		}
		if _, err := rig.svc.Sync(ctx, rig.viewer, devID, "ios", nil); err != nil {
			t.Fatalf("step %d Sync: %v", step, err)
		}
	}

	stop.Store(true)
	bgWG.Wait()

	_, titles, err := rig.d.DownloadOf(ctx, rig.viewer.ProfileID, dl.PublicID)
	if err != nil {
		t.Fatal(err)
	}
	for _, title := range titles {
		if title.Prepared == nil {
			t.Fatalf("final keepNext title %s has nil Prepared", title.ItemPublicID)
		}
		if _, err := rig.d.PreparedByID(ctx, title.Prepared.ID); err != nil {
			t.Fatalf("final keepNext title %s references deleted prepared row %d: %v", title.ItemPublicID, title.Prepared.ID, err)
		}
	}
}
