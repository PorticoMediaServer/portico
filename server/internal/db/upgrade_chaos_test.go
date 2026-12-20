package db

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func checkQuickAndFK(t *testing.T, path string) {
	t.Helper()
	conn, err := sql.Open("sqlite", "file:"+url.PathEscape(path)+"?mode=ro")
	if err != nil {
		t.Fatalf("open ro %s: %v", path, err)
	}
	defer conn.Close()
	var quick string
	if err := conn.QueryRow(`PRAGMA quick_check`).Scan(&quick); err != nil || quick != "ok" {
		t.Fatalf("PRAGMA quick_check(%s) = %q, err=%v", path, quick, err)
	}
	var fkBroken int
	if err := conn.QueryRow(`SELECT count(*) FROM pragma_foreign_key_check`).Scan(&fkBroken); err != nil || fkBroken != 0 {
		t.Fatalf("foreign_key_check(%s) = %d, err=%v", path, fkBroken, err)
	}
}

func assertNoBookTextDB(t *testing.T, dir string) {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(dir, "booktext.db*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 0 {
		t.Fatalf("unexpected booktext.db files in %s: %v", dir, matches)
	}
}

// Fresh startup creates a valid v1 schema passing quick_check, integrity_check,
// foreign_key_check, CheckSchema, and CheckCopy, without creating any booktext.db.
func TestFreshStartupCleanAndNoBookTextDB(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path := filepath.Join(dir, "main.db")

	d, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("Open fresh: %v", err)
	}
	if err := d.Check(ctx); err != nil {
		t.Fatalf("d.Check: %v", err)
	}
	if err := CheckSchema(ctx, d.writeConn); err != nil {
		t.Fatalf("CheckSchema: %v", err)
	}
	var version int
	if err := d.read.QueryRowContext(ctx, `SELECT max(version) FROM schema_migrations`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if version != firstVersion {
		t.Fatalf("fresh schema version = %d, want %d", version, firstVersion)
	}
	if err := d.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	checkQuickAndFK(t, path)
	if err := CheckCopy(ctx, path); err != nil {
		t.Fatalf("CheckCopy: %v", err)
	}
	assertNoBookTextDB(t, dir)

	// Reopening an already-initialized database stays healthy and idempotent.
	d2, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer d2.Close()
	if err := d2.Check(ctx); err != nil {
		t.Fatalf("reopened d.Check: %v", err)
	}
	assertNoBookTextDB(t, dir)
}

// Multi-step upgrade v1 -> v2 -> v3 -> v4 mixing quick DDL, background batch backfill,
// a beforeServing backfill, and a dependent step: final schema matches fresh schema shape,
// integrity/FK checks pass, and RemoveUpgradeCopy is idempotent.
func TestMultiStepMigrationMatchesFreshSchemaAndCleanup(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path := filepath.Join(dir, "main.db")
	firstReleaseDatabase(t, path, 25)

	steps := append(trialUpgrades(7), upgrade{
		what: "before-serving audit score on items",
		sql:  `ALTER TABLE items ADD COLUMN audit_score INTEGER`,
		background: func(tx *sql.Tx, after int64) (int64, bool, error) {
			var upTo sql.NullInt64
			if err := tx.QueryRow(`SELECT max(id) FROM (SELECT id FROM items WHERE id > ? ORDER BY id LIMIT 10)`, after).Scan(&upTo); err != nil {
				return 0, false, err
			}
			if !upTo.Valid {
				_, err := tx.Exec(`CREATE INDEX items_by_audit_score ON items (audit_score)`)
				return after, true, err
			}
			_, err := tx.Exec(`UPDATE items SET audit_score = title_length * 2 WHERE id > ? AND id <= ?`, after, upTo.Int64)
			return upTo.Int64, false, err
		},
		beforeServing: true,
	})
	useUpgrades(t, steps)

	origSchema := schemaSQL
	schemaSQL = origSchema + ";\n" +
		steps[0].sql + ";\n" +
		steps[1].sql + ";\nCREATE INDEX items_by_title_length ON items (title_length);\n" +
		steps[2].sql + ";\nCREATE INDEX items_by_audit_score ON items (audit_score)"
	t.Cleanup(func() { schemaSQL = origSchema })

	d, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("Open v1 -> v4: %v", err)
	}
	// Because step 4 has beforeServing=true, both step 3 and step 4 backfills must already be
	// complete before Open returns.
	var badRows int
	if err := d.read.QueryRowContext(ctx, `SELECT count(*) FROM items WHERE title_length IS NOT length(title) OR audit_score IS NOT length(title) * 2`).Scan(&badRows); err != nil || badRows != 0 {
		t.Fatalf("backfill incomplete on serve: badRows=%d err=%v", badRows, err)
	}
	if err := CheckSchema(ctx, d.writeConn); err != nil {
		t.Fatalf("migrated v4 schema does not match fresh v4 schema: %v", err)
	}
	if err := d.Check(ctx); err != nil {
		t.Fatalf("d.Check after v4 migration: %v", err)
	}

	// Pre-upgrade copy exists, is valid v1, and RemoveUpgradeCopy cleans it idempotently.
	copied := copyPath(path, firstVersion, 4)
	if _, err := os.Stat(copied); err != nil {
		t.Fatalf("missing pre-upgrade copy %s: %v", copied, err)
	}
	checkQuickAndFK(t, copied)
	removed, err := d.RemoveUpgradeCopy()
	if err != nil || !removed {
		t.Fatalf("first RemoveUpgradeCopy = (%v, %v), want (true, nil)", removed, err)
	}
	removedAgain, err := d.RemoveUpgradeCopy()
	if err != nil || removedAgain {
		t.Fatalf("second RemoveUpgradeCopy = (%v, %v), want (false, nil)", removedAgain, err)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}

	checkQuickAndFK(t, path)
	assertNoBookTextDB(t, dir)

	// Reopening at v4 works cleanly with zero pending background work.
	d2, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("reopen v4: %v", err)
	}
	defer d2.Close()
	if err := d2.Check(ctx); err != nil {
		t.Fatalf("reopen v4 check: %v", err)
	}
}

// Startup must refuse invalid versions (0, future), schema drift at current version
// (ErrOldTestFolder), sneaky triggers on older versions, and foreign SQLite files
// without mutating the database on disk.
func TestUpgradeRefusesInvalidAndCorruptSchemasWithoutMutation(t *testing.T) {
	ctx := context.Background()

	t.Run("pre_v1_version_zero", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "main.db")
		firstReleaseDatabase(t, path, 2)
		conn, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Exec(`UPDATE schema_migrations SET version = 0`); err != nil {
			t.Fatal(err)
		}
		conn.Close()

		if _, err := Open(ctx, path); err == nil || !strings.Contains(err.Error(), "different build") {
			t.Fatalf("Open version 0 = %v, want pre-release refusal", err)
		}
	})

	t.Run("future_version_99", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "main.db")
		firstReleaseDatabase(t, path, 2)
		conn, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Exec(`INSERT INTO schema_migrations (version, applied_at) VALUES (99, 0)`); err != nil {
			t.Fatal(err)
		}
		conn.Close()

		if _, err := Open(ctx, path); err == nil || !strings.Contains(err.Error(), "newer version of Portico") {
			t.Fatalf("Open version 99 = %v, want newer-version refusal", err)
		}
		// Verify version was not modified.
		conn, _ = sql.Open("sqlite", "file:"+url.PathEscape(path)+"?mode=ro")
		defer conn.Close()
		var v int
		if err := conn.QueryRow(`SELECT max(version) FROM schema_migrations`).Scan(&v); err != nil || v != 99 {
			t.Fatalf("refused future DB mutated: version=%d err=%v", v, err)
		}
	})

	t.Run("old_test_folder_schema_drift", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "main.db")
		firstReleaseDatabase(t, path, 2)
		conn, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Exec(`DROP TABLE webhooks`); err != nil {
			t.Fatal(err)
		}
		conn.Close()

		if _, err := Open(ctx, path); !errors.Is(err, ErrOldTestFolder) {
			t.Fatalf("Open drifted schema = %v, want ErrOldTestFolder", err)
		}
	})

	t.Run("older_version_with_sneaky_trigger_refused_before_upgrade", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "main.db")
		firstReleaseDatabase(t, path, 2)
		conn, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Exec(`CREATE TRIGGER evil AFTER INSERT ON items BEGIN DELETE FROM sessions; END`); err != nil {
			t.Fatal(err)
		}
		conn.Close()

		useUpgrades(t, trialUpgrades(5))
		if _, err := Open(ctx, path); err == nil || !strings.Contains(err.Error(), "trigger evil") {
			t.Fatalf("Open older DB with trigger = %v, want trigger refusal", err)
		}
		// Upgrade must not have run.
		conn, _ = sql.Open("sqlite", "file:"+url.PathEscape(path)+"?mode=ro")
		defer conn.Close()
		var v int
		if err := conn.QueryRow(`SELECT max(version) FROM schema_migrations`).Scan(&v); err != nil || v != firstVersion {
			t.Fatalf("trigger DB should remain at v%d, got v%d (err=%v)", firstVersion, v, err)
		}
	})

	t.Run("foreign_sqlite_database_left_untouched", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "other.db")
		conn, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := conn.Exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)`); err != nil {
			t.Fatal(err)
		}
		conn.Close()

		if _, err := Open(ctx, path); err == nil || !strings.Contains(err.Error(), "Portico did not make") {
			t.Fatalf("Open foreign DB = %v, want refusal", err)
		}
		// Must not have switched journal_mode to WAL.
		conn, err = sql.Open("sqlite", "file:"+url.PathEscape(path)+"?mode=ro")
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		var jm string
		if err := conn.QueryRow(`PRAGMA journal_mode`).Scan(&jm); err != nil || strings.EqualFold(jm, "wal") {
			t.Fatalf("foreign DB journal_mode = %q (err=%v), must not have been switched to WAL", jm, err)
		}
	})
}
