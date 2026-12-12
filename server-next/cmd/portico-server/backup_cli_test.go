package main

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/backup"
	"github.com/PorticoMediaServer/portico/server-next/internal/datalock"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/settings"
)

func makeEncryptedTestBackup(t *testing.T, phrase string) string {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	d, err := db.Open(ctx, filepath.Join(dataDir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	st, _, err := settings.Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}
	svc := &backup.Service{
		DB:       d,
		Settings: st,
		DataDir:  dataDir,
		Version:  "test",
		Log:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now:      func() time.Time { return time.Date(2026, 11, 20, 3, 0, 0, 0, time.UTC) },
	}
	if err := svc.SetPassphrase(phrase); err != nil {
		t.Fatal(err)
	}
	id, err := svc.Start(false)
	if err != nil {
		t.Fatal(err)
	}
	svc.Wait()
	path, err := svc.Path(id)
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestCLIDecryptAndRestoreBackup(t *testing.T) {
	ctx := context.Background()
	phrase := "disaster-recovery-passphrase"
	archive := makeEncryptedTestBackup(t, phrase)

	// 1. Decrypt using --passphrase-file.
	passFile := filepath.Join(t.TempDir(), "pass.txt")
	if err := os.WriteFile(passFile, []byte(phrase+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	outPlain := filepath.Join(t.TempDir(), "recovered.tar.gz")
	var stdout, stderr bytes.Buffer
	if err := runDecryptBackup(ctx, archive, outPlain, passFile, nil, &stdout, &stderr); err != nil {
		t.Fatalf("runDecryptBackup with passphrase file failed: %v", err)
	}
	if _, err := backup.Inspect(ctx, outPlain, t.TempDir()); err != nil {
		t.Fatalf("decrypted CLI archive failed Inspect: %v", err)
	}

	// 2. Decrypt using stdin.
	outStdin := filepath.Join(t.TempDir(), "stdin.tar.gz")
	if err := runDecryptBackup(ctx, archive, outStdin, "", strings.NewReader(phrase+"\n"), &stdout, &stderr); err != nil {
		t.Fatalf("runDecryptBackup with stdin failed: %v", err)
	}
	if _, err := backup.Inspect(ctx, outStdin, t.TempDir()); err != nil {
		t.Fatalf("stdin decrypted archive failed Inspect: %v", err)
	}

	// 3. Reject missing --out and identical --out.
	if err := runDecryptBackup(ctx, archive, "", passFile, nil, &stdout, &stderr); err == nil {
		t.Fatal("expected error when --out is empty")
	}
	if err := runDecryptBackup(ctx, archive, archive, passFile, nil, &stdout, &stderr); err == nil {
		t.Fatal("expected error when --out equals input archive")
	}

	// 4. Restore encrypted backup directly into a fresh machine's data directory via env var.
	freshData := t.TempDir()
	t.Setenv("PORTICO_BACKUP_PASSPHRASE", phrase)
	if err := runRestoreBackup(ctx, archive, freshData, "", nil, &stdout, &stderr); err != nil {
		t.Fatalf("runRestoreBackup failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(freshData, "main.db")); err != nil {
		t.Fatalf("restored data folder missing main.db: %v", err)
	}

	// 5. Refuse to restore while the data folder lock is held by a running server.
	held, err := datalock.Hold(freshData)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Release()
	if err := runRestoreBackup(ctx, archive, freshData, "", nil, &stdout, &stderr); err == nil {
		t.Fatal("expected runRestoreBackup to refuse while datalock is held")
	}
}
