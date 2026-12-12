package api

import (
	"net/http"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func (s *Server) becauseHomeRows(r *http.Request, named string, skipHidden func(string) bool) ([]HomeRow, error) {
	seeds, err := s.db.BecauseSeeds(r.Context(), viewer(r), named)
	if err != nil {
		return nil, err
	}
	rows := []HomeRow{}
	for _, seed := range seeds {
		row := HomeRow{ID: "because:" + seed.PublicID, Title: "Because you watched " + seed.Title, Shape: "poster"}
		if skipHidden != nil && skipHidden(row.ID) {
			continue
		}
		if named == "" {
			page, err := s.db.BecauseWatchedSeedPage(r.Context(), viewer(r), seed.ID, db.ItemQuery{Limit: 40})
			if err != nil {
				return nil, refuse(err)
			}
			row = s.homePage(row, page, false)
		}
		rows = append(rows, row)
	}
	return rows, nil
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
