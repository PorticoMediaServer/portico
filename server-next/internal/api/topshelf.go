package api

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// The Apple TV Top Shelf (definition 05-browse rule 45a; decision, Justin 18 Nov 2026, A13):
// the signed-in profile's Continue Watching, with progress, and its next Home row, posters
// only, at most 10 of each, only titles the profile may see. The tvOS extension that draws it
// runs while nobody is using the app and holds no sign-in, so the app gives it a feed token.

// TopShelfTokenRequest names the installation asking; it must be the one the sign-in is on.
type TopShelfTokenRequest struct {
	InstallationID string `json:"installationId"`
}

// TopShelfToken reads GET /v1/topshelf, and nothing else, for one sign-in on one profile. It
// stops working when that sign-in ends or chooses another profile. ExpiresAt is when the
// sign-in ends if it is not renewed; the app asks for a new token before then.
type TopShelfToken struct {
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expiresAt"`
	FeedURL   string    `json:"feedUrl"`
}

// TopShelf is the shelf: Continue Watching first, then the next Home row, each left out
// when it has nothing to show.
type TopShelf struct {
	Sections []TopShelfSection `json:"sections"`
}

// TopShelfSection is one row of the shelf, named as Home names it.
type TopShelfSection struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	// TitleText.Code is the key the extension translates the title by; an unknown key shows Title.
	TitleText TopShelfText    `json:"titleText"`
	Entries   []TopShelfEntry `json:"entries"`
}

// TopShelfText is a row title's translation key.
type TopShelfText struct {
	Code string `json:"code"`
}

// TopShelfEntry is one poster. DisplayURL opens the title in the app and PlayURL plays it.
type TopShelfEntry struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	ShowTitle string `json:"showTitle,omitempty"`
	// ImageURL is the poster: an episode's is its show's.
	ImageURL        string `json:"imageUrl"`
	DisplayURL      string `json:"displayUrl"`
	PlayURL         string `json:"playUrl,omitempty"`
	ProgressPercent int    `json:"progressPercent,omitempty"`
}

type topShelfClaim struct {
	Session int64 `json:"s"`
	Profile int64 `json:"p"`
}

const topShelfMost = 10

// topShelfTitleCodes are the extension's own keys for the rows whose titles never change.
var topShelfTitleCodes = map[string]string{"continue": "home.row.continueWatching", "recently_added": "home.row.recentlyAdded",
	"popular": "home.row.popularOnServer", "trending": "home.row.trending"}

func (s *Server) topShelfRoutes() {
	token := Handle(s, "POST /v1/topshelf/token", WithProfile, func(r *http.Request, req TopShelfTokenRequest) (TopShelfToken, error) {
		c := CallerFrom(r.Context())
		st, err := s.db.SessionState(r.Context(), c.SessionID, s.now())
		if errors.Is(err, db.ErrNotFound) {
			return TopShelfToken{}, errSignInEnded()
		}
		if err != nil {
			return TopShelfToken{}, err
		}
		if req.InstallationID != st.InstallationID {
			return TopShelfToken{}, ErrField("installationId", "Send the id of the app this sign-in is on.")
		}
		return TopShelfToken{Token: s.tokens.Remember("topshelf", topShelfClaim{Session: st.ID, Profile: st.ProfileID}),
			ExpiresAt: st.ExpiresAt.UTC(), FeedURL: "/v1/topshelf"}, nil
	})
	// A key or personal token never makes one: the shelf belongs to a device's sign-in.
	token.Scope = ScopeSession
	// The feed token is not a sign-in, so the route checks it itself, as sign-out does.
	Handle(s, "GET /v1/topshelf", Public, s.topShelf)
}

func (s *Server) topShelf(r *http.Request, _ None) (TopShelf, error) {
	var claim topShelfClaim
	bearer, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !s.tokens.Recall("topshelf", bearer, &claim) {
		return TopShelf{}, ErrUnauthorized()
	}
	st, err := s.db.SessionState(r.Context(), claim.Session, s.now())
	if errors.Is(err, db.ErrNotFound) || err == nil && st.ProfileID != claim.Profile {
		return TopShelf{}, errSignInEnded()
	}
	if err != nil {
		return TopShelf{}, err
	}
	c := claimsOf(st)
	if err := s.refuseNonOwnerAway(r, c.UserID); err != nil {
		return TopShelf{}, err
	}
	// Home-only and viewing hours, as for a sign-in: the reason is answered and the token keeps.
	if err := s.db.AccountOpen(r.Context(), c.UserID, s.fromHome(r), s.now()); err != nil {
		return TopShelf{}, err
	}
	r = r.WithContext(context.WithValue(r.Context(), callerKey, Caller{SessionID: c.SessionID, UserID: c.UserID, ProfileID: c.ProfileID,
		Role: c.Role, Manage: c.Manage}))
	rows, read, err := s.topShelfRows(r)
	if err != nil {
		return TopShelf{}, err
	}
	out := TopShelf{Sections: []TopShelfSection{}}
	seen := map[string]bool{}
	// Continue Watching, then the first other row with something new to show. The other
	// Continue rows are songs and books, which the shelf does not hold.
	add := func(n int) (bool, error) {
		if err := read(n); err != nil {
			return false, err
		}
		section, err := s.topShelfSection(r, rows[n], seen)
		if err == nil && len(section.Entries) > 0 {
			out.Sections = append(out.Sections, section)
		}
		return len(section.Entries) > 0, err
	}
	for n := range rows {
		if rows[n].ID == "continue" {
			if _, err := add(n); err != nil {
				return TopShelf{}, err
			}
		}
	}
	for n := range rows {
		if strings.HasPrefix(rows[n].ID, "continue") {
			continue
		}
		if added, err := add(n); added || err != nil {
			return out, err
		}
	}
	return out, nil
}

// topShelfRows are Home's rows in the profile's order, as homeRows lays them out, and a read
// that fills the row at a place in them. The shelf shows Continue Watching and one more row,
// so it reads a row's titles only when it reaches the row: a profile whose second row has
// something to show costs two rows' reads, not all of Home's. The mood rows come with their
// titles, which is one read for all of them. On now holds channels and never titles, so the
// shelf leaves it out.
func (s *Server) topShelfRows(r *http.Request) ([]HomeRow, func(n int) error, error) {
	stored, err := s.db.Preferences(r.Context(), viewer(r).ProfileID, 0)
	if err != nil {
		return nil, nil, err
	}
	hidden := homeHiddenRowSet(stored)
	skipHidden := func(id string) bool { return slices.Contains(hidden, id) && !slices.Contains(alwaysOnRows, id) }
	home := s.baseHomeRows(skipHidden)
	base, seeds := map[string]bool{}, map[string]int64{}
	for _, row := range home {
		base[row.ID] = true
	}
	var (
		moods                           []db.MoodRow
		collections, becauseRows, views []HomeRow
		from                            []int64
	)
	err = sideBySide(
		func() (err error) { moods, err = s.db.MoodRows(r.Context(), viewer(r)); return },
		func() (err error) { collections, err = s.addedCollectionHomeRowsWithPrefs(r, stored); return },
		func() (err error) { becauseRows, from, err = s.becauseSeedRows(r, "", skipHidden); return },
		func() (err error) { views, err = s.savedViewRowsWithPrefs(r, stored); return })
	if err != nil {
		return nil, nil, err
	}
	for n, row := range becauseRows {
		seeds[row.ID] = from[n]
	}
	home = append(home, collections...)
	home = append(home, moodHomeRows(s, moods)...)
	home = append(home, becauseRows...)
	rows := homeLayoutWithPrefs(stored, append(home, views...), false)
	filled := 0
	return rows, func(n int) error {
		row := &rows[n]
		if seed, ok := seeds[row.ID]; ok {
			return s.becausePage(r, row, seed)
		}
		if base[row.ID] {
			_, err := s.firstHomePage(r, row, "")
			return err
		}
		// A saved view or a collection: Home fills the first few of these, so the shelf does.
		if !row.Deferred || filled == filledViewRows {
			return nil
		}
		filled++
		return s.fillViewRows(r, rows[n:n+1])
	}, nil
}

// topShelfSection is a Home row's first ten titles with a poster that are not already on the shelf.
func (s *Server) topShelfSection(r *http.Request, row HomeRow, seen map[string]bool) (TopShelfSection, error) {
	section := TopShelfSection{ID: row.ID, Title: row.Title, TitleText: TopShelfText{Code: topShelfTitleCodes[row.ID]}, Entries: []TopShelfEntry{}}
	if section.TitleText.Code == "" {
		section.TitleText.Code = row.ID
	}
	posters, err := s.topShelfShowPosters(r, row.Items)
	if err != nil {
		return section, err
	}
	for _, item := range row.Items {
		if len(section.Entries) == topShelfMost {
			break
		}
		poster := item.Images["poster"]
		if poster == "" && item.Kind == "episode" {
			poster = posters[item.RootID]
		}
		if seen[item.ID] || poster == "" {
			continue
		}
		seen[item.ID] = true
		entry := TopShelfEntry{ID: item.ID, Title: item.Title, ShowTitle: item.RootTitle, ImageURL: poster, DisplayURL: "portico://item/" + item.ID}
		if item.Kind == "movie" || item.Kind == "episode" {
			entry.PlayURL = "portico://play/" + item.ID
		}
		if row.ID == "continue" && item.DurationMs > 0 {
			entry.ProgressPercent = int(min(100, item.State.PositionMs*100/item.DurationMs))
		}
		section.Entries = append(section.Entries, entry)
	}
	return section, nil
}

// topShelfShowPosters are the posters of the shows of a row's episodes, which have only a
// still of their own, read together. A show the profile may not see has none, and its
// episodes are left off the shelf.
func (s *Server) topShelfShowPosters(r *http.Request, items []Item) (map[string]string, error) {
	var shows []string
	for _, item := range items {
		if item.Kind == "episode" && item.Images["poster"] == "" && item.RootID != "" && !slices.Contains(shows, item.RootID) {
			shows = append(shows, item.RootID)
		}
	}
	posters := map[string]string{}
	if len(shows) == 0 {
		return posters, nil
	}
	found, err := s.db.ItemCards(r.Context(), viewer(r), shows)
	if err != nil {
		return nil, err
	}
	for id, show := range found {
		posters[id] = s.itemImages(show)["poster"]
	}
	return posters, nil
}
