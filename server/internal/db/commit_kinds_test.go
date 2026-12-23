package db

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
)

// A commit that changes nothing anyone is shown wakes no event stream; one that adds a change
// or takes access away wakes those who wait for it; and one rolled back wakes nobody.
func TestCommitsWakeOnlyWhoeverWaitsForThem(t *testing.T) {
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	closed := func(ch <-chan struct{}) bool {
		select {
		case <-ch:
			return true
		default:
			return false
		}
	}
	run := func(fn func(tx *sql.Tx) error) (commit, change, account bool, err error) {
		c, ch, a := d.NextCommit(), d.NextChange(), d.NextAccountChange()
		err = d.write(ctx, User, fn)
		return closed(c), closed(ch), closed(a), err
	}
	change := func(tx *sql.Tx) error {
		return appendChange(tx, Change{At: 1, Topic: TopicItem, Op: OpUpdated, RefID: 1})
	}
	statement := func(text string) func(tx *sql.Tx) error {
		return func(tx *sql.Tx) error { _, err := tx.Exec(text); return err }
	}
	refused := errors.New("no")
	for _, c := range []struct {
		name                    string
		fn                      func(tx *sql.Tx) error
		commit, change, account bool
	}{
		{"a job's progress", statement(`UPDATE jobs SET progress_done = 1`), true, false, false},
		{"a change", change, true, true, false},
		{"an account turned off", statement(`UPDATE users SET disabled_at = 1`), true, false, true},
		{"a profile removed", statement(`DELETE FROM profiles WHERE id = 1`), true, false, true},
		{"a key ended", statement(`UPDATE api_keys SET revoked_at = 1`), true, false, true},
		{"a key used", statement(`UPDATE api_keys SET last_used_at = 1`), true, false, false},
		{"a change in a prepared statement", func(tx *sql.Tx) error {
			b := newBatchTx(tx)
			defer b.close()
			_, err := b.exec(`INSERT INTO changes (at, topic, op, ref_id) VALUES (1, 1, 1, 1)`)
			return err
		}, true, true, false},
		{"a change taken back", func(tx *sql.Tx) error { return errors.Join(change(tx), refused) }, false, false, false},
		{"the next commit after it", statement(`UPDATE jobs SET progress_done = 1`), true, false, false},
	} {
		commit, change, account, err := run(c.fn)
		if err != nil && !errors.Is(err, refused) {
			t.Fatalf("%s: %v", c.name, err)
		}
		if commit != c.commit || change != c.change || account != c.account {
			t.Errorf("%s: commit %v, change %v, account %v", c.name, commit, change, account)
		}
	}
	// A sign-in that ends is told too, though it is a row nobody is shown.
	a := d.NextAccountChange()
	if err := d.writeSessions(ctx, func(_ *sql.Tx, c *changes) error { c.revoked = []int64{1}; return nil }); err != nil {
		t.Fatal(err)
	}
	if !closed(a) {
		t.Error("a sign-in ended without telling its event stream")
	}
	// A backup writes nothing of the database's own.
	ch := d.NextChange()
	if err := d.BackupTo(ctx, filepath.Join(t.TempDir(), "copy.db"), nil); err != nil {
		t.Fatal(err)
	}
	if closed(ch) {
		t.Error("a backup woke the event streams")
	}
}
