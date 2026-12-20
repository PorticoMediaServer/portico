package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Cancelling the backup context right after the final step (inside progress(0), immediately
// before Finish) must still finish the *sqlite.Backup handle on the write connection so the
// destination file is cleanly closed and subsequent backups keep working.
func TestBackupToFinishesHandleOnCancelBeforeFinish(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	d, err := Open(context.Background(), filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	if err := d.write(context.Background(), User, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)`,
			"backup-cancel-key", strings.Repeat("a", 128<<10))
		return err
	}); err != nil {
		t.Fatal(err)
	}

	copyPath := filepath.Join(dir, "copy-cancelled-at-end.db")
	ctx, cancel := context.WithCancel(context.Background())
	cancelledAtZero := false
	err = d.BackupTo(ctx, copyPath, func(left int) {
		if left == 0 && !cancelledAtZero {
			cancelledAtZero = true
			cancel()
		}
	})
	if !cancelledAtZero {
		t.Fatal("progress callback never observed left == 0")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("BackupTo err = %v, want context.Canceled", err)
	}
	// If b.Finish() ran, the destination DB handle is cleanly finalized and CheckCopy + Remove succeed.
	if err := CheckCopy(context.Background(), copyPath); err != nil {
		t.Fatalf("CheckCopy after cancel-before-finish failed (handle not finished?): %v", err)
	}
	if err := os.Remove(copyPath); err != nil {
		t.Fatalf("removing finished backup file failed: %v", err)
	}

	// Follow-up backup on the same DB must succeed cleanly (no stuck backingUp flag or leaked backup).
	second := filepath.Join(dir, "copy-second.db")
	if err := d.BackupTo(context.Background(), second, nil); err != nil {
		t.Fatalf("follow-up BackupTo failed: %v", err)
	}
	if err := CheckCopy(context.Background(), second); err != nil {
		t.Fatalf("follow-up CheckCopy failed: %v", err)
	}
}

// Cancelling mid-way through a multi-step backup must also finish the backup handle cleanly.
func TestBackupToFinishesHandleOnMidBackupCancel(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	d, err := Open(context.Background(), filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	blob := strings.Repeat("z", 512<<10)
	for i := range 6 {
		if err := d.write(context.Background(), User, func(tx *sql.Tx) error {
			_, err := tx.Exec(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)`,
				fmt.Sprintf("k-%d", i), blob)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}

	copyPath := filepath.Join(dir, "copy-mid-cancel.db")
	ctx, cancel := context.WithCancel(context.Background())
	steps := 0
	err = d.BackupTo(ctx, copyPath, func(left int) {
		steps++
		if steps == 1 && left > 0 {
			cancel()
		}
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("mid-backup cancel err = %v, want context.Canceled (steps=%d)", err, steps)
	}
	if err := os.Remove(copyPath); err != nil {
		t.Fatalf("removing mid-cancelled backup file failed: %v", err)
	}

	second := filepath.Join(dir, "copy-after-mid-cancel.db")
	if err := d.BackupTo(context.Background(), second, nil); err != nil {
		t.Fatalf("subsequent BackupTo failed: %v", err)
	}
	if err := CheckCopy(context.Background(), second); err != nil {
		t.Fatalf("subsequent CheckCopy failed: %v", err)
	}
}
