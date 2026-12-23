// Package db owns Portico's main database: the schema, the one write connection and the
// read pool. Nothing outside this package runs SQL or holds a transaction.
package db

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"net/url"
	"os"
	"sync/atomic"
	"time"

	"modernc.org/sqlite"
)

//go:embed schema.sql
var schemaCoreSQL string

//go:embed schema_areas.sql
var schemaAreasSQL string

// schemaSQL is the whole schema: the core tables, then the tables of the areas built on them.
var schemaSQL = schemaCoreSQL + "\n" + schemaAreasSQL

// DB is the main database. All writes go through the single write connection, so SQLite
// never sees two writers. Reads use a small pool and never block on the writer in WAL mode.
type DB struct {
	writeConn *sql.DB
	read      *sql.DB
	queues    [2]chan writeRequest
	closed    chan struct{}
	// writerDone is closed when the writer has stopped. See Close.
	writerDone chan struct{}
	marks      tokenMarks
	undo       undoOffers
	// sessionWatch is told about ended and changed sign-ins. See WatchSessions.
	sessionWatch func(ended, changed []int64)
	// changed is signalled after every commit, to wake the search indexer. See search_index.go.
	changed chan struct{}
	// What a commit tells those waiting for it: see notices_commit.go. writeKind is what the
	// transaction on the write connection holds so far.
	committed, changeAdded, accountChanged signal
	writeKind                              *commitKind
	search                                 *searchIndex

	// See checkpoint.go.
	path       string
	helper     *sql.DB
	helperDone chan struct{}
	drainWake  chan struct{}
	// backingUp is set while an online backup runs. See checkpointHelper.
	backingUp atomic.Bool
	profile   memoryProfile

	// titleData is the title data file the reads use, or nil. See titledata.go.
	titleData  atomic.Pointer[titleData]
	moods      moodKeeper // each profile's chosen mood rows. See titledata_rows.go.
	nextInsist time.Time

	// upgradesDone closes when the upgrade's background work has stopped. See upgrade.go.
	upgradesDone chan struct{}
	// personWaited is when a person's write last waited behind background work. See writer.go.
	personWaited atomic.Int64
	draining     atomic.Bool // background work is held back while the WAL is emptied
	holdUntil    time.Time   // when the present hold ends whether or not the file emptied
	holdAgain    time.Time   // after a hold that ran out: when the next may begin
	// file is the database file, held only so the helper can sync it, and copied is how many
	// WAL pages its last copy had reached. The file is closed after SQLite's own connections:
	// closing it sooner would drop the locks SQLite holds on the same file.
	file   *os.File
	copied int

	// guide is guide.db, beside the main database. See guide.go.
	guide *guideDB
}

// Open opens the database at path, creating it with the current schema if it is new and
// upgrading it if an earlier version of Portico made it (see upgrade.go).
// WAL mode runs with synchronous=NORMAL (corruption-safe across crashes; checkpoints sync).
func Open(ctx context.Context, path string) (*DB, error) {
	if err := checkIsOurs(ctx, path); err != nil {
		return nil, err
	}
	profile := currentMemoryProfile()
	connector, err := sqlite.NewConnector(dataSource(path, "rwc", profile.writeCacheKiB))
	if err != nil {
		return nil, err
	}
	kind := new(commitKind)
	write := sql.OpenDB(noticing{Connector: connector, kind: kind})
	write.SetMaxOpenConns(1)
	if err != nil {
		return nil, err
	}
	d := &DB{
		writeConn: write, closed: make(chan struct{}), path: path,
		helperDone: make(chan struct{}), drainWake: make(chan struct{}, 1),
		changed: make(chan struct{}, 1), writeKind: kind, profile: profile,
	}
	d.upgradesDone = make(chan struct{})
	d.queues[User], d.queues[Background] = make(chan writeRequest), make(chan writeRequest)
	if err := d.ensureSchema(ctx); err != nil {
		write.Close()
		return nil, err
	}
	d.seedPlannerStats(ctx)
	if d.read, err = openWithLimit(path, "ro", profile.readConns, profile.readCacheKiB, profile.keptStatements); err != nil {
		write.Close()
		return nil, err
	}
	d.marks.boot = time.Now().UnixNano()
	if d.helper, err = openWithLimit(path, "rw", 1, 0, profile.keptStatements); err != nil {
		write.Close()
		d.read.Close()
		return nil, err
	}
	if d.file, err = os.OpenFile(path, os.O_RDWR, 0); err != nil {
		write.Close()
		d.read.Close()
		d.helper.Close()
		return nil, err
	}
	// The helper never waits long for anyone: what it cannot do now it does next time.
	d.helper.Exec(`PRAGMA busy_timeout = 50`)
	if d.guide, err = openGuideWithProfile(ctx, guidePath(path), profile); err != nil {
		write.Close()
		d.read.Close()
		d.helper.Close()
		d.file.Close()
		return nil, err
	}
	d.writerDone = make(chan struct{})
	go func() {
		defer close(d.writerDone)
		d.writer()
	}()
	go d.checkpointHelper()
	go d.finishUpgrades()
	return d, nil
}

// Page caches, per connection. The writer's is the one that matters to an import: every row
// touches several index pages, and a page it has to read back costs far more than one it holds.
// The eight read connections together hold up to 128 MiB.
const (
	writeCacheKiB = 64 << 10
	readCacheKiB  = 16 << 10
)

// busyTimeoutMs is how long any connection waits for a database another connection has
// locked before giving up. sqliteBusy is SQLite's code for giving up.
var busyTimeoutMs = 5000

const sqliteBusy = 5

// checkIsOurs refuses a file that is there and is not a Portico database, before anything
// is opened for writing: opening a database the way Portico does switches it to WAL mode,
// and a file from another program must be left exactly as it was.
func checkIsOurs(ctx context.Context, path string) error {
	if info, err := os.Stat(path); err != nil || info.Size() == 0 {
		return nil // not there yet, or empty: Open makes it
	}
	// The look waits as long as every other connection does for a database that is busy: a
	// server that has just been stopped can still be finishing its last writes.
	look, err := sql.Open("sqlite", "file:"+url.PathEscape(path)+"?mode=ro&_pragma="+url.QueryEscape(fmt.Sprintf("busy_timeout(%d)", busyTimeoutMs)))
	if err != nil {
		return err
	}
	defer look.Close()
	var ours bool
	if err := look.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations')`).Scan(&ours); err != nil {
		// Busy is not "unreadable": the file is a database, and something else is using it.
		var busy *sqlite.Error
		if errors.As(err, &busy) && busy.Code()&0xff == sqliteBusy {
			return fmt.Errorf("another Portico server or tool has the database at %s open and did not let go of it within %d seconds; "+
				"nothing in it has been changed. Stop the other one, or wait for it to finish, and start again", path, busyTimeoutMs/1000)
		}
		return fmt.Errorf("%s could not be read as a database, and nothing in it has been changed: %w", path, err)
	}
	if !ours {
		return fmt.Errorf("%s is a database Portico did not make; nothing in it has been changed. Choose another data folder, or move the file away", path)
	}
	return nil
}

func open(path, mode string, conns, cacheKiB int) (*sql.DB, error) {
	return openWithLimit(path, mode, conns, cacheKiB, keptStatements)
}

// dataSource names a database file to the driver, with the settings every connection has.
func dataSource(path, mode string, cacheKiB int) string {
	q := url.Values{}
	q.Set("mode", mode)
	q.Set("_txlock", "immediate")
	for _, pragma := range []string{fmt.Sprintf("busy_timeout(%d)", busyTimeoutMs), "journal_mode(WAL)", "synchronous(NORMAL)", "foreign_keys(1)",
		"wal_autocheckpoint(0)", fmt.Sprintf("journal_size_limit(%d)", walKeepBytes)} {
		q.Add("_pragma", pragma)
	}
	if cacheKiB > 0 {
		q.Add("_pragma", fmt.Sprintf("cache_size(-%d)", cacheKiB))
	}
	return "file:" + url.PathEscape(path) + "?" + q.Encode()
}

func openWithLimit(path, mode string, conns, cacheKiB, stmtLimit int) (*sql.DB, error) {
	dsn := dataSource(path, mode, cacheKiB)
	if mode == "ro" {
		// Read connections keep their statements prepared: see read_statements.go.
		connector, err := sqlite.NewConnector(dsn)
		if err != nil {
			return nil, err
		}
		conn := sql.OpenDB(keepStatements{Connector: connector, limit: stmtLimit})
		// All of them stay open between requests, and so keep their statements and their
		// page caches; database/sql would otherwise close all but two after a busy moment.
		conn.SetMaxOpenConns(conns)
		conn.SetMaxIdleConns(conns)
		return conn, nil
	}
	conn, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	conn.SetMaxOpenConns(conns)
	return conn, nil
}

func (d *DB) ensureSchema(ctx context.Context) error {
	var tables int
	if err := d.writeConn.QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type = 'table'`).Scan(&tables); err != nil {
		return err
	}
	if tables == 0 {
		tx, err := d.writeConn.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.ExecContext(ctx, schemaSQL); err != nil {
			return fmt.Errorf("create schema: %w", err)
		}
		now := time.Now().UnixMilli()
		if _, err := tx.ExecContext(ctx, `INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
			schemaVersion(), now); err != nil {
			return err
		}
		if err := putSetting(tx, dbEpochKey, newDBEpoch(), now); err != nil {
			return err
		}
		return tx.Commit()
	}
	return d.upgrade(ctx)
}

// Close stops the writer and the checkpoint helper and closes the connections. SQLite copies
// what is left in the WAL into the database as the last connection closes.
func (d *DB) Close() error {
	if d.search != nil {
		d.search.stop()
	}
	close(d.closed)
	// A write under way finishes before its connection closes: an open transaction left
	// behind would hold the database's lock, and the next open would find it busy.
	<-d.writerDone
	<-d.helperDone
	<-d.upgradesDone
	d.closePlannerStats()
	return errors.Join(d.UseTitleData(""), d.guide.close(), d.read.Close(), d.helper.Close(), d.writeConn.Close(), d.file.Close())
}

// SkipDiskSync makes commits return without waiting for the disk. It is for the load tool
// alone, to time everything a write waits for except the disk. A power cut then loses data.
func (d *DB) SkipDiskSync() {
	d.writeConn.Exec(`PRAGMA synchronous = OFF`)
	d.helper.Exec(`PRAGMA synchronous = OFF`)
}
