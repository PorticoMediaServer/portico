package api

import (
	"net/http"
	"net/url"
	"strings"
)

func (s *Server) collectionHomeRows(r *http.Request, library, collection string) ([]HomeRow, error) {
	collections, err := s.db.HomeCollections(r.Context(), viewer(r), library, collection)
	if err != nil {
		return nil, err
	}
	rows := make([]HomeRow, 0, len(collections))
	for _, c := range collections {
		rows = append(rows, HomeRow{ID: "collection:" + c.ID, Title: c.Title, Shape: "poster", Items: []Item{}, Library: c.Library,
			Query: url.Values{"collection": {c.ID}}.Encode(), Deferred: true})
	}
	return rows, nil
}

func (s *Server) collectionHomeRow(r *http.Request, id string) (HomeRow, error) {
	rows, err := s.collectionHomeRows(r, "", strings.TrimPrefix(id, "collection:"))
	if err != nil {
		return HomeRow{}, err
	}
	if len(rows) == 0 {
		return HomeRow{}, ErrNotFound()
	}
	return rows[0], nil
}

// Explicit promotion uses the existing layout/save path and its 64-id bound. Resetting the
// order removes promoted collections; hiding one keeps its id there so it can be restored.
func (s *Server) addedCollectionHomeRowsWithPrefs(r *http.Request, stored map[string]string) ([]HomeRow, error) {
	var ids []string
	seen := map[string]bool{}
	for _, id := range savedList(stored, "home.rowOrder") {
		if !strings.HasPrefix(id, "collection:") {
			continue
		}
		pub := strings.TrimPrefix(id, "collection:")
		if pub != "" && !seen[pub] {
			seen[pub] = true
			ids = append(ids, pub)
		}
	}
	if len(ids) == 0 {
		return []HomeRow{}, nil
	}
	found, err := s.db.HomeCollectionsByIDs(r.Context(), viewer(r), ids)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]HomeRow, len(found))
	for _, c := range found {
		byID[c.ID] = HomeRow{ID: "collection:" + c.ID, Title: c.Title, Shape: "poster", Items: []Item{}, Library: c.Library,
			Query: url.Values{"collection": {c.ID}}.Encode(), Deferred: true}
	}
	rows := make([]HomeRow, 0, len(found))
	for _, pub := range ids {
		if row, ok := byID[pub]; ok {
			rows = append(rows, row)
		}
	}
	return rows, nil
}
