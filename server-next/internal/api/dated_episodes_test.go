package api

import (
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// A recording or daily show placed by its air date is said to be dated (apps label it by date,
// not "S2026 E326"); a numbered episode is not.
func TestADatedEpisodeHasNoMadeUpNumbers(t *testing.T) {
	t.Parallel()
	n := func(v int) *int { return &v }
	s := &Server{}
	dated := db.Item{Kind: db.KindEpisode, ReleaseDate: "2026-11-22", ParentIndex: n(2026), IndexNumber: n(326)}
	if shaped := s.itemShape(dated); !shaped.DateBased {
		t.Fatal("a recording of 22 Nov 2026 is not said to be dated")
	}
	numbered := db.Item{Kind: db.KindEpisode, ReleaseDate: "2026-11-22", ParentIndex: n(1), IndexNumber: n(3)}
	if shaped := s.itemShape(numbered); shaped.DateBased || shaped.Index == nil || *shaped.Index != 3 || shaped.ParentIndex == nil || *shaped.ParentIndex != 1 {
		t.Fatalf("a numbered episode lost its numbers: %+v", shaped)
	}
	season := db.Item{Kind: db.KindSeason, ReleaseDate: "2026-11-22", IndexNumber: n(2026)}
	if shaped := s.itemShape(season); shaped.DateBased || shaped.Index == nil || *shaped.Index != 2026 {
		t.Fatal("a year's season lost its number")
	}
}
