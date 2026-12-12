package db

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server-next/internal/searchtext"
)

// A search matches whole words and the beginnings of words, in titles and in the names of
// people, ignoring case, accents and punctuation. It does not correct typing mistakes.
//
// The index knows nothing of who may see what. A search takes the ids that match, best first,
// from search.db and checks them against the main database with the same condition every
// other read uses, a batch at a time, until the page is full.
//
// Best first means: a title that is exactly what was typed, then one that begins with it,
// then one that contains every word, then a match through a name outside the title (the
// original title, or the show, artist or album it belongs to). Inside each of those the order
// is the order titles were added to the server, which keeps a scrolled list stable.

// SearchBest is the sort a search has unless another is asked for. A search of one kind can
// also be sorted by SortTitle, SortYear or SortAdded.
const SearchBest = "best"

const (
	searchGroupSize = 12 // results of each kind when every kind is asked for
	searchGroupMax  = 40
	// searchMaxWords bounds a query written without spaces, where every character is a word.
	searchMaxWords = 24
)

var (
	// searchCheckCap bounds visible People totals and matches offered for sorting.
	// Hidden matches are checked in batches and do not consume that budget.
	searchCheckCap       = 2000
	searchHiddenCheckCap = 2000 // a page stops here and returns a continuation cursor
)

// SearchQuery is what to search for. Kind is one of the group names ("movie", "person", ...)
// or empty for the first results of every group.
type SearchQuery struct {
	// Library limits a picker to one visible library; empty searches the server.
	Library string
	Text    string
	Kind    string
	Sort    string
	Desc    bool
	Cursor  string
	Limit   int
}

// SearchGroup is the results of one kind. People is filled for the "person" group and Items
// for every other. Total is how many results of this kind the viewer may see; it is counted
// (Counted) on a first page and not on later ones. TotalIsMinimum says the count stopped at
// searchCheckCap matches and there may be more.
type SearchGroup struct {
	Kind           string
	Items          []Item
	People         []Person
	Counted        bool
	Total          int
	TotalIsMinimum bool
	NextCursor     string
}

// SearchResults is the answer to a search: its groups in the order they are shown, and for
// the items in them, what each sits under (an episode's season and show, a track's album and
// artist) by public id, so a result can say where it belongs.
type SearchResults struct {
	Groups []SearchGroup
	Above  map[string]ItemRef
}

// Suggestion is one title or name to offer while a person types.
type Suggestion struct {
	Kind     string // an item kind, or "person"
	PublicID string
	Title    string
}

// searchTerms is what was typed, as words. See searchtext.Words for the two forms.
type searchTerms struct{ split, joined []string }

func parseSearch(text string) (searchTerms, error) {
	text = strings.TrimSpace(text)
	switch {
	case text == "":
		return searchTerms{}, invalid("type something to search for")
	case utf8.RuneCountInString(text) > 128:
		return searchTerms{}, invalid("a search is at most 128 characters")
	case len(strings.Fields(text)) > 8:
		return searchTerms{}, invalid("a search is at most 8 words")
	}
	split, joined := searchtext.Words(text)
	if len(split) == 0 {
		return searchTerms{}, invalid("a search needs a letter or a number")
	}
	if len(split) > searchMaxWords {
		split, joined = split[:searchMaxWords], nil
	}
	return searchTerms{split, joined}, nil
}

// either writes an expression for both forms of the words, so "spider-man" finds a title
// indexed as "spider man" and one indexed as "spiderman".
func (t searchTerms) either(expr func(words []string) string) string {
	if t.joined == nil {
		return expr(t.split)
	}
	return "(" + expr(t.split) + " OR " + expr(t.joined) + ")"
}

// searchMatch is the full-text expressions of one search: a tier for each quality of match,
// best first and none overlapping another, and one for all of them.
type searchMatch struct {
	tiers []string
	all   string
}

// match builds the expressions. Words hold only letters and numbers, so they need no
// escaping, and none can match one of a row's keys.
func (t searchTerms) match() searchMatch {
	const title = "{title joined}"
	exact := t.either(func(w []string) string { return `"` + searchWhole(w) + `"` })
	// A title that begins with what was typed is found by its keys. Asking the title column
	// for the words at its start reads the position of every match, and for a common word
	// that few titles begin with ("of") that is all of them. One typed word is looked up
	// among first words, which are few; more words among whole titles, where what was typed
	// is specific enough to match few.
	begins := t.either(func(w []string) string {
		if len(w) == 1 {
			return `"` + searchFirst(w[0]) + `" *`
		}
		return `"` + searchWhole(w) + `" *`
	})
	every := func(columns string) string {
		return t.either(func(w []string) string { return `(` + columns + `("` + strings.Join(w, `"* AND "`) + `"*))` })
	}
	inTitle, anywhere := every(title+" : "), every("")
	return searchMatch{all: anywhere, tiers: []string{exact, begins + " NOT " + exact, inTitle + " NOT " + begins, anywhere + " NOT " + inTitle}}
}

// searchCursor is where the next page of one kind starts. Clients treat it as opaque.
type searchCursor struct {
	Kind   string `json:"k"`
	Sort   string `json:"s"`
	Desc   bool   `json:"d,omitempty"`
	Tier   int    `json:"t,omitempty"`
	After  int64  `json:"a,omitempty"` // best first: the last row of the tier already sent
	Offset int    `json:"o,omitempty"` // any other sort: how many rows were sent
}

func (c searchCursor) encode() string {
	raw, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(raw)
}

// searcher is one request's view of the two files.
type searcher struct {
	ctx   context.Context
	tx    *sql.Tx // the main database
	index *sql.DB // search.db; its publication waits for done
	v     Viewer
	acc   access
	match searchMatch
	// What this request has already asked the main database: whether each row may be seen.
	checked map[int64]bool
	stale   bool  // the follower does not describe this main-database snapshot
	cursor  int64 // the cursor read from this index snapshot
}

// narrowed is an expression over titles that leaves out what the viewer's libraries, rating
// limit and blocked labels hide, by the facts each row of the index carries:
// "((expr) AND (its libraries) AND (the rating ages within its limit)) NOT (its blocked labels)".
func (a access) narrowed(expr string) string {
	any := func(keys []string) string { return `("` + strings.Join(keys, `" OR "`) + `")` }
	out := "(" + expr + ")"
	if a.known && !a.allLibraries {
		keys := []string{searchLibrary(0)} // no library at all: nothing matches
		for _, id := range a.libraries {
			keys = append(keys, searchLibrary(id))
		}
		out += " AND " + any(keys)
	}
	if a.maxAge != nil {
		keys := []string{searchRating(-1)} // a limit below every rating: nothing matches
		if a.allowUnrated {
			keys = append(keys, searchUnrated)
		}
		for age := 0; age <= *a.maxAge; age++ {
			keys = append(keys, searchRating(int64(age)))
		}
		out += " AND " + any(keys)
	}
	if len(a.blockedTags) > 0 {
		keys := make([]string, len(a.blockedTags))
		for n, id := range a.blockedTags {
			keys[n] = searchTag(id)
		}
		out = "(" + out + ") NOT " + any(keys)
	}
	return out
}

// over is an expression for the rows of one group: narrowed when the group holds titles.
func (s *searcher) over(expr string, code int64) string {
	if code == searchPeople || code == 0 || s.acc.seesAll() {
		return expr
	}
	return s.acc.narrowed(expr)
}

// searcher opens both files for one request. The caller calls done when it has its answer.
func (d *DB) searcher(ctx context.Context, v Viewer, terms searchTerms) (s *searcher, done func(), err error) {
	ix := d.search
	if ix == nil {
		return nil, nil, ErrSearchUnavailable
	}
	ix.mu.RLock()
	if ix.read == nil {
		ix.mu.RUnlock()
		return nil, nil, ErrSearchUnavailable
	}
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err == nil {
		s = &searcher{ctx: ctx, tx: tx, index: ix.read, v: v, match: terms.match(), checked: map[int64]bool{}, cursor: ix.cursor.Load()}
		if s.acc, err = loadAccess(ctx, tx, v); err == nil {
			var current int64
			err = tx.QueryRowContext(ctx, `SELECT ifnull((SELECT seq FROM sqlite_sequence WHERE name = 'changes'), 0)`).Scan(&current)
			s.stale = current != s.cursor
		}
		if err != nil {
			tx.Rollback()
		}
	}
	if err != nil {
		ix.mu.RUnlock()
		return nil, nil, err
	}
	return s, func() { tx.Rollback(); ix.mu.RUnlock() }, nil
}

// Search returns results in groups. With no Kind every group comes with its first results and
// its total. With a Kind, that group comes with a page of results; its first page also
// carries every group's total, so an app can show them all.
func (d *DB) Search(ctx context.Context, v Viewer, q SearchQuery) (SearchResults, error) {
	var answer SearchResults
	fail := func(err error) (SearchResults, error) { return SearchResults{}, err }
	terms, err := parseSearch(q.Text)
	if err != nil {
		return fail(err)
	}
	var only *searchGroup
	for n := range searchGroups {
		if searchGroups[n].name == q.Kind {
			only = &searchGroups[n]
		}
	}
	if q.Kind != "" && only == nil {
		return fail(invalid("unknown kind %q", q.Kind))
	}
	if q.Sort == "" {
		q.Sort = SearchBest
	}
	switch {
	case q.Sort == SearchBest:
	case only == nil:
		return fail(invalid("results of every kind come best match first; choose a kind to sort them"))
	case q.Sort == SortTitle, (q.Sort == SortYear || q.Sort == SortAdded) && only.code != searchPeople && only.name != "artist":
	default:
		return fail(invalid("unknown sort %q for %s results", q.Sort, q.Kind))
	}
	var from searchCursor
	if q.Cursor != "" {
		raw, err := base64.RawURLEncoding.DecodeString(q.Cursor)
		if err == nil {
			err = json.Unmarshal(raw, &from)
		}
		if err != nil || from.Kind != q.Kind || from.Sort != q.Sort || from.Desc != q.Desc || from.Tier < 0 || from.Offset < 0 {
			return fail(invalid("the cursor does not belong to this search"))
		}
	}
	limit, most := searchGroupSize, searchGroupMax
	if only != nil {
		limit, most = defaultPageSize, maxPageSize
	}
	if q.Limit > 0 {
		limit = min(q.Limit, most)
	}

	s, done, err := d.searcher(ctx, v, terms)
	if err != nil {
		return fail(err)
	}
	defer done()
	if q.Library != "" {
		var libraryID int64
		err := s.tx.QueryRowContext(ctx, `SELECT id FROM libraries WHERE public_id = ? AND `+s.acc.libraryVisible("id"), q.Library).Scan(&libraryID)
		if err != nil {
			return fail(notFound(err))
		}
		s.acc.allLibraries, s.acc.libraries = false, []int64{libraryID}
	}
	var totals map[int64]searchTotal
	if q.Cursor == "" {
		if totals, err = s.totals(); err != nil {
			return fail(err)
		}
	}
	if only == nil {
		var shown []int64
		for _, g := range searchGroups {
			if totals[g.code].visible > 0 {
				shown = append(shown, g.code)
			}
		}
		if err := s.warm(shown, limit); err != nil {
			return fail(err)
		}
	}
	var out []SearchGroup
	var pages [][]int64 // the rows of each group in out
	var shown []int64
	for n := range searchGroups {
		g := &searchGroups[n]
		if q.Cursor != "" && g != only {
			continue
		}
		total := totals[g.code]
		group := SearchGroup{Kind: g.name, Counted: q.Cursor == "", Total: total.visible, TotalIsMinimum: total.minimum}
		var rows []int64
		if (only == nil || only == g) && (!group.Counted || group.Total > 0 || group.TotalIsMinimum) {
			// A group's cursor names the group, so the rest of it is asked for by its kind.
			start, next := searchCursor{Kind: g.name, Sort: q.Sort, Desc: q.Desc}, searchCursor{}
			if q.Cursor != "" {
				start = from
			}
			if q.Sort == SearchBest {
				known := -1
				if group.Counted && !group.TotalIsMinimum {
					known = group.Total
				}
				rows, next, err = s.best(s.match.tiers, g.code, start, limit, known)
			} else {
				rows, next, err = s.sorted(g.code, start, limit)
			}
			if err != nil {
				return fail(err)
			}
			if next.Tier >= 0 {
				group.NextCursor = next.encode()
			}
		}
		out, pages, shown = append(out, group), append(pages, rows), append(shown, rows...)
	}
	// Everything shown is loaded together: one read of items, pictures and counts, not one a group.
	items, people, err := s.load(shown)
	if err != nil {
		return fail(err)
	}
	if answer.Above, err = s.above(items); err != nil {
		return fail(err)
	}
	for n, rows := range pages {
		for _, row := range rows {
			if item, ok := items[row]; ok {
				out[n].Items = append(out[n].Items, item)
			}
			if person, ok := people[row]; ok {
				out[n].People = append(out[n].People, person)
			}
		}
	}
	answer.Groups = out
	return answer, nil
}

// candidates reads the rows of one group (or, with code 0, of every group) that match, in
// row order, after a given row.
func (s *searcher) candidates(expr string, code, after int64, limit int) ([]int64, error) {
	first, last := searchRow(code, 0), searchRow(code+1, 0)-1
	if code == 0 {
		last = searchRow(int64(len(searchGroups))+1, 0)
	}
	rows, err := s.index.QueryContext(s.ctx, `SELECT rowid FROM search_titles WHERE search_titles MATCH ? AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`,
		s.candidateMatch(expr, code), max(after, first), last, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var row int64
		if err := rows.Scan(&row); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// seesAll reports whether nothing is kept from the viewer, so a search has nothing to check.
func (a access) seesAll() bool { return a.visible("i") == "(1)" }

// The sources that pick, from ids bound as @ids, the items and the people the viewer may
// see. A person is seen through any title of theirs the viewer may see. CROSS JOIN keeps the
// order as written, so each statement starts from the ids and looks each one up; left to
// choose, SQLite may start from a library's whole index instead.
func (s *searcher) visibleItems() string {
	return `FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value WHERE ` + s.acc.visible("i")
}

func (s *searcher) visiblePeople() string {
	return `FROM json_each(@ids) j WHERE EXISTS (SELECT 1 FROM credits c
		CROSS JOIN items i ON i.id = c.item_id WHERE c.person_id = j.value AND ` + s.acc.visible("i") + `)`
}

func (s *searcher) args(ids []int64) []any { return append(s.v.args(), sql.Named("ids", idsJSON(ids))) }

// split separates rows into the ids of items and the ids of people.
func splitRows(rows []int64) (items, people []int64) {
	for _, row := range rows {
		if row>>searchIDBits == searchPeople {
			people = append(people, searchRowID(row))
		} else {
			items = append(items, searchRowID(row))
		}
	}
	return items, people
}

// check asks the main database which of some rows the viewer may see: one statement for the
// items among them and one for the people, however many groups they come from.
func (s *searcher) check(rows []int64) (map[int64]bool, error) {
	seen := make(map[int64]bool, len(rows))
	items, people := splitRows(rows)
	itemRow := make(map[int64]int64, len(items)) // an item is in one group, so its id names its row
	for _, row := range rows {
		if row>>searchIDBits != searchPeople {
			itemRow[searchRowID(row)] = row
		}
	}
	if len(items) > 0 {
		found, err := ids(s.ctx, s.tx, `SELECT i.id `+s.visibleItems(), s.args(items)...)
		if err != nil {
			return nil, err
		}
		for _, id := range found {
			seen[itemRow[id]] = true
		}
	}
	if len(people) > 0 {
		found, err := ids(s.ctx, s.tx, `SELECT j.value `+s.visiblePeople(), s.args(people)...)
		if err != nil {
			return nil, err
		}
		for _, id := range found {
			seen[searchRow(searchPeople, id)] = true
		}
	}
	return seen, nil
}

// visible says which of some matching rows the viewer may see, asking the main database only
// about rows this request has not asked about before. With nothing kept from the viewer that
// is all of them: a row whose title was deleted a moment ago is dropped when the page is loaded.
func (s *searcher) visible(rows []int64) (map[int64]bool, error) {
	seen := make(map[int64]bool, len(rows))
	if s.acc.seesAll() && !s.stale {
		for _, row := range rows {
			seen[row] = true
		}
		return seen, nil
	}
	var ask []int64
	for _, row := range rows {
		if known, ok := s.checked[row]; ok {
			seen[row] = known
		} else {
			ask = append(ask, row)
		}
	}
	if len(ask) == 0 {
		return seen, nil
	}
	asked, err := s.check(ask)
	if err != nil {
		return nil, err
	}
	for _, row := range ask {
		seen[row] = asked[row]
		if asked[row] || len(s.checked) < searchCheckCap {
			s.checked[row] = asked[row]
		}
	}
	return seen, nil
}

// firstBatch is how many matches a page of limit results reads from the index to begin with.
func firstBatch(limit int) int { return max(2*(limit+1), 50) }

// warm asks about the first matches of several groups in one statement, so the page of each
// that follows finds them already answered. A statement that asks what a profile with
// blocked labels may see costs the same few milliseconds however few rows it asks about, so
// one for every group is much cheaper than one a group.
func (s *searcher) warm(codes []int64, limit int) error {
	if s.acc.seesAll() {
		return nil
	}
	batch := firstBatch(limit)
	var ask []int64
	for _, code := range codes {
		// The same reads a page makes: each tier from its start, until one fills a batch.
		for _, tier := range s.match.tiers {
			rows, err := s.candidates(tier, code, 0, batch)
			if err != nil {
				return err
			}
			ask = append(ask, rows...)
			if len(rows) == batch {
				break
			}
		}
	}
	_, err := s.visible(ask)
	return err
}

type searchTotal struct {
	visible int
	minimum bool
}

// totals counts the results of every kind the viewer may see.
//
// Titles are counted exactly without reading their rows. Each kind is a range of rows in the
// index and is counted by its own statement, all of them at once on the index's connections:
// one statement that groups every match by kind has to sort them first and takes about four
// times as long. A count takes in the matches in the viewer's libraries and within its rating
// limit that carry none of its blocked labels, by the facts each row of the index carries.
//
// People have no such facts: a person is seen through any one title. For a viewer with
// restrictions the matching people are checked one by one, up to searchCheckCap of them, and
// what was learned is kept for the pages that follow.
func (s *searcher) totals() (map[int64]searchTotal, error) {
	totals := map[int64]searchTotal{}
	if !s.acc.known {
		return totals, nil
	}
	changed, missing, err := s.changedMatches()
	if err != nil {
		return nil, err
	}
	if missing {
		return s.currentTotals()
	}
	var counting sync.WaitGroup
	var mu sync.Mutex
	var failed error
	for _, g := range searchGroups {
		if g.code == searchPeople && !s.acc.seesAll() {
			continue
		}
		counting.Go(func() {
			var n int
			err := s.index.QueryRowContext(s.ctx, `SELECT count(*) FROM search_titles WHERE search_titles MATCH ? AND rowid > ? AND rowid < ?`,
				s.over(s.match.all, g.code), searchRow(g.code, 0), searchRow(g.code+1, 0)).Scan(&n)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				failed = err
			}
			totals[g.code] = searchTotal{visible: n}
		})
	}
	emptied := map[int64]int{}
	done := func(err error) (map[int64]searchTotal, error) {
		counting.Wait()
		if err == nil {
			err = failed
		}
		if err != nil {
			return nil, err
		}
		for code, n := range emptied {
			total := totals[code]
			total.visible = max(total.visible-n, 0)
			totals[code] = total
		}
		if err := s.correctTotals(totals, changed); err != nil {
			return nil, err
		}
		return totals, nil
	}
	if s.acc.seesAll() {
		return done(nil)
	}
	// People are counted from titles visible in the current main-database snapshot.
	people, err := s.visibleCandidates(s.match.all, searchPeople, searchCheckCap+1)
	if err != nil {
		return done(err)
	}
	minimum := len(people) > searchCheckCap
	visible := min(len(people), searchCheckCap)
	mu.Lock()
	totals[searchPeople] = searchTotal{visible: visible, minimum: minimum}
	mu.Unlock()
	// A show, artist, album, collection or series the profile would find nothing in is not
	// listed, so it is not counted either. Read only the small set of may_empty holders from
	// items_may_empty first; when none are emptied for this profile, skip every FTS5 holder scan.
	if set := s.acc.emptiedSet(0, ""); set != "" {
		type emptyHolder struct {
			id   int64
			kind ItemKind
		}
		q := strings.Replace(set, "SELECT f.id FROM ", "SELECT f.id, f.kind FROM ", 1)
		if !s.acc.allLibraries {
			q += " AND " + s.acc.libraryVisible("f.library_id")
		}
		holders, err := queryAll(s.ctx, s.tx, q, s.v.args(), func(h *emptyHolder) []any { return []any{&h.id, &h.kind} })
		if err != nil {
			return done(err)
		}
		if len(holders) > 0 {
			byGroup := map[int64][]int64{}
			for _, h := range holders {
				if code, ok := searchGroupOf[h.kind]; ok {
					row := searchRow(code, h.id)
					if !changed[row] {
						byGroup[code] = append(byGroup[code], row)
					}
				}
			}
			for code, rowIDs := range byGroup {
				var n int
				if err := s.index.QueryRowContext(s.ctx, `SELECT count(*) FROM search_titles
					WHERE search_titles MATCH ? AND rowid IN (SELECT value FROM json_each(?))`,
					s.over(s.match.all, code), encodeInt64s(rowIDs)).Scan(&n); err != nil {
					return done(err)
				}
				emptied[code] = n
			}
		}
	}
	return done(nil)
}

// best reads the next limit results of a group, best first, from the position in from. The
// cursor it returns is where the next page starts; its Tier is -1 when there is nothing more.
// known is how many results there are in all when that has been counted, or -1: a first page
// that holds them all need not look further.
func (s *searcher) best(tiers []string, code int64, from searchCursor, limit, known int) ([]int64, searchCursor, error) {
	next, end := from, from
	end.Tier = -1
	var hits []int64
	batch := firstBatch(limit)
	tier, after := from.Tier, from.After
	hidden := 0
	for tier < len(tiers) && len(hits) != known {
		candidates, err := s.candidates(tiers[tier], code, after, batch)
		if err != nil {
			return nil, end, err
		}
		seen, err := s.visible(candidates)
		if err != nil {
			return nil, end, err
		}
		for _, row := range candidates {
			if !seen[row] {
				hidden++
				if hidden == searchHiddenCheckCap {
					next.Tier, next.After = tier, row
					return hits, next, nil
				}
				continue
			}
			if len(hits) == limit {
				return hits, next, nil // there is more: the next page starts after the last row sent
			}
			hits = append(hits, row)
			next.Tier, next.After = tier, row
		}
		switch {
		case len(candidates) < batch:
			tier, after = tier+1, 0
		default:
			after, batch = candidates[len(candidates)-1], min(batch*4, 1000)
		}
	}
	return hits, end, nil
}

// sorted reads the next limit results of a group in the order of a column of the main database.
func (s *searcher) sorted(code int64, from searchCursor, limit int) ([]int64, searchCursor, error) {
	end := from
	end.Tier = -1
	candidates, err := s.visibleCandidates(s.match.all, code, searchCheckCap+1)
	if err != nil {
		return nil, end, err
	}
	if len(candidates) > searchCheckCap {
		return nil, end, invalid("too many results to sort; type more of the name first")
	}
	direction := ""
	if from.Desc {
		direction = " DESC"
	}
	items, people := splitRows(candidates)
	query, among := `SELECT i.id `+s.visibleItems()+` ORDER BY i.sort_title`+direction+`, i.id`+direction, items
	switch {
	case code == searchPeople:
		query, among = `SELECT p.id FROM json_each(@ids) j CROSS JOIN people p ON p.id = j.value
			WHERE EXISTS (SELECT 1 FROM credits c CROSS JOIN items i ON i.id = c.item_id WHERE c.person_id = p.id AND ` + s.acc.visible("i") + `)
			ORDER BY p.sort_name` + direction + `, p.id` + direction, people
	case from.Sort == SortYear:
		query = `SELECT i.id ` + s.visibleItems() + ` ORDER BY i.year IS NULL, i.year` + direction + `, i.sort_title, i.id`
	case from.Sort == SortAdded:
		query = `SELECT i.id ` + s.visibleItems() + ` ORDER BY i.added_at` + direction + `, i.id` + direction
	}
	found, err := ids(s.ctx, s.tx, query+` LIMIT @limit OFFSET @offset`,
		append(s.args(among), sql.Named("limit", limit+1), sql.Named("offset", from.Offset))...)
	if err != nil {
		return nil, end, err
	}
	for n := range found {
		found[n] = searchRow(code, found[n])
	}
	if len(found) <= limit {
		return found, end, nil
	}
	from.Offset += limit
	return found[:limit], from, nil
}

// load reads the items and the people behind some rows, with the viewer's state and their
// pictures. A row the index still holds for something deleted a moment ago is left out.
func (s *searcher) load(rows []int64) (map[int64]Item, map[int64]Person, error) {
	itemIDs, personIDs := splitRows(rows)
	items, people := map[int64]Item{}, map[int64]Person{}
	if len(itemIDs) > 0 {
		found, err := s.tx.QueryContext(s.ctx, `SELECT `+itemColumns(s.acc)+` FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value`+stateJoin+s.acc.visible("i"),
			s.args(itemIDs)...)
		if err != nil {
			return nil, nil, err
		}
		defer found.Close()
		var list []Item
		for found.Next() {
			var it Item
			if err := scanItem(found, &it); err != nil {
				return nil, nil, err
			}
			list = append(list, it)
		}
		if err := found.Close(); err != nil {
			return nil, nil, err
		}
		if err := loadImages(s.ctx, s.tx, list); err != nil {
			return nil, nil, err
		}
		if err := loadLeafCounts(s.ctx, s.tx, s.v, s.acc, list); err != nil {
			return nil, nil, err
		}
		for _, it := range list {
			items[searchRow(searchGroupOf[it.Kind], it.ID)] = it
		}
	}
	if len(personIDs) > 0 {
		found, err := s.tx.QueryContext(s.ctx, `SELECT p.id, p.public_id, p.name, g.id, ifnull(g.role, 0), ifnull(g.file_hash, ''), ifnull(g.width, 0),
			ifnull(g.height, 0), ifnull(g.placeholder, '') FROM json_each(@ids) j CROSS JOIN people p ON p.id = j.value
			LEFT JOIN images g ON g.person_id = p.id AND g.selected = 1`, s.args(personIDs)...)
		if err != nil {
			return nil, nil, err
		}
		defer found.Close()
		for found.Next() {
			var id int64
			var p Person
			var imageID sql.NullInt64
			var image Image
			if err := found.Scan(&id, &p.PublicID, &p.Name, &imageID, &image.Role, &image.FileHash, &image.Width, &image.Height, &image.Placeholder); err != nil {
				return nil, nil, err
			}
			row := searchRow(searchPeople, id)
			if known, ok := people[row]; ok {
				p = known
			}
			if imageID.Valid {
				image.ID = imageID.Int64
				p.Images = append(p.Images, image)
			}
			people[row] = p
		}
		if err := found.Err(); err != nil {
			return nil, nil, err
		}
	}
	return items, people, nil
}

// above reads what the loaded items sit under, leaving out anything the viewer may not see.
func (s *searcher) above(items map[int64]Item) (map[string]ItemRef, error) {
	var ids []int64
	for _, item := range items {
		for _, id := range []int64{item.ParentID, item.RootID} {
			if id != 0 {
				ids = append(ids, id)
			}
		}
	}
	refs := map[string]ItemRef{}
	if len(ids) == 0 {
		return refs, nil
	}
	rows, err := s.tx.QueryContext(s.ctx, `SELECT i.public_id, i.kind, i.title, i.index_number `+s.visibleItems(), s.args(ids)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var ref ItemRef
		if err := rows.Scan(&ref.PublicID, &ref.Kind, &ref.Title, &ref.Index); err != nil {
			return nil, err
		}
		refs[ref.PublicID] = ref
	}
	return refs, rows.Err()
}

// SearchSuggestions returns the few best titles and names for what has been typed so far,
// matching in the title or name only.
func (d *DB) SearchSuggestions(ctx context.Context, v Viewer, text string, limit int) ([]Suggestion, error) {
	terms, err := parseSearch(text)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 8
	}
	limit = min(limit, 20)
	s, done, err := d.searcher(ctx, v, terms)
	if err != nil {
		return nil, err
	}
	defer done()
	rows, _, err := s.best(s.match.tiers[:3], 0, searchCursor{}, limit, -1)
	if err != nil {
		return nil, err
	}
	items, people, err := s.load(rows)
	if err != nil {
		return nil, err
	}
	var out []Suggestion
	for _, row := range rows {
		if item, ok := items[row]; ok {
			out = append(out, Suggestion{Kind: item.Kind.String(), PublicID: item.PublicID, Title: item.Title})
		}
		if person, ok := people[row]; ok {
			out = append(out, Suggestion{Kind: "person", PublicID: person.PublicID, Title: person.Name})
		}
	}
	return out, nil
}
