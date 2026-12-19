package api

import (
	"net/http"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// becauseHomeRows are the Because you watched rows, with their titles when Home asks for
// them all (named is empty).
func (s *Server) becauseHomeRows(r *http.Request, named string, limit int, skipHidden func(string) bool) ([]HomeRow, error) {
	if named != "" {
		rows, _, err := s.becauseSeedRows(r, named, skipHidden)
		return rows, err
	}
	found, err := s.db.BecauseHomeRows(r.Context(), viewer(r), limit, skipHidden)
	if err != nil {
		return nil, err
	}
	rows := make([]HomeRow, len(found))
	for n, b := range found {
		row := HomeRow{ID: "because:" + b.Seed.PublicID, Title: "Because you watched " + b.Seed.Title, Shape: "poster"}
		rows[n] = s.homePage(row, b.Page, false)
	}
	return rows, nil
}

// becauseSeedRows are the Because you watched rows without their titles, and the title each
// one starts from.
func (s *Server) becauseSeedRows(r *http.Request, named string, skipHidden func(string) bool) ([]HomeRow, []int64, error) {
	seeds, err := s.db.BecauseSeeds(r.Context(), viewer(r), named)
	if err != nil {
		return nil, nil, err
	}
	rows, from := []HomeRow{}, []int64{}
	for _, seed := range seeds {
		row := HomeRow{ID: "because:" + seed.PublicID, Title: "Because you watched " + seed.Title, Shape: "poster"}
		if skipHidden != nil && skipHidden(row.ID) {
			continue
		}
		rows, from = append(rows, row), append(from, seed.ID)
	}
	return rows, from, nil
}

// becausePage reads a Because you watched row's first titles into it.
func (s *Server) becausePage(r *http.Request, row *HomeRow, seed int64) error {
	page, err := s.db.BecauseWatchedSeedPage(r.Context(), viewer(r), seed, db.ItemQuery{Limit: 40})
	if err != nil {
		return refuse(err)
	}
	*row = s.homePage(*row, page, false)
	return nil
}

func (s *Server) becauseHomeRow(r *http.Request, id string) (HomeRow, int64, error) {
	seeds, err := s.db.BecauseSeeds(r.Context(), viewer(r), strings.TrimPrefix(id, "because:"))
	if err != nil {
		return HomeRow{}, 0, err
	}
	if len(seeds) == 0 {
		return HomeRow{}, 0, ErrNotFound()
	}
	seed := seeds[0]
	return HomeRow{ID: "because:" + seed.PublicID, Title: "Because you watched " + seed.Title, Shape: "poster"}, seed.ID, nil
}
