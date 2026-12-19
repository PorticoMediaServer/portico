package api

import (
	"context"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// includeShowDetails expands GET /v1/items/{id}?include=seasons,episodes for a show so
// clients can render a Show Detail page in a single round-trip.
func (s *Server) includeShowDetails(ctx context.Context, v db.Viewer, detail db.ItemDetail, out *Item, wantSeasons, wantEpisodes bool) error {
	activeSeasonID := ""
	if detail.NextEpisode != nil {
		activeSeasonID = detail.NextEpisode.ParentPublicID
	}
	var seasonsPage, episodesPage db.ItemPage
	if wantSeasons && wantEpisodes && activeSeasonID != "" {
		err := sideBySide(
			func() (err error) {
				seasonsPage, err = s.db.Items(ctx, v, db.ItemQuery{Parent: detail.PublicID, Kinds: []db.ItemKind{db.KindSeason}, Limit: 200})
				return err
			},
			func() (err error) {
				episodesPage, err = s.db.Items(ctx, v, db.ItemQuery{Parent: activeSeasonID, Kinds: []db.ItemKind{db.KindEpisode}, Limit: 40, WithTotal: true})
				return err
			},
		)
		if err != nil {
			return err
		}
	} else {
		if wantSeasons || (wantEpisodes && activeSeasonID == "") {
			var err error
			seasonsPage, err = s.db.Items(ctx, v, db.ItemQuery{Parent: detail.PublicID, Kinds: []db.ItemKind{db.KindSeason}, Limit: 200})
			if err != nil {
				return err
			}
		}
		if wantEpisodes && activeSeasonID == "" && len(seasonsPage.Items) > 0 {
			for _, season := range seasonsPage.Items {
				if season.IndexNumber != nil && *season.IndexNumber > 0 {
					activeSeasonID = season.PublicID
					break
				}
			}
			if activeSeasonID == "" {
				activeSeasonID = seasonsPage.Items[0].PublicID
			}
		}
		if wantEpisodes && activeSeasonID != "" {
			var err error
			episodesPage, err = s.db.Items(ctx, v, db.ItemQuery{Parent: activeSeasonID, Kinds: []db.ItemKind{db.KindEpisode}, Limit: 40, WithTotal: true})
			if err != nil {
				return err
			}
		}
	}
	if wantSeasons && len(seasonsPage.Items) > 0 {
		out.Seasons = s.itemShapes(seasonsPage.Items)
	}
	if wantEpisodes && activeSeasonID != "" {
		total := episodesPage.Total
		out.Episodes = &ItemPage{Items: s.itemShapes(episodesPage.Items), NextCursor: episodesPage.NextCursor, Total: &total}
	}
	return nil
}
