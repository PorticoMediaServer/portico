package api

import "net/http"

// Reset recommendations, in Saved › History and Privacy (area 6 rule 22): the profile's
// recommendations forget its taste and learn again from what it plays and likes next.
// History, ratings, lists, watched marks, resume points and favourites all stay.

// RecommendationsResetDone is the answer: this server's id.
type RecommendationsResetDone struct {
	ServerID string `json:"serverId"`
}

func (s *Server) resetRecommendations(r *http.Request, _ None) (RecommendationsResetDone, error) {
	if _, err := idempotencyKey(r); err != nil {
		return RecommendationsResetDone{}, err
	}
	return RecommendationsResetDone{ServerID: s.id}, s.db.ResetTaste(r.Context(), viewer(r), s.now())
}
