package api

import (
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/searchtext"
)

// The shapes and routes of search. A search matches whole words and the beginnings of words
// in titles and names, ignoring case, accents and punctuation; it does not correct typing
// mistakes. Nothing the caller's profile may not see is in a result or in a count.

// SearchResults is the answer of GET /v1/search: the groups in the order to show them.
type SearchResults struct {
	Groups []SearchGroup `json:"groups"`
	// TopResult is the one result to show above the groups, when every kind is asked for and
	// one title clearly is what was typed. It is one of the results in Groups.
	TopResult *SearchTopResult `json:"topResult,omitempty"`
}

// SearchTopResult is a movie, show, artist, album or audiobook (Item) or a person (Person).
type SearchTopResult struct {
	Kind   string  `json:"kind"`
	Item   *Item   `json:"item,omitempty"`
	Person *Person `json:"person,omitempty"`
}

// SearchGroup is the results of one kind: "movie", "show", "episode", "person", "artist",
// "album", "track", "audiobook" or "book". People is filled for "person" and Items for every
// other kind; an item carries Parent and Root, so an episode says which show it is from.
//
// Total is how many results of this kind there are. It is present on a first page, for every
// kind, and absent on later pages. It is exact for every kind of title. Only the "person"
// group of a profile with restrictions can have TotalIsMinimum true: the server stops
// checking who may be seen at 2,000 matching people and says "at least this many". NextCursor is present while the kind has more results; send
// it back with the same q, kind, sort and order.
type SearchGroup struct {
	Kind           string   `json:"kind"`
	Total          *int     `json:"total,omitempty"`
	TotalIsMinimum bool     `json:"totalIsMinimum,omitempty"`
	Items          []Item   `json:"items,omitempty"`
	People         []Person `json:"people,omitempty"`
	// Channels is filled for "channel", the Live TV group, last and only for a profile allowed
	// Live TV.
	Channels   []LiveChannel `json:"channels,omitempty"`
	NextCursor string        `json:"nextCursor,omitempty"`
}

// SearchSuggestions is the answer of GET /v1/search/suggestions.
type SearchSuggestions struct {
	Items []SearchSuggestion `json:"items"`
}

// SearchSuggestion is a title or a name to offer under the search field. Kind is an item
// kind or "person"; ID opens it.
type SearchSuggestion struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Title string `json:"title"`
}

// SearchHistory is the answer of GET /v1/search/history: the profile's recent searches,
// newest first, or none when the profile has turned remembering them off.
type SearchHistory struct {
	Items []SearchHistoryEntry `json:"items"`
}

// SearchHistoryEntry is one recent search.
type SearchHistoryEntry struct {
	Query string `json:"query"`
}

// searchRefusal is the answer while the index is being built: try again shortly.
func searchRefusal(err error) error {
	if errors.Is(err, db.ErrSearchUnavailable) {
		e := refusal(http.StatusServiceUnavailable, "search_unavailable", "Search is getting ready. Try again in a moment.", true)
		e.RetryAfterMs = (2 * time.Second).Milliseconds()
		return e
	}
	return refuse(err)
}

func (s *Server) searchRoutes() {
	s.genreRoutes()
	// q is what was typed. With no kind, every group comes with its first results (limit, 12
	// by default, at most 40). With kind, that group comes a page at a time (cursor, limit),
	// best match first or by sort (title; for titles also year or added) and order (asc,
	// desc). record=true, sent when the person presses Enter or opens a result, also puts the
	// search at the top of the profile's recent searches.
	Handle(s, "GET /v1/search", WithProfile, func(r *http.Request, _ None) (SearchResults, error) {
		query := r.URL.Query()
		q := db.SearchQuery{Library: query.Get("library"), Text: query.Get("q"), Kind: query.Get("kind"), Sort: query.Get("sort"), Cursor: query.Get("cursor")}
		var err error
		if q.Limit, err = limitParam(query); err != nil {
			return SearchResults{}, err
		}
		switch query.Get("order") {
		case "":
			q.Desc = defaultOrder[q.Sort]
		case "desc":
			q.Desc = true
		case "asc":
		default:
			return SearchResults{}, ErrField("order", "Use asc or desc.")
		}
		record, err := boolParam(query, "record")
		if err != nil {
			return SearchResults{}, err
		}
		remember := func() error {
			if record != nil && *record && q.Cursor == "" {
				return s.db.RememberSearch(r.Context(), viewer(r), q.Text)
			}
			return nil
		}
		if q.Kind == liveSearchKind {
			// For a profile not allowed Live TV the group does not exist, and the search below
			// refuses it as any unknown kind is refused.
			if group, ok, err := s.searchChannels(r, q); ok || err != nil {
				if err != nil {
					return SearchResults{}, err
				}
				return SearchResults{Groups: []SearchGroup{group}}, remember()
			}
		}
		found, err := s.db.Search(r.Context(), viewer(r), q)
		if err != nil {
			return SearchResults{}, searchRefusal(err)
		}
		if err := remember(); err != nil {
			return SearchResults{}, err
		}
		out := SearchResults{Groups: make([]SearchGroup, len(found.Groups))}
		for n, g := range found.Groups {
			group := SearchGroup{Kind: g.Kind, TotalIsMinimum: g.TotalIsMinimum, NextCursor: g.NextCursor}
			if g.Counted {
				group.Total = &g.Total
			}
			for _, item := range g.Items {
				shape := s.itemShape(item)
				shape.Parent, shape.Root = refShape(found.Above, item.ParentPublicID), refShape(found.Above, item.RootPublicID)
				group.Items = append(group.Items, shape)
			}
			for _, p := range g.People {
				group.People = append(group.People, Person{ID: p.PublicID, Name: p.Name, Images: s.personImages(p.PublicID, p.Images)})
			}
			out.Groups[n] = group
		}
		// The channel group comes last: with its first results when every group is asked for,
		// and with only its count on the first page of another kind, as every group does.
		if q.Cursor == "" {
			all := q
			all.Kind, all.Sort, all.Desc = "", "", false
			if group, ok, err := s.searchChannels(r, all); err != nil {
				return SearchResults{}, err
			} else if ok {
				if q.Kind != "" {
					group.Channels, group.NextCursor = nil, ""
				}
				out.Groups = append(out.Groups, group)
			}
		}
		if q.Kind == "" {
			out.TopResult = topResult(q.Text, out.Groups)
		}
		return out, nil
	})
	// The few best titles and names for what has been typed so far (q), matching in the
	// title or name only. limit is 8 by default and at most 20.
	Handle(s, "GET /v1/search/suggestions", WithProfile, func(r *http.Request, _ None) (SearchSuggestions, error) {
		limit, err := limitParam(r.URL.Query())
		if err != nil {
			return SearchSuggestions{}, err
		}
		found, err := s.db.SearchSuggestions(r.Context(), viewer(r), r.URL.Query().Get("q"), limit)
		if err != nil {
			return SearchSuggestions{}, searchRefusal(err)
		}
		out := SearchSuggestions{Items: make([]SearchSuggestion, len(found))}
		for n, sug := range found {
			out.Items[n] = SearchSuggestion{ID: sug.PublicID, Kind: sug.Kind, Title: sug.Title}
		}
		return out, nil
	}).WeakETag = true
	Handle(s, "GET /v1/search/history", WithProfile, func(r *http.Request, _ None) (SearchHistory, error) {
		history, err := s.db.SearchHistory(r.Context(), viewer(r))
		out := SearchHistory{Items: make([]SearchHistoryEntry, len(history))}
		for n, query := range history {
			out.Items[n] = SearchHistoryEntry{Query: query}
		}
		return out, err
	})
	// Clears the recent searches, or with query=<text> removes that one.
	Handle(s, "DELETE /v1/search/history", WithProfile, func(r *http.Request, _ None) (None, error) {
		return None{}, s.db.ForgetSearches(r.Context(), viewer(r), r.URL.Query().Get("query"))
	})
}

// topKinds are the kinds a Top result can be: things with a page of their own.
var topKinds = map[string]bool{"movie": true, "show": true, "artist": true, "album": true, "audiobook": true, "person": true}

// topResult picks, from the results already found for this profile, the one title that equals
// what was typed or, from three characters, the only one that begins with those whole words.
// Two candidates give none: a block that guesses wrong is worse than none.
func topResult(typed string, groups []SearchGroup) *SearchTopResult {
	plain := func(text string) string {
		words, _ := searchtext.Words(text)
		return strings.Join(words, " ")
	}
	words := plain(typed)
	if utf8.RuneCountInString(words) < 2 {
		return nil
	}
	var exact, starts []*SearchTopResult
	consider := func(title string, found *SearchTopResult) {
		if title = plain(title); title == words {
			exact = append(exact, found)
		} else if utf8.RuneCountInString(words) >= 3 && strings.HasPrefix(title, words+" ") {
			starts = append(starts, found)
		}
	}
	for _, g := range groups {
		if !topKinds[g.Kind] {
			continue
		}
		for n := range g.Items {
			consider(g.Items[n].Title, &SearchTopResult{Kind: g.Kind, Item: &g.Items[n]})
		}
		for n := range g.People {
			consider(g.People[n].Name, &SearchTopResult{Kind: g.Kind, Person: &g.People[n]})
		}
	}
	switch {
	case len(exact) == 1:
		return exact[0]
	case len(exact) == 0 && len(starts) == 1:
		return starts[0]
	}
	return nil
}

func refShape(above map[string]db.ItemRef, id string) *ItemRef {
	ref, ok := above[id]
	if !ok {
		return nil
	}
	return &ItemRef{ID: ref.PublicID, Kind: ref.Kind.String(), Title: ref.Title, Index: ref.Index}
}
