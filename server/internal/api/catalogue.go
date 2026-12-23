package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// viewer is the profile a request reads and writes as.
func viewer(r *http.Request) db.Viewer {
	c := CallerFrom(r.Context())
	return db.Viewer{UserID: c.UserID, ProfileID: c.ProfileID}
}

// refuse turns the data layer's two refusals into the API's. Something the caller may not
// see is "not found", exactly like something that does not exist.
func refuse(err error) error {
	switch {
	case errors.Is(err, db.ErrNotFound):
		return ErrNotFound()
	case errors.Is(err, db.ErrCursorExpired):
		return errCursorExpired()
	case errors.Is(err, db.ErrFilterTooLong):
		return ErrInvalid("This filter is too long.")
	case errors.Is(err, db.ErrInvalid):
		return ErrInvalid(strings.TrimPrefix(err.Error(), db.ErrInvalid.Error()+": "))
	}
	return err
}

// errCursorExpired is the documented answer to a cursor a list cannot carry on from.
func errCursorExpired() *Error {
	return refusal(http.StatusBadRequest, "cursor_expired", "This list has changed since it was opened. Start it again from the top.", false)
}

func (s *Server) catalogueRoutes() {
	s.homeRowRoutes()
	s.episodeDisplayRoutes()
	s.searchRoutes()
	s.selectionCountRoutes()
	Handle(s, "GET /v1/libraries", WithProfile, func(r *http.Request, _ None) (Libraries, error) {
		ctx, profile := r.Context(), viewer(r)
		libraries, err := s.db.LibrarySummaries(ctx, profile)
		if err != nil {
			return Libraries{}, err
		}
		out := Libraries{Items: make([]Library, 0, len(libraries))}
		for _, library := range libraries {
			summary := LibrarySummary{
				Counts: library.Counts, CoverURLs: []string{}, FirstScan: library.FirstScan,
				Empty: true, EmptyKnown: len(library.Counts) > 0,
			}
			for _, count := range library.Counts {
				summary.Empty = summary.Empty && count.Count == 0
			}
			for _, hash := range library.CoverHashes {
				summary.CoverURLs = append(summary.CoverURLs, "/v1/images/"+hash)
			}
			if len(summary.CoverURLs) > 0 {
				summary.LatestArtwork = summary.CoverURLs[0]
			}
			out.Items = append(out.Items, Library{ID: library.PublicID, Name: library.Name, Kind: library.Kind, Summary: &summary})
		}
		return out, nil
	}).WeakETag = true
	Handle(s, "GET /v1/libraries/{id}", WithProfile, func(r *http.Request, _ None) (Library, error) {
		l, err := s.db.Library(r.Context(), viewer(r), r.PathValue("id"))
		if err != nil {
			return Library{}, refuse(err)
		}
		out := Library{ID: l.PublicID, Name: l.Name, Kind: l.Kind}
		out.Views, out.Sorts, out.Filters = browseBy(l.Kind)
		out.Views = append(out.Views, s.periodicalViews(r, l)...)
		// The owner and administrators also sort by file size and filter by matched or not.
		if role := CallerFrom(r.Context()).Role; role == "owner" || role == "admin" {
			out.Sorts = append(out.Sorts, Sort{db.SortFileSize, "desc"})
			out.Filters = append(out.Filters, Filter{ID: "matched", Type: "boolean"})
		}
		return out, nil
	}).WeakETag = true
	// A library's landing page (its Discover tab): Home's rows, for this library alone, in the
	// same shape. A row's "See all" is the item list: Recently Added is the library's titles
	// sorted by date added.
	Handle(s, "GET /v1/libraries/{id}/landing", WithProfile, func(r *http.Request, _ None) (Home, error) {
		l, err := s.db.Library(r.Context(), viewer(r), r.PathValue("id"))
		if err != nil {
			return Home{}, refuse(err)
		}
		title, shape := "Continue Watching", "landscape"
		switch l.Kind {
		case db.LibraryMusic, db.LibraryAudiobooks:
			title, shape = "Continue Listening", "poster"
		case db.LibraryBooks, db.LibraryComics:
			// Reading rule 17: Home says "Continue your books", a reading library's own page
			// "Continue reading".
			title, shape = "Continue reading", "poster"
		}
		rows := []HomeRow{
			{ID: "continue", Title: title, Shape: shape},
			{ID: "recently_added", Title: "Recently Added", Shape: "poster"},
			{ID: "recently_released", Title: "Recently Released", Shape: "poster"},
			s.newIssuesRow(r, l),
		}
		if _, err := s.pageHomeRows(r, rows[:3], l.PublicID); err != nil {
			return Home{}, err
		}
		// An audiobook library browses by author too (listen-7): its authors follow Recently Added.
		if l.Kind == db.LibraryAudiobooks {
			authors, err := s.authorsRow(r, l.PublicID)
			if err != nil {
				return Home{}, err
			}
			rows = slices.Insert(rows, 2, authors)
		}
		collections, err := s.collectionHomeRows(r, l.PublicID, "")
		if err != nil {
			return Home{}, err
		}
		rows = append(rows, collections...)
		// Home's mood rows, this library's titles only (metadata rule 58: Home and Discover).
		if l.Kind == db.LibraryMovies || l.Kind == db.LibraryShows || l.Kind == db.LibraryAnime {
			moods, err := s.db.MoodRows(r.Context(), viewer(r))
			if err != nil {
				return Home{}, err
			}
			var moodRows []HomeRow
			for _, mood := range moods {
				moodRows = append(moodRows, HomeRow{ID: mood.Key, Title: moodRowTitle(mood.Label), Reason: because(mood.Because), Shape: "poster"})
			}
			if _, err := s.pageHomeRows(r, moodRows, l.PublicID); err != nil {
				return Home{}, err
			}
			rows = append(rows, moodRows...)
		}
		if err := s.fillViewRows(r, rows); err != nil {
			return Home{}, err
		}
		shown := shownRows(rows)
		if err := s.addRowSummaries(r, shown); err != nil && r.Context().Err() == nil {
			s.log.Warn("Library landing rows were sent without item summaries", "library", l.PublicID, "error", err)
		}
		return Home{Rows: shown}, nil
	}).WeakETag = true
	Handle(s, "GET /v1/items", WithProfile, func(r *http.Request, _ None) (ItemPage, error) {
		q, err := itemQuery(r.URL.Query())
		if err != nil {
			return ItemPage{}, err
		}
		// A list in its own order is read entry by entry; in any other sort, title by title.
		read := s.db.Items
		if q.List != "" && (q.Sort == "" || q.Sort == "order") {
			read = s.db.ListEntries
		}
		page, err := read(r.Context(), viewer(r), q)
		if err != nil {
			return ItemPage{}, refuse(err)
		}
		out := ItemPage{Items: s.itemShapes(page.Items), NextCursor: page.NextCursor}
		if q.WithTotal {
			out.Total = &page.Total
		}
		return out, nil
	}).WeakETag = true
	Handle(s, "POST /v1/items/query", WithProfile, func(r *http.Request, req ItemQueryRequest) (ItemPage, error) {
		q, err := req.query()
		if err != nil {
			return ItemPage{}, err
		}
		read := s.db.Items
		if q.List != "" && (q.Sort == "" || q.Sort == "order") {
			read = s.db.ListEntries
		}
		page, err := read(r.Context(), viewer(r), q)
		if err != nil {
			return ItemPage{}, refuse(err)
		}
		out := ItemPage{Items: s.itemShapes(page.Items), NextCursor: page.NextCursor}
		if q.WithTotal {
			out.Total = &page.Total
		}
		return out, nil
	}).Scope = ScopeRead
	Handle(s, "GET /v1/items/{id}", WithProfile, func(r *http.Request, _ None) (Item, error) {
		var wantSeasons, wantEpisodes bool
		for _, name := range strings.FieldsFunc(r.URL.Query().Get("include"), func(r rune) bool { return r == ',' }) {
			switch name {
			case "seasons":
				wantSeasons = true
			case "episodes":
				wantEpisodes = true
			default:
				return Item{}, ErrField("include", `Use "seasons" or "episodes".`)
			}
		}
		ctx, v := r.Context(), viewer(r)
		detail, err := s.db.Item(ctx, v, r.PathValue("id"))
		if err != nil {
			return Item{}, refuse(err)
		}
		out := s.detailShape(detail)
		if detail.Kind == db.KindShow && (wantSeasons || wantEpisodes) {
			if err := s.includeShowDetails(ctx, v, detail, &out, wantSeasons, wantEpisodes); err != nil {
				return Item{}, refuse(err)
			}
		}
		return out, nil
	}).WeakETag = true
	Handle(s, "GET /v1/items/{id}/credits", WithProfile, func(r *http.Request, _ None) (CreditPage, error) {
		query := r.URL.Query()
		// The cursor is how many credits have been sent. A cast list does not change under a reader.
		offset, err := strconv.Atoi(query.Get("cursor"))
		if query.Get("cursor") != "" && (err != nil || offset < 0) {
			return CreditPage{}, errCursorExpired()
		}
		limit, err := limitParam(query)
		if err != nil {
			return CreditPage{}, err
		}
		credits, total, err := s.db.Credits(r.Context(), viewer(r), r.PathValue("id"), query.Get("part"), offset, limit)
		if err != nil {
			return CreditPage{}, refuse(err)
		}
		out := CreditPage{Items: s.creditShapes(credits), Total: total}
		if offset+len(credits) < total && len(credits) > 0 {
			out.NextCursor = strconv.Itoa(offset + len(credits))
		}
		return out, nil
	}).WeakETag = true
	Handle(s, "GET /v1/items/{id}/related", WithProfile, func(r *http.Request, _ None) (Related, error) {
		relation := r.URL.Query().Get("relation")
		if relation != "" && relation != "more_like_this" {
			return Related{}, ErrField("relation", "Use more_like_this.")
		}
		if r.URL.Query().Get("cursor") != "" && relation == "" {
			return Related{}, ErrField("relation", "Say which related row to continue.")
		}
		limit, err := pageLimit(r, 15, 200)
		if err != nil {
			return Related{}, err
		}
		if relation != "" {
			like, err := s.db.MoreLikeThisPage(r.Context(), viewer(r), r.PathValue("id"), r.URL.Query().Get("cursor"), limit)
			if err != nil {
				return Related{}, refuse(err)
			}
			likeGroup := RelatedGroup{Relation: "more_like_this", Items: s.itemShapes(like.Items), NextCursor: like.NextCursor}
			return Related{Groups: []RelatedGroup{likeGroup}}, nil
		}
		bundle, err := s.db.ItemRelated(r.Context(), viewer(r), r.PathValue("id"), limit)
		if err != nil {
			return Related{}, refuse(err)
		}
		out := Related{Groups: []RelatedGroup{}}
		for _, kind := range []db.RelationKind{db.RelationCollectionMember, db.RelationSeriesMember, db.RelationExtra, db.RelationTrailer, db.RelationGuestArtist} {
			if items := bundle.Relations[kind]; len(items) > 0 {
				out.Groups = append(out.Groups, RelatedGroup{Relation: kind.String(), Items: s.itemShapes(items)})
			}
		}
		if len(bundle.MoreLikeThis.Items) > 0 {
			out.Groups = append(out.Groups, RelatedGroup{Relation: "more_like_this", Items: s.itemShapes(bundle.MoreLikeThis.Items), NextCursor: bundle.MoreLikeThis.NextCursor})
		}
		for _, row := range bundle.TitleRows {
			group := RelatedGroup{Relation: row.Relation, Items: s.itemShapes(row.Items)}
			if row.PersonID != "" {
				group.Person = &RelatedPerson{ID: row.PersonID, Name: row.PersonName}
			} else {
				group.Tag = &RelatedTag{Value: row.TagID, Label: row.TagName}
			}
			out.Groups = append(out.Groups, group)
		}
		if len(bundle.MoreAudiobooks) > 0 {
			out.Groups = append(out.Groups, RelatedGroup{Relation: "more_audiobooks", Items: s.itemShapes(bundle.MoreAudiobooks)})
		}
		return out, nil
	}).WeakETag = true
	// A library's people by one role: the Authors tab of an audiobook or book library.
	Handle(s, "GET /v1/people", WithProfile, func(r *http.Request, _ None) (PersonPage, error) {
		query := r.URL.Query()
		if query.Get("library") == "" || query.Get("role") == "" {
			return PersonPage{}, ErrField("library", "Say which library's people, and by which role: author or narrator.")
		}
		limit, err := limitParam(query)
		if err != nil {
			return PersonPage{}, err
		}
		total, err := boolParam(query, "total")
		if err != nil {
			return PersonPage{}, err
		}
		page, err := s.db.People(r.Context(), viewer(r), query.Get("library"), query.Get("role"), query.Get("cursor"), limit, total != nil && *total)
		if err != nil {
			return PersonPage{}, refuse(err)
		}
		out := PersonPage{Items: make([]Person, len(page.People)), NextCursor: page.NextCursor}
		for n, p := range page.People {
			out.Items[n] = Person{ID: p.PublicID, Name: p.Name, Images: s.personImages(p.PublicID, p.Images), TitleCount: &p.Titles}
		}
		if total != nil && *total {
			out.Total = &page.Total
		}
		return out, nil
	}).WeakETag = true
	Handle(s, "GET /v1/people/{id}", WithProfile, func(r *http.Request, _ None) (Person, error) {
		p, err := s.db.Person(r.Context(), viewer(r), r.PathValue("id"))
		if err != nil {
			return Person{}, refuse(err)
		}
		out := Person{ID: p.PublicID, Name: p.Name, Biography: p.Biography, BirthDate: p.BirthDate, DeathDate: p.DeathDate,
			Birthplace: p.Birthplace, Images: s.personImages(p.PublicID, p.Images), TitleCount: &p.Titles, CrewTitleCount: &p.CrewTitles,
			KindCounts: p.KindCounts, KnownFor: s.itemShapes(p.KnownFor)}
		for _, role := range p.Roles {
			out.Roles = append(out.Roles, PersonRole{Role: role.Role.String(), TitleCount: role.Titles})
		}
		return out, nil
	}).WeakETag = true
	Handle(s, "GET /v1/facets", WithProfile, func(r *http.Request, _ None) (Facets, error) {
		params := r.URL.Query()
		q, err := itemQuery(params)
		if err != nil {
			return Facets{}, err
		}
		facet := params.Get("facet")
		var values []db.FacetValue
		if row := params.Get("homeRow"); row != "" {
			values, err = s.db.HomeRowFacets(r.Context(), viewer(r), row, q, facet)
		} else {
			values, err = s.db.Facets(r.Context(), viewer(r), q, facet)
		}
		if err != nil {
			return Facets{}, refuse(err)
		}
		out := Facets{Facet: facet, Values: make([]FacetValue, len(values))}
		for n, v := range values {
			out.Values[n] = FacetValue{Value: v.Value, Label: v.Label, Count: v.Count}
		}
		return out, nil
	}).WeakETag = true
	Handle(s, "GET /v1/home", WithProfile, func(r *http.Request, _ None) (Home, error) {
		// The Customize Home editor asks with hidden=include, to name the rows it can show again.
		withHidden := r.URL.Query().Get("hidden") == "include"
		if !withHidden && r.URL.Query().Get("hidden") != "" {
			return Home{}, ErrField("hidden", `Leave this out, or send "include".`)
		}
		rowLimit := defaultHomeRowLimit
		if raw := r.URL.Query().Get("rowLimit"); raw != "" {
			n, err := strconv.Atoi(raw)
			if err != nil {
				return Home{}, ErrField("rowLimit", "Use a whole number between 1 and 40.")
			}
			rowLimit = min(max(n, 1), defaultHomeRowLimit)
		}
		rows, continuing, err := s.homeRows(r, withHidden, rowLimit)
		if err != nil {
			return Home{}, err
		}
		shown := shownRows(rows)
		if err := s.addRowSummaries(r, shown); err != nil && r.Context().Err() == nil {
			s.log.Warn("Home rows were sent without item summaries", "error", err)
		}
		spotlight, err := s.homeSpotlight(r, continuing)
		return Home{Rows: shown, Spotlight: spotlight}, err
	}).WeakETag = true
	Handle(s, "PUT /v1/items/{id}/state", WithProfile, func(r *http.Request, req StateRequest) (StateReply, error) {
		if req.MadeAgoMs < 0 || req.MadeAgoMs > db.MaxEditAge.Milliseconds() {
			return StateReply{}, ErrField("madeAgoMs", "This must be between 0 and 35 days.")
		}
		edit := db.StateEdit{Watched: req.Watched, PositionMS: req.PositionMs, PositionText: req.Position, Favorite: req.Favorite,
			InList: req.InList, Hidden: req.NotInterested, Rating: req.Rating.Value, ClearRating: req.Rating.Set && req.Rating.Value == nil,
			DismissContinue: req.ContinueDismissed, Ago: time.Duration(req.MadeAgoMs) * time.Millisecond}
		targetID := r.PathValue("id")
		state, undo, err := s.db.SetState(r.Context(), viewer(r), targetID, edit)
		if errors.Is(err, db.ErrNotFound) {
			// A title merged into another since the app learnt its id (an offline device's
			// queued edit): the edit is for the title that remains.
			if kept, merged := s.db.MergedInto(r.Context(), targetID); merged == nil {
				targetID = kept
				state, undo, err = s.db.SetState(r.Context(), viewer(r), kept, edit)
			}
		}
		if err != nil {
			return StateReply{}, refuse(err)
		}
		if state.NewlyWatched {
			s.emitItemWatched(viewer(r), targetID, "manual")
		}
		out := StateReply{ItemState: stateShape(state)}
		if undo != "" {
			out.Undo = &UndoOffer{Token: undo, ExpiresAt: s.now().Add(undoOffered).UTC().Format(time.RFC3339)}
		}
		return out, nil
	})
	Handle(s, "POST /v1/items/state:undo", WithProfile, func(r *http.Request, req UndoRequest) (None, error) {
		err := s.db.UndoState(r.Context(), viewer(r), req.Token)
		if errors.Is(err, db.ErrNotFound) {
			// Used, expired, another profile's, or lost in a restart: all the same to the person.
			return None{}, ErrConflict("undo_expired", "It is too late to undo that.")
		}
		return None{}, err
	})
	// The feed is a stream, not one JSON reply, so it is registered by hand.
	feed := &Route{Pattern: "GET /v1/events", Access: WithProfile, Scope: ScopeRead, ResponseContentType: "text/event-stream"}
	s.routes = append(s.routes, feed)
	s.mux.HandleFunc(feed.Pattern, func(w http.ResponseWriter, r *http.Request) { s.events(w, r, feed) })
}

// homeRows is Home's rows in the profile's order, with the hidden ones when withHidden, and
// the Continue Watching titles the spotlight starts from. The Top Shelf lays out the same rows
// and reads only the ones it shows (see topShelfRows).
func (s *Server) homeRows(r *http.Request, withHidden bool, rowLimit int) ([]HomeRow, []db.Item, error) {
	if rowLimit <= 0 {
		rowLimit = defaultHomeRowLimit
	}
	stored, err := s.db.Preferences(r.Context(), viewer(r).ProfileID, 0)
	if err != nil {
		return nil, nil, err
	}
	hidden := homeHiddenRowSet(stored)
	skipHidden := func(id string) bool {
		return !withHidden && slices.Contains(hidden, id) && !slices.Contains(alwaysOnRows, id)
	}
	home := s.baseHomeRows(skipHidden)
	// Nothing below reads what another read found, so they run side by side. The order
	// here is the order they used to run in, which decides whose failure is answered.
	var (
		moods                           []db.MoodRow
		continuing                      []db.Item
		collections, becauseRows, views []HomeRow
		onNow                           HomeRow
	)
	reads := []func() (err error){func() (err error) { moods, err = s.db.MoodRowsWithLimit(r.Context(), viewer(r), rowLimit); return }}
	reads = append(reads, s.homeRowReadsWithLimit(r, home, "", rowLimit, &continuing)...)
	reads = append(reads,
		func() (err error) { collections, err = s.addedCollectionHomeRowsWithPrefs(r, stored); return },
		func() (err error) { becauseRows, err = s.becauseHomeRows(r, "", rowLimit, skipHidden); return },
		func() (err error) { views, err = s.savedViewRowsWithPrefs(r, stored); return })
	if !skipHidden("on_now") {
		reads = append(reads, func() (err error) { onNow, err = s.initialOnNowHomeRow(r); return })
	}
	if err := sideBySide(reads...); err != nil {
		return nil, nil, err
	}
	home = append(home, collections...)
	home = append(home, moodHomeRows(s, moods)...)
	home = append(home, becauseRows...)
	if !skipHidden("on_now") {
		home = append(home, onNow)
	}
	rows := homeLayoutWithPrefs(stored, append(home, views...), withHidden)
	if err := s.fillViewRowsWithLimit(r, rows, min(rowLimit, viewRowLength)); err != nil {
		return nil, nil, err
	}
	return rows, continuing, nil
}

// browseBy says what a library of each kind can be browsed by. Sorts list the direction each
// starts in. A filter is offered only where that kind of title has the fact. Every list also
// takes the same filters under a parent, a person or a tag.
func browseBy(kind string) ([]View, []Sort, []Filter) {
	sorts := []Sort{{db.SortTitle, "asc"}, {db.SortAdded, "desc"}, {db.SortYear, "desc"}, {db.SortRelease, "desc"}}
	// Then the sorts every kind has, and the ones only video has a fact for.
	ownSorts := []Sort{{db.SortUserRating, "desc"}, {db.SortLastPlayed, "desc"}, {db.SortPlayCount, "desc"}, {db.SortRandom, "asc"}}
	// No sort or filter by critic rating is offered: nothing fills that rating yet.
	videoSorts := append([]Sort{{db.SortDuration, "desc"}, {db.SortCommunityRating, "desc"}, {db.SortResolution, "desc"}}, ownSorts...)
	mine := []Filter{{ID: "watched", Type: "boolean"}, {ID: "inProgress", Type: "boolean"}, {ID: "favorite", Type: "boolean"},
		{ID: "inList", Type: "boolean"}, {ID: "userRating", Type: "number"}, {ID: "lastPlayed", Type: "day"}, {ID: "playCount", Type: "number"}}
	// Any library can hold collections, so every kind is filtered by them.
	filters := append([]Filter{{ID: "genre", Type: "tag"}, {ID: "label", Type: "tag"}, {ID: "collection", Type: "collection"}, {ID: "year", Type: "year"},
		{ID: "added", Type: "day"}, {ID: "available", Type: "boolean"}}, mine...)
	video := []Filter{{ID: "contentRating", Type: "text"}, {ID: "released", Type: "day"}, {ID: "communityRating", Type: "number"},
		{ID: "durationMs", Type: "number"}, {ID: "studio", Type: "tag"},
		{ID: "actor", Type: "person"}, {ID: "director", Type: "person"}, {ID: "writer", Type: "person"},
		{ID: "resolution", Type: "choice", Values: []string{"sd", "720p", "1080p", "4k"}}, {ID: "dynamicRange", Type: "text"},
		{ID: "audioLanguage", Type: "text"}, {ID: "subtitleLanguage", Type: "text"}, {ID: "versions", Type: "number"}}
	// A film or show library's collections are a list of their own (kind=collection); an anime
	// library is browsed as a show library is. A comic library lists its comics and their series.
	switch kind {
	case db.LibraryMovies:
		return []View{{"movie"}, {"collection"}}, append(sorts, videoSorts...), append(filters, video...)
	case db.LibraryShows, db.LibraryAnime:
		return []View{{"show"}, {"episode"}, {"collection"}}, append(append(sorts, videoSorts...), Sort{db.SortLatest, "desc"}),
			append(append(filters, video...), Filter{ID: "network", Type: "tag"})
	case db.LibraryMusic:
		return []View{{"artist"}, {"album"}, {"track"}}, append(append(sorts[:3:3], Sort{db.SortDuration, "desc"}, Sort{db.SortLatest, "desc"}), ownSorts...),
			append(filters, Filter{ID: "artist", Type: "person"}, Filter{ID: "durationMs", Type: "number"})
	case db.LibraryAudiobooks:
		return []View{{"audiobook"}, {"series"}}, append(append(sorts[:3:3], Sort{db.SortDuration, "desc"}), ownSorts...),
			append(filters, Filter{ID: "author", Type: "person"}, Filter{ID: "narrator", Type: "person"}, Filter{ID: "durationMs", Type: "number"})
	}
	reading := []View{{"book"}, {"series"}}
	if kind == db.LibraryComics {
		reading = []View{{"comic"}, {"series"}}
	} else {
		filters = append(filters, Filter{ID: "wordCount", Type: "number"})
	}
	return reading, append(sorts[:3:3], ownSorts...), append(filters, Filter{ID: "author", Type: "person"},
		Filter{ID: "publication", Type: "choice", Values: []string{"book", "magazine", "newspaper"}})
}

// defaultOrder is the direction a sort starts in when the request does not say.
var defaultOrder = map[string]bool{db.SortAdded: true, db.SortYear: true, db.SortRelease: true, db.SortDuration: true,
	db.SortCommunityRating: true, db.SortCriticRating: true, db.SortUserRating: true, db.SortLastPlayed: true, db.SortPlayCount: true,
	db.SortResolution: true, db.SortLatest: true, db.SortPopular: true, db.SortFileSize: true}

func boolParam(query url.Values, name string) (*bool, error) {
	switch query.Get(name) {
	case "":
		return nil, nil
	case "true":
		yes := true
		return &yes, nil
	case "false":
		no := false
		return &no, nil
	}
	return nil, ErrField(name, "Use true or false.")
}

func limitParam(query url.Values) (int, error) {
	if query.Get("limit") == "" {
		return 0, nil
	}
	limit, err := strconv.Atoi(query.Get("limit"))
	if err != nil || limit < 1 {
		return 0, ErrField("limit", "Use a whole number of at least 1.")
	}
	return limit, nil // a limit above the largest page is served as the largest page
}

// itemQuery reads the parameters GET /v1/items and GET /v1/facets share. A parameter the
// server does not know is ignored.
func itemQuery(query url.Values) (db.ItemQuery, error) {
	q := db.ItemQuery{Library: query.Get("library"), Parent: query.Get("parent"), Sort: query.Get("sort"), Cursor: query.Get("cursor"), List: query.Get("list"),
		Collection: query.Get("collection"), Series: query.Get("series")}
	if name := query.Get("publication"); name != "" {
		p, ok := db.ParsePublication(name)
		if !ok {
			return q, ErrField("publication", "Use book, magazine or newspaper.")
		}
		q.Publication = &p
	}
	// A filter may be sent more than once, and each time as "v", "v1,v2", or with how its
	// values combine in front: "any:v1,v2", "all:v1,v2", "none:v1,v2". A value that holds
	// a comma goes in the body of POST /v1/items/query instead.
	for _, field := range db.ConditionFields {
		for _, text := range query[field] {
			if text == "" {
				continue
			}
			c := db.Condition{Field: field, Mode: db.ModeAny}
			for _, mode := range []string{db.ModeAny, db.ModeAll, db.ModeNone} {
				if rest, ok := strings.CutPrefix(text, mode+":"); ok {
					c.Mode, text = mode, rest
					break
				}
			}
			c.Values = strings.Split(text, ",")
			// "tag" and "person" alone, with one value, are what the list is of: a genre's
			// page, a person's titles. Then nothing else needs to scope it.
			if single := c.Mode == db.ModeAny && len(c.Values) == 1 && len(query[field]) == 1; single && field == "tag" {
				q.Tag = c.Values[0]
			} else if single && field == "person" {
				q.Person = c.Values[0]
			} else {
				q.Conditions = append(q.Conditions, c)
			}
		}
	}
	if role := query.Get("role"); role != "" {
		// One group of a person's page.
		parsed, ok := db.ParseCreditRole(role)
		if !ok || q.Person == "" {
			return q, ErrField("role", "Use role with one person, and a credit role such as actor or director.")
		}
		q.PersonRole = parsed
	}
	if group := query.Get("creditGroup"); group != "" {
		if group != "crew" && group != "acting" || q.Person == "" || q.PersonRole != 0 {
			return q, ErrField("creditGroup", "Use creditGroup=acting or crew with one person and without role.")
		}
		q.PersonGroup = group
	}
	for _, name := range strings.FieldsFunc(query.Get("kind"), func(r rune) bool { return r == ',' }) {
		kind, ok := db.ParseItemKind(name)
		if !ok {
			return q, ErrField("kind", fmt.Sprintf("%q is not a kind of item.", name))
		}
		q.Kinds = append(q.Kinds, kind)
	}
	var err error
	if q.Watched, err = boolParam(query, "watched"); err != nil {
		return q, err
	}
	if q.Favorite, err = boolParam(query, "favorite"); err != nil {
		return q, err
	}
	if q.InList, err = boolParam(query, "inList"); err != nil {
		return q, err
	}
	if q.Limit, err = limitParam(query); err != nil {
		return q, err
	}
	if at := query.Get("at"); at != "" {
		if q.At, err = strconv.Atoi(at); err != nil || q.At < 0 {
			return q, ErrField("at", "Use a position in the list, counting from 0.")
		}
		if q.At > db.MaxAtOffset {
			return q, ErrField("at", "Use a position at or below 50,000, or page with cursor.")
		}
	}
	switch query.Get("order") {
	case "":
		q.Desc = defaultOrder[q.Sort]
	case "desc":
		q.Desc = true
	case "asc":
	default:
		return q, ErrField("order", "Use asc or desc.")
	}
	total, err := boolParam(query, "total")
	if err != nil {
		return q, err
	}
	q.WithTotal = total != nil && *total
	for _, name := range strings.FieldsFunc(query.Get("include"), func(r rune) bool { return r == ',' }) {
		switch name {
		case "externalIds":
			q.WithExternalIDs = true
		default:
			return q, ErrField("include", `Use "externalIds".`)
		}
	}
	return q, nil
}

// undoOffered is how long an app is told it may undo a show or season mark. The server keeps
// the data for twice as long.
const undoOffered = db.UndoLifetime / 2

// feedsPerSignIn is how many change feeds one sign-in may hold open. An app needs one; a
// browser with several tabs shares a sign-in. One more than this closes the oldest.
const feedsPerSignIn = 4

// logFeedsPerCaller is how many live admin log streams one caller may hold open at once.
const logFeedsPerCaller = 2

// feeds tracks the open change feeds of each sign-in, oldest first, and fans out
// policy-change wakeups (such as SignInFromOutside switching to owner-only).
type feeds struct {
	mu   sync.Mutex
	next int
	open map[string][]feed
	wake chan struct{}
}

func (f *feeds) nextWake() <-chan struct{} {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.wake == nil {
		f.wake = make(chan struct{})
	}
	return f.wake
}

func (f *feeds) notify() {
	f.mu.Lock()
	if f.wake != nil {
		close(f.wake)
		f.wake = make(chan struct{})
	}
	f.mu.Unlock()
}

type feed struct {
	id    int
	close context.CancelFunc
}

func feedCallerKey(prefix string, c Caller) string {
	switch {
	case c.SessionID != 0:
		return fmt.Sprintf("%ssession %d", prefix, c.SessionID)
	case c.Key && c.KeyID != 0:
		return fmt.Sprintf("%skey %d", prefix, c.KeyID)
	case c.ProfileID != 0:
		return fmt.Sprintf("%sprofile %d", prefix, c.ProfileID)
	default:
		return fmt.Sprintf("%suser %d", prefix, c.UserID)
	}
}

// join registers a feed and returns its context, which ends when the request does or when
// newer feeds of the same sign-in push it out, and a function to call when the feed ends.
func (f *feeds) join(ctx context.Context, c Caller) (context.Context, func()) {
	return f.joinWithCap(ctx, feedCallerKey("", c), feedsPerSignIn)
}

// joinLog registers an admin log SSE stream capped per caller.
func (f *feeds) joinLog(ctx context.Context, c Caller) (context.Context, func()) {
	return f.joinWithCap(ctx, feedCallerKey("log:", c), logFeedsPerCaller)
}

func (f *feeds) joinWithCap(ctx context.Context, key string, cap int) (context.Context, func()) {
	ctx, cancel := context.WithCancel(ctx)
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.open == nil {
		f.open = map[string][]feed{}
	}
	if list := f.open[key]; len(list) >= cap {
		list[0].close()
		f.open[key] = list[1:]
	}
	f.next++
	id := f.next
	f.open[key] = append(f.open[key], feed{id, cancel})
	return ctx, func() {
		cancel()
		f.mu.Lock()
		defer f.mu.Unlock()
		f.open[key] = slices.DeleteFunc(f.open[key], func(other feed) bool { return other.id == id })
		if len(f.open[key]) == 0 {
			delete(f.open, key)
		}
	}
}

// How the change feed behaves. An app reconnects with the id of the last event it saw.
// Streams wake up directly from commits that added a change or touched an account, from
// livefeed publishes meant for them, and from remote-access policy changes; eventsFallback is
// a slow safety tick for clock-only transitions such as viewing-hours boundaries.
var (
	eventsFallback  = 15 * time.Second
	eventsHeartbeat = 20 * time.Second
	eventsLifetime  = 10 * time.Minute
)

const (
	eventsBurst   = 500 // more changes than this at once are sent as one "read everything again"
	eventsPerPoll = 20  // more item changes than this in one look are sent as one event per library
)

// eventCallerStillAllowed re-checks session/key revocation, disabled/inactive accounts,
// home-only / viewing-hours limits, and owner-only away policy while an event stream is open.
func (s *Server) eventCallerStillAllowed(ctx context.Context, r *http.Request, c Caller) bool {
	if c.Key {
		if c.KeyID <= 0 {
			return false
		}
		if _, ok, err := s.db.KeyStillActive(ctx, c.KeyID, c.UserID, c.ProfileID, s.now()); err != nil || !ok {
			return false
		}
	} else if c.SessionID != 0 && s.db.TokenRefused(c.SessionID, c.Stamp) {
		return false
	}
	if err := s.db.AccountOpen(ctx, c.UserID, s.fromHome(r), s.now()); err != nil {
		return false
	}
	if err := s.refuseNonOwnerAway(r.WithContext(ctx), c.UserID); err != nil {
		return false
	}
	return true
}

// events is GET /v1/events: a server-sent event stream. A "change" event names one thing to
// read again and never carries it. A "resync" event means read again everything on screen;
// it is sent to an app whose cursor is older than the oldest change kept, and in place of a
// burst too large to be worth listing, such as a library import. Every event has an id, and
// that id is the cursor to reconnect with (as Last-Event-ID or ?cursor=).
func (s *Server) events(w http.ResponseWriter, r *http.Request, route *Route) {
	r, err := s.admit(r, route)
	if err != nil {
		s.writeError(w, r, err)
		return
	}
	c := CallerFrom(r.Context())
	if err := s.db.AccountOpen(r.Context(), c.UserID, s.fromHome(r), s.now()); err != nil {
		if errors.Is(err, db.ErrAccountUnavailable) {
			s.writeError(w, r, refusal(http.StatusForbidden, "account_unavailable", "This account is turned off.", false))
			return
		}
		s.writeError(w, r, err)
		return
	}
	ctx, leave := s.feeds.join(r.Context(), c)
	defer leave()
	v := viewer(r)
	cursor, given := r.Header.Get("Last-Event-ID"), true
	if cursor == "" {
		cursor = r.URL.Query().Get("cursor")
	}
	after, live, err := parseCursor(cursor)
	if cursor == "" {
		// A new reader starts from now: it has just read what it shows.
		given = false
		if after, err = s.db.ChangesHead(ctx); err != nil {
			s.writeError(w, r, err)
			return
		}
		live = s.live.Now()
	} else if err != nil {
		s.writeError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	flusher, _ := w.(http.Flusher)
	// Something at once on every connect, a reconnect with a cursor included: apps count a stream
	// that says nothing for ten seconds as broken, and the first heartbeat is twenty away.
	fmt.Fprint(w, ": connected\n\n")
	send := func(id int64, event string, data any) {
		raw, _ := json.Marshal(data)
		fmt.Fprintf(w, "id: %s\nevent: %s\ndata: %s\n\n", feedCursor(id, live), event, raw)
	}
	if !given {
		// Tells the app where it starts, so its first reconnect has a cursor.
		send(after, "ready", struct{}{})
	}
	fallback, heartbeat, end := time.NewTicker(eventsFallback), time.NewTicker(eventsHeartbeat), time.NewTimer(eventsLifetime)
	defer fallback.Stop()
	defer heartbeat.Stop()
	defer end.Stop()
	for {
		// Capture wakeup channels before reading state so no commit, publish, or policy
		// change occurring during this iteration can be missed.
		dbWake, accountWake := s.db.NextChange(), s.db.NextAccountChange()
		liveWake, profileWake := s.live.Next(v.UserID, v.ProfileID)
		policyWake := s.feeds.nextWake()
		looked := time.Now()
		if !s.eventCallerStillAllowed(ctx, r, c) {
			return
		}
		events, next, reread, err := s.db.Events(ctx, v, after, eventsBurst)
		if err != nil {
			return
		}
		dbResync := reread || next-after >= eventsBurst
		memory, nextLive, lost := s.live.After(v.UserID, v.ProfileID, live)
		if dbResync || lost {
			// Coalesce simultaneous DB reread/burst and livefeed loss into one resync.
			if next, err = s.db.ChangesHead(ctx); err != nil {
				return
			}
			after = next
			live = nextLive
			send(after, "resync", struct{}{})
		} else {
			// During an import items change faster than a screen should redraw. Then the
			// feed says once per library that its lists changed, instead of naming every item.
			items, libraries := 0, map[string]int64{}
			for _, e := range events {
				if e.Topic == db.TopicItem {
					items++
					libraries[e.LibraryID] = e.ID
				}
			}
			for _, e := range events {
				switch {
				case e.Topic != db.TopicItem || items <= eventsPerPoll:
					send(e.ID, "change", Event{Topic: e.Topic.String(), Op: e.Op.String(), ID: e.PublicID, LibraryID: e.LibraryID})
				case libraries[e.LibraryID] == e.ID:
					send(e.ID, "change", Event{Topic: db.TopicLibrary.String(), Op: db.OpUpdated.String(), LibraryID: e.LibraryID})
				}
			}
			after = next
			// Then what lives only in memory, in the order it happened.
			for _, e := range memory {
				live = e.Seq
				send(after, "change", Event{Topic: e.Topic, Op: e.Op, ID: e.ID})
			}
			live = nextLive
		}
		if flusher != nil {
			flusher.Flush()
		}
		gather := false
	wait:
		for {
			select {
			case <-ctx.Done():
				return
			case <-s.stopping:
				return
			case <-end.C:
				return
			case <-dbWake:
				gather = true
				break wait
			case <-liveWake:
				gather = true
				break wait
			case <-profileWake:
				gather = true
				break wait
			case <-accountWake:
				break wait
			case <-policyWake:
				break wait
			case <-fallback.C:
				break wait
			case <-heartbeat.C:
				if !s.eventCallerStillAllowed(ctx, r, c) {
					return
				}
				fmt.Fprint(w, ": still here\n\n")
				if flusher != nil {
					flusher.Flush()
				}
			}
		}
		if gather && !s.gatherEvents(ctx, looked, accountWake, policyWake) {
			return
		}
	}
}

// A feed's cursor is where the reader is in the database's changes and, after a dot, in what
// lives only in memory (see livefeed). A cursor without the second part, or with one from
// before a restart, gets a "resync" for the memory part.
func parseCursor(text string) (changes, live int64, err error) {
	if text == "" {
		return 0, 0, nil
	}
	head, tail, dotted := strings.Cut(text, ".")
	changes, err = strconv.ParseInt(head, 10, 64)
	if err == nil && dotted {
		live, err = strconv.ParseInt(tail, 10, 64)
	}
	if err != nil || changes < 0 || live < 0 {
		return 0, 0, ErrField("cursor", "This cursor does not belong to this feed.")
	}
	return changes, live, nil
}

func feedCursor(changes, live int64) string {
	return strconv.FormatInt(changes, 10) + "." + strconv.FormatInt(live, 10)
}

// moodRowTitle names a mood row from the tag's row label: "cozy stories" is "Cozy stories for you".
func moodRowTitle(label string) string {
	first, size := utf8.DecodeRuneInString(label)
	return string(unicode.ToUpper(first)) + label[size:] + " for you"
}

// because is a mood row's line saying which titles it comes from, and whether the profile
// watched them or only liked them: "Because you watched Babe and liked Ponyo".
func because(from []db.MoodReason) string {
	line := ""
	for n, r := range from {
		verb := "liked"
		if r.Watched {
			verb = "watched"
		}
		switch {
		case n == 0:
			line = "Because you " + verb + " " + r.Item.Title
		case r.Watched == from[0].Watched:
			line += " and " + r.Item.Title
		default:
			line += " and " + verb + " " + r.Item.Title
		}
	}
	return line
}

// shownRows leaves out a row with nothing in it, so an app never draws an empty shelf. A hidden
// row sent to the Customize Home editor has no items and is always sent, and so is a deferred
// saved-view row, whose titles the app reads itself.
// authorsRow is a library's first authors by name, the start of its Authors tab.
func (s *Server) authorsRow(r *http.Request, library string) (HomeRow, error) {
	row := HomeRow{ID: "authors", Title: "Authors", Shape: "circle", Items: []Item{}}
	page, err := s.db.People(r.Context(), viewer(r), library, "author", "", 40, false)
	for _, p := range page.People {
		row.People = append(row.People, Person{ID: p.PublicID, Name: p.Name, Images: s.personImages(p.PublicID, p.Images), TitleCount: &p.Titles})
	}
	return row, err
}

func shownRows(rows []HomeRow) []HomeRow {
	out := []HomeRow{}
	for _, row := range rows {
		if len(row.Items) > 0 || len(row.People) > 0 || row.Live != nil && len(row.Live.Channels) > 0 || row.Hidden || row.Deferred {
			out = append(out, row)
		}
	}
	return out
}
