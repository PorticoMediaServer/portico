package api

import (
	"bytes"
	"encoding/json"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/artwork"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/mediafacts"
)

// The shapes of the browse and personal-state routes. One Item shape serves every kind and
// both the list and the detail; the detail fills in more of it.

// Library is a library the caller may see. Views, Sorts and Filters are present on
// GET /v1/libraries/{id} and say what the library can be browsed by, so an app never
// hard-codes them.
type Library struct {
	ID      string          `json:"id"`
	Name    string          `json:"name"`
	Kind    string          `json:"kind"`
	Views   []View          `json:"views,omitempty"`
	Sorts   []Sort          `json:"sorts,omitempty"`
	Filters []Filter        `json:"filters,omitempty"`
	Summary *LibrarySummary `json:"summary,omitempty"`
}

type LibrarySummary struct {
	Counts        []db.LibrarySummaryCount `json:"counts"`
	CoverURLs     []string                 `json:"coverUrls"`
	LatestArtwork string                   `json:"latestArtwork"`
	FirstScan     bool                     `json:"firstScan"`
	Empty         bool                     `json:"empty"`
	EmptyKnown    bool                     `json:"emptyKnown"`
}

// Libraries is the answer of GET /v1/libraries.
type Libraries struct {
	Items []Library `json:"items"`
}

// View is one way into a library: its films, its shows, its albums. Kind is what to pass to
// GET /v1/items as kind.
type View struct {
	Kind string `json:"kind"`
}

// Sort is a sort GET /v1/items accepts for this library, with the direction it starts in.
// Titles with no value for a sort come last in either direction. "random" is one order for
// as long as its cursor is followed, and a new one each time it is asked for without a cursor.
type Sort struct {
	ID    string `json:"id"`
	Order string `json:"order"`
}

// Filter is a filter GET /v1/items accepts for this library. Type says what a value looks
// like: "boolean"; "tag" (an id, or for a genre its name; GET /v1/facets lists the choices);
// "person" (an id); "collection" (a collection's id; GET /v1/items?library={id}&kind=collection
// lists the choices); "year" ("1999" or "1990..1999"); "number" ("7", "7..9", "7..", "..9");
// "day" ("2024-03-01" or a range of days, either end open); "text"; or "choice" (one of
// Values). Every filter but a boolean takes several values, as "v1,v2", and says how they
// combine with "any:", "all:" or "none:" in front (any, when it says nothing). It can be
// sent more than once; everything sent has to pass.
type Filter struct {
	ID     string   `json:"id"`
	Type   string   `json:"type"`
	Values []string `json:"values,omitempty"`
}

// ItemPage is one page of GET /v1/items. NextCursor is absent at the end. Total is present
// when the request asked for it with total=true, and only then is it counted: a count reads
// in proportion to the list, so an app shows the page first and asks for the total, and for
// a filter's choices (GET /v1/facets), in their own requests. A page never carries choices. A request with at=<position> in place of a
// cursor gets the page that starts at that position, counting from 0, in the sort asked for.
type ItemPage struct {
	Items      []Item `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
	Total      *int   `json:"total,omitempty"`
}

// ItemQueryRequest is the body of POST /v1/items/query: the same list as GET /v1/items, for a
// filter too long for an address or a value that holds a comma. A filter of more than 40
// conditions, or a condition of more than 100 values, is refused as too long.
type ItemQueryRequest struct {
	Library     string   `json:"library,omitempty"`
	Parent      string   `json:"parent,omitempty"`
	Person      string   `json:"person,omitempty"`
	Role        string   `json:"role,omitempty"`
	CreditGroup string   `json:"creditGroup,omitempty"`
	Tag         string   `json:"tag,omitempty"`
	List        string   `json:"list,omitempty"`
	Collection  string   `json:"collection,omitempty"`
	Series      string   `json:"series,omitempty"`
	Publication string   `json:"publication,omitempty"`
	Kind        []string `json:"kind,omitempty"`
	// Filter holds the conditions, which all have to pass.
	Filter   []Condition `json:"filter,omitempty"`
	Watched  *bool       `json:"watched,omitempty"`
	Favorite *bool       `json:"favorite,omitempty"`
	InList   *bool       `json:"inList,omitempty"`
	Sort     string      `json:"sort,omitempty"`
	// Order is "asc" or "desc"; left out, the sort's own first direction.
	Order   string   `json:"order,omitempty"`
	Cursor  string   `json:"cursor,omitempty"`
	At      *int     `json:"at,omitempty"`
	Limit   int      `json:"limit,omitempty"`
	Total   bool     `json:"total,omitempty"`
	Include []string `json:"include,omitempty"`
}

// Condition is one filter: a field from the library's filters, some values, and how they
// combine. Mode is "any" (the default), "all" or "none": the item has any of the values,
// every one of them, or none of them.
type Condition struct {
	Field  string   `json:"field"`
	Mode   string   `json:"mode,omitempty"`
	Values []string `json:"values"`
}

func (req ItemQueryRequest) query() (db.ItemQuery, error) {
	q := db.ItemQuery{Library: req.Library, Parent: req.Parent, Person: req.Person, Tag: req.Tag, List: req.List,
		Collection: req.Collection, Series: req.Series, Watched: req.Watched, Favorite: req.Favorite,
		InList: req.InList, Sort: req.Sort, Cursor: req.Cursor, Limit: max(req.Limit, 0), WithTotal: req.Total}
	if req.Publication != "" {
		p, ok := db.ParsePublication(req.Publication)
		if !ok {
			return q, ErrField("publication", "Use book, magazine or newspaper.")
		}
		q.Publication = &p
	}
	if req.Role != "" {
		parsed, ok := db.ParseCreditRole(req.Role)
		if !ok || q.Person == "" {
			return q, ErrField("role", "Use role with one person, and a credit role such as actor or director.")
		}
		q.PersonRole = parsed
	}
	if req.CreditGroup != "" {
		if req.CreditGroup != "crew" && req.CreditGroup != "acting" || q.Person == "" || q.PersonRole != 0 {
			return q, ErrField("creditGroup", "Use creditGroup=acting or crew with one person and without role.")
		}
		q.PersonGroup = req.CreditGroup
	}
	if req.At != nil {
		if *req.At < 0 {
			return q, ErrField("at", "Use a position in the list, counting from 0.")
		}
		q.At = *req.At
	}
	for _, name := range req.Include {
		switch name {
		case "externalIds":
			q.WithExternalIDs = true
		default:
			return q, ErrField("include", `Use "externalIds".`)
		}
	}
	for _, name := range req.Kind {
		kind, ok := db.ParseItemKind(name)
		if !ok {
			return q, ErrField("kind", "One of these is not a kind of item.")
		}
		q.Kinds = append(q.Kinds, kind)
	}
	for _, c := range req.Filter {
		q.Conditions = append(q.Conditions, db.Condition{Field: c.Field, Mode: c.Mode, Values: c.Values})
	}
	switch req.Order {
	case "":
		q.Desc = defaultOrder[q.Sort]
	case "desc":
		q.Desc = true
	case "asc":
	default:
		return q, ErrField("order", "Use asc or desc.")
	}
	return q, nil
}

// FilmCollection is a visible library collection containing this film.
type FilmCollection = db.FilmCollection

// ImageMeta describes the stored large-tier pixel dimensions of one artwork role so clients
// can compute exact aspect ratios before an image finishes decoding, and marks server-generated
// editorial placeholder cards so clients never expand them into full-screen backdrops.
type ImageMeta struct {
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	Generated bool `json:"generated,omitempty"`
}

// Item is anything a person can browse. Credits are the first of the cast and crew on
// GET /v1/items/{id}, and on a list of one person's titles (GET /v1/items?person=) that
// person's credits on the title: every role they have on it, in billing order.
type Item struct {
	PublicationType string               `json:"publicationType,omitempty"`
	WordCount       *int                 `json:"wordCount,omitempty"`
	ID              string               `json:"id"`
	Kind            string               `json:"kind"`
	Title           string               `json:"title"`
	Year            int                  `json:"year,omitempty"`
	ReleaseDate     string               `json:"releaseDate,omitempty"`
	ParentID        string               `json:"parentId,omitempty"`
	RootID          string               `json:"rootId,omitempty"`
	RootTitle       string               `json:"rootTitle,omitempty"` // Names rootId; omitted if the root is hidden.
	Index           *int                 `json:"index,omitempty"`
	ParentIndex     *int                 `json:"parentIndex,omitempty"`
	DurationMs      int64                `json:"durationMs,omitempty"`
	ContentRating   string               `json:"contentRating,omitempty"`
	Ratings         *Ratings             `json:"ratings,omitempty"`
	AddedAt         string               `json:"addedAt"`
	Images          map[string]string    `json:"images"`
	ImageMeta       map[string]ImageMeta `json:"imageMeta,omitempty"`
	Counts          *ItemCounts          `json:"counts,omitempty"`
	State           ItemState            `json:"state"`
	// DateBased is an episode placed by its air date (a daily show, a recording): its index and
	// parentIndex are the day of the year and the year, so apps label it by releaseDate.
	DateBased bool `json:"dateBased,omitempty"`
	// LibraryID is the library the item is in, on every card and every page.
	LibraryID string `json:"libraryId"`
	// Chapter is, for an audiobook in Home's Continue your books, the chapter the place is in.
	Chapter *ItemChapter `json:"chapter,omitempty"`
	// Author is a book's or audiobook's first credited author, on every card of one.
	Author string `json:"author,omitempty"`
	// EntryID names a list entry for moves and removals. In a sorted view it is omitted when the item occurs twice or more.
	EntryID string `json:"entryId,omitempty"`
	// HomeTitleContext is, for an episode in Home's Continue Watching, its show's facts for the hero.
	HomeTitleContext *HomeTitleContext `json:"homeTitleContext,omitempty"`

	// On GET /v1/items/{id} only, except Summary, which Home and library landing rows carry
	// (capped to 300 runes) and episodes carry in a list of their season's or show's children.
	// NextEpisode is a show's play target for this profile; its parentId names the season to open.
	// Seasons and Episodes are opt-in expansions on GET /v1/items/{id}?include=seasons,episodes.
	EpisodeDisplay *EpisodeDisplay    `json:"episodeDisplay,omitempty"`
	NextEpisode    *Item              `json:"nextEpisode,omitempty"`
	Seasons        []Item             `json:"seasons,omitempty"`
	Episodes       *ItemPage          `json:"episodes,omitempty"`
	OriginalTitle  string             `json:"originalTitle,omitempty"`
	Summary        string             `json:"summary,omitempty"`
	Tagline        string             `json:"tagline,omitempty"`
	Edition        string             `json:"edition,omitempty"`
	Available      *bool              `json:"available,omitempty"`
	Parent         *ItemRef           `json:"parent,omitempty"`
	Root           *ItemRef           `json:"root,omitempty"`
	Series         *ItemRef           `json:"series,omitempty"`
	Tags           []Tag              `json:"tags,omitempty"`
	ExternalIDs    map[string]string  `json:"externalIds,omitempty"`
	Credits        []Credit           `json:"credits,omitempty"`
	CreditTotal    *int               `json:"creditTotal,omitempty"`
	Versions       []Media            `json:"versions,omitempty"`
	AlbumAudio     *AlbumAudioSummary `json:"albumAudio,omitempty"`
	Collections    []FilmCollection   `json:"collections,omitempty"`

	// Publisher and Frequency are a magazine's or newspaper's, on its series read (GET
	// /v1/items/{id}). Frequency is daily, weekly, fortnightly, monthly, bimonthly, quarterly or annual.
	Publisher string `json:"publisher,omitempty"`
	Frequency string `json:"frequency,omitempty"`
}

// ItemChapter is one chapter of an audiobook: its number through the book, title and span.
type ItemChapter struct {
	Number  int    `json:"number"`
	Title   string `json:"title"`
	StartMs int64  `json:"startMs"`
	EndMs   int64  `json:"endMs"`
}

// AlbumAudioSummary is present only on an album item read. State is common, mixed or unknown.
// Common facts omit anything not known for every visible song; bitrate is for lossy audio only.
type AlbumAudioSummary struct {
	State      string `json:"state"`
	Codec      string `json:"codec,omitempty"`
	BitDepth   int    `json:"bitDepth,omitempty"`
	SampleRate int    `json:"sampleRate,omitempty"`
	Channels   int    `json:"channels,omitempty"`
	Bitrate    int64  `json:"bitrate,omitempty"`
}

// ItemRef names the season or show an item belongs to, enough to draw a breadcrumb.
type ItemRef struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Title string `json:"title"`
	Index *int   `json:"index,omitempty"`
}

// Ratings are other people's opinions of a title, each out of ten.
type Ratings struct {
	Community float64 `json:"community,omitempty"`
	Critic    float64 `json:"critic,omitempty"`
}

// ItemCounts is how much a show, season, artist or album holds. Leaves are the playable
// items under it that the caller may see.
type ItemCounts struct {
	Children        int `json:"children"`
	Leaves          int `json:"leaves"`
	UnwatchedLeaves int `json:"unwatchedLeaves"`
}

// ItemState is the caller's own state for an item.
type ItemState struct {
	Watched      bool   `json:"watched"`
	PositionMs   int64  `json:"positionMs,omitempty"`
	Position     string `json:"position,omitempty"` // a place in a book
	PlayCount    int    `json:"playCount"`
	LastPlayedAt string `json:"lastPlayedAt,omitempty"`
	Favorite     bool   `json:"favorite"`
	InList       bool   `json:"inList"`
	// NotInterested takes the title out of recommendation rows; it hides nothing else.
	NotInterested bool   `json:"notInterested"`
	Rating        *int   `json:"rating,omitempty"`
	UpdatedAt     string `json:"updatedAt,omitempty"`
}

// Tag is a genre, studio, label or similar.
type Tag struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
	Name string `json:"name"`
}

// Credit is one person's part in an item.
type Credit struct {
	PersonID  string `json:"personId"`
	Name      string `json:"name"`
	Role      string `json:"role"`
	Character string `json:"character,omitempty"`
	Image     string `json:"image,omitempty"`
}

// CreditPage is one page of GET /v1/items/{id}/credits, in billing order. With part=cast it
// holds only the people seen or heard (actors, guests, narrators, artists) and with part=crew
// everyone else; Total counts the part asked for.
type CreditPage struct {
	Items      []Credit `json:"items"`
	NextCursor string   `json:"nextCursor,omitempty"`
	Total      int      `json:"total"`
}

// Media is one recorded version of an item. Available is false while any of its files are missing.
type Media struct {
	Available     bool     `json:"available"`
	ID            string   `json:"id"`
	Name          string   `json:"name,omitempty"`
	Edition       string   `json:"edition,omitempty"`
	Container     string   `json:"container,omitempty"`
	DurationMs    int64    `json:"durationMs,omitempty"`
	Bitrate       int64    `json:"bitrate,omitempty"`
	Size          int64    `json:"size,omitempty"`
	Width         int      `json:"width,omitempty"`
	Height        int      `json:"height,omitempty"`
	VideoCodec    string   `json:"videoCodec,omitempty"`
	AudioCodec    string   `json:"audioCodec,omitempty"`
	AudioChannels int      `json:"audioChannels,omitempty"`
	HDR           string   `json:"hdr,omitempty"`
	Parts         []Part   `json:"parts"`
	Markers       []Marker `json:"markers,omitempty"`
}

// Part is one file of a version, or the range of a file between StartMs and EndMs.
type Part struct {
	Size    int64    `json:"size"`
	StartMs *int64   `json:"startMs,omitempty"`
	EndMs   *int64   `json:"endMs,omitempty"`
	Streams []Stream `json:"streams"`
	// DurationMs is the part's own length. OffsetMs, for a version in several files (an
	// audiobook in parts), is where the part begins in the whole title, from the earlier
	// parts' lengths in order. Each is absent while it is not known: a file not probed yet,
	// and for the offset every part after it too. StartMs and EndMs are something else: a
	// range within one file.
	DurationMs *int64 `json:"durationMs,omitempty"`
	OffsetMs   *int64 `json:"offsetMs,omitempty"`
}

// Stream is one video, audio or subtitle track.
type Stream struct {
	Index           int     `json:"index"`
	Kind            string  `json:"kind"`
	Codec           string  `json:"codec,omitempty"`
	Profile         string  `json:"profile,omitempty"`
	Language        string  `json:"language,omitempty"`
	Title           string  `json:"title,omitempty"`
	Default         bool    `json:"default,omitempty"`
	Forced          bool    `json:"forced,omitempty"`
	HearingImpaired bool    `json:"hearingImpaired,omitempty"`
	Commentary      bool    `json:"commentary,omitempty"`
	ObjectAudio     string  `json:"objectAudio,omitempty"`
	Bitrate         int64   `json:"bitrate,omitempty"`
	Width           int     `json:"width,omitempty"`
	Height          int     `json:"height,omitempty"`
	FrameRate       float64 `json:"frameRate,omitempty"`
	BitDepth        int     `json:"bitDepth,omitempty"`
	HDR             string  `json:"hdr,omitempty"`
	Channels        int     `json:"channels,omitempty"`
	ChannelLayout   string  `json:"channelLayout,omitempty"`
	SampleRate      int     `json:"sampleRate,omitempty"`
}

// Marker is a chapter or a span that can be skipped.
type Marker struct {
	Kind    string `json:"kind"`
	StartMs int64  `json:"startMs"`
	EndMs   int64  `json:"endMs"`
	Title   string `json:"title,omitempty"`
}

// Related is the answer of GET /v1/items/{id}/related: the items tied to this one, by how.
type Related struct {
	Groups []RelatedGroup `json:"groups"`
}

// RelatedGroup is one kind of tie, such as "extra" or "collection_member". "more_like_this" is
// the titles Portico's title data names as like this one, best first. After it, for a film or
// a show, in this order: "cast", one group for each of its first three actors, and "creator",
// its first director (a film) or first writer (a show), each with Person and up to 20 of
// their other titles (all of them: GET /v1/items?person=); then "genre", its first genre, with
// Tag and up to 20 other titles of its kind in its library, best rated first (all of them:
// GET /v1/items?library=&kind=&tag=). A group with nothing in it is left out.
type RelatedGroup struct {
	// NextCursor continues more_like_this on this route with relation=more_like_this.
	NextCursor string         `json:"nextCursor,omitempty"`
	Relation   string         `json:"relation"`
	Person     *RelatedPerson `json:"person,omitempty"`
	Tag        *RelatedTag    `json:"tag,omitempty"`
	Items      []Item         `json:"items"`
}

// RelatedPerson is the person a "cast" or "creator" group of a title's page is of.
type RelatedPerson struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// RelatedTag is the genre a "genre" group of a title's page is of; Value is what GET /v1/items
// takes as tag.
type RelatedTag struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

// Person is someone with credits. Their titles are GET /v1/items?person=<id>. TitleCount, how
// many of them the caller may see, is present on GET /v1/people/{id}.
type Person struct {
	ID         string            `json:"id"`
	Name       string            `json:"name"`
	Biography  string            `json:"biography,omitempty"`
	BirthDate  string            `json:"birthDate,omitempty"`
	DeathDate  string            `json:"deathDate,omitempty"`
	Birthplace string            `json:"birthplace,omitempty"`
	Images     map[string]string `json:"images"`
	TitleCount *int              `json:"titleCount,omitempty"`
	// CrewTitleCount, on GET /v1/people/{id}: titles crediting the person in any non-acting role (neither actor nor guest).
	CrewTitleCount *int `json:"crewTitleCount,omitempty"`
	// Roles, on GET /v1/people/{id}: each role the person has on titles the caller may see,
	// with how many, most first. A person page's groups (Acting, Directing, ...); one group's
	// titles are GET /v1/items?person=<id>&role=<role>.
	Roles []PersonRole `json:"roles,omitempty"`
	// KindCounts counts distinct visible titles by kind, for the page's film, show,
	// album and book groups. KnownFor holds at most twelve of its top-level titles.
	KindCounts map[string]int `json:"kindCounts,omitempty"`
	KnownFor   []Item         `json:"knownFor,omitempty"`
}

// PersonRole is one role of a person and how many titles the caller may see credit them in it.
type PersonRole struct {
	Role       string `json:"role"`
	TitleCount int    `json:"titleCount"`
}

// PersonPage is the answer of GET /v1/people: a library's people by one role (its authors, its
// narrators), by name. Each carries titleCount: how many of that library's titles the profile
// may see credit them in that role. Their titles are GET /v1/items?library=&author={id}.
type PersonPage struct {
	Items      []Person `json:"items"`
	NextCursor string   `json:"nextCursor,omitempty"`
	Total      *int     `json:"total,omitempty"`
}

// Facets is the answer of GET /v1/facets: the choices of one filter over a list, each with
// how many of the list's items it would leave. With facet=letter the values are the first
// letters of the list's titles in title order ("#" for digits and symbols), and a letter's
// position in the list sorted by title is the sum of the counts before it.
type Facets struct {
	Facet  string       `json:"facet"`
	Values []FacetValue `json:"values"`
}

// FacetValue is one choice. Value is what to send as the filter.
type FacetValue struct {
	Value string `json:"value"`
	Label string `json:"label,omitempty"`
	Count int    `json:"count"`
}

// Home is the Home screen, composed by the server. An app draws the rows it is given.
type Home struct {
	Rows      []HomeRow       `json:"rows"`
	Spotlight []HomeSpotlight `json:"spotlight,omitempty"`
}

// HomeSpotlight is one server-selected hero, with a truthful reason and a show's play target.
type HomeSpotlight struct {
	Play         bool                `json:"play"`
	MyList       bool                `json:"myList"`
	Entry        Item                `json:"entry"`
	Reason       HomeSpotlightReason `json:"reason"`
	ResumeTarget *Item               `json:"resumeTarget,omitempty"`
}

// HomeSpotlightReason uses an existing catalogue label; it never claims a recommendation.
type HomeSpotlightReason struct {
	Kind string            `json:"kind"`
	Text HomeSpotlightText `json:"text"`
}

// HomeSpotlightText is a catalogue key and its English fallback.
type HomeSpotlightText struct {
	Code     string `json:"code"`
	Fallback string `json:"fallback"`
}

// HomeRow is one row. Shape says how to draw its cards: "landscape" or "poster". Reason is the
// line under a personal row's title saying why these titles ("Because you watched Paddington").
type HomeRow struct {
	// Total counts only visible titles, on See all with total=true.
	Total  *int   `json:"total,omitempty"`
	ID     string `json:"id"`
	Title  string `json:"title"`
	Reason string `json:"reason,omitempty"`
	Shape  string `json:"shape"`
	Items  []Item `json:"items"`
	// People is a row of people instead of titles: an audiobook library's Authors, each opening
	// their page; Items is then empty.
	People []Person `json:"people,omitempty"`
	// Live is the apps' On now row; catalogue Items stays empty.
	Live *HomeLive `json:"live,omitempty"`
	// Hidden is true only on GET /v1/home?hidden=include, for a row the profile hid: it is sent
	// with its title and no items, so Customize Home can offer to show it again.
	Hidden bool `json:"hidden,omitempty"`
	// Library and Query are a saved-view or library-collection row's: its titles are
	// GET /v1/items?library={library}&{query}, which is also how the row loads more.
	Library string `json:"library,omitempty"`
	Query   string `json:"query,omitempty"`
	// NextCursor, on a saved-view row Home read, carries on from its last title: the row loads
	// more with GET /v1/items?library={library}&{query}&cursor={nextCursor}, in the same order,
	// a random one included. Empty when the view has no more.
	NextCursor string `json:"nextCursor,omitempty"`
	// Deferred is a saved-view or collection row sent without its titles. The app reads them as
	// the row comes near the screen; a deferred row may turn out empty, and is then not drawn.
	Deferred bool `json:"deferred,omitempty"`
}

// StateRequest is the body of PUT /v1/items/{id}/state. Only the fields sent change.
type StateRequest struct {
	Watched    *bool   `json:"watched"`
	PositionMs *int64  `json:"positionMs"`
	Position   *string `json:"position"`
	Favorite   *bool   `json:"favorite"`
	InList     *bool   `json:"inList"`
	// NotInterested takes the title out of recommendation rows; it hides nothing else.
	NotInterested *bool `json:"notInterested"`
	// ContinueDismissed true removes the title from Continue Watching until it is played
	// again, and changes nothing else; false puts it back (an undo).
	ContinueDismissed *bool `json:"continueDismissed"`
	// Rating is half a star to five stars, sent as 1 to 10, or null to clear it.
	Rating NullableInt `json:"rating"`
	// MadeAgoMs is how long ago the person made this edit, by the device's own measure, for
	// an edit that waited while the device was out of reach. The server never reads a
	// device's clock; of two edits to one field, the one made later wins.
	MadeAgoMs int64 `json:"madeAgoMs,omitempty"`
}

// NullableInt tells a number, an explicit null and an absent field apart.
type NullableInt struct {
	Set   bool
	Value *int
}

func (n *NullableInt) UnmarshalJSON(raw []byte) error {
	n.Set = true
	if bytes.Equal(raw, []byte("null")) {
		return nil
	}
	return json.Unmarshal(raw, &n.Value)
}

// StateReply is the state as it now stands, whether or not the edit won. Undo is present
// after a change to a show, season, album or other holder.
type StateReply struct {
	ItemState
	Undo *UndoOffer `json:"undo,omitempty"`
}

// UndoOffer takes back a change to everything under a holder, until it expires.
type UndoOffer struct {
	Token     string `json:"token"`
	ExpiresAt string `json:"expiresAt"`
}

// UndoRequest is the body of POST /v1/items/state:undo.
type UndoRequest struct {
	Token string `json:"token"`
}

// Event is the data of one "change" event on GET /v1/events: what to read again. ID is absent
// for something deleted; LibraryID then says which library's lists changed.
type Event struct {
	Topic     string `json:"topic"`
	Op        string `json:"op"`
	ID        string `json:"id,omitempty"`
	LibraryID string `json:"libraryId,omitempty"`
}

func timeString(ms int64) string {
	if ms == 0 {
		return ""
	}
	return time.UnixMilli(ms).UTC().Format(time.RFC3339)
}

func imageMap(images []db.Image) map[string]string {
	out := map[string]string{}
	for _, image := range images {
		if address := imageAddress(image.FileHash); address != "" {
			out[image.Role.String()] = address
		}
	}
	return out
}

func imageAddress(hash string) string {
	if hash == "" {
		return ""
	}
	return "/v1/images/" + hash
}

func stateShape(s db.State) ItemState {
	return ItemState{Watched: s.Watched, PositionMs: s.PositionMS, Position: s.PositionText, PlayCount: s.PlayCount,
		LastPlayedAt: timeString(s.LastPlayedAt), Favorite: s.Favorite, InList: s.InList, NotInterested: s.Hidden, Rating: s.Rating,
		UpdatedAt: timeString(s.UpdatedAt)}
}

func (s *Server) imageDimensions(hash string, dbWidth, dbHeight int) (int, int) {
	if dbWidth > 0 && dbHeight > 0 {
		return dbWidth, dbHeight
	}
	if s != nil && s.artwork != nil && hash != "" {
		if w, h, ok := s.artwork.Dimensions(hash); ok {
			return w, h
		}
	}
	return 0, 0
}

func (s *Server) itemImageMeta(images []db.Image) map[string]ImageMeta {
	var out map[string]ImageMeta
	for _, img := range images {
		if img.FileHash == "" {
			continue
		}
		w, h := s.imageDimensions(img.FileHash, img.Width, img.Height)
		if w <= 0 || h <= 0 {
			continue
		}
		if out == nil {
			out = make(map[string]ImageMeta, len(images))
		}
		out[img.Role.String()] = ImageMeta{Width: w, Height: h}
	}
	return out
}

func (s *Server) itemShape(it db.Item) Item {
	images, imageMeta := s.itemImagesAndMeta(it)
	out := Item{ID: it.PublicID, Kind: it.Kind.String(), Title: it.Title, Year: it.Year, ReleaseDate: it.ReleaseDate,
		ParentID: it.ParentPublicID, RootID: it.RootPublicID, RootTitle: it.RootTitle, Index: it.IndexNumber, ParentIndex: it.ParentIndex,
		DurationMs: it.DurationMS, ContentRating: it.ContentRating, AddedAt: timeString(it.AddedAt), Images: images,
		ImageMeta: imageMeta, State: stateShape(it.State), LibraryID: it.LibraryID}
	out.DateBased = datedEpisode(it)
	if c := it.Chapter; c != nil {
		out.Chapter = &ItemChapter{Number: c.Number, Title: c.Title, StartMs: c.StartMS, EndMs: c.EndMS}
	}
	if it.Kind.Reading() {
		out.PublicationType, out.WordCount = db.PublicationName(it.Publication), it.WordCount
	}
	// A book or comic library's series names its publication too (a book library's run by its issues,
	// periodicals live only in Books), so every client opens it as a reading series or a periodical;
	// an audiobook series is unchanged.
	if it.Kind == db.KindSeries && (it.LibraryKind == db.LibraryBooks || it.LibraryKind == db.LibraryComics) {
		out.PublicationType = db.PublicationName(it.Publication)
	}
	if it.EntryID != 0 {
		out.EntryID = db.EntryID(it.EntryID)
	}
	if it.CommunityRating != 0 {
		out.Ratings = &Ratings{Community: it.CommunityRating}
	}
	if len(it.Credits) > 0 {
		out.Credits = s.creditShapes(it.Credits)
	}
	if len(it.ExternalIDs) > 0 {
		out.ExternalIDs = map[string]string{}
		for _, ext := range it.ExternalIDs {
			out.ExternalIDs[ext.Provider] = ext.ID
		}
	}
	out.Summary = it.Summary
	out.Author = it.Author
	if !it.Kind.Playable() {
		out.Counts = &ItemCounts{Children: it.ChildCount, Leaves: it.Leaves, UnwatchedLeaves: it.Leaves - it.WatchedLeaves}
	}
	return out
}

func (s *Server) itemShapes(items []db.Item) []Item {
	out := make([]Item, len(items))
	for n, it := range items {
		out[n] = s.itemShape(it)
	}
	return out
}

func (s *Server) detailShape(d db.ItemDetail) Item {
	out := s.itemShape(d.Item)
	out.EpisodeDisplay = d.EpisodeDisplay
	out.Collections = d.Collections
	out.OriginalTitle, out.Summary, out.Tagline, out.Edition = d.OriginalTitle, d.Summary, d.Tagline, d.Edition
	out.Publisher, out.Frequency = d.Publisher, d.Frequency
	out.Available, out.CreditTotal = &d.Available, &d.CreditTotal
	if d.NextEpisode != nil {
		target := s.itemShape(*d.NextEpisode)
		out.NextEpisode = &target
	}
	if a := d.AlbumAudio; a != nil {
		out.AlbumAudio = &AlbumAudioSummary{State: a.State, Codec: a.Codec, BitDepth: a.BitDepth,
			SampleRate: a.SampleRate, Channels: a.Channels, Bitrate: a.Bitrate}
	}
	if d.CriticRating != 0 {
		if out.Ratings == nil {
			out.Ratings = &Ratings{}
		}
		out.Ratings.Critic = d.CriticRating
	}
	for _, ref := range []struct {
		from *db.ItemRef
		to   **ItemRef
	}{{d.Parent, &out.Parent}, {d.Root, &out.Root}, {d.Series, &out.Series}} {
		if ref.from != nil {
			*ref.to = &ItemRef{ID: ref.from.PublicID, Kind: ref.from.Kind.String(), Title: ref.from.Title, Index: ref.from.Index}
		}
	}
	for _, tag := range d.Tags {
		out.Tags = append(out.Tags, Tag{ID: tag.PublicID, Kind: tag.Kind, Name: tag.Name})
	}
	if len(d.ExternalIDs) > 0 {
		out.ExternalIDs = map[string]string{}
		for _, ext := range d.ExternalIDs {
			out.ExternalIDs[ext.Provider] = ext.ID
		}
	}
	out.Credits = s.creditShapes(d.Credits)
	for _, v := range d.Versions {
		out.Versions = append(out.Versions, mediaShape(v))
	}
	return out
}

func mediaShape(v db.Version) Media {
	m := Media{ID: v.PublicID, Available: v.Available, Name: v.Name, Edition: v.Edition, Container: v.Container, DurationMs: v.DurationMS, Bitrate: v.Bitrate,
		Size: v.Size, Width: v.Width, Height: v.Height, VideoCodec: v.VideoCodec, AudioCodec: v.AudioCodec,
		AudioChannels: v.AudioChannels, HDR: v.HDR, Parts: []Part{}}
	for _, p := range v.Parts {
		m.Parts = append(m.Parts, Part{Size: p.Size, StartMs: p.StartMS, EndMs: p.EndMS, Streams: streamShapes(p.Streams),
			DurationMs: p.DurationMS, OffsetMs: p.OffsetMS})
	}
	for _, k := range v.Markers {
		m.Markers = append(m.Markers, Marker{Kind: k.Kind.String(), StartMs: k.StartMS, EndMs: k.EndMS, Title: k.Title})
	}
	return m
}

func streamShapes(streams []db.Stream) []Stream {
	out := make([]Stream, len(streams))
	for index, s := range streams {
		if s.Kind == db.StreamAudio && !mediafacts.LosslessAudio(s.Codec) {
			s.BitDepth = 0
		}
		out[index] = Stream{Index: index, Kind: s.Kind.String(), Codec: s.Codec, Profile: s.Profile,
			Language: s.Language, Title: s.Title, Default: s.Default, Forced: s.Forced, HearingImpaired: s.HearingImpaired,
			Commentary: s.Commentary, ObjectAudio: s.ObjectAudio,
			Bitrate: s.Bitrate, Width: s.Width, Height: s.Height, FrameRate: s.FrameRate, BitDepth: s.BitDepth, HDR: s.HDR,
			Channels: s.Channels, ChannelLayout: s.ChannelLayout, SampleRate: s.SampleRate}
	}
	return out
}

func (s *Server) creditShapes(credits []db.Credit) []Credit {
	out := make([]Credit, len(credits))
	for n, c := range credits {
		out[n] = Credit{PersonID: c.PersonID, Name: c.Name, Role: c.Role.String(), Character: c.Character}
		if c.Image != nil && c.Image.FileHash != "" {
			out[n].Image = "/v1/images/" + c.Image.FileHash
		} else if c.PersonID != "" {
			out[n].Image = s.fallbackAddress(artwork.FallbackPerson, artwork.AspectPoster, c.PersonID)
		}
	}
	return out
}

// HomeTitleContext is what Home's hero says about an episode's show: "2023 · Drama · 1 season".
// Year and SeasonCount are left out when unknown; Genres holds at most two.
type HomeTitleContext struct {
	Kind        string   `json:"kind"`
	Year        int      `json:"year,omitempty"`
	Genres      []string `json:"genres"`
	SeasonCount int      `json:"seasonCount,omitempty"`
}
