package backup

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/secrets"
	"github.com/PorticoMediaServer/portico/server-next/internal/seed"
)

func quickCheckSQLite(t *testing.T, dbPath string) {
	t.Helper()
	conn, err := sql.Open("sqlite", "file:"+url.PathEscape(dbPath)+"?mode=ro")
	if err != nil {
		t.Fatalf("open sqlite %s: %v", dbPath, err)
	}
	defer conn.Close()
	var res string
	if err := conn.QueryRow(`PRAGMA quick_check`).Scan(&res); err != nil {
		t.Fatalf("PRAGMA quick_check(%s): %v", dbPath, err)
	}
	if res != "ok" {
		t.Fatalf("PRAGMA quick_check(%s) = %q, want ok", dbPath, res)
	}
}

func activeSessionsCount(t *testing.T, dbPath string) int {
	t.Helper()
	conn, err := sql.Open("sqlite", "file:"+url.PathEscape(dbPath)+"?mode=ro")
	if err != nil {
		t.Fatalf("open sqlite %s: %v", dbPath, err)
	}
	defer conn.Close()
	var n int
	if err := conn.QueryRow(`SELECT count(*) FROM sessions WHERE revoked_at IS NULL`).Scan(&n); err != nil {
		t.Fatalf("query active sessions: %v", err)
	}
	return n
}

func writeArtFile(t *testing.T, dataDir, body, ext string) (hash, rel string) {
	t.Helper()
	sum := sha256.Sum256([]byte(body))
	hash = hex.EncodeToString(sum[:])
	rel = filepath.Join("artwork", hash[:2], hash+"."+ext)
	full := filepath.Join(dataDir, rel)
	if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return hash, rel
}

// End-to-end round-trip: IncludeArtwork + encrypted backup + tamper/wrong-passphrase rejection
// + RestoreOffline + OpenData into a fresh data directory, verifying PRAGMA quick_check,
// integrity/FK checks, secrets decryption, artwork/subtitles, media metadata, session logout,
// and removal of legacy booktext.db sidecars.
func TestEncryptedBackupWithArtworkRoundTripFreshDir(t *testing.T) {
	ctx := context.Background()
	s := newService(t)
	now := time.Now().UTC()

	// Seed realistic catalogue and owner account with an active session.
	if _, err := seed.Import(ctx, s.DB, seed.Config{Seed: 42, Items: 12}, nil); err != nil {
		t.Fatal(err)
	}
	owner, err := s.DB.CreateOwner(ctx, db.NewOwner{
		Username: "roundtrip-owner", PasswordHash: "hash-owner", ProfileName: "Owner", Now: now,
		Session: db.NewSession{
			ID: db.NewSessionID(), RefreshHash: "refresh-1", ExpiresAt: now.Add(24 * time.Hour),
			Device: db.DeviceInfo{
				InstallationID: "inst-1", Name: "Living Room",
				Platform: "web", App: "web", AppVersion: "1.0",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := s.DB.Profiles(ctx, owner.UserID)
	if err != nil || len(profiles) == 0 {
		t.Fatalf("profiles: %+v, %v", profiles, err)
	}

	// Write uploaded profile picture + downloaded poster artwork + junk files in artwork/.
	uploadedHash, uploadedRel := writeArtFile(t, s.DataDir, "uploaded-avatar-bytes", "jpg")
	if _, err := s.DB.SetProfilePicture(ctx, owner.UserID, profiles[0].PublicID, uploadedHash, 256, 256); err != nil {
		t.Fatal(err)
	}
	_, downloadedRel := writeArtFile(t, s.DataDir, "downloaded-poster-bytes", "webp")
	if err := os.WriteFile(filepath.Join(s.DataDir, "artwork", ".DS_Store"), []byte("junk"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink("/etc/hosts", filepath.Join(s.DataDir, "artwork", "sneaky-link.jpg"))

	// Seed a downloaded subtitle bound to a movie.
	libs, err := s.DB.AllLibraries(ctx)
	if err != nil || len(libs) == 0 {
		t.Fatalf("libraries: %+v, %v", libs, err)
	}
	viewers, err := seed.Profiles(ctx, s.DB, 1)
	if err != nil || len(viewers) == 0 {
		t.Fatalf("seed profiles: %+v, %v", viewers, err)
	}
	origMovies, err := s.DB.Items(ctx, viewers[0], db.ItemQuery{
		Library: libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 20,
	})
	if err != nil || len(origMovies.Items) == 0 {
		t.Fatalf("movies: %+v, %v", origMovies, err)
	}
	target, err := s.DB.SubtitleTarget(ctx, viewers[0], origMovies.Items[0].PublicID, "")
	if err != nil {
		t.Fatal(err)
	}
	subText := []byte("1\n00:00:01,000 --> 00:00:03,000\nRound-trip subtitle!\n")
	subSum := sha256.Sum256(subText)
	subHash := hex.EncodeToString(subSum[:])
	if _, err := s.DB.AddSubtitle(ctx, db.Subtitle{
		MediaID: target.MediaID, Provider: "opensubtitles", ProviderRef: "ref-42",
		FileHash: subHash, Format: "srt", Language: "eng",
	}); err != nil {
		t.Fatal(err)
	}
	subRel := filepath.Join("subtitles", subHash[:2], subHash)
	if err := os.MkdirAll(filepath.Join(s.DataDir, filepath.Dir(subRel)), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.DataDir, subRel), subText, 0o600); err != nil {
		t.Fatal(err)
	}

	// Open secrets.Box (creates secrets.key) and store a sealed secret in settings.
	box, err := secrets.Open(s.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	const secretPlain = "tmdb-live-api-key-9876543210"
	sealedHex := hex.EncodeToString(box.Seal("provider.tmdb", []byte(secretPlain)))
	if err := s.DB.SaveSetting(ctx, "test.sealed_tmdb", sealedHex, now); err != nil {
		t.Fatal(err)
	}
	remoteKeyWant := bytes.Repeat([]byte{0x5a}, 32)
	if err := os.WriteFile(filepath.Join(s.DataDir, "remote-sources.key"), remoteKeyWant, 0o600); err != nil {
		t.Fatal(err)
	}

	// Enable IncludeArtwork and set passphrase encryption.
	if _, err := s.Settings.Write(ctx, owner.UserID, "backups", json.RawMessage(`{"includeArtwork":true}`), -1, now); err != nil {
		t.Fatal(err)
	}
	const passphrase = "launch-readiness-passphrase!"
	if err := s.SetPassphrase(passphrase); err != nil {
		t.Fatal(err)
	}
	if !s.Protected() {
		t.Fatal("expected Protected() == true after SetPassphrase")
	}

	const backupID = "portico-20261211-030000"
	if err := s.make(ctx, backupID, false); err != nil {
		t.Fatalf("s.make encrypted backup: %v", err)
	}
	archivePath, err := s.Path(backupID)
	if err != nil {
		t.Fatalf("s.Path: %v", err)
	}
	enc, err := IsEncrypted(archivePath)
	if err != nil || !enc {
		t.Fatalf("IsEncrypted = (%v, %v), want (true, nil)", enc, err)
	}
	list, err := s.List()
	if err != nil || len(list) != 1 {
		t.Fatalf("List: %+v, %v", list, err)
	}
	if !list[0].Protected || !list[0].Artwork || list[0].Pictures < 2 {
		t.Fatalf("backup metadata unexpected: %+v", list[0])
	}

	// Verify wrong passphrase, bit-flipped ciphertext, and truncated archive fail cleanly
	// without leaving temporary decrypt or staging artifacts behind.
	decryptDir := t.TempDir()
	if err := Decrypt(ctx, archivePath, filepath.Join(decryptDir, "wrong.tar.gz"), "wrong-pass"); !errors.Is(err, ErrPassphrase) {
		t.Fatalf("Decrypt wrong passphrase = %v, want ErrPassphrase", err)
	}
	rawArchive, err := os.ReadFile(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	tamperedPath := filepath.Join(decryptDir, "tampered.tar.gz.enc")
	tampered := append([]byte(nil), rawArchive...)
	tampered[len(tampered)/2] ^= 0xff
	if err := os.WriteFile(tamperedPath, tampered, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Decrypt(ctx, tamperedPath, filepath.Join(decryptDir, "tampered.tar.gz"), passphrase); !errors.Is(err, ErrPassphrase) {
		t.Fatalf("Decrypt tampered archive = %v, want ErrPassphrase", err)
	}
	truncPath := filepath.Join(decryptDir, "trunc.tar.gz.enc")
	if err := os.WriteFile(truncPath, rawArchive[:len(rawArchive)-17], 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Decrypt(ctx, truncPath, filepath.Join(decryptDir, "trunc.tar.gz"), passphrase); !errors.Is(err, ErrPassphrase) {
		t.Fatalf("Decrypt truncated archive = %v, want ErrPassphrase", err)
	}
	if left, _ := filepath.Glob(filepath.Join(decryptDir, ".decrypt-*")); len(left) != 0 {
		t.Fatalf("leftover temp files after failed Decrypt: %v", left)
	}

	// Verify Decrypt with the right passphrase produces a 0600 plain archive that passes Inspect.
	plainOut := filepath.Join(decryptDir, "decrypted.tar.gz")
	if err := Decrypt(ctx, archivePath, plainOut, passphrase); err != nil {
		t.Fatalf("Decrypt valid: %v", err)
	}
	if info, err := os.Stat(plainOut); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("decrypted archive mode = %v, err = %v", info.Mode().Perm(), err)
	}
	if contents, err := Inspect(ctx, plainOut, t.TempDir()); err != nil || !contents.Database || contents.Pictures < 2 {
		t.Fatalf("Inspect decrypted archive: %+v, %v", contents, err)
	}

	// Restore encrypted backup into a fresh data directory that also has pre-planted legacy
	// booktext.db* and sidecar files to confirm they are purged and never recreated.
	freshDir := t.TempDir()
	for _, legacy := range []string{"booktext.db", "booktext.db-wal", "booktext.db-shm", "search.db", "guide.db"} {
		if err := os.WriteFile(filepath.Join(freshDir, legacy), []byte("legacy-stale"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := RestoreOffline(ctx, archivePath, freshDir, "wrong-pass"); !errors.Is(err, ErrPassphrase) {
		t.Fatalf("RestoreOffline wrong passphrase = %v, want ErrPassphrase", err)
	}
	if err := RestoreOffline(ctx, archivePath, freshDir, passphrase); err != nil {
		t.Fatalf("RestoreOffline: %v", err)
	}
	// RestoreOffline -> Prepare -> finish removes every throwaway sidecar before DB open.
	for _, legacy := range []string{"booktext.db", "booktext.db-wal", "booktext.db-shm", "search.db", "guide.db"} {
		if exists(filepath.Join(freshDir, legacy)) {
			t.Errorf("legacy sidecar %s still exists immediately after RestoreOffline", legacy)
		}
	}

	// Open the restored data dir the same way server startup does.
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	restoredDB, err := OpenData(ctx, freshDir, log, func() time.Time { return now.Add(time.Minute) })
	if err != nil {
		t.Fatalf("OpenData after RestoreOffline: %v", err)
	}
	defer restoredDB.Close()

	// 1. DB integrity checks (PRAGMA quick_check, integrity_check, foreign_key_check).
	mainDBPath := filepath.Join(freshDir, "main.db")
	quickCheckSQLite(t, mainDBPath)
	if err := restoredDB.Check(ctx); err != nil {
		t.Fatalf("restoredDB.Check: %v", err)
	}
	if err := db.CheckCopy(ctx, mainDBPath); err != nil {
		t.Fatalf("db.CheckCopy(restored): %v", err)
	}

	// 2. Legacy booktext.db and stale search.db are never recreated; guide.db is freshly initialized.
	for _, legacy := range []string{"booktext.db", "booktext.db-wal", "booktext.db-shm", "search.db"} {
		if exists(filepath.Join(freshDir, legacy)) {
			t.Errorf("legacy sidecar %s still exists after OpenData", legacy)
		}
	}
	quickCheckSQLite(t, filepath.Join(freshDir, "guide.db"))
	// Passphrase key file must never travel inside the backup.
	if exists(filepath.Join(freshDir, protectionFile)) {
		t.Errorf("%s leaked into restored data directory", protectionFile)
	}

	// 3. Prior active sessions were ended by OpenData -> Opened.
	if active := activeSessionsCount(t, mainDBPath); active != 0 {
		t.Fatalf("active sessions after restore = %d, want 0", active)
	}

	// 4. Secrets survived and decrypt cleanly with the restored secrets.key.
	restoredBox, err := secrets.Open(freshDir)
	if err != nil {
		t.Fatalf("secrets.Open(freshDir): %v", err)
	}
	gotSealedHex, ok, err := restoredDB.Setting(ctx, "test.sealed_tmdb")
	if err != nil || !ok {
		t.Fatalf("restored setting test.sealed_tmdb: ok=%v err=%v", ok, err)
	}
	sealedBytes, err := hex.DecodeString(gotSealedHex)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := restoredBox.Open("provider.tmdb", sealedBytes)
	if err != nil || string(plain) != secretPlain {
		t.Fatalf("restored secret = (%q, %v), want %q", string(plain), err, secretPlain)
	}
	gotRemoteKey, err := os.ReadFile(filepath.Join(freshDir, "remote-sources.key"))
	if err != nil || !bytes.Equal(gotRemoteKey, remoteKeyWant) {
		t.Fatalf("remote-sources.key mismatch: err=%v len=%d", err, len(gotRemoteKey))
	}

	// 5. Artwork (both uploaded and downloaded) and subtitles survived; junk files were skipped.
	if got := read(freshDir, uploadedRel); got != "uploaded-avatar-bytes" {
		t.Fatalf("uploaded artwork = %q", got)
	}
	if got := read(freshDir, downloadedRel); got != "downloaded-poster-bytes" {
		t.Fatalf("downloaded artwork = %q", got)
	}
	if got := read(freshDir, subRel); got != string(subText) {
		t.Fatalf("restored subtitle = %q", got)
	}
	if exists(filepath.Join(freshDir, "artwork", ".DS_Store")) {
		t.Error(".DS_Store was wrongly restored into artwork/")
	}
	if exists(filepath.Join(freshDir, "artwork", "sneaky-link.jpg")) {
		t.Error("symlink was wrongly restored into artwork/")
	}

	// 6. Media metadata survived intact.
	restoredLibs, err := restoredDB.AllLibraries(ctx)
	if err != nil || len(restoredLibs) != len(libs) {
		t.Fatalf("restored libraries = %d, want %d (err=%v)", len(restoredLibs), len(libs), err)
	}
	restoredMovies, err := restoredDB.Items(ctx, viewers[0], db.ItemQuery{
		Library: libs[0].PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 20,
	})
	if err != nil || len(restoredMovies.Items) != len(origMovies.Items) {
		t.Fatalf("restored movies = %d, want %d (err=%v)", len(restoredMovies.Items), len(origMovies.Items), err)
	}
	if restoredMovies.Items[0].Title != origMovies.Items[0].Title {
		t.Fatalf("movie[0] title = %q, want %q", restoredMovies.Items[0].Title, origMovies.Items[0].Title)
	}
}

// If a restored database fails to open on startup, OpenData must automatically PutBack the
// original database and keys, clear throwaway databases, and serve the original intact data.
func TestOpenDataPutBackRestoresOriginalAfterCorruptSwap(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()

	// Build a valid backup from a separate server (with its own secrets.key).
	src := newService(t)
	srcBox, err := secrets.Open(src.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	_ = srcBox
	if err := src.DB.SaveSetting(ctx, "marker", "from-backup", now); err != nil {
		t.Fatal(err)
	}
	if err := src.make(ctx, "portico-20261211-040000", false); err != nil {
		t.Fatal(err)
	}
	backupArchive, err := src.Path("portico-20261211-040000")
	if err != nil {
		t.Fatal(err)
	}

	// Build the live target server with its own DB, secrets.key, and sealed secret.
	targetDir := t.TempDir()
	origDB, err := db.Open(ctx, filepath.Join(targetDir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := seed.Import(ctx, origDB, seed.Config{Seed: 9, Items: 6}, nil); err != nil {
		t.Fatal(err)
	}
	origBox, err := secrets.Open(targetDir)
	if err != nil {
		t.Fatal(err)
	}
	const origSecret = "original-live-secret"
	origSealedHex := hex.EncodeToString(origBox.Seal("live.cred", []byte(origSecret)))
	if err := origDB.SaveSetting(ctx, "live.cred", origSealedHex, now); err != nil {
		t.Fatal(err)
	}
	if err := origDB.SaveSetting(ctx, "marker", "from-original", now); err != nil {
		t.Fatal(err)
	}
	if err := origDB.Close(); err != nil {
		t.Fatal(err)
	}

	// Stage and run Prepare (moving original into restore-previous, backup into main.db).
	if err := Stage(ctx, backupArchive, targetDir, "bad-restore", now, true); err != nil {
		t.Fatalf("Stage: %v", err)
	}
	if restored, _, err := Prepare(targetDir, now); err != nil || restored == "" {
		t.Fatalf("Prepare: restored=%q err=%v", restored, err)
	}
	// Corrupt the newly swapped-in main.db and plant stale booktext.db to simulate a damaged
	// restore that fails db.Open during startup.
	if err := os.WriteFile(filepath.Join(targetDir, "main.db"), []byte("not a sqlite file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(targetDir, "booktext.db"), []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	recovered, err := OpenData(ctx, targetDir, log, func() time.Time { return now.Add(time.Minute) })
	if err != nil {
		t.Fatalf("OpenData failed to PutBack original DB: %v", err)
	}
	defer recovered.Close()

	quickCheckSQLite(t, filepath.Join(targetDir, "main.db"))
	if err := recovered.Check(ctx); err != nil {
		t.Fatalf("recovered.Check: %v", err)
	}
	if exists(filepath.Join(targetDir, "booktext.db")) {
		t.Error("PutBack left stale booktext.db behind")
	}
	if exists(filepath.Join(targetDir, madeFile)) {
		t.Error("PutBack left restore-made.json behind")
	}

	marker, ok, err := recovered.Setting(ctx, "marker")
	if err != nil || !ok || marker != "from-original" {
		t.Fatalf("marker after PutBack = (%q, %v, %v), want from-original", marker, ok, err)
	}
	// Original secrets.key must be back and still decrypt original sealed value.
	gotHex, ok, err := recovered.Setting(ctx, "live.cred")
	if err != nil || !ok {
		t.Fatalf("live.cred missing after PutBack: ok=%v err=%v", ok, err)
	}
	rawSealed, err := hex.DecodeString(gotHex)
	if err != nil {
		t.Fatal(err)
	}
	reopenedBox, err := secrets.Open(targetDir)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := reopenedBox.Open("live.cred", rawSealed)
	if err != nil || string(plain) != origSecret {
		t.Fatalf("decrypted secret after PutBack = (%q, %v), want %q", string(plain), err, origSecret)
	}
}

// PutBack must remove key files that were newly added by a failed restore (AddedKeys) when the
// original server did not have them before.
func TestPutBackRemovesAddedKeysWhenOriginalHadNone(t *testing.T) {
	ctx := context.Background()
	now := time.Now().UTC()

	// Backup WITH secrets.key.
	src := newService(t)
	if _, err := secrets.Open(src.DataDir); err != nil {
		t.Fatal(err)
	}
	if err := src.make(ctx, "portico-20261211-050000", false); err != nil {
		t.Fatal(err)
	}
	archive, err := src.Path("portico-20261211-050000")
	if err != nil {
		t.Fatal(err)
	}

	// Original data dir WITHOUT secrets.key or remote-sources.key.
	dir := t.TempDir()
	origDB, err := db.Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := origDB.SaveSetting(ctx, "marker", "no-keys-orig", now); err != nil {
		t.Fatal(err)
	}
	if err := origDB.Close(); err != nil {
		t.Fatal(err)
	}

	if err := Stage(ctx, archive, dir, "adds-keys", now, true); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Prepare(dir, now); err != nil {
		t.Fatal(err)
	}
	if !exists(filepath.Join(dir, "secrets.key")) {
		t.Fatal("expected secrets.key to be placed by restore before PutBack")
	}

	back, err := PutBack(dir)
	if err != nil || !back {
		t.Fatalf("PutBack = (%v, %v), want (true, nil)", back, err)
	}
	for _, k := range keyFiles {
		if exists(filepath.Join(dir, k)) {
			t.Errorf("PutBack left newly added key file %s behind", k)
		}
	}
	reopened, err := db.Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatalf("db.Open after PutBack: %v", err)
	}
	defer reopened.Close()
	if got, ok, err := reopened.Setting(ctx, "marker"); err != nil || !ok || !strings.Contains(got, "no-keys-orig") {
		t.Fatalf("marker = (%q, %v, %v), want no-keys-orig", got, ok, err)
	}
}
