package db

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Item is one row of a list, with the viewer's own state.
type Item struct {
	ID              int64
	PublicID        string
	Kind            ItemKind
	Title           string
	Year            int
	ReleaseDate     string
	Publication     int
	WordCount       *int
	AddedAt         int64
	DurationMS      int64
	IndexNumber     *int
	ParentIndex     *int
	ChildCount      int
	ContentRating   string
	Author          string // a book's or audiobook's first credited author (authors.go)
	CommunityRating float64
	ParentID        int64
	RootID          int64
	ParentPublicID  string
	RootPublicID    string
	RootTitle       string
	LibraryID       string // the library's public id, so a card can build the address of its page
	// SeriesLibraryKind is a series' library's kind (books, comics or audiobooks), so a card can open a
	// reading series as one; it is empty for every other item.
	SeriesLibraryKind string
	Images            []Image
	State             State
	// For an item that holds others: how many playable items under it the viewer may see, and
	// how many of those are watched. A show is watched when the two are equal and not zero.
	Leaves, WatchedLeaves int
	// EntryID is the entry's id when the item is listed as an entry of a list.
	EntryID int64
	// Credits, on a list of one person's titles, are that person's credits on the item, in
	// billing order: every role they have on it (browse rule 26).
	Credits []Credit
	// Chapter is, for an audiobook in Continue your books, the chapter the viewer's place is in.
	Chapter *Chapter
	Summary string // an episode's, on a list of its season's or show's children (episode_summaries.go)

	sortTitle string
	// imageParentID is a track's album only when this viewer may see that album.
	imageParentID int64
	// sortValues are the item's values in the sort it was listed by, for the next cursor.
	sortValues []any
}

// Image is one chosen picture of an item or a person.
type Image struct {
	ID          int64
	Role        ImageRole
	FileHash    string
	Width       int
	Height      int
	Placeholder string
}

// Sorts of the item list.
const (
	SortTitle   = "title"
	SortAdded   = "added"
	SortYear    = "year"
	SortRelease = "release"
	SortOrder   = "order" // season, disc and track or episode number: the default under a parent

	SortDuration        = "duration"
	SortCommunityRating = "communityRating"
	SortCriticRating    = "criticRating"
	SortUserRating      = "userRating" // the viewer's own rating
	SortLastPlayed      = "lastPlayed" // when the viewer last played it
	SortPlayCount       = "playCount"  // how often the viewer played it
	SortResolution      = "resolution" // by the widest version
	SortLatest          = "latest"     // a show or album by its newest episode or track
	SortRandom          = "random"     // one order for as long as a reader pages through it
	SortPopular         = "popular"    // one artist's or album's songs, most played on the server first
	SortFileSize        = "fileSize"   // what its files take on disk, for the owner and administrators only
)

// ItemQuery says which items to list. Library, Parent, Person, Tag, Collection and Series are public ids. At
// least one of them, or one of the state filters, must be set.
type ItemQuery struct {
	Library     string
	Parent      string
	Person      string
	PersonRole  CreditRole // with Person: only the titles where the person has this role
	PersonGroup string     // with Person: acting (actor or guest) or crew (every other role)
	// Publication keeps one kind of publication (PublicationMagazine...): its issues, and the
	// series that hold them.
	Publication *int
	Tag         string
	List        string // a playlist or collection; its own order is read by ListEntries
	Collection  string // a library's collection: the titles it holds
	Series      string // a series of books, audiobooks or comics: its volumes
	Genre       string // a genre by name, as people type it
	Kinds       []ItemKind
	YearFrom    int
	YearTo      int
	Watched     *bool
	Favorite    *bool
	InList      *bool
	Resolution  string // "sd", "720p", "1080p" or "4k"
	// Conditions are further filters, each of which can take several values. See Condition.
	Conditions []Condition
	Sort       string
	Desc       bool
	Cursor     string
	// At opens the list at a position instead of a cursor: 0 is the first item. It is how a
	// screen jumps to wherever a scroll bar or a letter points.
	At                int
	Limit             int
	WithTotal         bool
	HomeAt            time.Time // server clock for an initial Home activity window
	HomeFirst         bool      // Home's own first page of a row: a Continue source is read only as far as the page
	homePopular       int64     // end of the seven-day ranking window, kept in its cursor
	homePopularDedup  bool
	homePopularScored []scoredItem

	trendingVersion          int64
	homeTrending             bool
	trendingIDs              []int64 // with homeTrending: the trending titles, in TMDB's order
	homeIDs                  []int64 // a Continue row, in its own order; nil for other lists
	homeBecause              int64
	homeBecauseIDs           []int64
	homeRecent, homeReleased bool
	homeUnplayed             bool
	homeDedup                bool // cross-library Home row: deduplicate canonical copies across libraries
	homeOnly                 bool // cross-library Home row: exclude libraries with options.includeOnHome == false

	entries bool // the rows are a list's entries, already narrowed to a list the viewer may read
}

// ItemPage is one page of a list. NextCursor is empty at the end. Total is the whole list's
// size, counted when WithTotal was set.
type ItemPage struct {
	Items      []Item
	NextCursor string
	Total      int
}

const (
	defaultPageSize = 50
	maxPageSize     = 200
)

// The four sorts a library tab opens in have an index each (library, kind, column, id), so a
// page of them costs the same anywhere in a library of any size. The others order by a fact
// with no index: the list is read once and the page picked out of it. See sortFor.
var sortSpecs = map[string]sortSpec{
	SortTitle:   {columns: []string{"i.sort_title"}},
	SortAdded:   {columns: []string{"i.added_at"}},
	SortYear:    {columns: []string{"i.year"}, nullable: true},
	SortRelease: {columns: []string{"i.release_date"}, nullable: true},
	SortOrder:   {columns: []string{"ifnull(i.parent_index, 0)", "ifnull(i.index_number, 0)", "i.sort_title"}},

	SortDuration:        {columns: []string{"i.duration_ms"}, nullable: true},
	SortCommunityRating: {columns: []string{"i.community_rating"}, nullable: true},
	SortCriticRating:    {columns: []string{"i.critic_rating"}, nullable: true},
	SortLatest:          {columns: []string{"i.last_child_added_at"}, nullable: true},
	SortResolution:      {columns: []string{"i.best_width"}, nullable: true},
	SortUserRating:      {columns: []string{ownState("rating")}, nullable: true, state: "rating IS NOT NULL"},
	SortLastPlayed:      {columns: []string{ownState("last_played_at")}, nullable: true, state: "last_played_at IS NOT NULL"},
	SortPlayCount:       {columns: []string{ownState("nullif(play_count, 0)")}, nullable: true, state: "play_count <> 0"},
	SortFileSize:        {columns: []string{fileSizeSQL}, nullable: true},
}

// seriesOrder is a series' own order, as volumeOrder has it: by volume and number, then the
// volumes with none by title.
var seriesOrder = sortSpec{columns: []string{"ifnull(i.index_number * 0 + ifnull(i.parent_index, 0), 1e18)", "ifnull(i.index_number, 1e18)", "i.sort_title"}}

// sortSpec is how this list is ordered. Its own order means volume order for a series.
func (q ItemQuery) sortSpec(seed int64) (sortSpec, bool) {
	if q.homePopular != 0 && q.Sort == SortOrder {
		return sortSpec{columns: []string{"popular.score"}}, true
	}
	if q.homeBecause != 0 && q.Sort == SortOrder {
		return sortSpec{columns: []string{"because.score"}}, true
	}
	if q.homeTrending && q.Sort == SortOrder {
		return sortSpec{columns: []string{idOrder(q.trendingIDs)}}, true
	}
	if q.homeRecent && q.Sort == SortAdded {
		return sortSpec{columns: []string{"i.home_added_at"}}, true
	}
	if q.homeIDs != nil && q.Sort == SortOrder {
		return sortSpec{columns: []string{idOrder(q.homeIDs)}}, true
	}
	if q.Sort == SortOrder && q.Collection != "" {
		return sortSpec{columns: []string{`(SELECT r.position FROM item_relations r WHERE r.item_id =
			(SELECT id FROM items WHERE public_id = @order_collection) AND r.kind = 1 AND r.related_item_id = i.id)`}}, true
	}
	if q.Sort == SortOrder && q.Series != "" {
		return seriesOrder, true
	}
	if q.Sort == SortPopular {
		return popularOrder(time.Now()), true
	}
	return sortFor(q.Sort, seed)
}

// listCursor is where the next page starts: the sort it belongs to and the position of the
// last row sent. Clients treat the encoded form as opaque.
type listCursor struct {
	Sort    string `json:"s"`
	Desc    bool   `json:"d,omitempty"`
	Nulls   bool   `json:"n,omitempty"` // the run of rows without a sort value has begun
	Values  []any  `json:"v,omitempty"`
	ID      int64  `json:"i"`
	Seed    int64  `json:"r,omitempty"` // of a random order
	AsOf    int64  `json:"a,omitempty"` // end of an activity ranking window
	Version int64  `json:"g,omitempty"` // provider input version
}

func (c listCursor) encode() string {
	raw, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(raw)
}

// decodeCursor reads a cursor and checks it belongs to this sort and direction. The number
// of sort values it must carry is checked by the caller, which knows the sort.
func decodeCursor(text, sort string, desc bool) (*listCursor, error) {
	if text == "" {
		return nil, nil
	}
	var c listCursor
	raw, err := base64.RawURLEncoding.DecodeString(text)
	if err == nil {
		// Numbers stay whole: a time in milliseconds must not pass through a float.
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		err = decoder.Decode(&c)
	}
	for n, value := range c.Values {
		if number, ok := value.(json.Number); ok {
			// A rating has a fraction; everything else is whole.
			if whole, bad := number.Int64(); bad == nil {
				c.Values[n] = whole
			} else if c.Values[n], err = number.Float64(); err != nil {
				break
			}
		}
	}
	if err != nil || c.Sort != sort || c.Desc != desc {
		return nil, ErrCursorExpired
	}
	return &c, nil
}

// fits says whether a cursor carries a value for each column of the sort, or none when it
// is among the rows that have no value.
func (c *listCursor) fits(spec sortSpec) bool {
	if c.Nulls {
		return len(c.Values) == 0
	}
	return len(c.Values) == len(spec.columns)
}

// itemColumns reads names only for roots the viewer may see. An episode can have
// a lower rating than its show, so visibility of the item alone is not enough.
func itemColumns(acc access) string {
	return `i.id, i.public_id, i.kind, i.title, i.sort_title, ifnull(i.year, 0), ifnull(i.release_date, ''), ` + itemPublication(acc) + `, i.word_count, i.added_at,
	ifnull(i.duration_ms, 0), i.index_number, i.parent_index, i.child_count, ifnull(i.content_rating, ''),
	ifnull(i.community_rating, 0), ifnull(i.parent_id, 0), ifnull(i.root_id, 0),
	ifnull((SELECT public_id FROM items WHERE id = i.parent_id), ''), ifnull((SELECT public_id FROM items WHERE id = i.root_id), ''),
	(SELECT public_id FROM libraries WHERE id = i.library_id),
	CASE WHEN i.kind = ` + strconv.Itoa(int(KindSeries)) + ` THEN ifnull((SELECT kind FROM libraries WHERE id = i.library_id), '') ELSE '' END,
	ifnull((SELECT title FROM items root WHERE root.id = i.root_id AND ` + acc.visible("root") + `), ''),
	ifnull((SELECT album.id FROM items album WHERE i.kind = 7 AND album.id = i.parent_id AND album.kind = 6 AND ` + acc.visible("album") + `), 0), ` + stateColumns
}

// itemPublication is a title's publication: its own, or for a series in a book library the one its run
// of issues names (seriesPublication), so a magazine's run reads as a magazine. Periodicals live only in
// book libraries (the owner's decision G6, 22 Oct: "magazines and newspapers go in Books"), so a comic
// library's series keeps the ordinary value and opens as a reading series.
func itemPublication(acc access) string {
	return `CASE WHEN i.kind = ` + strconv.Itoa(int(KindSeries)) + ` AND (SELECT kind FROM libraries WHERE id = i.library_id) = '` + LibraryBooks +
		`' THEN ` + seriesPublication(acc, "i") + ` ELSE i.publication END`
}

const stateJoin = ` LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id WHERE `

const itemFrom = ` FROM items i` + stateJoin

// dest is where a row of itemColumns scans to.
func (it *Item) dest() []any {
	return append([]any{&it.ID, &it.PublicID, &it.Kind, &it.Title, &it.sortTitle, &it.Year, &it.ReleaseDate, &it.Publication, &it.WordCount, &it.AddedAt,
		&it.DurationMS, &it.IndexNumber, &it.ParentIndex, &it.ChildCount, &it.ContentRating, &it.CommunityRating,
		&it.ParentID, &it.RootID, &it.ParentPublicID, &it.RootPublicID, &it.LibraryID, &it.SeriesLibraryKind, &it.RootTitle, &it.imageParentID}, it.State.dest()...)
}

func scanItem(row interface{ Scan(...any) error }, it *Item, extra ...any) error {
	return row.Scan(append(it.dest(), extra...)...)
}

// Items lists items. The viewer's restrictions, every filter and the page position are all part
// of the one statement, and each page starts after the last row of the page before, so a deep
// page costs the same as the first.
func (d *DB) Items(ctx context.Context, v Viewer, q ItemQuery) (ItemPage, error) {
	var page ItemPage
	if q.Sort == "" {
		q.Sort = SortTitle
		if q.Parent != "" || q.Series != "" {
			q.Sort = SortOrder
		}
	}
	cursor, err := decodeCursor(q.Cursor, q.Sort, q.Desc)
	if err != nil {
		return page, err
	}
	// A random order is begun with a new seed and carried on with the one its cursor holds,
	// so it stays one order while a reader pages and is another the next time it is chosen.
	seed := rand.Int64N(shufflePrime-1) + 1
	if cursor != nil && cursor.Seed != 0 {
		seed = cursor.Seed
	}
	spec, ok := q.sortSpec(seed)
	if !ok {
		return page, invalid("This list cannot be sorted that way.")
	}
	if cursor != nil && !cursor.fits(spec) {
		return page, ErrCursorExpired
	}
	if q.Sort == SortOrder && q.Parent == "" && q.Series == "" && q.Collection == "" &&
		q.homeIDs == nil && q.homePopular == 0 && q.homeBecause == 0 && !q.homeTrending {
		// Season and episode numbers order one show's items. Over a whole library they have
		// no index and mean nothing, so the list would be sorted afresh for every page.
		return page, invalid("Only the titles inside a show, season, artist, album or series can be sorted in their own order.")
	}
	if q.Sort == SortPopular && q.Parent == "" && !q.hasArtist() {
		// Plays have no index in a list's order, so the list is counted and sorted whole: one
		// artist's or one album's songs are few enough, a library is not.
		return page, invalid("Only one artist's or one album's songs can be sorted by popularity.")
	}
	if q.Limit <= 0 {
		q.Limit = defaultPageSize
	}
	q.Limit = min(q.Limit, maxPageSize)
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return page, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return page, err
	}
	if q.homeOnly && q.Library == "" {
		if acc, err = acc.forHome(ctx, tx); err != nil {
			return page, err
		}
	}
	if q.Sort == SortFileSize && !acc.manager {
		return page, invalid("This list cannot be sorted that way.")
	}
	where := newQuery(v)
	// On a recent date page, check holders as the ordered index reaches them.
	if q.homeRecent && !q.WithTotal && q.At == 0 && q.Series == "" && (q.Sort == SortAdded || q.homeReleased && q.Sort == SortRelease) {
		where.holders = acc.filled("i")
	}
	if found, err := q.filters(ctx, tx, where, acc); err != nil || !found {
		return page, err
	}

	dedupCrossLib := false
	if q.homeDedup && q.Library == "" {
		if dedupCrossLib, err = hasMultipleVisibleLibraries(ctx, tx, acc); err != nil {
			return page, err
		}
	}

	tail := false
	if q.At > 0 {
		if cursor != nil {
			return page, invalid("open a list at a position or at a cursor, not both")
		}
		if !dedupCrossLib {
			var past bool
			if cursor, tail, past, err = positionCursor(ctx, tx, where, spec, q); err != nil {
				return page, err
			}
			if past {
				// A position past the end is an empty page, with the total if it was asked for.
				return page, listTotal(ctx, tx, where, q, acc, &page)
			}
		}
	}
	// Rows with a sort value first, then the rows without one.
	nulls := tail || cursor != nil && cursor.Nulls
	if dedupCrossLib {
		if err := listRunDedup(ctx, tx, acc, where, spec, q, cursor, nulls, q.At, &page); err != nil {
			return page, err
		}
	} else {
		if !nulls {
			if err := listRun(ctx, tx, acc, where, spec, q, cursor, false, &page); err != nil {
				return page, err
			}
			cursor = nil
		}
		if spec.nullable && len(page.Items) <= q.Limit {
			if err := listRun(ctx, tx, acc, where, spec, q, cursor, true, &page); err != nil {
				return page, err
			}
		}
	}
	if len(page.Items) > q.Limit {
		page.Items = page.Items[:q.Limit]
		last := page.Items[q.Limit-1]
		next := listCursor{Sort: q.Sort, Desc: q.Desc, ID: last.ID}
		if q.Sort == SortRandom {
			next.Seed = seed
		}
		if q.homePopular != 0 {
			next.AsOf = q.homePopular
		}
		if q.homeTrending {
			next.Version = q.trendingVersion
		}
		if last.sortValues[0] == nil {
			next.Nulls = true
		} else {
			next.Values = last.sortValues
		}
		page.NextCursor = next.encode()
	}
	if dedupCrossLib && q.WithTotal {
		if page.Total, err = dedupTotal(ctx, tx, where); err != nil {
			return page, err
		}
	} else if err := listTotal(ctx, tx, where, q, acc, &page); err != nil {
		return page, err
	}
	if err := loadImages(ctx, tx, page.Items); err != nil {
		return page, err
	}
	if err := loadListExtras(ctx, tx, where.person, q.Parent != "", page.Items); err != nil {
		return page, err
	}
	return page, loadLeafCounts(ctx, tx, v, acc, page.Items)
}

// positionCursor finds the item just before position q.At and returns it as a cursor, so the
// page that follows is read exactly as any later page is. It reads only the sort's own columns
// and skips through the list's index without fetching a row it does not send, which is what
// lets a list of a million open anywhere in one step. tail reports that the position is the
// first of the rows with no sort value, which has no item before it in that run; past reports
// a position beyond the end.
func positionCursor(ctx context.Context, tx *sql.Tx, where *query, spec sortSpec, q ItemQuery) (cursor *listCursor, tail, past bool, err error) {
	direction := ""
	if q.Desc {
		direction = " DESC"
	}
	find := func(nulls bool, skip int) (*listCursor, error) {
		columns, with := append(append([]string(nil), spec.columns...), "i.id"), ""
		if nulls {
			columns, with = []string{"i.id"}, ` AND `+spec.columns[0]+` IS NULL`
		} else if spec.nullable {
			with = ` AND ` + spec.columns[0] + ` IS NOT NULL`
		}
		values := make([]any, len(columns))
		dest := make([]any, len(columns))
		for n := range values {
			dest[n] = &values[n]
		}
		err := tx.QueryRowContext(ctx, `SELECT `+strings.Join(columns, ", ")+` FROM `+where.from+` WHERE `+where.pageWhere()+with+
			` ORDER BY `+strings.Join(columns, direction+", ")+direction+` LIMIT 1 OFFSET `+fmt.Sprint(skip), where.args...).Scan(dest...)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		found := &listCursor{Sort: q.Sort, Desc: q.Desc, Nulls: nulls, ID: values[len(values)-1].(int64)}
		if !nulls {
			found.Values = values[:len(values)-1]
			for n, value := range found.Values {
				if text, ok := value.([]byte); ok {
					found.Values[n] = string(text)
				}
			}
		}
		return found, nil
	}
	if cursor, err = find(false, q.At-1); cursor != nil || err != nil || !spec.nullable {
		return cursor, false, cursor == nil, err
	}
	// The position is among the rows with no sort value, which come last: count the rows
	// that have one and skip the rest of the way there.
	var valued int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM `+where.from+` WHERE `+where.pageWhere()+` AND `+spec.columns[0]+` IS NOT NULL`,
		where.args...).Scan(&valued); err != nil {
		return nil, false, false, err
	}
	if q.At == valued {
		return nil, true, false, nil
	}
	cursor, err = find(true, q.At-valued-1)
	return cursor, false, cursor == nil, err
}

// total counts a whole list. What a blocked label hides is counted from the label's side and
// subtracted, so the list itself is counted from an index without reading its rows.
func total(ctx context.Context, tx *sql.Tx, where *query, acc access) (int, error) {
	var all, hidden int
	count := `SELECT count(*) FROM ` + where.countFrom + ` WHERE ` + where.countWhere(false)
	if where.tagTotal != "" {
		count = where.tagTotal
	}
	err := tx.QueryRowContext(ctx, count, where.args...).Scan(&all)
	// What is hidden: the rows a blocked label covers, and the holders left with nothing the
	// profile may see. Both are few, and found from their own small indexes.
	var hiddenSets []string
	if len(acc.blockedTags) > 0 {
		kinds := where.kinds
		if where.plainKinds != "" {
			kinds = where.plainKinds
		}
		hiddenSets = append(hiddenSets, acc.blockedWithin(where.library, kinds, where.within("h")))
	}
	if where.emptied != "" {
		hiddenSets = append(hiddenSets, where.emptied)
	}
	if err != nil || len(hiddenSets) == 0 || all == 0 {
		return all, err
	}
	hiddenSet := strings.Join(hiddenSets, " UNION ")
	if where.plainKinds != "" {
		// The whole of a library and kind: what is hidden in it is counted from those alone.
		err = tx.QueryRowContext(ctx, `SELECT count(*) FROM (`+hiddenSet+`)`).Scan(&hidden)
	} else {
		err = tx.QueryRowContext(ctx, `SELECT count(*) FROM items i NOT INDEXED WHERE `+where.hiddenWhere()+
			` AND i.id IN (`+hiddenSet+`)`, where.args...).Scan(&hidden)
	}
	// What is hidden is counted within the same list, so it can never be more than the list.
	// Should the two statements ever disagree, a total is still never less than nothing.
	return max(all-hidden, 0), err
}

// listRun reads one run of a page: the rows that have a sort value, or the rows that do not.
func listRun(ctx context.Context, tx *sql.Tx, acc access, where *query, spec sortSpec, q ItemQuery, after *listCursor, nulls bool, page *ItemPage) error {
	run := &query{args: append([]any(nil), where.args...)}
	// First the ids of the page's rows, in order, and nothing else: when a list has to be
	// sorted, every candidate row passes through here, so it carries only what the sort needs.
	run.add(`SELECT i.id, `, strings.Join(spec.columns, ", "), ` FROM `, where.from, ` WHERE `, where.pageWhere())
	columns := append(append([]string(nil), spec.columns...), "i.id")
	if nulls {
		run.add(` AND `, spec.columns[0], ` IS NULL`)
		columns = []string{"i.id"}
	} else if spec.nullable {
		run.add(` AND `, spec.columns[0], ` IS NOT NULL`, spec.stateFilter())
	}
	direction, compare := "", ">"
	if q.Desc {
		direction, compare = " DESC", "<"
	}
	if after != nil {
		names := make([]string, 0, len(columns))
		for _, value := range after.Values {
			names = append(names, run.arg(value))
		}
		names = append(names, run.arg(after.ID))
		run.add(` AND (`, strings.Join(columns, ", "), `) `, compare, ` (`, strings.Join(names, ", "), `)`)
	}
	run.add(` ORDER BY `, strings.Join(columns, direction+", "), direction, ` LIMIT `, fmt.Sprint(q.Limit+1-len(page.Items)))
	positions, err := tx.QueryContext(ctx, run.sql.String(), run.args...)
	if err != nil {
		return err
	}
	var found []int64
	var values [][]any
	for positions.Next() {
		var id int64
		sortValues := make([]any, len(spec.columns))
		dest := []any{&id}
		for n := range sortValues {
			dest = append(dest, &sortValues[n])
		}
		if err := positions.Scan(dest...); err != nil {
			positions.Close()
			return err
		}
		for n, value := range sortValues {
			if text, ok := value.([]byte); ok {
				sortValues[n] = string(text)
			}
		}
		found = append(found, id)
		values = append(values, sortValues)
	}
	err = positions.Err()
	positions.Close()
	if err != nil || len(found) == 0 {
		return err
	}
	// Then those rows in full, with the viewer's state.
	rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+", "+uniqueListOccurrence+itemFrom+`i.id IN `+intList(found), where.args[0], sql.Named("entry_list", q.List))
	if err != nil {
		return err
	}
	defer rows.Close()
	place := make(map[int64]int, len(found))
	for n, id := range found {
		place[id] = n
	}
	fetched := make([]Item, len(found))
	for rows.Next() {
		var it Item
		if err := scanItem(rows, &it, &it.EntryID); err != nil {
			return err
		}
		it.sortValues = values[place[it.ID]]
		fetched[place[it.ID]] = it
	}
	page.Items = append(page.Items, fetched...)
	return rows.Err()
}

// cursorAt returns the cursor that makes a list carry on just after one of its items.
func cursorAt(ctx context.Context, tx *sql.Tx, v Viewer, q ItemQuery, item int64) (string, error) {
	spec, ok := q.sortSpec(0)
	if !ok || q.Sort == SortRandom {
		return "", invalid("A list in random order cannot start from a chosen title.")
	}
	at := listCursor{Sort: q.Sort, Desc: q.Desc, ID: item}
	values := make([]any, len(spec.columns))
	dest := make([]any, len(spec.columns))
	for n := range dest {
		dest[n] = &values[n]
	}
	if err := tx.QueryRowContext(ctx, `SELECT `+strings.Join(spec.columns, ", ")+` FROM items i WHERE i.id = @item`,
		append(v.args(), sql.Named("item", item), sql.Named("order_collection", q.Collection))...).Scan(dest...); err != nil {
		return "", err
	}
	for n, value := range values {
		if text, ok := value.([]byte); ok {
			values[n] = string(text)
		}
	}
	if values[0] == nil {
		at.Nulls = true
	} else {
		at.Values = values
	}
	return at.encode(), nil
}

// rareTag is how many uses make a tag common. A list filtered by a rarer tag starts from the
// tag's items and sorts them; a list filtered by a common tag reads the library in order and
// skips what does not match. Each is fast where the other is slow.
var rareTag = 2000

// filters applies visibility and requested filters; a nonexistent named tag reports false.
func (q ItemQuery) filters(ctx context.Context, tx *sql.Tx, w *query, acc access) (bool, error) {
	w.add("(", acc.libraryVisible("i.library_id"), acc.rated("i", "{rated}"), "){labels}{holders}")
	w.labels = acc.unblocked("i")
	if q.Sort == SortPopular {
		// Popular holds only what has been played: an artist nobody has played has no row.
		w.add(` AND EXISTS (SELECT 1 FROM play_history h WHERE h.item_id = i.id AND `, sharedPlay, `)`)
	}
	scoped := q.homeIDs != nil
	if q.homeIDs != nil {
		w.add(" AND i.id IN ", intList(q.homeIDs))
		w.scope = "SELECT id FROM items WHERE id IN " + intList(q.homeIDs)
	}
	if q.homeUnplayed {
		w.add(" AND ifnull(", ownState("played"), ", 0) = 0 AND ifnull(", ownState("favorite"), ", 0) = 0 AND ifnull(", ownState("hidden"), ", 0) = 0")
	}
	if q.homeReleased {
		w.add(" AND i.release_date > '' AND i.release_date <= ", w.arg(time.Now().UTC().Format(time.DateOnly)))
	}
	if q.homeRecent {
		w.add(fmt.Sprintf(` AND (i.kind IN (%d,%d,%d,%d,%d,%d,%d) OR (i.kind IN (%d,%d,%d) AND i.parent_id IS NULL))
			AND (i.kind != %d OR EXISTS (SELECT 1 FROM items issue WHERE issue.parent_id = i.id AND issue.kind = %d))`,
			KindMovie, KindShow, KindAlbum, KindAudiobook, KindBook, KindComic, KindSeries, KindEpisode, KindTrack, KindIssue, KindSeries, KindIssue))
		scoped = true
	}
	var library int64
	var kindList string
	libraryWide := q.List == "" && q.Collection == "" && q.Series == "" && q.Publication == nil
	// A library, title or person the list is of is looked up first. One the viewer may not see
	// is not found, exactly like one that does not exist, as it is when opened on its own.
	if q.Library != "" {
		libraries, err := librariesInScope(ctx, tx, acc, q.Library)
		if err != nil {
			return false, err
		}
		w.add(` AND i.library_id IN `, intList(libraries))
		if len(libraries) == 1 {
			library = libraries[0]
		}
		w.library = library
		scoped = true
	}
	if q.Parent != "" {
		var parent int64
		var kind ItemKind
		err := tx.QueryRowContext(ctx, `SELECT i.id, i.kind FROM items i WHERE i.public_id = ? AND `+acc.visible("i"), q.Parent).Scan(&parent, &kind)
		if err != nil {
			return false, notFound(err)
		}
		column := "parent_id"
		if kind == KindShow && len(q.Kinds) == 1 && q.Kinds[0] == KindEpisode {
			column = "root_id"
		}
		w.add(` AND i.`, column, ` = `, fmt.Sprint(parent))
		w.scope = "SELECT id FROM items WHERE " + column + " = " + fmt.Sprint(parent)
		scoped = true
	}
	if len(q.Kinds) > 0 {
		kinds := make([]string, len(q.Kinds))
		for n, kind := range q.Kinds {
			if err := checkCode("kind", itemKindNames, kind); err != nil {
				return false, invalid("That is not a kind of title.")
			}
			kinds[n] = fmt.Sprint(int(kind))
		}
		if len(kinds) == 1 {
			w.add(` AND i.kind = `, kinds[0])
		} else {
			w.add(` AND i.kind IN (`, strings.Join(kinds, ", "), `)`)
		}
		kindList = "(" + strings.Join(kinds, ", ") + ")"
		w.kinds = kindList
		var holderKinds []string
		for n, kind := range q.Kinds {
			if !kind.Playable() {
				holderKinds = append(holderKinds, kinds[n])
			}
		}
		if len(holderKinds) > 0 {
			w.holderKinds = "(" + strings.Join(holderKinds, ", ") + ")"
		}
		if library != 0 {
			rated, err := acc.ratedIn(ctx, tx, library, kindList)
			if err != nil || rated == 0 {
				return false, err
			}
			if rated < sparseRated {
				w.from, w.ratingPlus = "items i INDEXED BY items_by_rating", ""
			}
		}
	}
	if q.Person != "" {
		// A person is known to the viewer through a title it may see, as GET /v1/people/{id} says.
		var person int64
		err := tx.QueryRowContext(ctx, `SELECT p.id FROM people p WHERE p.public_id = ? AND EXISTS (SELECT 1 FROM credits c
			JOIN items i ON i.id = c.item_id WHERE c.person_id = p.id AND `+acc.visible("i")+`)`, q.Person).Scan(&person)
		if err != nil {
			return false, notFound(err)
		}
		w.add(` AND i.id IN (SELECT item_id FROM credits WHERE person_id = `, fmt.Sprint(person), `)`)
		w.scope = "SELECT item_id FROM credits WHERE person_id = " + fmt.Sprint(person)
		scoped = true
		// One group of a person's page: the titles where they have that role.
		if q.PersonRole != 0 {
			w.add(` AND i.id IN (SELECT item_id FROM credits WHERE person_id = `, fmt.Sprint(person), ` AND role = `, itoa(int64(q.PersonRole)), `)`)
		}
		if q.PersonGroup != "" {
			op := "IN"
			if q.PersonGroup == "crew" {
				op = "NOT IN"
			}
			w.add(` AND i.id IN (SELECT item_id FROM credits WHERE person_id = `, fmt.Sprint(person), ` AND role `, op, ` (`, itoa(int64(RoleActor)), `, `, itoa(int64(RoleGuest)), `))`)
		}
		w.person = person
	}
	if q.entries {
		scoped = true
	}
	if q.List != "" {
		in, err := listInQuery(ctx, tx, acc, w.args[0], q.List)
		if err != nil {
			return false, err
		}
		w.add(in)
		scoped = true
	}
	if q.Collection != "" {
		// A collection the viewer may not see is not found, as it is when opened on its own.
		var collection int64
		err := tx.QueryRowContext(ctx, `SELECT i.id FROM items i WHERE i.public_id = ? AND i.kind = `+itoa(int64(KindCollection))+` AND `+
			acc.visible("i"), q.Collection).Scan(&collection)
		if errors.Is(err, sql.ErrNoRows) {
			return false, ErrNotFound
		}
		if err != nil {
			return false, err
		}
		members := `SELECT related_item_id FROM item_relations WHERE kind = ` + itoa(int64(RelationCollectionMember)) + ` AND item_id = ` + itoa(collection)
		w.add(` AND i.id IN (`, members, `)`)
		w.scope = members
		w.args = append(w.args, sql.Named("order_collection", q.Collection))
		scoped = true
	}
	if q.Series != "" {
		// A series the viewer may not see is not found, as it is when opened on its own.
		var series int64
		err := tx.QueryRowContext(ctx, `SELECT i.id FROM items i WHERE i.public_id = ? AND i.kind = `+itoa(int64(KindSeries))+` AND `+
			acc.visible("i"), q.Series).Scan(&series)
		if err != nil {
			return false, notFound(err)
		}
		// A book or audiobook is tied to its series; a comic's issues sit under theirs.
		w.add(` AND (i.id IN (SELECT related_item_id FROM item_relations WHERE kind = `, itoa(int64(RelationSeriesMember)),
			` AND item_id = `, itoa(series), `) OR i.parent_id = `, itoa(series), `)`)
		w.scope = `SELECT related_item_id FROM item_relations WHERE kind = ` + itoa(int64(RelationSeriesMember)) + ` AND item_id = ` + itoa(series) +
			` UNION ALL SELECT id FROM items WHERE parent_id = ` + itoa(series)
		scoped = true
	}
	q.publicationFilter(w, acc)
	if q.Tag != "" || q.Genre != "" {
		var tag int64
		var uses int
		err := tx.QueryRowContext(ctx, `SELECT id, (SELECT count(*) FROM (SELECT 1 FROM item_tags WHERE tag_id = tags.id LIMIT ?))
			FROM tags WHERE public_id = ? OR (? = '' AND kind = 'genre' AND norm_name = ?)`, rareTag, q.Tag, q.Tag, normTag(q.Genre)).Scan(&tag, &uses)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		// An item matches a tag it carries, or one the title it belongs to carries: an episode
		// is a drama because its show is. A common tag in a library is read in the list's
		// own order, skipping what does not match. Otherwise the tag's items are gathered
		// first, and the total always is: it costs what matches, not the whole library.
		walk := fmt.Sprintf(` AND EXISTS (SELECT 1 FROM item_tags t WHERE t.tag_id = %d AND t.item_id IN (i.id, i.root_id))`, tag)
		if len(q.Kinds) > 0 && !slices.ContainsFunc(q.Kinds, func(k ItemKind) bool { return !k.TopLevel() }) {
			// Films, shows and other top-level titles have nothing to inherit a tag from, so
			// the walk needs only the id, which the list's index already holds.
			walk = fmt.Sprintf(` AND EXISTS (SELECT 1 FROM item_tags t WHERE t.tag_id = %d AND t.item_id = i.id)`, tag)
		}
		under := ""
		if len(q.Kinds) > 0 {
			under = " AND d.kind IN " + kindList
		}
		// In a library, only that library's tagged items are gathered, and the tag is common
		// or rare by how many of this list's items it covers: a genre on three hundred
		// artists is on few rows and covers twenty thousand tracks.
		own, below := "", ""
		if library != 0 {
			own, below = fmt.Sprintf(" AND library_id = %d", library), fmt.Sprintf(" AND h.library_id = %d", library)
			if under != "" {
				err := tx.QueryRowContext(ctx, fmt.Sprintf(`SELECT (SELECT count(*) FROM (SELECT 1 FROM item_tags WHERE tag_id = %[1]d%[2]s AND kind IN %[4]s LIMIT %[5]d))
					+ (SELECT count(*) FROM (SELECT 1 FROM item_tags h CROSS JOIN items d ON d.root_id = h.item_id
					WHERE h.tag_id = %[1]d%[3]s AND d.kind IN %[4]s LIMIT %[5]d))`, tag, own, below, kindList, rareTag)).Scan(&uses)
				if err != nil {
					return false, err
				}
			}
		}
		gathered := fmt.Sprintf(` AND i.id IN (SELECT item_id FROM item_tags WHERE tag_id = %[1]d%[3]s UNION
			SELECT d.id FROM item_tags h CROSS JOIN items d WHERE h.tag_id = %[1]d%[4]s AND d.root_id = h.item_id%[2]s)`, tag, under, own, below)
		// With nothing asked for but a library, kinds and the tag, the total reads no row of
		// items: item_tags knows each tagged item's library, kind and rating, and what is
		// under a tagged title is counted from an index that holds each one's rating too.
		if libraryWide && library != 0 && under != "" && q.Parent == "" && q.Person == "" && q.YearFrom == 0 && q.YearTo == 0 &&
			q.Favorite == nil && q.InList == nil && q.Watched == nil && q.Resolution == "" && len(q.Conditions) == 0 {
			// When nothing of these kinds carries the tag itself, as with episodes, nothing can
			// be counted twice, and each tagged title's run of descendants is simply counted.
			w.tagTotal = fmt.Sprintf(`SELECT CASE WHEN EXISTS (SELECT 1 FROM item_tags h WHERE h.tag_id = %[1]d AND h.library_id = %[2]d AND h.kind IN %[3]s)
				THEN (SELECT count(*) FROM (
					SELECT h.item_id FROM item_tags h WHERE h.tag_id = %[1]d AND h.library_id = %[2]d AND h.kind IN %[3]s%[4]s
					UNION SELECT d.id FROM item_tags h CROSS JOIN items d ON d.root_id = h.item_id
					WHERE h.tag_id = %[1]d AND h.library_id = %[2]d AND d.kind IN %[3]s%[5]s))
				ELSE (SELECT count(*) FROM item_tags h CROSS JOIN items d ON d.root_id = h.item_id
					WHERE h.tag_id = %[1]d AND h.library_id = %[2]d AND d.kind IN %[3]s%[5]s) END`, tag, library, kindList,
				acc.rated("h", ""), acc.rated("d", ""))
		}
		w.add("{tag}")
		w.tagWalk = walk
		w.countFrom, w.tagCount = "items i NOT INDEXED", gathered
		if scoped && uses >= rareTag {
			w.tagPage = walk
		} else {
			w.from, w.tagPage = "items i NOT INDEXED", gathered
		}
		scoped = true
	}
	// A year filter narrows the total through the year index. The page is read in the list's
	// own order and skips other years, which finds a page's worth sooner than gathering
	// every title of those years and sorting them. "{+}" marks the difference.
	if q.YearFrom != 0 {
		w.add(` AND {+}i.year >= `, w.arg(q.YearFrom))
	}
	if q.YearTo != 0 {
		w.add(` AND {+}i.year <= `, w.arg(q.YearTo))
	}
	if q.Sort != SortYear {
		w.pagePlus = "+"
	}
	for _, flag := range []struct {
		want   *bool
		column string
	}{{q.Favorite, "favorite"}, {q.InList, "in_list"}} {
		if flag.want == nil {
			continue
		}
		not := ""
		if !*flag.want {
			not = " NOT"
		} else {
			scoped = true
		}
		w.add(` AND i.id`, not, ` IN (SELECT item_id FROM user_item_state WHERE profile_id = @viewer_profile AND `, flag.column, ` = 1)`)
	}
	if q.Watched != nil {
		// A playable item is watched when its own state says so. An item that holds others
		// carries a watched mark on the viewer's state row for it, kept by settleWatched: it
		// is watched when the viewer has watched everything it may see under it. So both are
		// the same one look, and a list of watched shows reads nothing under them.
		w.add(` AND `, boolSQL(*q.Watched), ` = EXISTS (SELECT 1 FROM user_item_state w
			WHERE w.profile_id = @viewer_profile AND w.item_id = i.id AND w.played = 1)`)
	}
	if q.Resolution != "" {
		class, ok := resolutionClasses[q.Resolution]
		if !ok {
			return false, invalid("Choose a resolution of sd, 720p, 1080p or 4k.")
		}
		w.add(` AND EXISTS (SELECT 1 FROM media m WHERE m.item_id = i.id AND m.width IS NOT NULL AND `, resolutionSQL, ` = `, fmt.Sprint(class), `)`)
	}
	if libraryWide && q.homeIDs == nil && !q.homeRecent && library != 0 && kindList != "" && q.Parent == "" && q.Person == "" && q.Tag == "" && q.Genre == "" &&
		q.YearFrom == 0 && q.YearTo == 0 && q.Favorite == nil && q.InList == nil && q.Watched == nil && q.Resolution == "" && len(q.Conditions) == 0 {
		w.whole = true
		if acc.maxAge == nil {
			w.plainLibrary, w.plainKinds = library, kindList
		}
	}
	if found, err := q.conditions(ctx, tx, w, &scoped, acc); err != nil || !found {
		return false, err
	}
	if q.homePopular != 0 {
		if q.homePopularDedup && len(q.homePopularScored) == 0 {
			return false, nil
		}
		q.popularSource(w, acc)
		scoped = true
	}
	if q.homeBecause != 0 {
		if len(q.homeBecauseIDs) == 0 {
			return false, nil
		}
		q.becauseSource(w, acc)
		scoped = true
	}
	if q.homeTrending {
		q.trendingSource(w)
		scoped = true
	}
	// Other lists of holders find the emptied ones once. A series lists only volumes and issues.
	if w.holders == "" && q.Series == "" && (len(q.Kinds) == 0 || w.holderKinds != "") {
		if set := acc.emptiedWithin(library, w.holderKinds, w.within("f")); set != "" {
			emptied, err := ids(ctx, tx, set, w.args...)
			if err != nil {
				return false, err
			}
			if len(emptied) > 0 {
				w.holders = " AND i.id NOT IN " + intList(emptied)
				w.emptied = "SELECT id FROM items WHERE id IN " + intList(emptied)
			}
		}
	}
	if !scoped {
		return false, invalid("Choose a library, a title, a person, a genre, Favorites or My List to list.")
	}
	return true, nil
}

// loadImages attaches chosen pictures, falling back to a visible album for a track with none.
func loadImages(ctx context.Context, tx *sql.Tx, items []Item) error {
	ids := make([]int64, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.ID)
		if item.imageParentID != 0 {
			ids = append(ids, item.imageParentID)
		}
	}
	byID, err := selectedImages(ctx, tx, ids)
	if err != nil {
		return err
	}
	for n := range items {
		items[n].Images = byID[items[n].ID]
		if len(items[n].Images) == 0 {
			items[n].Images = byID[items[n].imageParentID]
		}
	}
	return loadAuthors(ctx, tx, items) // every card is read through here (authors.go)
}

// imageQueryer is a connection or transaction that can read many rows.
type imageQueryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// selectedImages reads the chosen pictures of the titles named, by title.
func selectedImages(ctx context.Context, q imageQueryer, ids []int64) (map[int64][]Image, error) {
	out := map[int64][]Image{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT item_id, id, role, ifnull(file_hash, ''), ifnull(width, 0), ifnull(height, 0),
		ifnull(placeholder, '') FROM images WHERE item_id IN `+intList(ids)+` AND selected = 1 ORDER BY item_id, role`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var itemID int64
		var image Image
		if err := rows.Scan(&itemID, &image.ID, &image.Role, &image.FileHash, &image.Width, &image.Height, &image.Placeholder); err != nil {
			return nil, err
		}
		out[itemID] = append(out[itemID], image)
	}
	return out, rows.Err()
}
