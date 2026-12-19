package api

import (
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

const (
	homeSummaryMaxRunes = 300
	defaultHomeRowLimit = 40
)

// trimSummary trims surrounding whitespace and caps a synopsis to maxRunes runes
// without splitting UTF-8 sequences or leaving trailing whitespace.
func trimSummary(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if s == "" || maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	count := 0
	for i := range s {
		if count == maxRunes {
			return strings.TrimSpace(s[:i])
		}
		count++
	}
	return s
}

func (s *Server) homeRowRoutes() {
	Handle(s, "GET /v1/home/rows/{id}", WithProfile, s.homeRow).WeakETag = true
}

func (s *Server) homeRow(r *http.Request, _ None) (HomeRow, error) {
	id, values := r.PathValue("id"), r.URL.Query()
	if strings.HasPrefix(id, "because:") {
		row, seedID, err := s.becauseHomeRow(r, id)
		if err != nil {
			return row, err
		}
		q, err := itemQuery(values)
		if err != nil {
			return row, err
		}
		page, err := s.db.BecauseWatchedSeedPage(r.Context(), viewer(r), seedID, q)
		return s.homeRowPage(r, row, page, q.WithTotal, err)
	}
	row := HomeRow{ID: id, Shape: "poster"}
	switch id {
	case "continue":
		row.Title, row.Shape = "Continue Watching", "landscape"
	case "continue_listening":
		row.Title = "Continue Listening"
	case "continue_books":
		row.Title = "Continue your books"
	case "on_now":
		return s.onNowHomeRow(r)
	case "recently_released":
		row.Title = "Recently Released"
	case "popular":
		row.Title = popularHomeTitle
	case "recently_added":
		row.Title = "Recently Added"
	case "trending":
		row.Title = "Trending now"
	default:
		if strings.HasPrefix(id, "collection:") {
			var err error
			row, err = s.collectionHomeRow(r, id)
			if err != nil {
				return row, err
			}
			break
		}
		if strings.HasPrefix(id, "view:") {
			views, err := s.savedViewRows(r)
			if err != nil {
				return row, err
			}
			for _, view := range views {
				if view.ID == id {
					row = view
					break
				}
			}
			if row.Title == "" {
				return row, ErrNotFound()
			}
			query, _, err := s.openView(r, row.Query)
			if err != nil {
				return row, err
			}
			row.Query = query
			base, _ := url.ParseQuery(query)
			for name, value := range values {
				base[name] = value
			}
			base.Set("library", row.Library)
			q, err := itemQuery(base)
			if err != nil {
				return row, err
			}
			page, err := s.db.Items(r.Context(), viewer(r), q)
			return s.homeRowPage(r, row, page, q.WithTotal, err)
		}
		var mood db.MoodRow
		var err error
		if values.Get("library") != "" {
			mood, err = s.db.MoodRowForLibrary(r.Context(), viewer(r), id)
		} else {
			mood, err = s.db.MoodRow(r.Context(), viewer(r), id)
		}
		if err != nil {
			return row, refuse(err)
		}
		row.Title, row.Reason = moodRowTitle(mood.Label), because(mood.Because)
	}
	q, err := itemQuery(values)
	if err != nil {
		return row, err
	}
	q.HomeAt = s.now()
	page, err := s.db.HomeRowItems(r.Context(), viewer(r), id, q)
	return s.homeRowPage(r, row, page, q.WithTotal, err)
}

func (s *Server) homeRowPage(r *http.Request, row HomeRow, page db.ItemPage, total bool, err error) (HomeRow, error) {
	if err != nil {
		return row, refuse(err)
	}
	rows := []HomeRow{s.homePage(row, page, total)}
	if row.ID == "continue" {
		if cErr := s.addEpisodeContext(r, rows[0].Items); cErr != nil && r.Context().Err() == nil {
			s.log.Warn("Home's Continue Watching row was sent without its episodes' show facts", "error", cErr)
		}
	}
	if sErr := s.addRowSummaries(r, rows); sErr != nil && r.Context().Err() == nil {
		s.log.Warn("Home row was sent without item summaries", "row", row.ID, "error", sErr)
	}
	return rows[0], nil
}

func (s *Server) homePage(row HomeRow, page db.ItemPage, total bool) HomeRow {
	row.Items, row.NextCursor, row.Deferred = s.itemShapes(page.Items), page.NextCursor, false
	if total {
		row.Total = &page.Total
	}
	return row
}

// pageHomeRows gives initial rows the same page and continuation as See all. Each row is its
// own read, so they run side by side (see sideBySide).
func (s *Server) pageHomeRows(r *http.Request, rows []HomeRow, library string) ([]db.Item, error) {
	var continuing []db.Item
	if err := sideBySide(s.homeRowReads(r, rows, library, &continuing)...); err != nil {
		return nil, err
	}
	return continuing, nil
}

// homeRowReads is one read for each row, in the rows' order. The Continue Watching read
// also leaves its titles in continuing.
func (s *Server) homeRowReads(r *http.Request, rows []HomeRow, library string, continuing *[]db.Item) []func() error {
	return s.homeRowReadsWithLimit(r, rows, library, defaultHomeRowLimit, continuing)
}

func (s *Server) homeRowReadsWithLimit(r *http.Request, rows []HomeRow, library string, rowLimit int, continuing *[]db.Item) []func() error {
	if rowLimit <= 0 {
		rowLimit = defaultHomeRowLimit
	}
	reads := make([]func() error, len(rows))
	for n := range rows {
		reads[n] = func() error { return s.pageHomeRow(r, &rows[n], library, rowLimit, continuing) }
	}
	return reads
}

func (s *Server) pageHomeRow(r *http.Request, row *HomeRow, library string, rowLimit int, continuing *[]db.Item) error {
	if row.ID == "recently_added" && library != "" {
		items, err := s.db.RecentlyAddedIn(r.Context(), viewer(r), library)
		if err != nil {
			return err
		}
		row.Items, row.NextCursor = s.itemShapes(items), db.RecentlyAddedCursor(items)
		return nil
	}
	page, err := s.firstHomePageWithLimit(r, row, library, rowLimit)
	if err != nil {
		return err
	}
	if row.ID == "continue" {
		*continuing = page.Items
		// The hero's extra facts are a nicety: Home is served without them if they can't be read.
		if err := s.addEpisodeContext(r, row.Items); err != nil && r.Context().Err() == nil {
			s.log.Warn("Home's Continue Watching was sent without its episodes' show facts", "error", err)
		}
	}
	return nil
}

// firstHomePage reads a row's first titles into it, as See all would, and gives the page.
func (s *Server) firstHomePage(r *http.Request, row *HomeRow, library string) (db.ItemPage, error) {
	return s.firstHomePageWithLimit(r, row, library, defaultHomeRowLimit)
}

func (s *Server) firstHomePageWithLimit(r *http.Request, row *HomeRow, library string, rowLimit int) (db.ItemPage, error) {
	if rowLimit <= 0 {
		rowLimit = defaultHomeRowLimit
	}
	page, err := s.db.HomeRowItems(r.Context(), viewer(r), row.ID, db.ItemQuery{Library: library, Limit: rowLimit, HomeAt: s.now(), HomeFirst: true})
	if err != nil {
		return page, refuse(err)
	}
	*row = s.homePage(*row, page, false)
	return page, nil
}

// addEpisodeContext gives each episode in Home's Continue Watching what the hero says about it
// beyond its card: its story, its show's year, genres and seasons, and its show's clearlogo +
// dimensions so opening or focusing an episode has the show logo on Frame 0.
func (s *Server) addEpisodeContext(r *http.Request, items []Item) error {
	var episodes []string
	for _, it := range items {
		if it.Kind == "episode" {
			episodes = append(episodes, it.ID)
		}
	}
	found, err := s.db.EpisodeContexts(r.Context(), viewer(r), episodes)
	for n, it := range items {
		if c, ok := found[it.ID]; ok {
			items[n].Summary = trimSummary(c.Summary, homeSummaryMaxRunes)
			items[n].HomeTitleContext = &HomeTitleContext{Kind: "show", Year: c.ShowYear, Genres: append([]string{}, c.Genres...), SeasonCount: c.Seasons}
			if c.Logo != nil && c.Logo.FileHash != "" && items[n].Images["logo"] == "" {
				if items[n].Images == nil {
					items[n].Images = map[string]string{}
				}
				items[n].Images["logo"] = imageAddress(c.Logo.FileHash)
				if w, h := s.imageDimensions(c.Logo.FileHash, c.Logo.Width, c.Logo.Height); w > 0 && h > 0 {
					if items[n].ImageMeta == nil {
						items[n].ImageMeta = map[string]ImageMeta{}
					}
					items[n].ImageMeta["logo"] = ImageMeta{Width: w, Height: h}
				}
			}
		}
	}
	return err
}

// addRowSummaries batches capped (<=300-rune) item summaries onto Home and Discover row items
// so TV's Focus-Stage Hero displays real overviews for any focused card.
func (s *Server) addRowSummaries(r *http.Request, rows []HomeRow) error {
	var ids []string
	for rn := range rows {
		for in := range rows[rn].Items {
			if rows[rn].Items[in].Summary != "" {
				rows[rn].Items[in].Summary = trimSummary(rows[rn].Items[in].Summary, homeSummaryMaxRunes)
				continue
			}
			ids = append(ids, rows[rn].Items[in].ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	found, err := s.db.ItemSummaries(r.Context(), viewer(r), ids)
	if err != nil {
		return err
	}
	for rn := range rows {
		for in := range rows[rn].Items {
			if rows[rn].Items[in].Summary != "" {
				continue
			}
			if summary, ok := found[rows[rn].Items[in].ID]; ok {
				rows[rn].Items[in].Summary = trimSummary(summary, homeSummaryMaxRunes)
			}
		}
	}
	return nil
}

// baseHomeRows are the rows every Home starts from, without their titles and without the
// ones the profile hid.
func (s *Server) baseHomeRows(skipHidden func(string) bool) []HomeRow {
	all := []HomeRow{
		{ID: "continue", Title: "Continue Watching", Shape: "landscape", Items: []Item{}},
		{ID: "continue_listening", Title: "Continue Listening", Shape: "poster", Items: []Item{}},
		{ID: "continue_books", Title: "Continue your books", Shape: "poster", Items: []Item{}},
		{ID: "recently_added", Title: "Recently Added", Shape: "poster", Items: []Item{}},
		{ID: "popular", Title: popularHomeTitle, Shape: "poster", Items: []Item{}},
		{ID: "recently_released", Title: "Recently Released", Shape: "poster", Items: []Item{}},
		{ID: "trending", Title: "Trending now", Shape: "poster", Items: []Item{}},
	}
	home := make([]HomeRow, 0, len(all))
	for _, row := range all {
		if !skipHidden(row.ID) {
			home = append(home, row)
		}
	}
	return home
}

func moodHomeRows(s *Server, moods []db.MoodRow) []HomeRow {
	rows := make([]HomeRow, 0, len(moods))
	for _, mood := range moods {
		rows = append(rows, HomeRow{ID: mood.Key, Title: moodRowTitle(mood.Label), Reason: because(mood.Because),
			Shape: "poster", Items: s.itemShapes(mood.Items), NextCursor: mood.NextCursor})
	}
	return rows
}
