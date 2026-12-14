package db_test

import (
	"fmt"
	"path/filepath"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/seed"
)

// A database with titles and no planner statistics is measured as it opens, so a large
// library's first lists already pick their indexes from what is really there. An empty one
// is not: there is nothing to measure. Later measuring is housekeeping that can run any time.
func TestPlannerStatisticsAreTakenOnceThereAreTitles(t *testing.T) {
	path := filepath.Join(t.TempDir(), "main.db")
	d, err := db.Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	measured := func(d *db.DB) int {
		if db.Count(t, d, `SELECT count(*) FROM sqlite_master WHERE name = 'sqlite_stat1'`) == 0 {
			return 0
		}
		return db.Count(t, d, `SELECT count(*) FROM sqlite_stat1`)
	}
	if n := measured(d); n != 0 {
		t.Fatalf("an empty database was measured: %d rows", n)
	}
	newScanLibrary(t, "Films", d, map[string]int{"a": 40})
	d.Close()
	if d, err = db.Open(ctx, path); err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	if n := measured(d); n == 0 {
		t.Fatal("a database with titles opened without planner statistics")
	}
	if err := d.RefreshPlannerStats(ctx); err != nil {
		t.Fatal(err)
	}
}

// The paths A8 made index-driven, on a synthetic library of 20,000 films in ten folders, for
// a quick look at their cost with
//
//	go test ./internal/db -run '^$' -bench Scaling -benchtime 20x
func BenchmarkScaling(b *testing.B) {
	d := openScaling(b)
	folders := map[string]int{}
	for n := range 10 {
		folders[fmt.Sprintf("Films %d", n)] = 2000
	}
	l := newScanLibrary(b, "Films", d, folders)
	viewers, err := seed.Profiles(ctx, d, 1)
	if err != nil {
		b.Fatal(err)
	}
	db.Exec(b, d, `UPDATE users SET role = 'owner'`)
	db.Exec(b, d, `UPDATE files SET probed_at = 5`)
	if err := d.RefreshPlannerStats(ctx); err != nil {
		b.Fatal(err)
	}
	v := viewers[0]
	films := db.ItemQuery{Library: l.lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 40}
	stamps := make([]db.FileStamp, 500)
	for n := range stamps {
		stamps[n] = db.FileStamp{Size: int64(1000 + n), ModifiedNS: int64(n + 1)}
	}
	for _, c := range []struct {
		name string
		run  func(b *testing.B) error
	}{
		{"empty trash list", func(*testing.B) error { _, _, err := d.MissingItems(ctx, l.lib.ID, 20); return err }},
		{"page by file size", func(*testing.B) error {
			q := films
			q.Sort, q.Desc = db.SortFileSize, true
			_, err := d.Items(ctx, v, q)
			return err
		}},
		{"page by critic rating", func(*testing.B) error {
			q := films
			q.Sort = db.SortCriticRating
			_, err := d.Items(ctx, v, q)
			return err
		}},
		{"resolution counts", func(*testing.B) error { _, err := d.Facets(ctx, v, films, db.FacetResolution); return err }},
		{"rating counts", func(*testing.B) error { _, err := d.Facets(ctx, v, films, db.FacetRating); return err }},
		{"move candidates for 500 new files", func(*testing.B) error { _, err := d.SameFiles(ctx, l.lib.ID, stamps); return err }},
		{"forget 20k probes", func(b *testing.B) error {
			b.StopTimer()
			db.Exec(b, d, `UPDATE files SET probed_at = 5`)
			b.StartTimer()
			return d.ForgetProbes(ctx, l.lib.ID)
		}},
	} {
		b.Run(c.name, func(b *testing.B) {
			for b.Loop() {
				if err := c.run(b); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
