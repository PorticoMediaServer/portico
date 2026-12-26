package db

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

// The query serving each guide row must seek within its channel and time range,
// rather than scanning all channels or sorting the guide before taking a page.
func TestGuidePageSeeksItsChannelAndTimeRange(t *testing.T) {
	t.Parallel()
	g, err := openGuide(t.Context(), filepath.Join(t.TempDir(), "guide.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer g.write.Close()
	defer g.read.Close()
	rows, err := g.read.QueryContext(t.Context(), "EXPLAIN QUERY PLAN "+guideProgrammesQuery, 0, "channel", 0, 100, 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	got := strings.Join(plan, "; ")
	if !strings.Contains(got, "SEARCH programmes USING PRIMARY KEY (source_id=? AND guide_key=? AND starts_at>?") || strings.Contains(got, "SCAN programmes") || strings.Contains(got, "TEMP B-TREE") {
		t.Fatalf("the guide page did not seek its channel/time index: %s", got)
	}
}

// A guide search lists the channels and reads each one's current and next programme by
// seeking in the primary key. Neither step may walk the guide, with or without planner
// statistics.
func TestGuideSearchSeeksEachChannel(t *testing.T) {
	t.Parallel()
	g, err := openGuide(t.Context(), filepath.Join(t.TempDir(), "guide.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer g.write.Close()
	defer g.read.Close()
	if _, err := g.write.ExecContext(t.Context(), `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1999)
		INSERT INTO programmes (source_id, guide_key, starts_at, ends_at, programme_key, title)
		SELECT 1, 'channel' || (i / 100), i, i + 1, i, 'Title' FROM n`); err != nil {
		t.Fatal(err)
	}
	for _, statistics := range []bool{false, true} {
		if statistics {
			if _, err := g.write.ExecContext(t.Context(), `ANALYZE`); err != nil {
				t.Fatal(err)
			}
		}
		conn, err := g.write.Conn(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		keys := hotPathExplainPlan(t, conn, guideKeysQuery, LibraryGuideSource)
		programmes := hotPathExplainPlan(t, conn, nowNextQuery, sql.Named("wanted", `[[1,"channel1"]]`), sql.Named("earliest", 0), sql.Named("now", 0))
		conn.Close()
		t.Logf("statistics %v\nkeys: %s\nprogrammes: %s", statistics, keys, programmes)
		// Stepping by the pair, (source_id,guide_key)>(?,?), would read past every programme of
		// the channel it leaves; guide_key alone is a seek beyond them.
		if !strings.Contains(keys, "SEARCH programmes USING PRIMARY KEY (source_id=? AND guide_key>?)") || strings.Contains(keys, "SCAN programmes") {
			t.Errorf("listing the channels does not step through the primary key: %s", keys)
		}
		if !strings.Contains(programmes, "SEARCH p USING PRIMARY KEY (source_id=? AND guide_key=? AND starts_at=?)") ||
			!strings.Contains(programmes, "SEARCH pick USING PRIMARY KEY (source_id=? AND guide_key=? AND starts_at>?)") ||
			strings.Contains(programmes, "SCAN p") {
			t.Errorf("now and next do not seek their channel: %s", programmes)
		}
	}
}
