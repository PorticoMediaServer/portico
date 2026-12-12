package prepare

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
)

func syntheticFilmLibrary(t *testing.T) (*db.DB, db.Version, func(db.Prepared) (db.Download, db.Viewer, int64)) {
	t.Helper()
	ctx := context.Background()
	folder := t.TempDir()
	clip := filepath.Join(folder, "film.mkv")
	if err := os.WriteFile(clip, []byte("synthetic-media"), 0o600); err != nil {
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
	lib, err := d.CreateLibrary(ctx, "Films", db.LibraryMovies, "en", []string{folder})
	if err != nil {
		t.Fatal(err)
	}
	_, err = d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Files: []db.ImportFile{{
			FileRef: db.FileRef{Name: "film.mkv"}, Role: db.FileMedia, Size: info.Size(),
			ModifiedNS: info.ModTime().UnixNano(), Container: "matroska", DurationMS: 2000, Bitrate: 3_000_000,
			Streams: []db.Stream{
				{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080, BitDepth: 8},
				{Kind: db.StreamAudio, Codec: "aac", Channels: 2, SampleRate: 44100, Default: true},
			},
		}},
		Items: []db.ImportItem{{
			Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "film"}}, Title: "Film",
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "film.mkv"}}}}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	owner, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", ProfileName: "Owner", Now: time.Now(),
		Session: db.NewSession{
			RefreshHash: "refresh", ExpiresAt: time.Now().Add(time.Hour),
			Device: db.DeviceInfo{InstallationID: "phone", Name: "Phone"},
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
	phone, err := d.SessionDevice(ctx, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Sort: db.SortTitle})
	if err != nil || len(page.Items) != 1 {
		t.Fatal("the film was not imported", err)
	}
	item, err := d.PlaybackItem(ctx, viewer, page.Items[0].PublicID)
	if err != nil {
		t.Fatal(err)
	}
	wanting := func(p db.Prepared) (db.Download, db.Viewer, int64) {
		t.Helper()
		dl, _, err := d.CreateDownload(ctx, db.NewDownload{
			Viewer: viewer, DeviceID: phone.ID, ItemPublicID: item.PublicID, Quality: p.Recipe,
			Selection: "all", Titles: []db.DownloadTitle{{ItemID: item.ID, MediaID: p.MediaID, Prepared: &p}},
		}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		return dl, viewer, item.ID
	}
	return d, item.Versions[0].Version, wanting
}

func TestRemoveFinishedPreparedSkipsClaimedAndPreparingRows(t *testing.T) {
	d, film, wanting := syntheticFilmLibrary(t)
	ctx := context.Background()
	now := time.Now()
	old := now.Add(-2 * time.Hour)
	folder := t.TempDir()
	s := service(t, d, folder, func() time.Time { return now })

	pPreparing, err := d.WantPrepared(ctx, film.MediaID(), "240p", 10, old)
	if err != nil {
		t.Fatal(err)
	}
	pClaimed, err := d.WantPrepared(ctx, film.MediaID(), "480p", 10, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.FinishPrepared(ctx, pClaimed.ID, pClaimed.PublicID, "mp4", 3, "h1", now); err != nil {
		t.Fatal(err)
	}
	pEligible, err := d.WantPrepared(ctx, film.MediaID(), "720p-low", 10, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.FinishPrepared(ctx, pEligible.ID, pEligible.PublicID, "mp4", 3, "h2", now); err != nil {
		t.Fatal(err)
	}

	for _, p := range []db.Prepared{pPreparing, pClaimed, pEligible} {
		if err := os.WriteFile(filepath.Join(folder, p.PublicID+".mp4"), []byte("abc"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	ready, used := now.Add(-copyLife), now.Add(-copyFetched)
	snapshot, err := d.FinishedPrepared(ctx, ready, used, 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot) != 3 {
		t.Fatalf("expected 3 candidates in snapshot, got %d", len(snapshot))
	}

	// Simulate concurrent state changes AFTER FinishedPrepared snapshot:
	// 1. Worker moves pPreparing to preparing.
	if err := d.SetPreparedState(ctx, pPreparing.ID, pPreparing.PublicID, db.PreparedPreparing, ""); err != nil {
		t.Fatal(err)
	}
	// 2. CreateDownload attaches a download_items row to pClaimed.
	dl, viewer, _ := wanting(pClaimed)

	removed, err := d.RemoveFinishedPrepared(ctx, snapshot, ready, used)
	if err != nil {
		t.Fatal(err)
	}
	if len(removed) != 1 || removed[0].ID != pEligible.ID {
		t.Fatalf("removed = %+v, want only %d", removed, pEligible.ID)
	}

	// Direct RemovePrepared must also refuse preparing and waited-for rows.
	if err := d.RemovePrepared(ctx, []int64{pPreparing.ID, pClaimed.ID}); err != nil {
		t.Fatal(err)
	}

	if _, err := d.PreparedByID(ctx, pPreparing.ID); err != nil {
		t.Fatalf("preparing copy was deleted: %v", err)
	}
	if _, err := d.PreparedByID(ctx, pClaimed.ID); err != nil {
		t.Fatalf("claimed copy was deleted: %v", err)
	}
	_, titles, err := d.DownloadOf(ctx, viewer.ProfileID, dl.PublicID)
	if err != nil || len(titles) != 1 || titles[0].Prepared == nil || titles[0].Prepared.ID != pClaimed.ID {
		t.Fatalf("claimed download prepared_id was nulled: titles=%+v err=%v", titles, err)
	}
	if _, err := d.PreparedByID(ctx, pEligible.ID); err != db.ErrNotFound {
		t.Fatalf("eligible unattached copy was not deleted: %v", err)
	}

	// Tidy on the remaining rows must preserve both rows and their disk files.
	if err := s.Tidy(ctx); err != nil {
		t.Fatal(err)
	}
	for _, p := range []db.Prepared{pPreparing, pClaimed} {
		if _, err := os.Stat(filepath.Join(folder, p.PublicID+".mp4")); err != nil {
			t.Fatalf("live copy file %s was removed: %v", p.PublicID, err)
		}
	}
}

func TestTidyAndReleaseRespectPinsAndRunningWorkers(t *testing.T) {
	d, film, _ := syntheticFilmLibrary(t)
	ctx := context.Background()
	now := time.Now()
	folder := t.TempDir()
	s := service(t, d, folder, func() time.Time { return now })
	s.FFmpeg = "/bin/sh"

	// Create a ready unattached copy, then pin it via WantPinned (simulating Create in flight).
	pReady, err := d.WantPrepared(ctx, film.MediaID(), "240p", 10, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.FinishPrepared(ctx, pReady.ID, pReady.PublicID, "mp4", 3, "h1", now); err != nil {
		t.Fatal(err)
	}
	readyFile := filepath.Join(folder, pReady.PublicID+".mp4")
	if err := os.WriteFile(readyFile, []byte("abc"), 0o600); err != nil {
		t.Fatal(err)
	}

	got, unpin, err := s.WantPinned(ctx, film, db.KindMovie, "240p")
	if err != nil || got.ID != pReady.ID {
		t.Fatalf("WantPinned: got=%+v err=%v", got, err)
	}

	// Also mark a waiting copy as actively running before its DB state flips to preparing.
	pRunning, err := d.WantPrepared(ctx, film.MediaID(), "480p", 10, now.Add(-2*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	runningFile := filepath.Join(folder, pRunning.PublicID+".mp4")
	if err := os.WriteFile(runningFile, []byte("def"), 0o600); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.running[pRunning.ID] = &making{stop: func() {}, finished: make(chan struct{})}
	s.mu.Unlock()

	// Tidy, Release, and CachedCopies(empty=true) must leave both pinned and running copies intact.
	if err := s.Tidy(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.Release(ctx, pReady.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.Release(ctx, pRunning.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CachedCopies(ctx, true); err != nil {
		t.Fatal(err)
	}

	for _, check := range []struct {
		p    db.Prepared
		file string
	}{{pReady, readyFile}, {pRunning, runningFile}} {
		if _, err := d.PreparedByID(ctx, check.p.ID); err != nil {
			t.Fatalf("protected copy %s was deleted: %v", check.p.Recipe, err)
		}
		if _, err := os.Stat(check.file); err != nil {
			t.Fatalf("protected copy file %s was deleted: %v", check.file, err)
		}
	}

	// Once unpinned and no longer running, Release/Tidy can collect them.
	unpin()
	unpin() // idempotent
	s.mu.Lock()
	delete(s.running, pRunning.ID)
	s.mu.Unlock()

	if err := s.Release(ctx, pReady.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := d.PreparedByID(ctx, pReady.ID); err != db.ErrNotFound {
		t.Fatalf("unpinned unawaited copy was not released: %v", err)
	}
	if err := s.Tidy(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := d.PreparedByID(ctx, pRunning.ID); err != db.ErrNotFound {
		t.Fatalf("finished unawaited copy was not tidied: %v", err)
	}
}
