package db

import (
	"database/sql"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// CopiesNotKept counts, by name, the stored copies that no longer say what they are copies
// of, and the rows that hold a copy at all.
func CopiesNotKept(d *DB) (wrong, set map[string]int, err error) {
	wrong, set = map[string]int{}, map[string]int{}
	for name, query := range map[string]string{
		"items.file_size": `SELECT count(*) FILTER (WHERE file_size IS NOT ` + versionSizes + `), count(file_size) FROM items`,
		"items.resolutions": `SELECT count(*) FILTER (WHERE resolutions <> ` + versionClasses + `),
			count(*) FILTER (WHERE resolutions <> 0) FROM items`,
		"credits.library_id": `SELECT count(*) FILTER (WHERE c.library_id <> i.library_id), count(*)
			FROM credits c JOIN items i ON i.id = c.item_id`,
		"credits.rating_age": `SELECT count(*) FILTER (WHERE c.rating_age IS NOT i.rating_age), count(c.rating_age)
			FROM credits c JOIN items i ON i.id = c.item_id`,
		"user_item_state.item_kind": `SELECT count(*) FILTER (WHERE s.item_kind <> i.kind), count(*)
			FROM user_item_state s JOIN items i ON i.id = s.item_id`,
	} {
		var bad, has int
		if err := d.read.QueryRow(query).Scan(&bad, &has); err != nil {
			return nil, nil, err
		}
		wrong[name], set[name] = bad, has
	}
	return wrong, set, nil
}

// OneReader makes every read use one connection, so the statements the reads kept are all
// in one place for KeptPlan.
func OneReader(d *DB) { d.read.SetMaxOpenConns(1) }

var planNames = regexp.MustCompile(`@(\w+)`)
var planNumbers = regexp.MustCompile(`\?(\d+)`)

// planArgs are arguments enough to explain a statement: a value for every name or number or
// question mark in it. A plan does not depend on what they are.
func planArgs(text string) []any {
	var args []any
	seen := map[string]bool{}
	for _, m := range planNames.FindAllStringSubmatch(text, -1) {
		if !seen[m[1]] {
			seen[m[1]] = true
			args = append(args, sql.Named(m[1], 1))
		}
	}
	if len(args) > 0 {
		return args
	}
	most := 0
	for _, m := range planNumbers.FindAllStringSubmatch(text, -1) {
		n, _ := strconv.Atoi(m[1])
		most = max(most, n)
	}
	if most == 0 {
		most = strings.Count(text, "?")
	}
	for range most {
		args = append(args, 1)
	}
	return args
}

// WriteSteps are the statements the background writes that step through a large library
// run, by name, as the server runs them: the writer keeps no statements to look them up by.
var WriteSteps = map[string]string{
	"trash to empty":   trashToEmpty,
	"forget probes":    forgetProbesStep + forgetProbesEnd,
	"folder gone step": folderGoneStep,
}

// WritePlan is the query plan of one of WriteSteps, on the writer's connection.
func WritePlan(t *testing.T, d *DB, name string) string {
	t.Helper()
	conn, err := d.writeConn.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	text := WriteSteps[name]
	return hotPathExplainPlan(t, conn, text, planArgs(text)...)
}

// KeptPlan is the query plan of the statement the reads ran whose text has every one of the
// markers: the plan of the SQL the server really runs, not of a copy of it kept in a test.
func KeptPlan(t *testing.T, d *DB, markers ...string) string {
	t.Helper()
	conn, err := d.read.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
next:
	for _, text := range keptStatementsList(t, conn) {
		if strings.HasPrefix(text, "EXPLAIN") {
			continue
		}
		for _, marker := range markers {
			if !strings.Contains(text, marker) {
				continue next
			}
		}
		return hotPathExplainPlan(t, conn, text, planArgs(text)...)
	}
	t.Fatalf("no statement was run with %q in it", markers)
	return ""
}

// RowsChanged is how many rows the writer's connection has inserted, updated or deleted
// since it opened.
func RowsChanged(t *testing.T, d *DB) int64 {
	t.Helper()
	var n int64
	if err := d.writeConn.QueryRow(`SELECT total_changes()`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Count answers a count read straight from the database, for a test to check a write by.
func Count(t testing.TB, d *DB, query string, args ...any) int {
	t.Helper()
	var n int
	if err := d.read.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Exec runs a statement on the writer's connection, for a test to arrange what no call does.
func Exec(t testing.TB, d *DB, query string, args ...any) {
	t.Helper()
	if _, err := d.writeConn.Exec(query, args...); err != nil {
		t.Fatal(err)
	}
}

// NewReader makes the reads go on with one new connection, which plans by the statistics as
// they now stand: a connection reads those once, when it is first used.
func NewReader(d *DB) {
	d.read.SetMaxIdleConns(0)
	d.read.SetMaxOpenConns(1)
	d.read.SetMaxIdleConns(1)
}

// PublicID is the public id of the one item with a title.
func PublicID(t testing.TB, d *DB, title string) string {
	t.Helper()
	var id string
	if err := d.read.QueryRow(`SELECT public_id FROM items WHERE title = ?`, title).Scan(&id); err != nil {
		t.Fatal(title, err)
	}
	return id
}
