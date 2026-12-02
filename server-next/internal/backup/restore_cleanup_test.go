package backup

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// Restoring a backup (finish) and undoing a failed restore (PutBack) both delete rebuildable
// sidecar databases and their WAL/SHM journals so the next start rebuilds them cleanly.
func TestRestoreAndPutBackRemoveThrowawayDatabases(t *testing.T) {
	sidecars := []string{
		"search.db", "search.db-wal", "search.db-shm", "search.db.new",
		"guide.db", "guide.db-wal", "guide.db-shm",
		"booktext.db", "booktext.db-wal", "booktext.db-shm",
	}
	writeSidecars := func(dir string) {
		t.Helper()
		for _, name := range sidecars {
			if err := os.WriteFile(filepath.Join(dir, name), []byte("stale"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	assertNone := func(dir, stage string) {
		t.Helper()
		for _, name := range sidecars {
			if exists(filepath.Join(dir, name)) {
				t.Errorf("%s left throwaway file %s behind", stage, name)
			}
		}
	}

	dir := stagedServer(t)
	writeSidecars(dir)
	if restored, _, err := Prepare(dir, time.Now()); err != nil || restored == "" {
		t.Fatalf("Prepare: %q, %v", restored, err)
	}
	assertNone(dir, "Prepare/finish")

	// Simulate a failed open of the restored DB creating sidecar files before PutBack runs.
	writeSidecars(dir)
	if back, err := PutBack(dir); !back || err != nil {
		t.Fatalf("PutBack: %v, %v", back, err)
	}
	assertNone(dir, "PutBack")
}

// Uploaded pictures archived in a backup come from the copied database snapshot, not the
// live database that may change after the copy finishes.
func TestBackupPicturesComeFromCopiedSnapshot(t *testing.T) {
	ctx := context.Background()
	s := newService(t)
	now := time.Now().UTC()
	owner, err := s.DB.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "x", ProfileName: "Owner", Now: now,
		Session: db.NewSession{ID: db.NewSessionID(), RefreshHash: "r", ExpiresAt: now.Add(time.Hour),
			Device: db.DeviceInfo{InstallationID: "test", Name: "Test", Platform: "web", App: "web", AppVersion: "1"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	sumA := sha256.Sum256([]byte("picture-a"))
	hashA := hex.EncodeToString(sumA[:])
	sumB := sha256.Sum256([]byte("picture-b"))
	hashB := hex.EncodeToString(sumB[:])

	writeArt := func(hash, body string) {
		t.Helper()
		dir := filepath.Join(s.DataDir, "artwork", hash[:2])
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, hash+".jpg"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeArt(hashA, "picture-a")
	writeArt(hashB, "picture-b")

	profiles, err := s.DB.Profiles(ctx, owner.UserID)
	if err != nil || len(profiles) == 0 {
		t.Fatalf("owner profiles: %+v, %v", profiles, err)
	}
	profileID := profiles[0].PublicID

	if _, err := s.DB.SetProfilePicture(ctx, owner.UserID, profileID, hashA, 100, 100); err != nil {
		t.Fatal(err)
	}

	copyPath := filepath.Join(t.TempDir(), "main.db")
	if err := s.DB.BackupTo(ctx, copyPath, nil); err != nil {
		t.Fatal(err)
	}

	// Mutate the live DB after the snapshot was copied: replace picture A with picture B.
	if _, err := s.DB.SetProfilePicture(ctx, owner.UserID, profileID, hashB, 100, 100); err != nil {
		t.Fatal(err)
	}

	snapHashes, err := db.BackupUploadedPictures(ctx, copyPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapHashes) != 1 || snapHashes[0] != hashA {
		t.Fatalf("BackupUploadedPictures = %v, want [%s]", snapHashes, hashA)
	}
	liveHashes, err := s.DB.UploadedPictures(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(liveHashes) != 1 || liveHashes[0] != hashB {
		t.Fatalf("live UploadedPictures = %v, want [%s]", liveHashes, hashB)
	}

	pics, err := s.pictures(ctx, copyPath, false)
	if err != nil {
		t.Fatal(err)
	}
	wantName := "artwork/" + hashA[:2] + "/" + hashA + ".jpg"
	if len(pics) != 1 || pics[0].name != wantName {
		t.Fatalf("pictures from snapshot = %+v, want [%s]", pics, wantName)
	}
}
