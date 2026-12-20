package db

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

// Large tables must not be STRICT so a later upgrade can add a column without rewriting
// every row.
func TestLargeTablesAreNotStrict(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	for _, table := range []string{"track_embeddings", "scrub_previews", "scrub_preview_sheets", "job_item_outcomes"} {
		var strict int
		if err := d.read.QueryRowContext(ctx, `SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?`, table).Scan(&strict); err != nil {
			t.Fatalf("table %s: %v", table, err)
		}
		if strict != 0 {
			t.Errorf("table %s is STRICT; large tables must not be STRICT", table)
		}
	}
}

// Each profile keeps at most one play queue per device and medium.
func TestPlayQueuesUniquePerProfileDeviceMedium(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	err = d.write(ctx, User, func(tx *sql.Tx) error {
		for _, q := range []string{
			`INSERT INTO users (id, public_id, username, role, created_at, updated_at) VALUES (1, 'usr_1', 'alice', 'owner', 0, 0)`,
			`INSERT INTO profiles (id, public_id, user_id, name, is_primary, access_changed_at, created_at, updated_at) VALUES (1, 'prf_1', 1, 'Alice', 1, 0, 0, 0)`,
			`INSERT INTO devices (id, public_id, client_id, name, created_at, last_seen_at) VALUES (1, 'dev_1', 'cli_1', 'TV', 0, 0)`,
			`INSERT INTO play_queues (public_id, profile_id, device_id, medium, created_at, played_at) VALUES ('q_1', 1, 1, 'video', 0, 0)`,
			`INSERT INTO play_queues (public_id, profile_id, device_id, medium, created_at, played_at) VALUES ('q_2', 1, 1, 'audio', 0, 0)`,
		} {
			if _, err := tx.Exec(q); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	err = d.write(ctx, User, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO play_queues (public_id, profile_id, device_id, medium, created_at, played_at) VALUES ('q_3', 1, 1, 'video', 0, 0)`)
		return err
	})
	if err == nil || !isUnique(err) {
		t.Fatalf("duplicate (profile_id, device_id, medium) queue returned %v, want unique error", err)
	}
}

// Retrying an idempotent playlist addition looks up entries by (list_id, addition_key) using
// the partial index instead of scanning every entry in the list.
func TestListEntriesAdditionIndexIsUsed(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	rows, err := d.read.QueryContext(ctx, `EXPLAIN QUERY PLAN
		SELECT count(*) FROM list_entries e CROSS JOIN items i ON i.id = e.item_id
		WHERE e.list_id = ? AND e.addition_key = ?`, 1, "add_key")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan strings.Builder
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan.WriteString(detail)
		plan.WriteByte('\n')
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(plan.String(), "list_entries_addition") {
		t.Fatalf("query plan did not use list_entries_addition:\n%s", plan.String())
	}
}
