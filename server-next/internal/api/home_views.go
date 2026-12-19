package api

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// Saved views on Home. Customize Home adds one with the setting home.savedViews (saved-view
// ids, at most 20), saved with PATCH /v1/preferences like the rest of the layout. Each becomes
// a row "view:<id>", named after the view, placed and hidden by home.rowOrder and
// home.hiddenRowIds like any row.
//
// A row's titles cost one read of the view's list, and some views are slow to read (a random
// order over a whole library is), so Home fills only the first filledViewRows of them, in the
// profile's order, and stops when those reads have taken viewRowsBudget: the read under way
// is stopped. The rest are sent deferred, with no items: the app reads them with
// GET /v1/items?library=…&{query} when they come near the screen, and leaves one out that
// turns out empty. Whatever a profile puts on Home, it costs at most the budget more.
const (
	filledViewRows = 4
	viewRowLength  = 20
)

var viewRowsBudget = 40 * time.Millisecond

// savedViewRows are the profile's saved-view rows in the order it put them on Home, without
// items. An id that names no saved view the profile may read gives no row and no name.
func (s *Server) savedViewRows(r *http.Request) ([]HomeRow, error) {
	stored, err := s.db.Preferences(r.Context(), viewer(r).ProfileID, 0)
	if err != nil {
		return nil, err
	}
	return s.savedViewRowsWithPrefs(r, stored)
}

func (s *Server) savedViewRowsWithPrefs(r *http.Request, stored map[string]string) ([]HomeRow, error) {
	ids := savedList(stored, "home.savedViews")
	if len(ids) == 0 {
		return nil, nil
	}
	views, err := s.db.HomeViews(r.Context(), viewer(r), ids)
	if err != nil {
		return nil, err
	}
	byID := map[string]db.HomeView{}
	for _, view := range views {
		byID[view.PublicID] = view
	}
	var rows []HomeRow
	for _, id := range ids {
		if view, ok := byID[id]; ok {
			rows = append(rows, HomeRow{ID: "view:" + id, Title: view.Name, Shape: "poster", Items: []Item{},
				Library: view.Library, Query: view.Query, Deferred: true})
		}
	}
	return rows, nil
}

// fillViewRows reads the titles of the first saved-view rows Home shows, in place.
func (s *Server) fillViewRows(r *http.Request, rows []HomeRow) error {
	return s.fillViewRowsWithLimit(r, rows, viewRowLength)
}

func (s *Server) fillViewRowsWithLimit(r *http.Request, rows []HomeRow, limit int) error {
	if limit <= 0 || limit > viewRowLength {
		limit = viewRowLength
	}
	ctx, cancel := context.WithTimeout(r.Context(), viewRowsBudget)
	defer cancel()
	filled := 0
	for n := range rows {
		row := &rows[n]
		if row.Hidden {
			row.Deferred = false // the editor names a hidden row; it reads no titles for it
		}
		if !row.Deferred || filled == filledViewRows {
			continue
		}
		filled++
		var page db.ItemPage
		query := row.Query
		var err error
		if strings.HasPrefix(row.ID, "collection:") {
			page, err = s.db.HomeRowItems(ctx, viewer(r), row.ID, db.ItemQuery{Library: row.Library, Limit: limit})
			if errors.Is(err, db.ErrNotFound) {
				page, err = db.ItemPage{}, nil
			}
		} else {
			page, query, err = s.viewRowItems(ctx, r, row.Library, row.Query, limit, false)
		}
		if ctx.Err() != nil && r.Context().Err() == nil {
			filled = filledViewRows // out of time: this row and the rest stay deferred
			continue
		}
		if err != nil {
			return err
		}
		row.Items, row.NextCursor, row.Query, row.Deferred = s.itemShapes(page.Items), page.NextCursor, query, false
	}
	return nil
}

// viewRowItems reads the first titles of a saved view, and its total when asked, and says the
// query they were read with. When that finds nothing, the view is read again as it opens (see openView): a filter
// naming something that no longer exists is left out, as it is when the person opens the view.
func (s *Server) viewRowItems(ctx context.Context, r *http.Request, library, query string, limit int, total bool) (db.ItemPage, string, error) {
	read := func(query string) (db.ItemPage, error) {
		values, err := url.ParseQuery(query)
		if err != nil {
			return db.ItemPage{}, nil
		}
		q, err := itemQuery(values)
		if err != nil {
			return db.ItemPage{}, nil
		}
		q.Library, q.Limit, q.WithTotal = library, limit, total
		page, err := s.db.Items(ctx, viewer(r), q)
		if errors.Is(err, db.ErrNotFound) || errors.Is(err, db.ErrInvalid) {
			return db.ItemPage{}, nil
		}
		return page, err
	}
	page, err := read(query)
	if err != nil || len(page.Items) > 0 {
		return page, query, err
	}
	opened, dropped, err := s.openView(r, query)
	if err != nil || len(dropped) == 0 {
		return page, query, err
	}
	page, err = read(opened)
	return page, opened, err
}
