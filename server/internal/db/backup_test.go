package db

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A backup of a large database while people keep writing finishes, holds what was written
// before it ended, and never lets the write-ahead log grow past what the checkpoint policy
// allows: no read it makes lasts long enough to hold the log open. Twice the bound is
// written while the backup is under way, however fast the disk is: the backup is held between
// two of its steps until that much has been written. A backup made in one long read would
// let the log reach twice the bound.
func TestBackupWhileWritingKeepsTheLogSmall(t *testing.T) {
	if testing.Short() {
		t.Skip("writes about half a gigabyte")
	}
	fillRows := 192
	duringSlots := 64
	if RaceEnabled {
		// Under -race, pure-Go SQLite instrumentation slows bulk writes ~10x; reach the exact
		// same WAL drain-during-backup invariant with a smaller threshold.
		t.Cleanup(SetWALLimits(32<<20, 96<<20, 2*time.Second))
		fillRows = 48
		duringSlots = 32
	}
	ctx := context.Background()
	dir := t.TempDir()
	d, err := Open(ctx, dir+"/main.db")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	blob := strings.Repeat("x", 1<<20)
	put := func(p Priority, key string) error {
		return d.write(ctx, p, func(tx *sql.Tx) error {
			_, err := tx.Exec(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)
				ON CONFLICT (key) DO UPDATE SET value = excluded.value`, key, blob)
			return err
		})
	}
	for n := range fillRows {
		if err := put(Background, fmt.Sprintf("fill-%d", n)); err != nil {
			t.Fatal(err)
		}
	}

	var largest, written atomic.Int64
	stop := make(chan struct{})
	writing := make(chan error, 1)
	go func() {
		for n := 0; ; n++ {
			select {
			case <-stop:
				writing <- nil
				return
			default:
			}
			if err := put(User, fmt.Sprintf("during-%d", n%duringSlots)); err != nil {
				writing <- err
				return
			}
			written.Add(1 << 20)
			if size, _ := d.walSize(); size > largest.Load() {
				largest.Store(size)
			}
		}
	}()
	started := time.Now()
	bound := int64(walDrainBytes + 32<<20)
	held := false
	if err := d.BackupTo(ctx, dir+"/copy.db", func(int) {
		// After its first step the backup waits for the writes, so that enough is written
		// during it on a machine of any speed. It holds nothing open while it waits.
		for !held && written.Load() < 2*bound && len(writing) == 0 && time.Since(started) < 5*time.Minute {
			time.Sleep(10 * time.Millisecond)
		}
		held = true
	}); err != nil {
		t.Fatal(err)
	}
	close(stop)
	if err := <-writing; err != nil {
		t.Fatal(err)
	}
	t.Logf("backed up in %s while %d MB were written; the log was at most %d MB",
		time.Since(started).Round(time.Millisecond), written.Load()>>20, largest.Load()>>20)
	if largest.Load() > bound {
		t.Errorf("the log reached %d MB during the backup; the policy keeps it near %d MB", largest.Load()>>20, walDrainBytes>>20)
	}
	if written.Load() < 2*bound {
		t.Errorf("only %d MB were written during the backup: not enough to show the log was kept small", written.Load()>>20)
	}
	copied, err := Open(ctx, dir+"/copy.db")
	if err != nil {
		t.Fatal(err)
	}
	defer copied.Close()
	var fills int
	if err := copied.read.QueryRow(`SELECT count(*) FROM settings WHERE key LIKE 'fill-%'`).Scan(&fills); err != nil || fills != fillRows {
		t.Errorf("the copy holds %d of the %d rows written before it: %v", fills, fillRows, err)
	}
	var check string
	if err := copied.read.QueryRow(`PRAGMA quick_check`).Scan(&check); err != nil || check != "ok" {
		t.Errorf("the copy's check: %q %v", check, err)
	}
}

// A backup on a server that writes only now and then (a progress report, then quiet) is not
// started again from its first page when the write-ahead log is emptied in the quiet after
// the write. Before the helper stopped emptying the log during a backup, every such write
// sent the copy back to the start, and a backup that took longer than the gap between
// writes never ended.
func TestBackupIsNotStartedAgainAfterAQuietWrite(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	d, err := Open(ctx, dir+"/main.db")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	put := func(key string, size int) {
		t.Helper()
		if err := d.write(ctx, User, func(tx *sql.Tx) error {
			_, err := tx.Exec(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)`, key, strings.Repeat("x", size))
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	for n := range 24 {
		put(fmt.Sprintf("fill-%d", n), 1<<20)
	}
	steps, last, wentBack := 0, 1<<30, false
	err = d.BackupTo(ctx, dir+"/copy.db", func(left int) {
		if steps++; steps == 2 {
			put("a progress report", 10)
		}
		wentBack = wentBack || left > last
		last = left
		// Long enough for the helper to see the write and then a quiet half second.
		time.Sleep(60 * time.Millisecond)
	})
	if err != nil || wentBack {
		t.Fatalf("the backup ended with %v after %d steps; started again: %v", err, steps, wentBack)
	}
	if err := CheckCopy(ctx, dir+"/copy.db"); err != nil {
		t.Errorf("the copy's check: %v", err)
	}
}

// Even when writes during an online backup push the WAL past the drain and insist limits,
// emptyWAL skips truncation while backingUp is set so the backup never restarts from page 1.
func TestBackupSkipsWALTruncationAboveDrainLimit(t *testing.T) {
	t.Cleanup(SetWALLimits(64<<10, 128<<10, 50*time.Millisecond))
	ctx := context.Background()
	dir := t.TempDir()
	d, err := Open(ctx, dir+"/main.db")
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	put := func(key string, size int) {
		t.Helper()
		if err := d.write(ctx, User, func(tx *sql.Tx) error {
			_, err := tx.Exec(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)
				ON CONFLICT (key) DO UPDATE SET value = excluded.value`, key, strings.Repeat("x", size))
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	for n := range 12 {
		put(fmt.Sprintf("seed-%d", n), 1<<20)
	}
	steps, last, wentBack := 0, 1<<30, false
	err = d.BackupTo(ctx, dir+"/copy.db", func(left int) {
		if steps++; steps == 2 {
			// Push WAL well past both walDrainBytes (64 KiB) and walInsistBytes (128 KiB).
			for i := range 4 {
				put(fmt.Sprintf("during-%d", i), 256<<10)
			}
		}
		wentBack = wentBack || left > last
		last = left
		time.Sleep(20 * time.Millisecond)
	})
	if err != nil || wentBack {
		t.Fatalf("backup ended with %v after %d steps; restarted: %v", err, steps, wentBack)
	}
	if err := CheckCopy(ctx, dir+"/copy.db"); err != nil {
		t.Errorf("the copy's check: %v", err)
	}
}
