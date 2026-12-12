package api

import (
	"net/http"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// The deterministic spotlight policy is the five newest eligible films/shows. Continue
// Watching supplies the resume target when it has one; nothing is labelled Recommended.
// Only these five picks receive detail metadata, using the ordinary visibility/artwork path.
func (s *Server) homeSpotlight(r *http.Request, continuing []db.Item) ([]HomeSpotlight, error) {
	continuingShows := map[int64]string{}
	for _, it := range continuing {
		if it.Kind == db.KindEpisode && it.RootID != 0 {
			if _, ok := continuingShows[it.RootID]; !ok {
				continuingShows[it.RootID] = it.PublicID
			}
		}
	}
	picks, err := s.db.SpotlightDetails(r.Context(), viewer(r), continuingShows)
	if err != nil {
		return nil, err
	}
	out := make([]HomeSpotlight, 0, len(picks))
	for _, pick := range picks {
		entry := s.detailShape(pick.Detail)
		// Home needs the short synopsis and genre facts, not versions, credits or external ids,
		// which SpotlightDetails does not read.
		entry.Summary = trimSummary(entry.Summary, homeSummaryMaxRunes)
		slide := HomeSpotlight{Entry: entry, Play: true, MyList: true, Reason: HomeSpotlightReason{Kind: "recent", Text: HomeSpotlightText{
			Code: "home.row.recentlyAdded", Fallback: "Recently added"}}}
		if pick.ResumeTarget != nil {
			shaped := s.itemShape(*pick.ResumeTarget)
			available := true
			shaped.Available = &available
			slide.ResumeTarget = &shaped
		}
		out = append(out, slide)
	}
	return out, nil
}
