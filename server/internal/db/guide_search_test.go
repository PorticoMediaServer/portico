package db

import (
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// windowedNowNext is the plain definition of the now/next snapshot: number every channel's
// programmes that have not ended and keep the first two. It reads the whole guide, so it
// serves only as the reference the seeking queries are compared with.
const windowedNowNext = `SELECT source_id, guide_key, starts_at, ends_at, programme_key, ifnull(series_key, ''),
	title, ifnull(episode_title, ''), season_number, episode_number, ifnull(summary, ''), ifnull(rating, ''),
	rating_age, ifnull(flags, 0), ifnull(image_url, '')
	FROM (SELECT *, row_number() OVER (PARTITION BY source_id, guide_key ORDER BY starts_at) AS rn
		FROM programmes WHERE source_id <> ? AND starts_at > ? AND ends_at > ?)
	WHERE rn <= 2 ORDER BY source_id, guide_key, starts_at`

func referenceNowNext(t testing.TB, d *DB, now time.Time) []GuideProgramme {
	t.Helper()
	rows, err := d.guide.read.QueryContext(t.Context(), windowedNowNext, LibraryGuideSource, now.Add(-48*time.Hour).UnixMilli(), now.UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []GuideProgramme
	for rows.Next() {
		var p GuideProgramme
		var starts, ends int64
		if err := rows.Scan(&p.SourceID, &p.GuideKey, &starts, &ends, &p.ProgrammeKey, &p.SeriesKey, &p.Title, &p.EpisodeTitle,
			&p.Season, &p.Episode, &p.Summary, &p.Rating, &p.RatingAge, &p.Flags, &p.ImageURL); err != nil {
			t.Fatal(err)
		}
		p.StartsAt, p.EndsAt = time.UnixMilli(starts), time.UnixMilli(ends)
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func snapshotRows(t testing.TB, d *DB, now time.Time) []GuideProgramme {
	t.Helper()
	snap, err := d.guide.nowNextAt(t.Context(), now)
	if err != nil {
		t.Fatal(err)
	}
	var out []GuideProgramme
	seen := map[GuideKey]bool{}
	for _, entry := range snap.entries {
		if seen[entry.key] {
			t.Fatalf("%v is split across entries", entry.key)
		}
		seen[entry.key] = true
		for _, cp := range entry.programmes {
			out = append(out, cp.prog)
		}
	}
	return out
}

func openGuideTest(t testing.TB) *DB {
	t.Helper()
	d, err := Open(t.Context(), filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	return d
}

func replaceGuide(t testing.TB, d *DB, source int64, rows []GuideProgramme) {
	t.Helper()
	if err := d.ReplaceSourceGuide(t.Context(), source, func(add func(GuideProgramme) error) error {
		for _, p := range rows {
			if err := add(p); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

// The snapshot must hold exactly the rows, order and grouping of the plain definition for
// every shape of channel, at each instant, on a fresh read and on a refresh at a boundary.
func TestNowNextMatchesTheWindowedDefinition(t *testing.T) {
	t.Parallel()
	d := openGuideTest(t)
	base := time.Date(2026, 11, 10, 12, 0, 0, 0, time.UTC)
	season, episode, age := 2, 7, 12
	prog := func(key string, from, to time.Duration) GuideProgramme {
		return GuideProgramme{GuideKey: key, StartsAt: base.Add(from), EndsAt: base.Add(to),
			ProgrammeKey: fmt.Sprint(key, from), Title: fmt.Sprint("Show ", key, " ", from)}
	}
	var one, two []GuideProgramme
	// Two days of half-hour programmes behind the present, and more ahead of it.
	for slot := -96; slot < 48; slot++ {
		from := time.Duration(slot) * 30 * time.Minute
		p := prog("dense", from, from+30*time.Minute)
		p.SeriesKey, p.EpisodeTitle, p.Season, p.Episode = "series", fmt.Sprint("Part ", slot), &season, &episode
		p.Summary, p.Rating, p.RatingAge, p.Flags, p.ImageURL = "Summary", "PG", &age, 3, "https://example.com/a.jpg"
		one = append(one, p)
		if slot < 0 {
			one = append(one, prog("ended", from, from+30*time.Minute))
		}
	}
	one = append(one,
		prog("off-air one future", -3*time.Hour, -2*time.Hour), prog("off-air one future", 5*time.Hour, 6*time.Hour),
		prog("off-air two future", 2*time.Hour, 3*time.Hour), prog("off-air two future", 3*time.Hour, 4*time.Hour),
		prog("on air, nothing next", -time.Hour, time.Hour),
		prog("overlapping", -2*time.Hour, 3*time.Hour), prog("overlapping", -time.Hour, 2*time.Hour), prog("overlapping", 0, time.Hour),
		prog("window edge", -48*time.Hour, time.Hour), prog("window edge", 4*time.Hour, 5*time.Hour),
		prog("inside window", -48*time.Hour+time.Millisecond, time.Hour),
		prog("ends now", -time.Hour, 0),
		prog(`"quoted" <&> \ key`, -time.Hour, time.Hour), prog("été 日本 📺", -time.Hour, time.Hour), prog("", -time.Hour, time.Hour))
	for _, key := range []string{"dense", "Dense", "only in two"} {
		two = append(two, prog(key, -time.Hour, time.Hour), prog(key, time.Hour, 2*time.Hour), prog(key, 2*time.Hour, 3*time.Hour))
	}
	compare := func(when string, now time.Time) {
		t.Helper()
		if got, want := snapshotRows(t, d, now), referenceNowNext(t, d, now); !reflect.DeepEqual(got, want) {
			t.Fatalf("%s at %v:\n got %+v\nwant %+v", when, now, got, want)
		}
	}
	compare("empty guide", base)
	replaceGuide(t, d, 1, one)
	replaceGuide(t, d, 9, two)
	if err := d.CopyChannelGuide(t.Context(), "library", base, base, []GuideProgramme{prog("library", 0, time.Hour)}); err != nil {
		t.Fatal(err)
	}
	if got := len(snapshotRows(t, d, base)); got < 19 {
		t.Fatalf("only %d programmes compared", got)
	}
	for step := -4; step < 100; step++ {
		compare("clock", base.Add(time.Duration(step)*17*time.Minute))
	}
	compare("clock moved back", base)
	replaceGuide(t, d, 1, one[:40])
	compare("replaced", base)
	replaceGuide(t, d, 3, one)
	compare("source added", base)
	if err := d.DropChannelGuide(t.Context(), 9, "Dense"); err != nil {
		t.Fatal(err)
	}
	compare("channel dropped", base)

	// Off air, only the first of two programmes still to come can be found.
	for text, want := range map[string]int{"two future 2h0m0s": 1, "two future 3h0m0s": 0} {
		if hits, err := d.MatchSourceProgrammes(t.Context(), base, text, nil); err != nil || len(hits) != want {
			t.Fatalf("%q found %d, want %d: %v", text, len(hits), want, err)
		}
	}
}

// A replacement that fails part way has already committed some channels, so whatever a
// search read while it ran must be read again.
func TestFailedGuideReplacementEndsWhatWasReadDuringIt(t *testing.T) {
	t.Parallel()
	d := openGuideTest(t)
	if _, err := d.guide.write.ExecContext(t.Context(), `ALTER TABLE programmes ADD COLUMN probe INTEGER CHECK (title <> 'Broken')`); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 10, 12, 0, 0, 0, time.UTC)
	before := d.guide.gen.Load()
	err := d.ReplaceSourceGuide(t.Context(), 1, func(add func(GuideProgramme) error) error {
		for n := range guideChunkSize + 1 {
			p := GuideProgramme{GuideKey: fmt.Sprintf("%05d", n), StartsAt: now, EndsAt: now.Add(time.Hour), ProgrammeKey: "p", Title: "Whole"}
			if n == guideChunkSize {
				p.Title = "Broken"
			}
			if err := add(p); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil {
		t.Fatal("the replacement did not fail")
	}
	// One step when the replacement starts to show, one when it is over.
	if moved := d.guide.gen.Load() - before; moved != 2 {
		t.Fatalf("the guide moved on %d times, want 2", moved)
	}
	if got := len(snapshotRows(t, d, now)); got != guideChunkSize {
		t.Fatalf("%d channels found, want the %d committed", got, guideChunkSize)
	}
}

// Live TV guide search on a large guide, for a look at its cost with
//
//	go test ./internal/db -run '^$' -bench GuideSearch -benchtime 20x
func BenchmarkGuideSearch(b *testing.B) {
	now := time.Date(2026, 11, 10, 12, 10, 0, 0, time.UTC)
	for _, guide := range []struct {
		name         string
		minutes      int
		past, future time.Duration
	}{
		{"week ahead", 60, 6 * time.Hour, 7 * 24 * time.Hour},
		{"dense past", 30, 48 * time.Hour, 72 * time.Hour},
	} {
		d := openGuideTest(b)
		length := time.Duration(guide.minutes) * time.Minute
		first := now.Truncate(length).Add(-guide.past)
		if _, err := d.guide.write.ExecContext(b.Context(), `WITH RECURSIVE channel(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM channel WHERE n < 2999),
			slot(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM slot WHERE n < ?1 - 1)
			INSERT INTO programmes (source_id, guide_key, starts_at, ends_at, programme_key, title, episode_title, summary)
			SELECT 1 + c.n / 1000, printf('channel.%05d.example', c.n), ?2 + s.n * ?3, ?2 + (s.n + 1) * ?3, printf('%d-%d', c.n, s.n),
				printf('Programme %d', (c.n * 31 + s.n) % 5000), printf('Part %d', s.n), printf('%0160d', s.n) FROM channel c CROSS JOIN slot s`,
			int64((guide.past+guide.future)/length), first.UnixMilli(), length.Milliseconds()); err != nil {
			b.Fatal(err)
		}
		if got, want := snapshotRows(b, d, now), referenceNowNext(b, d, now); len(got) != 6000 || !reflect.DeepEqual(got, want) {
			b.Fatalf("%s: %d rows differ from the reference's %d", guide.name, len(got), len(want))
		}
		search := func() error {
			hits, err := d.MatchSourceProgrammes(b.Context(), now, "programme 12", nil)
			if err == nil && len(hits) == 0 {
				err = fmt.Errorf("nothing found")
			}
			return err
		}
		for _, c := range []struct {
			name   string
			before func()
		}{
			{"first after a guide write", func() { d.guide.gen.Add(1) }},
			{"at a programme boundary", func() { d.guide.nowNext.snap.Store(nil) }},
			{"cached", func() {}},
		} {
			b.Run(guide.name+"/"+c.name, func(b *testing.B) {
				for b.Loop() {
					c.before()
					if err := search(); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}
