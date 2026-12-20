package db

import (
	"context"
	"database/sql"
)

// SQLite picks between indexes by guessing how many rows each one would read. With nothing
// in sqlite_stat1 it guesses from the shape of the index alone, which on a large library
// sends a few lists down the wrong index. PRAGMA optimize keeps the statistics up to date
// and decides for itself which tables have changed enough to be worth another look.

// optimizeEvery looks at every table rather than only the ones this connection has read,
// which matters because the writer's connection runs none of the lists. It samples a
// bounded number of rows from each index, so the time it takes does not grow with the
// library.
const optimizeEvery = `PRAGMA optimize = 0x10012`

// plannerStatsWanted reports whether there is a library to measure and nothing has measured
// it yet. A database without titles has nothing worth measuring, so a new server and the
// tests open without the extra write.
func plannerStatsWanted(ctx context.Context, conn *sql.DB) bool {
	var titles, table, measured bool
	if conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM items)`).Scan(&titles) != nil || !titles {
		return false
	}
	if conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1')`).Scan(&table) != nil {
		return false
	}
	if !table {
		return true
	}
	return conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM sqlite_stat1)`).Scan(&measured) == nil && !measured
}

// seedPlannerStats measures a database that has titles and no statistics, as the server
// opens it and before anything else writes. A failure leaves the planner where it was.
func (d *DB) seedPlannerStats(ctx context.Context) {
	if plannerStatsWanted(ctx, d.writeConn) {
		d.writeConn.ExecContext(ctx, optimizeEvery)
	}
}

// RefreshPlannerStats measures the tables that have grown or shrunk a great deal since they
// were last measured. It is housekeeping: it takes its turn behind people's writes, and with
// nothing changed it reads a row count per table and writes nothing. A server that started
// empty gets its first statistics here, once a scan has brought titles in.
func (d *DB) RefreshPlannerStats(ctx context.Context) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		var titles bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM items)`).Scan(&titles); err != nil || !titles {
			return err
		}
		_, err := tx.ExecContext(ctx, optimizeEvery)
		return err
	})
}

// closePlannerStats lets SQLite act on what the writer's connection learned while it ran.
// The writer has stopped by now, so nothing waits behind it.
func (d *DB) closePlannerStats() {
	d.writeConn.Exec(`PRAGMA optimize`)
}
