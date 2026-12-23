package metadata

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/contentrating"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/scan"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
)

// Service gives titles their details from the providers it is handed.
type Service struct {
	DB *db.DB
	// Scans reuses the library scanner for file-backed metadata refreshes.
	Scans *scan.Manager
	// Providers are the online sources by Name. Use replaces one while the server runs (the
	// owner's own TMDB key replacing Portico's); read them through provider.
	Providers map[string]Provider
	// Settings holds the owner's switches (Document); nil uses their defaults.
	Settings *settings.Settings
	// Lyrics is the lyrics provider, or nil.
	Lyrics LyricsProvider
	// Pictures keeps the provider's pictures the server fetches; nil fetches none.
	Pictures PictureStore
	// SubtitleDir is the folder in the data folder that downloaded subtitles are kept in. The
	// subtitle provider is set with UseSubtitles, as the owner saves its key and account.
	SubtitleDir string
	// subtitleFiles keeps a download's "write the file, add its row" apart from a removal's
	// "remove the row, remove the file", so a listed subtitle always has its file.
	subtitleFiles sync.Mutex
	// downloading puts two downloads of the same subtitle for the same version in turn.
	downloading keyedLocks

	mu        sync.RWMutex // guards Providers and subtitles
	subtitles SubtitleProvider
}

// provider is the one provider a library uses, or nil for a library that uses local metadata
// only or whose provider this server has no key for.
func (s *Service) provider(src db.LibrarySource) Provider {
	name := src.ProviderName()
	if name == db.ProviderLocal {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.Providers[name]
}

// Use gives the service an online source, replacing the one of the same name. A title being
// looked up at that moment finishes with the one it had.
func (s *Service) Use(p Provider) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Providers == nil {
		s.Providers = map[string]Provider{}
	}
	s.Providers[p.Name()] = p
}

// LibraryMetadataProvider is one choice the definition offers and whether its implementation is registered now.
type LibraryMetadataProvider struct {
	ID              string   `json:"id"`
	Available       bool     `json:"available"`
	Reason          string   `json:"reason,omitempty"`
	Languages       []string `json:"languages,omitempty"`
	DefaultLanguage string   `json:"defaultLanguage,omitempty"`
}

// LibraryProviders reads runtime availability from the same map as Asks; local files need no provider.
func (s *Service) LibraryProviders(kind string) []LibraryMetadataProvider {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var names []string
	switch kind {
	case db.LibraryMovies, db.LibraryShows:
		names = []string{"tmdb", "tvdb"}
	case db.LibraryAnime:
		names = []string{"tmdb", "tvdb", "anilist"}
	case db.LibraryMusic:
		names = []string{"musicbrainz"}
	case db.LibraryBooks:
		names = []string{"openlibrary", "hardcover"}
	case db.LibraryAudiobooks:
		names = []string{"audnexus"}
	case db.LibraryComics:
		names = []string{"anilist", "comicvine"}
	}
	names = append(names, db.ProviderLocal)
	choices := make([]LibraryMetadataProvider, 0, len(names))
	for _, name := range names {
		choice := LibraryMetadataProvider{ID: name, Available: name == db.ProviderLocal || s.Providers[name] != nil}
		switch name {
		case "tmdb", "tvdb":
			// The 28 video metadata languages in the Libraries settings spec.
			choice.Languages = []string{"en", "ar", "zh", "cs", "da", "nl", "fi", "fr", "de", "el", "he", "hi", "hu", "it",
				"ja", "ko", "no", "pl", "pt", "ro", "ru", "sk", "es", "sv", "th", "tr", "uk", "vi"}
			choice.DefaultLanguage = "en"
		case "anilist", "openlibrary", "hardcover", "audnexus", "comicvine":
			// Native titles alone are not a translated title-and-description language.
			choice.Languages, choice.DefaultLanguage = []string{"en"}, "en"
		}
		if !choice.Available {
			choice.Reason = "This metadata provider is not available on this server."
			switch name {
			case "tvdb":
				choice.Reason = "TheTVDB needs the owner's key in Server › Metadata."
			case "hardcover":
				choice.Reason = "Hardcover needs the owner's API token in Server › Metadata."
			case "comicvine":
				choice.Reason = "ComicVine needs the owner's API key in Server › Metadata."
			}
		}
		choices = append(choices, choice)
	}
	return choices
}

// Remove stops new lookups from using a provider after its owner key is cleared.
func (s *Service) Remove(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.Providers, name)
}

// Asks reports whether a library (a public id) has a provider to ask: one that uses local
// metadata only, or whose provider this server has no key for, has none.
func (s *Service) Asks(ctx context.Context, library string) (bool, error) {
	id, err := s.DB.LibraryID(ctx, library)
	if err != nil {
		return false, err
	}
	src, err := s.DB.LibrarySource(ctx, id)
	if err != nil {
		return false, err
	}
	return s.provider(src) != nil, nil
}

// providerKinds are the kinds of title a provider is asked about, and its word for each. In a
// music library that is the album: its tracks follow it, and its artist is the one the
// provider credits it to.
var providerKinds = map[db.ItemKind]string{
	db.KindMovie:     "movie",
	db.KindShow:      "show",
	db.KindAlbum:     "album",
	db.KindBook:      "book",
	db.KindAudiobook: "audiobook",
	db.KindComic:     "comic",
	db.KindSeries:    "comic_series",
}

// childKinds are what Children answers under each kind of title.
var childKinds = map[string]db.ItemKind{"show": db.KindEpisode, "album": db.KindTrack, "comic_series": db.KindIssue}

func libraryMatchKinds(libraryKind string) []db.ItemKind {
	switch libraryKind {
	case db.LibraryMovies:
		return []db.ItemKind{db.KindMovie}
	case db.LibraryShows, db.LibraryAnime:
		return []db.ItemKind{db.KindShow, db.KindMovie}
	case db.LibraryMusic:
		return []db.ItemKind{db.KindAlbum}
	case db.LibraryBooks:
		return []db.ItemKind{db.KindBook}
	case db.LibraryAudiobooks:
		return []db.ItemKind{db.KindAudiobook}
	case db.LibraryComics:
		return []db.ItemKind{db.KindSeries, db.KindComic}
	default:
		return nil
	}
}

// MatchStats says what one run of MatchLibrary did.
type MatchStats struct {
	Matched   int
	Unmatched int
	// Failed counts the titles the provider failed on this time: an error, a refusal, no
	// answer in time. Each is asked again after a wait (see failures).
	Failed int
}

// MatchLibrary asks the library's provider about every title it has not been asked about:
// a confident answer's details are stored, and anything else goes on the library's Unmatched
// items list. It is background work: each title is one small transaction at Background
// priority, and no transaction is open while the provider is asked.
//
// A title the provider fails on while it answers for others is passed over and asked again
// later, after a wait that grows each time, so one title can never keep the rest from being
// looked up. A provider that fails on several titles in a row, or on every title of a run, is
// down: the run stops (ErrProviderDown) and the titles it failed on or did not reach are as they
// were, so the next run asks about them again.
func (s *Service) MatchLibrary(ctx context.Context, libraryID int64) (MatchStats, error) {
	return s.matchLibrary(ctx, libraryID, &failures{s: s})
}

// LookUpAndRefresh runs MatchLibrary then RefreshLibrary while sharing provider outage state
// across both passes. If lookup trips the consecutive-outage breaker, refresh is skipped so a
// down provider is not hammered twice; otherwise refresh inherits any trailing outage streak.
func (s *Service) LookUpAndRefresh(ctx context.Context, libraryID int64, now time.Time, limit int) (MatchStats, error, error) {
	mf := &failures{s: s}
	stats, lookup := s.matchLibrary(ctx, libraryID, mf)
	if ctx.Err() != nil {
		return stats, ctx.Err(), nil
	}
	if mf.tripped() {
		return stats, lookup, nil
	}
	rf := &failures{s: s, inARow: mf.inARow}
	_, refresh := s.refreshLibrary(ctx, libraryID, now, limit, rf)
	return stats, lookup, refresh
}

func (s *Service) matchLibrary(ctx context.Context, libraryID int64, f *failures) (MatchStats, error) {
	var stats MatchStats
	src, err := s.DB.LibrarySource(ctx, libraryID)
	if err != nil {
		return stats, err
	}
	p := s.provider(src)
	if p == nil {
		return stats, nil
	}
	kinds := libraryMatchKinds(src.Kind)
	if len(kinds) == 0 {
		return stats, nil
	}
	locale := Locale{Language: src.Language, Region: src.Region}
	artists := map[int64]bool{} // the artists given details in this run
	after := int64(0)
	for {
		items, err := s.DB.ToMatch(ctx, libraryID, kinds, after, 50)
		if err != nil {
			return stats, err
		}
		if len(items) == 0 {
			stats.Failed = f.count
			return stats, f.end(ctx)
		}
		for _, item := range items {
			after = item.ID
			matched, err := s.match(ctx, p, locale, src.Kind, item, artists)
			if ctx.Err() != nil {
				return stats, ctx.Err()
			}
			handled, stop := f.took(ctx, item.ID, err)
			stats.Failed = f.count
			if stop != nil {
				return stats, stop
			}
			if handled || errors.Is(err, db.ErrMatchChanged) {
				continue
			}
			if matched {
				stats.Matched++
			} else {
				stats.Unmatched++
			}
		}
	}
}

// albumCreator omits the scanner's placeholder artist name so MusicBrainz queries are not
// poisoned by a literal "Unknown Artist" artist filter.
func albumCreator(parentTitle string) string {
	if strings.EqualFold(strings.TrimSpace(parentTitle), "Unknown Artist") {
		return ""
	}
	return parentTitle
}

func (s *Service) match(ctx context.Context, p Provider, locale Locale, libraryKind string, item db.MatchItem, artists map[int64]bool) (bool, error) {
	locale = locale.For(item.Language)
	title, year, err := s.searchName(ctx, libraryKind, item)
	if err != nil {
		return false, err
	}
	q := Query{Kind: providerKinds[item.Kind], Title: title, Year: year, Locale: locale, IncludeAdult: s.setting().IncludeAdult}
	if item.Kind == db.KindAlbum {
		q.Creator, q.Layout = albumCreator(item.ParentTitle), item.Layout
	} else if item.Kind == db.KindBook || item.Kind == db.KindAudiobook {
		q.Creator = item.Creator
	}
	ref := Ref{Provider: p.Name(), Kind: q.Kind}
	for _, id := range item.ExternalIDs {
		if id.Provider == p.Name() {
			ref.ID = id.ID // an id in the name or an NFO file is exact
		} else {
			q.IDs = append(q.IDs, Ref{Provider: id.Provider, Kind: q.Kind, ID: id.ID})
		}
	}
	if ref.ID == "" {
		candidates, err := p.Search(ctx, q)
		if err != nil {
			return false, providerError{err}
		}
		best, reason := Choose(q, candidates)
		if best < 0 {
			return false, s.unmatched(ctx, item.ID, reason, candidates)
		}
		ref = candidates[best].Ref
	}
	record, err := p.Details(ctx, ref, locale)
	if errors.Is(err, ErrNotFound) {
		return false, s.unmatched(ctx, item.ID, ReasonIDNotFound, nil)
	}
	if err != nil {
		return false, providerError{err}
	}
	found := details(record, db.MatchFound)
	found.Basis, found.Unfinished = basisOf(p, item.ID, db.MatchNone, item.ExternalIDs), true
	if err := s.DB.ApplyDetails(ctx, db.Background, item.ID, found); err != nil {
		return false, err
	}
	s.moods(ctx, item.ID)
	if err := s.completeTitle(ctx, p, locale, found.Basis, record, ref, db.Background); err != nil {
		return true, err
	}
	return true, s.artist(ctx, p, locale, item, record, artists)
}

// basisOf is the match a title has as a provider is about to be asked about it.
func basisOf(p Provider, itemID int64, match db.MatchState, ids []db.ExternalID) *db.MatchBasis {
	return &db.MatchBasis{ItemID: itemID, Match: match, Provider: p.Name(), ProviderID: ownID(p, ids)}
}

// completeTitle stores the rest of a provider's answer about a title whose details were just
// stored Unfinished: its pictures, then its children. Only then is the title no longer due, so
// a provider that fails here, or a server that stops, leaves it to be asked about again.
func (s *Service) completeTitle(ctx context.Context, p Provider, locale Locale, basis *db.MatchBasis, record Record, ref Ref, priority db.Priority) error {
	if err := s.storeTitlePictures(ctx, basis, record); err != nil {
		return err
	}
	if err := s.children(ctx, p, locale, *basis, ref); err != nil {
		return err
	}
	return s.DB.DetailsComplete(ctx, priority, *basis, time.Now().UnixMilli())
}

// artist gives an album's artist the details of the artist the provider credits the album
// to: when no provider was asked about the artist yet, and the credited name is the
// artist's name, so an album filed under "Various Artists" does not make that one singer.
func (s *Service) artist(ctx context.Context, p Provider, locale Locale, item db.MatchItem, album Record, done map[int64]bool) error {
	if item.Kind != db.KindAlbum || item.ParentID == 0 || item.ParentAsked || done[item.ParentID] || len(album.Credits) == 0 {
		return nil
	}
	credited := album.Credits[0]
	if credited.Person.ID == "" {
		return nil
	}
	if best, _ := Choose(Query{Title: item.ParentTitle}, []Candidate{{Title: credited.Name}}); best < 0 {
		return nil
	}
	done[item.ParentID] = true
	record, err := p.Details(ctx, credited.Person, locale)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	if err != nil {
		return providerError{err}
	}
	named := details(record, db.MatchFound)
	named.Basis = &db.MatchBasis{ItemID: item.ParentID, Match: db.MatchNone}
	if err := s.DB.ApplyDetails(ctx, db.Background, item.ParentID, named); !errors.Is(err, db.ErrMatchChanged) {
		return err
	}
	return nil // the album's own answer stands
}

// children fetches and stores the details of what the library has under a matched title:
// the episodes of each season of a show, the tracks of each disc of an album. One group is
// one provider call and one transaction. basis is the title's match: once a person has chosen
// another, no more of this one's children are stored.
func (s *Service) children(ctx context.Context, p Provider, locale Locale, basis db.MatchBasis, ref Ref) error {
	kind, holds := childKinds[ref.Kind]
	if !holds {
		return nil
	}
	// The owner's episode order goes to the provider; the offset turns the files' episode
	// numbers into the provider's and back.
	numbering, err := s.DB.EpisodeNumbering(ctx, basis.ItemID)
	if errors.Is(err, db.ErrNotFound) {
		return db.ErrMatchChanged
	}
	if err != nil {
		return err
	}
	basis.Numbering, ref.Order = &numbering, numbering.Order
	err = s.childGroups(ctx, p, locale, basis, kind, ref)
	if errors.Is(err, ErrNoOrder) {
		// The provider no longer has the show in the owner's order: this run uses aired order,
		// and the owner's choice is kept for the next.
		ref.Order = OrderAired
		err = s.childGroups(ctx, p, locale, basis, kind, ref)
	}
	return err
}

// childGroups fetches and stores a title's children (a show's episodes, an album's tracks) in
// ref.Order, group by group.
func (s *Service) childGroups(ctx context.Context, p Provider, locale Locale, basis db.MatchBasis, kind db.ItemKind, ref Ref) error {
	var err error
	groups, apply := []int{1}, -1 // in absolute order or comic series the provider has one group
	if ref.Order != OrderAbsolute && kind != db.KindIssue {
		if groups, err = s.DB.ChildNumbers(ctx, basis.ItemID); err != nil {
			return err
		}
	}
	for _, group := range groups {
		records, err := p.Children(ctx, ref, group, locale)
		if errors.Is(err, ErrNotFound) {
			continue // a season or disc the provider does not know keeps the names its files gave
		}
		if err != nil {
			return providerError{err}
		}
		children := make([]db.ItemDetails, len(records))
		for i, record := range records {
			children[i] = details(record, db.MatchFound)
			children[i].Index = record.Index - basis.Numbering.Offset
		}
		if ref.Order != OrderAbsolute && kind != db.KindIssue {
			apply = group
		}
		ids, err := s.DB.ApplyChildren(ctx, db.Background, basis, kind, apply, children)
		if err != nil {
			return err
		}
		// An episode's still, recorded for the picture pass as the title's own pictures are:
		// the whole group's together.
		var stills []titlePictures
		for i, id := range ids {
			if id != 0 {
				stills = append(stills, titlePictures{id, records[i].Pictures})
			}
		}
		if err := s.notePictures(ctx, &basis, stills); err != nil {
			return err
		}
	}
	return nil
}

// unmatched puts a title on the Unmatched items list with the three closest answers.
func (s *Service) unmatched(ctx context.Context, itemID int64, reason string, candidates []Candidate) error {
	return s.unmatchedJob(ctx, itemID, reason, candidates, 0)
}

func (s *Service) unmatchedJob(ctx context.Context, itemID int64, reason string, candidates []Candidate, jobID int64) error {
	type match struct {
		Provider  string `json:"provider"`
		ID        string `json:"id"`
		Title     string `json:"title"`
		Year      int    `json:"year,omitempty"`
		PosterURL string `json:"posterUrl,omitempty"`
	}
	closest := []match{}
	for _, c := range candidates[:min(len(candidates), 3)] {
		closest = append(closest, match{c.Ref.Provider, c.Ref.ID, c.Title, c.Year, c.PosterURL})
	}
	raw, err := json.Marshal(closest)
	if err != nil {
		return err
	}
	if jobID != 0 {
		return s.DB.SetJobUnmatched(ctx, jobID, itemID, reason, string(raw))
	}
	return s.DB.SetUnmatched(ctx, db.Background, itemID, reason, string(raw))
}

var creditRoles = map[string]db.CreditRole{
	"actor": db.RoleActor, "director": db.RoleDirector, "writer": db.RoleWriter, "producer": db.RoleProducer,
	"composer": db.RoleComposer, "author": db.RoleAuthor, "narrator": db.RoleNarrator, "artist": db.RoleArtist,
	"guest": db.RoleGuest, "crew": db.RoleCrew,
}

// details turns a provider's record into what the database stores.
func details(r Record, match db.MatchState) db.ItemDetails {
	d := db.ItemDetails{Match: match, Title: r.Title, OriginalTitle: r.OriginalTitle, Summary: r.Overview, Tagline: r.Tagline,
		Year: r.Year, ReleaseDate: r.ReleaseDate, ContentRating: r.ContentRating, CommunityRating: r.Rating, Index: r.Index,
		OriginalLanguage: r.OriginalLanguage, BookSeries: r.SeriesName, BookSeriesPosition: r.SeriesPosition}
	if age, ok := contentrating.Age(r.ContentRating); ok {
		d.RatingAge = &age
	}
	switch r.Ref.Kind {
	case "movie", "show", "book", "audiobook", "comic", "comic_series":
		d.ProviderKey = r.Ref.Provider + ":" + r.Ref.Kind + ":" + r.Ref.ID
	}
	if r.Ref.ID != "" {
		d.ExternalIDs = append(d.ExternalIDs, db.ExternalID{Provider: r.Ref.Provider, ID: r.Ref.ID})
	}
	if r.Collection != nil && r.Ref.Kind == "movie" {
		d.Series = &db.SeriesRef{Provider: r.Collection.Ref.Provider, ID: r.Collection.Ref.ID, Name: r.Collection.Title}
	}
	for _, other := range r.OtherIDs {
		d.ExternalIDs = append(d.ExternalIDs, db.ExternalID{Provider: other.Provider, ID: other.ID})
	}
	for kind, names := range map[string][]string{db.TagGenre: r.Genres, db.TagStudio: r.Studios, db.TagNetwork: r.Networks, db.TagCountry: r.Countries} {
		for _, name := range names {
			d.Tags = append(d.Tags, db.TagName{Kind: kind, Name: name})
		}
	}
	for _, c := range r.Credits {
		role, known := creditRoles[c.Role]
		if !known || c.Name == "" {
			continue
		}
		d.Credits = append(d.Credits, db.ImportCredit{Name: c.Name, Role: role, Character: c.Character,
			Person: db.ExternalID{Provider: c.Person.Provider, ID: c.Person.ID}})
	}
	return d
}

// ErrMatchLocked is the answer to looking a title up again when a person chose its match:
// the server never changes a match a person made.
var ErrMatchLocked = errors.New("this title's match was chosen by a person")

// target reads a title and the provider of its library for a request about its match.
func (s *Service) target(ctx context.Context, itemID string) (db.MatchTarget, Provider, Locale, error) {
	t, err := s.DB.MatchTarget(ctx, itemID)
	if err != nil {
		return t, nil, Locale{}, err
	}
	src, err := s.DB.LibrarySource(ctx, t.LibraryID)
	if err != nil {
		return t, nil, Locale{}, err
	}
	p := s.provider(src)
	if p == nil || providerKinds[t.Kind] == "" || (t.Kind == db.KindSeries && src.Kind != db.LibraryComics) {
		return t, nil, Locale{}, ErrNoProvider
	}
	return t, p, Locale{Language: src.Language, Region: src.Region}.For(t.Language), nil
}

// ErrNotAShow is the answer to an episode order or offset given with the match of a title
// that is not a show.
var ErrNotAShow = errors.New("only a show has an episode order and offset")

// ErrUnknownOrder is the answer to an episode order other than aired, DVD or absolute.
var ErrUnknownOrder = errors.New("not an episode order")

// ErrNoProvider is the answer for a title no provider can be asked about: its library uses
// local metadata only, or it is of a kind the library's provider does not know.
var ErrNoProvider = errors.New("this title's library has no provider to ask")

// KeepAsIs is Keep as is. An unmatched title leaves its library's Unmatched items list. A
// matched title loses its match, which is how an owner takes a wrong match off: the provider's
// ids, details, cast and pictures go, the title is named as its files name it (what an NFO
// file, its own tags or a person gave stays), and it is not looked up again by itself until
// its files change; Look it up again or choosing a match asks again.
func (s *Service) KeepAsIs(ctx context.Context, itemID string) error {
	err := s.DB.KeepAsIs(ctx, itemID)
	if !errors.Is(err, db.ErrConflict) {
		return err
	}
	t, err := s.DB.MatchTarget(ctx, itemID)
	if err != nil {
		return err
	}
	src, err := s.DB.LibrarySource(ctx, t.LibraryID)
	if err != nil {
		return err
	}
	details := db.ItemDetails{Match: db.MatchKept}
	if t.Kind == db.KindMovie || t.Kind == db.KindShow {
		rel, err := s.DB.FirstFile(ctx, t.ID)
		if err != nil && !errors.Is(err, db.ErrNotFound) {
			return err
		}
		if rel != "" {
			details.Title, details.Year = scan.FileTitle(src.Kind, rel)
		}
	}
	if _, err := s.DB.ChangeMatch(ctx, db.User, t.ID, details); err != nil {
		return err
	}
	s.moods(ctx, t.ID) // the title data's tags follow the ids, which are gone
	return nil
}

// Identify makes a title the one a person chose from the provider. The title keeps its id,
// everyone's state, its lists, locked fields and chosen pictures; its details are fetched
// again, and the match is locked against every scan and refresh. If the library already has
// that title, the two become one and the id of the one that remains is returned.
//
// The provider is asked first; the title changes in one transaction after it has answered.
// A show's episodes then follow as background work before Identify returns.
func (s *Service) Identify(ctx context.Context, itemID string, ref Ref) (string, error) {
	remaining, _, err := s.IdentifyShow(ctx, itemID, ref, 0)
	return remaining, err
}

// IdentifyShow is Identify with a show's number offset. For a show, ref.Order and offset are
// the episode order and number offset the owner chose with the match: they are kept on the
// show and used by every later refresh. A title that is not a show takes neither. A show the
// provider does not have in the chosen order gets aired order instead, never blank episodes;
// order is the one kept, so a caller can tell the person.
func (s *Service) IdentifyShow(ctx context.Context, itemID string, ref Ref, offset int) (remaining, order string, err error) {
	t, p, locale, err := s.target(ctx, itemID)
	if err != nil {
		return "", "", err
	}
	if ref.Provider != "" && ref.Provider != p.Name() {
		return "", "", ErrUnknownRef
	}
	order = ref.Order
	ref.Provider, ref.Kind, ref.Order = p.Name(), providerKinds[t.Kind], OrderAired
	if ref.Kind != "show" && (order != OrderAired || offset != 0) {
		return "", "", ErrNotAShow
	}
	if order != OrderAired && order != OrderDVD && order != OrderAbsolute {
		return "", "", ErrUnknownOrder
	}
	if order != OrderAired {
		// Asked before the match changes, so a show is never left with its episodes blanked.
		in := ref
		in.Order = order
		if _, err := p.Children(ctx, in, 1, locale); errors.Is(err, ErrNoOrder) {
			order = OrderAired
		} else if err != nil && !errors.Is(err, ErrNotFound) {
			return "", "", err
		}
	}
	record, err := p.Details(ctx, ref, locale)
	if err != nil {
		return "", "", err
	}
	chosen := details(record, db.MatchChosen)
	if ref.Kind == "show" {
		chosen.Numbering = &db.EpisodeNumbering{Order: order, Offset: offset}
	}
	// The person's choice replaces whatever match the title has. Choosing again while this one's
	// episodes are fetched stops them.
	chosen.Basis, chosen.Unfinished = &db.MatchBasis{ItemID: t.ID, Provider: p.Name(), Any: true}, true
	remaining, err = s.DB.ChangeMatch(ctx, db.User, t.ID, chosen)
	if err != nil || remaining != itemID {
		return remaining, order, err // merged into a title that has its details already
	}
	s.moods(ctx, t.ID)
	if err := s.completeTitle(ctx, p, locale, chosen.Basis, record, record.Ref, db.User); !errors.Is(err, db.ErrMatchChanged) {
		return remaining, order, err
	}
	return remaining, order, nil
}

// Rematch looks a title up again as if it had just been scanned: "Look it up again" on the
// Unmatched items list. It reports whether the title is now matched.
func (s *Service) Rematch(ctx context.Context, itemID string) (bool, error) {
	return s.rematchJob(ctx, itemID, 0)
}

func (s *Service) rematchJob(ctx context.Context, itemID string, jobID int64) (bool, error) {
	t, p, locale, err := s.target(ctx, itemID)
	if err != nil {
		return false, err
	}
	if t.Match == db.MatchChosen {
		return false, ErrMatchLocked
	}
	// Searched by the same name a scan's lookup uses, never a title written inside the file.
	src, err := s.DB.LibrarySource(ctx, t.LibraryID)
	if err != nil {
		return false, err
	}
	title, year, err := s.searchName(ctx, src.Kind, t.MatchItem)
	if err != nil {
		return false, err
	}
	q := Query{Kind: providerKinds[t.Kind], Title: title, Year: year, Locale: locale, IncludeAdult: s.setting().IncludeAdult}
	if t.Kind == db.KindAlbum {
		q.Creator, q.Layout = albumCreator(t.ParentTitle), t.Layout
	} else if t.Kind == db.KindBook || t.Kind == db.KindAudiobook {
		q.Creator = t.Creator
	}
	ref := Ref{Provider: p.Name(), Kind: q.Kind}
	if t.Match != db.MatchFound {
		// The ids of a title the server has not matched are the ones its name or NFO file
		// carries, and an id is exact, as it is the first time a title is looked up. A matched
		// title's ids are the match being questioned, so it is looked up by name.
		for _, id := range t.ExternalIDs {
			if id.Provider == p.Name() {
				ref.ID = id.ID
			} else {
				q.IDs = append(q.IDs, Ref{Provider: id.Provider, Kind: q.Kind, ID: id.ID})
			}
		}
	}
	if ref.ID == "" {
		candidates, err := p.Search(ctx, q)
		if err != nil {
			return false, providerError{err}
		}
		best, reason := Choose(q, candidates)
		if best < 0 {
			// A title that was matched stays as it is; one that was not is listed with the new answers.
			return false, s.unmatchedJob(ctx, t.ID, reason, candidates, jobID)
		}
		ref = candidates[best].Ref
	}
	record, err := p.Details(ctx, ref, locale)
	if errors.Is(err, ErrNotFound) {
		return false, s.unmatchedJob(ctx, t.ID, ReasonIDNotFound, nil, jobID)
	}
	if err != nil {
		return false, providerError{err}
	}
	stored := details(record, db.MatchFound)
	stored.JobID = jobID
	priority := db.User
	if jobID != 0 {
		priority = db.Background
	}
	stored.Basis, stored.Unfinished = basisOf(p, t.ID, t.Match, t.ExternalIDs), true
	if _, err := s.DB.ChangeMatch(ctx, priority, t.ID, stored); errors.Is(err, db.ErrMatchChanged) {
		return false, ErrMatchLocked // a person chose while the provider was asked
	} else if err != nil {
		return false, err
	}
	s.moods(ctx, t.ID)
	if err := s.completeTitle(ctx, p, locale, stored.Basis, record, record.Ref, priority); !errors.Is(err, db.ErrMatchChanged) {
		return true, err
	}
	return true, nil
}

// moods gives a title that has just been matched its moods from the title data. It cannot fail
// the match: a title it misses gets them at the daily pass.
func (s *Service) moods(ctx context.Context, itemID int64) {
	_ = s.DB.TagFromTitleData(ctx, itemID)
}

// searchName is what a title is looked up by: the title it has, or, when that is the title
// written inside its file (shown after a lookup that did not match), the name and year its
// file's name gives, read again with the scanner's own naming. A title an NFO file, a person
// or a provider gave is looked up as it is, however badly its file is named.
func (s *Service) searchName(ctx context.Context, libraryKind string, item db.MatchItem) (string, int, error) {
	rel, err := s.DB.EmbeddedTitleFile(ctx, item.ID)
	if errors.Is(err, db.ErrNotFound) {
		return item.Title, item.Year, nil
	}
	if err != nil {
		return "", 0, err
	}
	title, year := scan.FileTitle(libraryKind, rel)
	if year == 0 {
		year = item.Year
	}
	return title, year, nil
}
