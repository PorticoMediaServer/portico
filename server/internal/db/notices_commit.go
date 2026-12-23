package db

import (
	"context"
	"database/sql/driver"
	"errors"
	"regexp"
	"strings"
	"sync"

	"modernc.org/sqlite"
)

// Every app holds an event stream open, and each one that wakes reads the account it belongs
// to and the changes since its last look. Most commits have nothing for any of them: a step of
// a backup, a job's progress, a page of matches. So a stream is woken by two kinds of commit
// only: one that added a row to the change list, and one that may have taken somebody's
// access away. The write connection knows both from the statements it is given, so a new
// function that writes either cannot forget to say so.

// commitKind is what a commit holds that somebody is waiting for.
type commitKind uint8

const (
	commitChange  commitKind = 1 << iota // a row in the change list
	commitAccount                        // an account, profile, sign-in or key was changed or ended
)

// accountWrite is a statement that can take access away. A new account, profile or key takes
// none, and when a key was last used is not access.
var accountWrite = regexp.MustCompile(`^\s*(UPDATE (OR \w+ )?users|DELETE FROM (users|profiles|api_keys)|UPDATE api_keys SET revoked_at)\b`)

func commitKindOf(statement string) commitKind {
	var kind commitKind
	if strings.Contains(statement, "INSERT INTO changes ") {
		kind |= commitChange
	}
	if accountWrite.MatchString(statement) {
		kind |= commitAccount
	}
	return kind
}

// noticing opens the write connection, and keeps what the transaction in hand holds.
type noticing struct {
	driver.Connector
	kind *commitKind // only the writer runs statements, one transaction at a time
}

func (n noticing) Connect(ctx context.Context) (driver.Conn, error) {
	c, err := n.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &noticingConn{readConn: c.(readConn), kind: n.kind}, nil
}

type noticingConn struct {
	readConn
	kind *commitKind
}

func (c *noticingConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	*c.kind = 0
	return c.readConn.BeginTx(ctx, opts)
}

func (c *noticingConn) PrepareContext(ctx context.Context, text string) (driver.Stmt, error) {
	*c.kind |= commitKindOf(text)
	return c.readConn.PrepareContext(ctx, text)
}

func (c *noticingConn) ExecContext(ctx context.Context, text string, args []driver.NamedValue) (driver.Result, error) {
	*c.kind |= commitKindOf(text)
	return c.readConn.ExecContext(ctx, text, args)
}

func (c *noticingConn) QueryContext(ctx context.Context, text string, args []driver.NamedValue) (driver.Rows, error) {
	*c.kind |= commitKindOf(text)
	return c.readConn.QueryContext(ctx, text, args)
}

// NewBackup starts an online backup on this connection.
func (c *noticingConn) NewBackup(to string) (*sqlite.Backup, error) {
	conn, ok := c.readConn.(backuper)
	if !ok {
		return nil, errors.New("this SQLite driver cannot make an online backup")
	}
	return conn.NewBackup(to)
}

// signal is a channel closed, and replaced, each time something happens.
type signal struct {
	mu sync.Mutex
	ch chan struct{}
}

func (s *signal) next() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ch == nil {
		s.ch = make(chan struct{})
	}
	return s.ch
}

func (s *signal) fire() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ch != nil {
		close(s.ch)
		s.ch = nil
	}
}

// NextCommit returns a channel that closes when the next write of any kind commits. Like the
// two below it is asked for before reading, so that no commit between the read and the wait
// is missed.
func (d *DB) NextCommit() <-chan struct{} { return d.committed.next() }

// NextChange returns a channel that closes when the next row joins the change list.
func (d *DB) NextChange() <-chan struct{} { return d.changeAdded.next() }

// NextAccountChange returns a channel that closes when an account, profile, sign-in or key is
// next changed in a way that may end what it is allowed.
func (d *DB) NextAccountChange() <-chan struct{} { return d.accountChanged.next() }

// notifyCommit runs on the writer, straight after a commit.
func (d *DB) notifyCommit(kind commitKind) {
	d.committed.fire()
	if kind&commitChange != 0 {
		d.changeAdded.fire()
	}
	if kind&commitAccount != 0 {
		d.accountChanged.fire()
	}
}
