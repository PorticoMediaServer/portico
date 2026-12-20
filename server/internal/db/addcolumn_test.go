package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// tableCopyColumns returns the quoted non-generated columns of table in declaration order
// so INSERT INTO dst (<cols>) SELECT <cols> FROM src works even when the table defines
// VIRTUAL or STORED generated columns.
func tableCopyColumns(ctx context.Context, conn *sql.DB, table string) (string, error) {
	rows, err := conn.QueryContext(ctx, `SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 0 ORDER BY cid`, table)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var cols []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return "", err
		}
		cols = append(cols, `"`+strings.ReplaceAll(name, `"`, `""`)+`"`)
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	if len(cols) == 0 {
		return "", fmt.Errorf("table %q has no writable columns", table)
	}
	return strings.Join(cols, ", "), nil
}

// copyItemsForAddColumnCost creates a fresh items table (plain or STRICT) from source's DDL
// and copies all non-generated columns from source.items, returning the copied row count.
func copyItemsForAddColumnCost(ctx context.Context, conn *sql.DB, source string, strict bool) (int, error) {
	exec := func(query string, args ...any) error {
		if _, err := conn.ExecContext(ctx, query, args...); err != nil {
			return fmt.Errorf("%s: %w", query, err)
		}
		return nil
	}
	// Only items is copied, so its references to other tables are not enforced here.
	if err := exec(`PRAGMA foreign_keys = OFF`); err != nil {
		return 0, err
	}
	if err := exec(`ATTACH ? AS source`, source); err != nil {
		return 0, err
	}
	var ddl string
	if err := conn.QueryRowContext(ctx, `SELECT sql FROM source.sqlite_master WHERE name = 'items'`).Scan(&ddl); err != nil {
		return 0, err
	}
	if strict {
		ddl += " STRICT"
	}
	if err := exec(ddl); err != nil {
		return 0, err
	}
	cols, err := tableCopyColumns(ctx, conn, "items")
	if err != nil {
		return 0, err
	}
	if err := exec(`INSERT INTO items (` + cols + `) SELECT ` + cols + ` FROM source.items`); err != nil {
		return 0, err
	}
	if err := exec(`DETACH source`); err != nil {
		return 0, err
	}
	var rows int
	if err := conn.QueryRowContext(ctx, `SELECT count(*) FROM items`).Scan(&rows); err != nil {
		return 0, err
	}
	return rows, nil
}

// TestCopyItemsWithGeneratedColumns ensures the items copy used by TestAddColumnCost
// handles VIRTUAL/STORED generated columns (such as home_added_at) in both plain and STRICT modes.
func TestCopyItemsWithGeneratedColumns(t *testing.T) {
	ctx := context.Background()
	srcPath := filepath.Join(t.TempDir(), "source.db")
	firstReleaseDatabase(t, srcPath, 3)

	for _, strict := range []bool{false, true} {
		conn, err := open(filepath.Join(t.TempDir(), "items.db"), "rwc", 1, writeCacheKiB)
		if err != nil {
			t.Fatal(err)
		}
		rows, err := copyItemsForAddColumnCost(ctx, conn, srcPath, strict)
		if err != nil {
			conn.Close()
			t.Fatalf("strict=%v: %v", strict, err)
		}
		if rows != 3 {
			conn.Close()
			t.Fatalf("strict=%v: copied %d rows, want 3", strict, rows)
		}
		if _, err := conn.ExecContext(ctx, `ALTER TABLE items ADD COLUMN trial_text TEXT`); err != nil {
			conn.Close()
			t.Fatalf("strict=%v: add nullable column: %v", strict, err)
		}
		if _, err := conn.ExecContext(ctx, `ALTER TABLE items ADD COLUMN trial_number INTEGER NOT NULL DEFAULT 0`); err != nil {
			conn.Close()
			t.Fatalf("strict=%v: add default column: %v", strict, err)
		}
		conn.Close()
	}
}

// TestAddColumnCost is a measurement, not a check: the load workflow runs it against a seeded
// database to learn what adding a column to items costs with the table as it is and with it
// declared STRICT. It answers whether the large tables can be STRICT. Without
// PORTICO_LOAD_DB it is skipped.
func TestAddColumnCost(t *testing.T) {
	source := os.Getenv("PORTICO_LOAD_DB")
	if source == "" {
		t.Skip("set PORTICO_LOAD_DB to a seeded database to measure")
	}
	ctx := context.Background()
	result := map[string]any{}
	for _, strict := range []bool{false, true} {
		conn, err := open(filepath.Join(t.TempDir(), "items.db"), "rwc", 1, writeCacheKiB)
		if err != nil {
			t.Fatal(err)
		}
		exec := func(query string, args ...any) time.Duration {
			start := time.Now()
			if _, err := conn.ExecContext(ctx, query, args...); err != nil {
				t.Fatalf("%s: %v", query, err)
			}
			return time.Since(start)
		}
		name := "plain"
		if strict {
			name = "strict"
		}
		rows, err := copyItemsForAddColumnCost(ctx, conn, source, strict)
		if err != nil {
			t.Fatal(err)
		}
		nullable := exec(`ALTER TABLE items ADD COLUMN trial_text TEXT`)
		withDefault := exec(`ALTER TABLE items ADD COLUMN trial_number INTEGER NOT NULL DEFAULT 0`)
		t.Logf("items %s, %d rows: ADD COLUMN nullable %s, NOT NULL DEFAULT %s", name, rows, nullable, withDefault)
		result[name] = map[string]any{"rows": rows, "addNullableColumnMs": float64(nullable.Microseconds()) / 1000,
			"addDefaultColumnMs": float64(withDefault.Microseconds()) / 1000}
		conn.Close()
	}
	if out := os.Getenv("PORTICO_LOAD_OUT"); out != "" {
		raw, _ := json.MarshalIndent(result, "", "  ")
		if err := os.WriteFile(out, raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
