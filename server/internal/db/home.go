package db

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Home rows the server composes.
const (
	continueWindow = 16 * 7 * 24 * time.Hour // a title untouched for longer drops off Continue Watching
	homeRowSize    = 40
)

// What each of Home's Continue rows holds: films and episodes; music; and books, comics,
// and audiobooks.
var (
	watchingKinds  = []ItemKind{KindMovie, KindEpisode}
	listeningKinds = []ItemKind{KindTrack}
	bookKinds      = []ItemKind{KindBook, KindComic, KindIssue, KindAudiobook}
)

// ContinueWatching lists the films and episodes the viewer has started and not finished, and
// the next episode of shows being watched, most recent first. A title the viewer removed from
// the row stays off it until it is played again. Not interested does not take a title off it:
// that is for recommendation rows. It covers every library: Home's row.
func (d *DB) ContinueWatching(ctx context.Context, v Viewer) ([]Item, error) {
	return d.continueRow(ctx, v, watchingKinds, "")
}

// ContinueListening is Home's Continue Listening: the songs the viewer has started and not
// finished, most recent first.
func (d *DB) ContinueListening(ctx context.Context, v Viewer) ([]Item, error) {
	return d.continueRow(ctx, v, listeningKinds, "")
}

// ContinueReading lists the books, comics, issues and audiobooks the viewer has a place in and
// has not finished, most recent first: Home's Continue your books.
func (d *DB) ContinueReading(ctx context.Context, v Viewer) ([]Item, error) {
	return d.continueRow(ctx, v, bookKinds, "")
}

// ContinueIn is everything in progress in one library, by its public id: that library's
// landing page, whatever its kind.
func (d *DB) ContinueIn(ctx context.Context, v Viewer, library string) ([]Item, error) {
	return d.continueRow(ctx, v, nil, library)
}

// continueRow lists what is in progress among kinds (nil: any kind) in library ("": every one).
func (d *DB) continueRow(ctx context.Context, v Viewer, kinds []ItemKind, library string) ([]Item, error) {
	return d.continueItems(ctx, v, kinds, library, homeRowSize)
}

// continueItems reads this profile's started titles; limit < 0 reads its complete Continue source for See all.
func (d *DB) continueItems(ctx context.Context, v Viewer, kinds []ItemKind, library string, limit int) ([]Item, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	within := ""
	if library != "" {
		libraries, err := librariesInScope(ctx, tx, acc, library)
		if err != nil {
			return nil, err
		}
		within = " AND i.library_id IN " + intList(libraries)
	}
	// Read from the viewer's own recent state, newest first, and stop at a row's worth. Titles
	// played at the same moment go by id, newest first: the order of the recent-state index, so
	// the read stops early, and the order the next episodes are merged in below, so the first
	// titles read are the first titles of the whole source.
	vis := acc.visible("i")
	if len(kinds) > 0 && !slices.ContainsFunc(kinds, func(k ItemKind) bool { return !k.Playable() }) {
		vis = acc.visibleLeaf("i")
	}
	// A finished title played again is started again: its resume point is newer than the finish.
	// Those rows are outside the in-progress index and have one of their own, so they are a read
	// of their own, bounded by the window for every kind: an abandoned rewatch ends, and the
	// show's next episode returns.
	since := time.Now().Add(-continueWindow).UnixMilli()
	started := []string{
		` FROM user_item_state s CROSS JOIN items i ON i.id = s.item_id
		WHERE s.profile_id = @viewer_profile AND (s.last_played_at > @since OR i.kind = ` + fmt.Sprint(int(KindEpisode)) + `) AND s.played = 0
		AND (s.position_ms > 0 OR s.position_text IS NOT NULL)`,
		` FROM user_item_state s INDEXED BY user_item_state_played_again CROSS JOIN items i ON i.id = s.item_id
		WHERE s.profile_id = @viewer_profile AND s.last_played_at > @since AND ` + playedAgain("s"),
	}
	args := append(v.args(), sql.Named("since", since), sql.Named("limit", limit))
	var items []Item
	for n := range started {
		started[n] += ` AND s.last_played_at > ifnull(s.continue_dismissed_at, 0) AND ` + kindIn(kinds) + vis + within
		found, err := startedItems(ctx, tx, `SELECT `+itemColumns(acc)+started[n]+` ORDER BY s.last_played_at DESC, s.item_id DESC LIMIT @limit`, args)
		if err != nil {
			return nil, err
		}
		items = append(items, found...)
	}
	slices.SortFunc(items, func(a, b Item) int {
		return cmp.Or(cmp.Compare(b.State.LastPlayedAt, a.State.LastPlayedAt), cmp.Compare(b.ID, a.ID))
	})
	if limit >= 0 {
		items = items[:min(len(items), limit)]
	}
	if slices.Contains(kinds, KindAudiobook) {
		if err := chaptersAt(ctx, tx, items); err != nil {
			return nil, err
		}
	}
	if kinds == nil || slices.Contains(kinds, KindEpisode) {
		// A show with an episode started offers no next episode, even when that episode is
		// beyond the titles read. When fewer than limit rows were found, items already holds
		// every started episode.
		var shows []int64
		if limit >= 0 && len(items) == limit {
			for _, from := range started {
				more, err := ids(ctx, tx, `SELECT DISTINCT i.root_id`+from+` AND i.kind = `+fmt.Sprint(int(KindEpisode))+` AND i.root_id IS NOT NULL`, args...)
				if err != nil {
					return nil, err
				}
				shows = append(shows, more...)
			}
		}
		if items, err = continueNext(ctx, tx, v, acc, library, items, shows, limit, 0); err != nil {
			return nil, err
		}
	}
	if err := loadImages(ctx, tx, items); err != nil {
		return nil, err
	}
	if kinds == nil {
		return items, loadLeafCounts(ctx, tx, v, acc, items)
	}
	return items, nil
}

func startedItems(ctx context.Context, tx *sql.Tx, query string, args []any) ([]Item, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []Item
	for rows.Next() {
		var it Item
		if err := scanItem(rows, &it); err != nil {
			return nil, err
		}
		items = append(items, it)
	}
	return items, rows.Err()
}

// continueNext offers the next episode between plays. Candidates come from the profile's
// watched episodes, without an expiry: a season may arrive years after the last play.
// Each next episode is one seek in that show's episode order.
// limit is -1 for all of Home's source; show is 0 for Home or one show's detail page.
// A show's play target ignores Home dismissal.
func continueNext(ctx context.Context, tx *sql.Tx, v Viewer, acc access, library string, items []Item, started []int64, limit int, show int64) ([]Item, error) {
	within := ""
	if library != "" {
		libraries, err := librariesInScope(ctx, tx, acc, library)
		if err != nil {
			return nil, err
		}
		within = " AND e.library_id IN " + intList(libraries)
	}
	// The shows to offer a next episode of, the most recently watched first, a few at a time.
	more := watchedShows(ctx, tx, v, acc, within, limit)
	if show != 0 {
		more = oneWatchedShow(ctx, tx, v, acc, show)
	}
	seen, activity := map[int64]bool{}, map[int64]int64{}
	for _, item := range items {
		activity[item.ID] = item.State.LastPlayedAt
		if item.Kind == KindEpisode {
			seen[item.RootID] = true
		}
	}
	for _, root := range started {
		seen[root] = true
	}
	added := false
	for {
		recent, err := more()
		if err != nil {
			return nil, err
		}
		if len(recent) == 0 {
			break
		}
		// A row's worth of shows at a time: each batch is one look for all its next episodes.
		full := false
		for len(recent) > 0 && !full {
			batch := recent[:min(len(recent), nextEpisodeBatch)]
			recent = recent[len(batch):]
			var ask []recentEpisode
			for _, previous := range batch {
				if !seen[previous.root] {
					ask = append(ask, previous)
				}
			}
			found, err := nextEpisodes(ctx, tx, v, acc, ask)
			if err != nil {
				return nil, err
			}
			for _, previous := range batch {
				if limit >= 0 {
					// The shows still to look at were played no later than this one: once a row's worth
					// of titles is newer, none of their next episodes can be among them.
					newer := 0
					for _, item := range items {
						if activity[item.ID] > previous.at {
							newer++
						}
					}
					if newer >= limit {
						full = true
						break
					}
				}
				next, ok := found[previous.root]
				if seen[previous.root] || !ok {
					continue
				}
				if show != 0 || previous.at > next.dismissedAt {
					items = append(items, next.Item)
					activity[next.ID] = previous.at
					added = true
				}
			}
		}
		if full {
			break
		}
	}
	if !added {
		return items, nil
	}
	slices.SortFunc(items, func(a, b Item) int {
		return cmp.Or(cmp.Compare(activity[b.ID], activity[a.ID]), cmp.Compare(b.ID, a.ID))
	})
	if limit >= 0 {
		items = items[:min(len(items), limit)]
	}
	return items, nil
}

// RecentlyAdded lists the newest titles across the libraries the viewer may see: films and
// books by when they were added, shows and albums by their newest episode or track, so a show
// with a new episode is new again. It reads the newest few hundred playable items of each
// library through the "date added" index, whatever the size of the library.
func (d *DB) RecentlyAdded(ctx context.Context, v Viewer) ([]Item, error) {
	return d.RecentlyAddedIn(ctx, v, "")
}

type recentLeaf struct {
	kind  ItemKind
	title string // the column that names the title a leaf belongs to
	batch int    // rows to fetch per step
}

var (
	allRecentLeaves = []recentLeaf{
		{KindMovie, "i.id", homeRowSize},
		{KindEpisode, "ifnull(i.root_id, i.id)", 400},
		{KindTrack, "ifnull(i.parent_id, i.id)", 400},
		{KindBook, "i.id", homeRowSize},
		{KindAudiobook, "i.id", homeRowSize},
		{KindComic, "i.id", homeRowSize},
		{KindIssue, "ifnull(i.parent_id, i.id)", 400},
	}
	libraryRecentLeaves = map[string][]recentLeaf{
		LibraryMovies:     {{KindMovie, "i.id", homeRowSize}},
		LibraryShows:      {{KindEpisode, "ifnull(i.root_id, i.id)", 400}},
		LibraryAnime:      {{KindMovie, "i.id", homeRowSize}, {KindEpisode, "ifnull(i.root_id, i.id)", 400}},
		LibraryMusic:      {{KindTrack, "ifnull(i.parent_id, i.id)", 400}},
		LibraryAudiobooks: {{KindAudiobook, "i.id", homeRowSize}},
		LibraryBooks:      {{KindBook, "i.id", homeRowSize}, {KindComic, "i.id", homeRowSize}, {KindIssue, "ifnull(i.parent_id, i.id)", 400}},
		LibraryComics:     {{KindComic, "i.id", homeRowSize}, {KindIssue, "ifnull(i.parent_id, i.id)", 400}, {KindBook, "i.id", homeRowSize}},
	}
)

// RecentlyAddedIn is RecentlyAdded for one library, by its public id: that library's landing
// page. "" is every library.
func (d *DB) RecentlyAddedIn(ctx context.Context, v Viewer, library string) ([]Item, error) {
	if library == "" {
		// Cross-library Home reads the covering items_home_added index in one walk rather than
		// probing every leaf kind across every library.
		page, err := d.HomeRowItems(ctx, v, "recently_added", ItemQuery{Limit: homeRowSize})
		return page.Items, err
	}
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	type libRow struct {
		id   int64
		kind string
	}
	libraries, err := queryAll(ctx, tx, `SELECT l.id, l.kind FROM libraries l WHERE `+acc.libraryVisible("l.id")+` AND l.public_id = ?`,
		[]any{library}, func(l *libRow) []any { return []any{&l.id, &l.kind} })
	if err != nil || len(libraries) == 0 {
		return nil, err
	}
	type newest struct {
		id, leafID, addedAt int64
	}
	var titles []newest
	seen := map[int64]bool{}
	for _, lib := range libraries {
		leaves := libraryRecentLeaves[lib.kind]
		if len(leaves) == 0 {
			leaves = allRecentLeaves
		}
		for _, leaf := range leaves {
			from := "items i"
			rated, err := acc.ratedIn(ctx, tx, lib.id, fmt.Sprintf("(%d)", leaf.kind))
			if err != nil {
				return nil, err
			}
			if rated == 0 {
				continue
			}
			may := acc.visibleLeaf("i")
			if rated < sparseRated {
				from, may = "items i INDEXED BY items_by_rating", "(1"+acc.rated("i", "")+acc.unblocked("i")+")"
			}
			inLibrary := 0
			seek := ""
			args := []any{lib.id, leaf.kind, leaf.batch}
			for inLibrary < homeRowSize {
				rows, err := queryAll(ctx, tx, `SELECT `+leaf.title+`, i.id, i.added_at FROM `+from+` WHERE i.library_id=? AND i.kind=? AND `+
					may+seek+` ORDER BY i.added_at DESC,i.id DESC LIMIT ?`, args,
					func(n *newest) []any { return []any{&n.id, &n.leafID, &n.addedAt} })
				if err != nil {
					return nil, err
				}
				for _, row := range rows {
					if !seen[row.id] && inLibrary < homeRowSize {
						seen[row.id] = true
						inLibrary++
						titles = append(titles, row)
					}
				}
				if len(rows) < leaf.batch || inLibrary == homeRowSize {
					break
				}
				last := rows[len(rows)-1]
				seek = " AND (i.added_at,i.id)<(?,?)"
				args = []any{lib.id, leaf.kind, last.addedAt, last.leafID, leaf.batch}
			}
		}
	}
	slices.SortStableFunc(titles, func(a, b newest) int { return cmp.Or(cmp.Compare(b.addedAt, a.addedAt), cmp.Compare(b.id, a.id)) })
	titles = titles[:min(len(titles), homeRowSize)]
	if len(titles) == 0 {
		return nil, nil
	}
	list := make([]int64, len(titles))
	for n, title := range titles {
		list[n] = title.id
	}
	rawIDs, err := json.Marshal(list)
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+`, i.home_added_at FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value`+
		stateJoin+acc.visible("i"), append(v.args(), sql.Named("ids", string(rawIDs)))...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []Item
	for rows.Next() {
		var it Item
		var added int64
		if err := scanItem(rows, &it, &added); err != nil {
			return nil, err
		}
		it.sortValues = []any{added}
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	slices.SortFunc(items, func(a, b Item) int {
		return cmp.Or(cmp.Compare(b.sortValues[0].(int64), a.sortValues[0].(int64)), cmp.Compare(b.ID, a.ID))
	})
	if err := loadImages(ctx, tx, items); err != nil {
		return nil, err
	}
	return items, loadLeafCounts(ctx, tx, v, acc, items)
}

// HomeView is a saved view put on Home: its name, its library and its sort and filters.
type HomeView struct {
	PublicID, Name, Library, Query string
}

// HomeViews reads the saved views with these ids that the viewer may read, in no particular
// order. One that was deleted, is not a saved view, or is of a library the viewer may no longer
// see is left out, so Home never names it.
func (d *DB) HomeViews(ctx context.Context, v Viewer, publicIDs []string) ([]HomeView, error) {
	if len(publicIDs) == 0 {
		return nil, nil
	}
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(publicIDs)
	if err != nil {
		return nil, err
	}
	return queryAll(ctx, tx, `SELECT l.public_id, l.name, ifnull((SELECT public_id FROM libraries WHERE id = l.library_id), ''),
		ifnull(l.rules, '') FROM json_each(@views) j CROSS JOIN lists l ON l.public_id = j.value
		WHERE l.kind = '`+ListSavedView+`' AND `+acc.readable(),
		append(v.args(), sql.Named("views", string(raw))),
		func(h *HomeView) []any { return []any{&h.PublicID, &h.Name, &h.Library, &h.Query} })
}

// kindIn is the condition that a title is one of kinds, or always true for nil (any kind).
func kindIn(kinds []ItemKind) string {
	list := make([]string, len(kinds))
	for n, kind := range kinds {
		list[n] = strconv.Itoa(int(kind))
	}
	if kinds == nil {
		return "1 AND "
	}
	return "i.kind IN (" + strings.Join(list, ", ") + ") AND "
}

// Chapter is a chapter of a title's file, numbered from 1 through the whole file.
type Chapter struct {
	Number         int
	Title          string
	StartMS, EndMS int64
}

// chaptersAt gives each audiobook of a Continue row the chapter its place is in, so its card can
// say "Chapter 5 · 9 h 12 min left" (tablet-read frame 11). A book of several files, or a place
// outside every chapter, has none: the card then says only the time left.
func chaptersAt(ctx context.Context, tx *sql.Tx, items []Item) error {
	for n := range items {
		it := &items[n]
		if it.Kind != KindAudiobook || it.State.PositionMS <= 0 {
			continue
		}
		var c Chapter
		err := tx.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM media_markers o WHERE o.media_id = k.media_id AND o.kind = ?1
				AND o.start_ms <= k.start_ms), ifnull(k.title, ''), k.start_ms, k.end_ms
			FROM media m JOIN media_markers k ON k.media_id = m.id
			WHERE m.item_id = ?2 AND k.kind = ?1 AND k.start_ms <= ?3 AND k.end_ms > ?3
				AND (SELECT count(*) FROM media_parts p WHERE p.media_id = m.id) = 1
			ORDER BY m.id, k.start_ms DESC LIMIT 1`, MarkerChapter, it.ID, it.State.PositionMS).Scan(&c.Number, &c.Title, &c.StartMS, &c.EndMS)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		it.Chapter = &c
	}
	return nil
}

// RecentlyAddedCursor continues the indexed Home preview in the ordinary row list's order.
func RecentlyAddedCursor(items []Item) string {
	if len(items) < homeRowSize {
		return ""
	}
	last := items[len(items)-1]
	return (listCursor{Sort: SortAdded, Desc: true, Values: last.sortValues, ID: last.ID}).encode()
}
