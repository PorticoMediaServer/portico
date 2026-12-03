package backup

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestIncludeArtworkSkipsStrayFilesAndRemainsRestorable(t *testing.T) {
	ctx := context.Background()
	s := newService(t)
	if _, err := s.Settings.Write(ctx, 0, "backups", json.RawMessage(`{"includeArtwork":true}`), -1, time.Now()); err != nil {
		t.Fatal(err)
	}
	validHash := strings.Repeat("a", 64)
	validDir := filepath.Join(s.DataDir, "artwork", validHash[:2])
	if err := os.MkdirAll(validDir, 0o700); err != nil {
		t.Fatal(err)
	}
	validPic := filepath.Join(validDir, validHash+".jpg")
	if err := os.WriteFile(validPic, []byte("jpeg-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Stray files that atomicfile.Write or Finder can leave inside artwork/.
	strays := []string{
		filepath.Join(s.DataDir, "artwork", ".DS_Store"),
		filepath.Join(validDir, ".DS_Store"),
		filepath.Join(validDir, ".tmp-inflight-12345"),
		filepath.Join(validDir, "not-a-valid-hash.jpg"),
		filepath.Join(s.DataDir, "artwork", "ab", validHash+".jpg"), // mismatched shard prefix
	}
	for _, p := range strays {
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("junk"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	id := "portico-20261115-030000"
	if err := s.make(ctx, id, false); err != nil {
		t.Fatalf("backup with IncludeArtwork failed: %v", err)
	}
	archive, err := s.Path(id)
	if err != nil {
		t.Fatal(err)
	}
	contents, err := Inspect(ctx, archive, s.DataDir)
	if err != nil {
		t.Fatalf("backup with IncludeArtwork failed Inspect (unrestorable trap): %v", err)
	}
	if contents.Pictures != 1 {
		t.Fatalf("expected 1 valid picture, got %d", contents.Pictures)
	}
	if err := Stage(ctx, archive, s.DataDir, id, s.Now(), false); err != nil {
		t.Fatalf("backup with IncludeArtwork failed Stage: %v", err)
	}
}

func TestWriteProtectedArchiveIgnoresDisappearingOptionalFiles(t *testing.T) {
	ctx := context.Background()
	s := newService(t)
	dbCopy := filepath.Join(t.TempDir(), "main.db")
	if err := s.DB.BackupTo(ctx, dbCopy, nil); err != nil {
		t.Fatal(err)
	}
	hash := strings.Repeat("b", 64)
	presentPath := filepath.Join(t.TempDir(), hash+".jpg")
	if err := os.WriteFile(presentPath, []byte("img"), 0o600); err != nil {
		t.Fatal(err)
	}
	vanishedPath := filepath.Join(t.TempDir(), strings.Repeat("c", 64)+".jpg")
	// Intentionally absent to simulate an ENOENT race during archive creation.

	outPath := filepath.Join(t.TempDir(), "race.tar.gz")
	written, err := s.writeProtectedArchive(ctx, outPath, []archived{
		{name: "main.db", path: dbCopy},
		{name: "artwork/" + hash[:2] + "/" + hash + ".jpg", path: presentPath},
		{name: "artwork/cc/" + strings.Repeat("c", 64) + ".jpg", path: vanishedPath},
	}, false, nil)
	if err != nil {
		t.Fatalf("disappearing picture file failed archive creation: %v", err)
	}
	if written != 1 {
		t.Fatalf("expected 1 picture written, got %d", written)
	}
	contents, err := Inspect(ctx, outPath, t.TempDir())
	if err != nil || contents.Pictures != 1 {
		t.Fatalf("inspect after skipped ENOENT: %+v %v", contents, err)
	}
}

func TestEncryptedBackupUsesEncExtensionDecryptAndLegacyCompat(t *testing.T) {
	ctx := context.Background()
	s := newService(t)
	phrase := "correct-horse-battery-staple"
	if err := s.SetPassphrase(phrase); err != nil {
		t.Fatal(err)
	}
	id := "portico-20261116-030000"
	if err := s.make(ctx, id, false); err != nil {
		t.Fatal(err)
	}
	archive, err := s.Path(id)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(archive, ".tar.gz.enc") {
		t.Fatalf("expected .tar.gz.enc extension for encrypted backup, got %s", archive)
	}
	if !MadeHere(s.DataDir, archive) {
		t.Fatal("MadeHere did not recognize .tar.gz.enc backup's .json mark")
	}

	// Decrypt to a plain .tar.gz with 0600 permissions.
	decrypted := filepath.Join(t.TempDir(), "plain.tar.gz")
	if err := Decrypt(ctx, archive, decrypted, "wrong-phrase"); !errors.Is(err, ErrPassphrase) {
		t.Fatalf("wrong passphrase expected ErrPassphrase, got %v", err)
	}
	if _, err := os.Stat(decrypted); !os.IsNotExist(err) {
		t.Fatal("failed Decrypt left behind partial output file")
	}
	if err := Decrypt(ctx, archive, decrypted, phrase); err != nil {
		t.Fatalf("Decrypt failed: %v", err)
	}
	info, err := os.Stat(decrypted)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm&0o077 != 0 {
		t.Fatalf("decrypted archive permissions too broad: %o", perm)
	}
	if _, err := Inspect(ctx, decrypted, t.TempDir()); err != nil {
		t.Fatalf("decrypted archive failed plain Inspect: %v", err)
	}
	if err := Decrypt(ctx, decrypted, filepath.Join(t.TempDir(), "twice.tar.gz"), phrase); !errors.Is(err, ErrNotEncrypted) {
		t.Fatalf("expected ErrNotEncrypted on plain archive, got %v", err)
	}

	// Legacy .tar.gz encrypted backup still works on List, Path, MadeHere, Inspect, and RestoreOffline.
	legacyPath := strings.TrimSuffix(archive, ".enc")
	if err := os.Rename(archive, legacyPath); err != nil {
		t.Fatal(err)
	}
	gotPath, err := s.Path(id)
	if err != nil || gotPath != legacyPath {
		t.Fatalf("legacy encrypted Path: %q %v", gotPath, err)
	}
	if !MadeHere(s.DataDir, legacyPath) {
		t.Fatal("MadeHere failed on legacy .tar.gz encrypted backup")
	}
	if _, err := InspectWithPassphrase(ctx, legacyPath, s.DataDir, phrase); err != nil {
		t.Fatalf("InspectWithPassphrase failed on legacy .tar.gz encrypted backup: %v", err)
	}

	// Offline disaster recovery onto a brand-new empty data folder.
	newData := t.TempDir()
	if err := RestoreOffline(ctx, legacyPath, newData, phrase); err != nil {
		t.Fatalf("RestoreOffline failed: %v", err)
	}
	if !exists(filepath.Join(newData, "main.db")) || !exists(filepath.Join(newData, madeFile)) {
		t.Fatal("RestoreOffline did not place main.db and restore-made.json")
	}
}

func TestRestoreDeductsCumulativeUnpackedBytesFromFreeSpace(t *testing.T) {
	ctx := context.Background()
	s := newService(t)
	id := "portico-20261117-030000"
	if err := s.make(ctx, id, false); err != nil {
		t.Fatal(err)
	}
	archive, err := s.Path(id)
	if err != nil {
		t.Fatal(err)
	}
	// Find main.db size so we set free space > main.db, > keyFile, but < main.db + keyFile.
	dbInfo, err := os.Stat(filepath.Join(s.DataDir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	oldFree := freeSpace
	t.Cleanup(func() { freeSpace = oldFree })
	// The backup has main.db + 32-byte remote-sources.key. Setting free to dbInfo.Size() + 10
	// fits each file individually, so only cumulative deduction catches exhaustion.
	freeSpace = func(string) (int64, error) { return dbInfo.Size() + 10, nil }

	err = Stage(ctx, archive, s.DataDir, id, s.Now(), true)
	if err == nil || !strings.Contains(err.Error(), "too little free space") {
		t.Fatalf("expected cumulative free-space refusal, got %v", err)
	}
}

func TestPutBackRemovesNewlyIntroducedKeyFiles(t *testing.T) {
	ctx := context.Background()
	s := newService(t)
	// Ensure remote-sources.key and secrets.key exist when creating the backup.
	if err := os.WriteFile(filepath.Join(s.DataDir, "secrets.key"), []byte("backup-secret-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	id := "portico-20261118-030000"
	if err := s.make(ctx, id, false); err != nil {
		t.Fatal(err)
	}
	archive, err := s.Path(id)
	if err != nil {
		t.Fatal(err)
	}
	// Remove secrets.key from the live data folder before restore so secrets.key is
	// newly introduced by the backup, while remote-sources.key already existed.
	if err := os.Remove(filepath.Join(s.DataDir, "secrets.key")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.DataDir, "remote-sources.key"), []byte("original-remote-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Stage(ctx, archive, s.DataDir, id, s.Now(), false); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Prepare(s.DataDir, s.Now()); err != nil {
		t.Fatal(err)
	}
	if !exists(filepath.Join(s.DataDir, "secrets.key")) {
		t.Fatal("restore did not install backup's secrets.key")
	}
	ok, err := PutBack(s.DataDir)
	if err != nil || !ok {
		t.Fatalf("PutBack failed: ok=%v err=%v", ok, err)
	}
	if exists(filepath.Join(s.DataDir, "secrets.key")) {
		t.Fatal("PutBack left newly introduced secrets.key behind after rollback")
	}
	got, err := os.ReadFile(filepath.Join(s.DataDir, "remote-sources.key"))
	if err != nil || string(got) != "original-remote-key" {
		t.Fatalf("PutBack did not restore pre-existing remote-sources.key: %q %v", got, err)
	}
}

func TestBackupIDsUseUTCAndAvoidSameSecondCollisions(t *testing.T) {
	s := newService(t)
	// Fixed instant in a non-UTC offset: 2026-11-01 01:30:00 -04:00 == 2026-11-01 05:30:00 UTC.
	tz := time.FixedZone("EDT", -4*3600)
	frozen := time.Date(2026, 11, 1, 1, 30, 0, 0, tz)
	s.Now = func() time.Time { return frozen }

	s.mu.Lock()
	first := s.nextIDLocked(frozen)
	second := s.nextIDLocked(frozen)
	third := s.nextIDLocked(frozen)
	s.mu.Unlock()

	if first != "portico-20261101-053000" {
		t.Fatalf("expected UTC backup ID portico-20261101-053000, got %s", first)
	}
	if second != "portico-20261101-053000-2" || third != "portico-20261101-053000-3" {
		t.Fatalf("expected collision-avoiding suffixes, got %q, %q", second, third)
	}
	for _, id := range []string{first, second, third} {
		if !validID(id) {
			t.Fatalf("generated ID %q rejected by validID", id)
		}
	}
}
