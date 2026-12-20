package db

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"hash/fnv"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"
)

// Mood rows: Home rows of titles sharing a mood or theme the profile likes ("Cozy stories for
// you"), each saying which titles it comes from. Every read keeps to what the profile may see:
// a title it may not see is never offered, named or counted towards a liking.
//
// Choosing the rows reads the profile's taste and ranks each tag's titles, too slow for every
// Home request in a large library. So the choice is kept in memory per profile, as title ids,
// and made again in the background (KeepMoodRows) when the profile's plays, favourites,
// ratings or restrictions change, when the title data's tags change, and when it is an hour
// old. Home reads the kept ids through the same visibility and not-watched conditions as
// everything else, so a new rating limit or blocked label applies on the very next read.
const (
	tasteRecent    = 500 // the profile's most recently played titles read for its taste
	tasteFavorites = 100 // and its most recent favourites
	moodLiked      = 3   // titles with a tag the profile must have watched or liked to get its row
	moodRowsMax    = 3   // rows on Home
	moodRowMin     = 6   // a row with fewer titles is left out
	moodBecause    = 5   // titles kept per row to say why; two are named

	moodKeptFor = time.Hour       // a choice older than this is made again when Home is read
	moodIdle    = 24 * time.Hour  // a choice Home has not read for this long is dropped, not remade
	moodFollow  = 5 * time.Second // how often the changes are read for stale choices
)

// MoodRow is one Home row of titles carrying a tag from the title data.
type MoodRow struct {
	Source         []int64 // the kept cross-library choice (canonically deduplicated), in its own order, for See all
	Version        int64   // changes only when Source changes
	LibrarySource  []int64 // all eligible copies across libraries, for single-library Discover/See all
	LibraryVersion int64   // changes only when LibrarySource changes
	NextCursor     string
	Key            string       // the tag's key in the data set, "mood:cozy"
	Label          string       // its row label, "cozy stories"
	Because        []MoodReason // up to two titles the profile watched or liked that carry it, newest first
	Items          []Item
}

// MoodReason is a title a mood row comes from, and whether the profile watched it (played or
// started it) or only liked it.
type MoodReason struct {
	Item    Item
	Watched bool
}

// keptMoodRow is a mood row as chosen, by title id.
type keptMoodRow struct {
	key, label string
	version    int64
	allVersion int64
	because    []int64 // newest first
	watched    map[int64]bool
	items      []int64 // cross-library deduplicated, best first
	allItems   []int64 // all eligible library copies, best first, for single-library views
}

type moodChoice struct {
	viewer Viewer
	rows   []keptMoodRow
	made   time.Time
	asked  time.Time
	stale  bool
}

// moodKeeper holds each profile's chosen mood rows, and which profiles Home asked for whose
// choice is missing or stale.
type moodKeeper struct {
	mu      sync.Mutex
	choices map[int64]*moodChoice
	wanted  map[int64]Viewer
	wake    chan struct{}
	cursor  int64 // the last change read
	// marked counts calls of stale: a choice made while one came is kept stale, since it may
	// have been made from the tags or file as they were before.
	marked   int64
	followed bool
}

// ask answers the kept choice (possibly stale, or none) and, unless it is fresh, asks for a new
// one.
func (k *moodKeeper) ask(v Viewer) []keptMoodRow {
	k.mu.Lock()
	defer k.mu.Unlock()
	c := k.choices[v.ProfileID]
	if c != nil {
		c.asked = time.Now()
	}
	if c != nil && !c.stale && time.Since(c.made) < moodKeptFor {
		return c.rows
	}
	if k.wanted == nil {
		k.wanted = map[int64]Viewer{}
	}
	k.wanted[v.ProfileID] = v
	if k.wake == nil {
		k.wake = make(chan struct{}, 1)
	}
	select {
	case k.wake <- struct{}{}:
	default:
	}
	if c == nil {
		return nil
	}
	return c.rows
}

func (k *moodKeeper) waker() chan struct{} {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.wake == nil {
		k.wake = make(chan struct{}, 1)
	}
	return k.wake
}

// stale marks one profile's choice, or every profile's with 0, to be made again when Home next
// reads it: that read still answers the kept rows, filtered as every read is, and the read after
// has the new ones. Nothing is made for a profile that is not reading Home, so a player's
// progress reports every few seconds cost nothing. A choice Home has not read for a day is
// dropped instead.
func (k *moodKeeper) stale(profileID int64) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.marked++
	for id, c := range k.choices {
		if profileID != 0 && id != profileID {
			continue
		}
		if time.Since(c.asked) > moodIdle {
			delete(k.choices, id)
			continue
		}
		c.stale = true
	}
}

// forget drops a profile's kept choice, as when it resets its recommendations: Home shows no
// mood rows until a new one is made from what it does next. A choice being made meanwhile is
// kept stale (see keep), so it is made again on the next read.
func (k *moodKeeper) forget(profileID int64) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.marked++
	delete(k.choices, profileID)
}

// next answers a profile whose choice is to be made, and the count of stale marks so far.
func (k *moodKeeper) next() (Viewer, int64, bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	for id, v := range k.wanted {
		delete(k.wanted, id)
		return v, k.marked, true
	}
	return Viewer{}, 0, false
}

func (k *moodKeeper) keep(v Viewer, rows []keptMoodRow, marked int64) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.choices == nil {
		k.choices = map[int64]*moodChoice{}
	}
	now := time.Now()
	asked := now
	if old := k.choices[v.ProfileID]; old != nil {
		asked = old.asked // a remake is not Home asking
	}
	k.choices[v.ProfileID] = &moodChoice{viewer: v, rows: rows, made: now, asked: asked, stale: marked != k.marked}
}

// KeepMoodRows makes the mood rows Home asks for, in the background, until ctx ends.
func (d *DB) KeepMoodRows(ctx context.Context, log *slog.Logger) {
	tick := time.NewTicker(moodFollow)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-d.moods.waker():
		}
		if err := d.RefreshMoodRows(ctx); err != nil && ctx.Err() == nil {
			log.Warn("choosing mood rows failed; they are tried again shortly", "error", err)
		}
	}
}

// RefreshMoodRows reads the changes since it last ran, marks the choices they touch stale, and
// makes every choice Home asked for since: none yet, or stale. KeepMoodRows runs it; a test can
// run it directly. One caller at a time.
func (d *DB) RefreshMoodRows(ctx context.Context) error {
	k := &d.moods
	if !k.followed {
		head, err := d.ChangesHead(ctx)
		if err != nil {
			return err
		}
		k.cursor, k.followed = head, true // nothing is kept yet, so nothing before now matters
	}
	for {
		changes, reread, head, err := d.Changes(ctx, k.cursor, 1000)
		if err != nil {
			return err
		}
		if reread {
			k.stale(0)
			k.cursor = head
			break
		}
		for _, c := range changes {
			// A play, favourite, rating or Not interested changes the taste; a restriction
			// or library Home visibility change changes what may count towards it.
			if c.Topic == TopicState || c.Topic == TopicAccess || c.Topic == TopicLibrary {
				k.stale(c.ProfileID)
			}
			k.cursor = c.ID
		}
		if len(changes) < 1000 {
			break
		}
	}
	for {
		v, marked, ok := k.next()
		if !ok {
			return nil
		}
		rows, err := d.chooseMoodRows(ctx, v)
		if err != nil {
			k.mu.Lock()
			k.wanted[v.ProfileID] = v // try again on the next round
			k.mu.Unlock()
			return err
		}
		k.keep(v, rows, marked)
	}
}

// MoodRows answers the profile's mood rows from its kept choice, read now through what it may
// see, leaving out what it has watched or hidden since. With no choice kept yet, or a stale one,
// it asks for a new one and Home shows it on its next read. With no title data in use there
// are none.
func (d *DB) MoodRows(ctx context.Context, v Viewer) ([]MoodRow, error) {
	return d.moodRows(ctx, v, "", true, homeRowSize)
}

// MoodRowsWithLimit is MoodRows capped to limit items per row (clamped to 1..homeRowSize).
func (d *DB) MoodRowsWithLimit(ctx context.Context, v Viewer, limit int) ([]MoodRow, error) {
	if limit <= 0 || limit > homeRowSize {
		limit = homeRowSize
	}
	return d.moodRows(ctx, v, "", true, limit)
}

// MoodRow opens a kept source for Home even when fewer than a Home preview remain.
func (d *DB) MoodRow(ctx context.Context, v Viewer, key string) (MoodRow, error) {
	rows, err := d.moodRows(ctx, v, key, true, homeRowSize)
	if err == nil && len(rows) == 0 {
		err = ErrNotFound
	}
	if len(rows) == 0 {
		return MoodRow{}, err
	}
	return rows[0], err
}

// MoodRowForLibrary opens a kept mood source for one library's Discover/See all view,
// including libraries excluded from cross-library Home.
func (d *DB) MoodRowForLibrary(ctx context.Context, v Viewer, key string) (MoodRow, error) {
	rows, err := d.moodRows(ctx, v, key, false, homeRowSize)
	if err == nil && len(rows) == 0 {
		err = ErrNotFound
	}
	if len(rows) == 0 {
		return MoodRow{}, err
	}
	return rows[0], err
}

func (d *DB) moodRows(ctx context.Context, v Viewer, key string, homeOnly bool, rowLimit int) ([]MoodRow, error) {
	if d.titleData.Load() == nil {
		return nil, nil
	}
	kept := d.moods.ask(v)
	if len(kept) == 0 {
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
	if homeOnly {
		if acc, err = acc.forHome(ctx, tx); err != nil {
			return nil, err
		}
	}
	var out []MoodRow
	for _, k := range kept {
		if key != "" && k.key != key {
			continue
		}
		because, err := itemsByID(ctx, tx, v, acc, k.because, "")
		if err != nil {
			return nil, err
		}
		if len(because) == 0 {
			continue // every title it came from is hidden now
		}
		rowCap := min(max(rowLimit, 1), homeRowSize)
		var items []Item
		for start := 0; start < len(k.items) && len(items) < rowCap; start += homeRowSize * 2 {
			part, err := itemsByID(ctx, tx, v, acc, k.items[start:min(len(k.items), start+homeRowSize*2)],
				` AND ifnull(s.played, 0) = 0 AND ifnull(s.favorite, 0) = 0 AND ifnull(s.hidden, 0) = 0`)
			if err != nil {
				return nil, err
			}
			items = append(items, part...)
		}
		row := MoodRow{
			Key: k.key, Label: k.label,
			Source: k.items, Version: k.version,
			LibrarySource: k.allItems, LibraryVersion: k.allVersion,
		}
		row.Items = items[:min(len(items), rowCap)]
		if key == "" && len(row.Items) < min(moodRowMin, rowCap) {
			continue
		}
		if len(row.Items) > 0 {
			last := row.Items[len(row.Items)-1]
			at := slices.Index(k.items, last.ID)
			if at < len(k.items)-1 {
				row.NextCursor = (listCursor{Sort: SortOrder, Values: []any{int64(at)}, ID: last.ID, Seed: k.version}).encode()
			}
		}
		for _, it := range because[:min(2, len(because))] {
			row.Because = append(row.Because, MoodReason{Item: it, Watched: k.watched[it.ID]})
		}
		out = append(out, row)
	}
	for n := range out {
		if err := loadImages(ctx, tx, out[n].Items); err != nil {
			return nil, err
		}
		if err := loadLeafCounts(ctx, tx, v, acc, out[n].Items); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// chooseMoodRows chooses the profile's mood rows: the tags most common among the films and shows
// it played or favourited recently (a title marked watched by hand without playing is not
// read: only plays and favourites have an index by time), each in at least three of them more
// than the titles it marked Not interested,
// strongest first, and for each the best-rated titles with that tag it has not watched, rated
// titles first and then the newest. A title is in one row at most.
func (d *DB) chooseMoodRows(ctx context.Context, v Viewer) ([]keptMoodRow, error) {
	td := d.titleData.Load()
	if td == nil {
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
	homeAcc, err := acc.forHome(ctx, tx)
	if err != nil {
		return nil, err
	}
	// The taste: titles (an episode counts as its show) the profile played, started or liked
	// since it last reset its recommendations, newest first, read from its two state indexes. Both the item played and the title it
	// belongs to must be visible on Home now; a low rating or Not interested is not a liking.
	type tasteTitle struct {
		id      int64
		at      int64
		watched bool
	}
	taste, err := queryAll(ctx, tx, `SELECT t.id, max(max(ifnull(s.last_played_at, 0), ifnull(s.favorite_at, 0))) AS at,
			max(s.played = 1 OR s.last_played_at IS NOT NULL OR ifnull(s.position_ms, 0) > 0)
		FROM (SELECT item_id FROM (SELECT item_id FROM user_item_state WHERE profile_id = @viewer_profile AND last_played_at > `+tasteSince+`
				ORDER BY last_played_at DESC LIMIT `+fmt.Sprint(tasteRecent)+`)
			UNION SELECT item_id FROM (SELECT item_id FROM user_item_state WHERE profile_id = @viewer_profile AND favorite = 1 AND favorite_at > `+tasteSince+`
				ORDER BY favorite_at DESC LIMIT `+fmt.Sprint(tasteFavorites)+`)) r
		CROSS JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = r.item_id
		CROSS JOIN items i ON i.id = s.item_id CROSS JOIN items t ON t.id = ifnull(i.root_id, i.id)
		WHERE s.hidden = 0 AND ifnull(s.rating, 10) > 4 AND (s.played = 1 OR s.favorite = 1 OR s.position_ms > 0)
		AND t.kind IN `+intList([]int64{int64(KindMovie), int64(KindShow)})+` AND `+homeAcc.visible("i")+` AND `+homeAcc.visible("t")+`
		GROUP BY t.id ORDER BY at DESC, t.id DESC`, v.args(),
		func(l *tasteTitle) []any { return []any{&l.id, &l.at, &l.watched} })
	if err != nil || len(taste) < moodLiked {
		return nil, err
	}
	rawTasteIDs := make([]int64, len(taste))
	for n, l := range taste {
		rawTasteIDs[n] = l.id
	}
	tasteCIDs, err := loadCanonicalIdentitiesByID(ctx, tx, rawTasteIDs)
	if err != nil {
		return nil, err
	}
	// Deduplicate taste by canonical identity so playing two library copies of one
	// title counts once toward moodLiked and never names the same title twice.
	tasteSeen := newCanonicalSet()
	dedupTaste := make([]tasteTitle, 0, len(taste))
	for _, l := range taste {
		if tasteSeen.addIfNew(tasteCIDs[l.id]) {
			dedupTaste = append(dedupTaste, l)
		}
	}
	if len(dedupTaste) < moodLiked {
		return nil, nil
	}
	tasteIDs := make([]int64, len(dedupTaste))
	newest := map[int64]int{}
	watched := map[int64]bool{}
	for n, l := range dedupTaste {
		tasteIDs[n], newest[l.id], watched[l.id] = l.id, n, l.watched
	}
	// How many liked titles carry each mood tag, and which, newest first.
	type carried struct {
		item int64
		tag  int64
		key  string
	}
	carries, err := queryAll(ctx, tx, `SELECT it.item_id, t.id, t.name FROM item_tags it CROSS JOIN tags t ON t.id = it.tag_id
		WHERE it.item_id IN `+intList(tasteIDs)+` AND t.kind = 'mood'`, nil,
		func(c *carried) []any { return []any{&c.item, &c.tag, &c.key} })
	if err != nil {
		return nil, err
	}
	type tagCount struct {
		id    int64
		key   string
		items []int64
	}
	byTag := map[int64]*tagCount{}
	for _, c := range carries {
		if byTag[c.tag] == nil {
			byTag[c.tag] = &tagCount{id: c.tag, key: c.key}
		}
		byTag[c.tag].items = append(byTag[c.tag].items, c.item)
	}
	// Not interested makes similar titles less likely (personal state rule 12): each title so
	// marked since the last reset counts once against every mood tag it carries: the newest 100.
	type hiddenTag struct {
		item int64
		tag  int64
	}
	against, err := queryAll(ctx, tx, `SELECT s.item_id, it.tag_id FROM (SELECT item_id FROM user_item_state WHERE profile_id = @viewer_profile AND hidden = 1
		AND hidden_at > `+tasteSince+` ORDER BY hidden_at DESC LIMIT `+fmt.Sprint(tasteFavorites)+`) s CROSS JOIN item_tags it ON it.item_id = s.item_id`,
		v.args(), func(h *hiddenTag) []any { return []any{&h.item, &h.tag} })
	if err != nil {
		return nil, err
	}
	hiddenItemIDs := make([]int64, 0, len(against))
	hiddenSeenID := map[int64]bool{}
	for _, h := range against {
		if !hiddenSeenID[h.item] {
			hiddenSeenID[h.item] = true
			hiddenItemIDs = append(hiddenItemIDs, h.item)
		}
	}
	hiddenCIDs, err := loadCanonicalIdentitiesByID(ctx, tx, hiddenItemIDs)
	if err != nil {
		return nil, err
	}
	unliked := map[int64]int{}
	unlikedPerTag := map[int64]*canonicalSet{}
	for _, h := range against {
		set := unlikedPerTag[h.tag]
		if set == nil {
			set = newCanonicalSet()
			unlikedPerTag[h.tag] = set
		}
		if set.addIfNew(hiddenCIDs[h.item]) {
			unliked[h.tag]++
		}
	}
	weight := func(tc *tagCount) int { return len(tc.items) - unliked[tc.id] }
	var liked []*tagCount
	for _, tc := range byTag {
		if weight(tc) >= moodLiked {
			slices.SortFunc(tc.items, func(a, b int64) int { return cmp.Compare(newest[a], newest[b]) })
			liked = append(liked, tc)
		}
	}
	slices.SortFunc(liked, func(a, b *tagCount) int {
		return cmp.Or(cmp.Compare(weight(b), weight(a)), cmp.Compare(a.key, b.key))
	})
	labels, err := td.rowLabels(ctx)
	if err != nil {
		return nil, err
	}
	used := newCanonicalSet()
	for _, id := range rawTasteIDs {
		used.add(tasteCIDs[id]) // what the profile already watched or liked is not offered (any library copy)
	}
	hashIDs := func(list []int64) int64 {
		hash := fnv.New64a()
		for _, id := range list {
			fmt.Fprintln(hash, id)
		}
		return int64(hash.Sum64() >> 1)
	}
	type moodCandidate struct {
		id        int64
		libraryID int64
		eligible  bool
	}
	var out []keptMoodRow
	for _, tc := range liked {
		if len(out) == moodRowsMax {
			break
		}
		label, ok := labels[tc.key]
		if !ok {
			continue // the tag left the vocabulary; the daily pass takes it off
		}
		// With no rating known (no provider match yet, or local metadata only) the newest
		// releases come first. Ties prefer available, higher-resolution, primary-library copies.
		cands, err := queryAll(ctx, tx, `SELECT i.id, i.library_id, (ifnull(s.played, 0) = 0 AND ifnull(s.favorite, 0) = 0 AND ifnull(s.hidden, 0) = 0)
			FROM item_tags m
			CROSS JOIN items i ON i.id = m.item_id
			JOIN libraries l ON l.id = i.library_id
			LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id
			WHERE m.tag_id = `+fmt.Sprint(tc.id)+` AND i.parent_id IS NULL AND `+acc.visible("i")+`
			ORDER BY i.community_rating IS NULL, i.community_rating DESC, ifnull(i.year, 0) DESC, i.sort_title,
				i.available DESC, ifnull(i.best_width, 0) DESC, l.position ASC, i.id ASC`,
			v.args(), func(c *moodCandidate) []any { return []any{&c.id, &c.libraryID, &c.eligible} })
		if err != nil {
			return nil, err
		}
		candIDs := make([]int64, len(cands))
		for n, c := range cands {
			candIDs[n] = c.id
		}
		cids, err := loadCanonicalIdentitiesByID(ctx, tx, candIDs)
		if err != nil {
			return nil, err
		}
		// Any copy already played, favorited or hidden excludes all library copies of that title.
		rowExcluded := newCanonicalSet()
		for _, c := range cands {
			if !c.eligible {
				rowExcluded.add(cids[c.id])
			}
		}
		row := keptMoodRow{key: tc.key, label: label, watched: map[int64]bool{}}
		rowSeen := newCanonicalSet()
		for _, c := range cands {
			if !c.eligible {
				continue
			}
			cid := cids[c.id]
			if used.seen(cid) || rowExcluded.seen(cid) {
				continue
			}
			row.allItems = append(row.allItems, c.id)
			if homeAcc.libraryAllowed(c.libraryID) && rowSeen.addIfNew(cid) {
				row.items = append(row.items, c.id)
			}
		}
		if len(row.items) < moodRowMin {
			continue
		}
		for _, id := range row.items[:min(homeRowSize*2, len(row.items))] {
			used.add(cids[id])
		}
		row.version = hashIDs(row.items)
		row.allVersion = hashIDs(row.allItems)
		row.because = tc.items[:min(moodBecause, len(tc.items))]
		for _, id := range row.because {
			row.watched[id] = watched[id]
		}
		out = append(out, row)
	}
	return out, nil
}

// rowLabels answers each row-making tag's row label in the file.
func (td *titleData) rowLabels(ctx context.Context) (map[string]string, error) {
	rows, err := td.conn.QueryContext(ctx, `SELECT tag, row_label FROM vocabulary WHERE trim(row_label) <> '' AND retired_in IS NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var tag, label string
		if err := rows.Scan(&tag, &label); err != nil {
			return nil, err
		}
		out[tag] = label
	}
	return out, rows.Err()
}

// itemsByID reads items the viewer may see, in the order given, with any further condition
// on the item (i) and the viewer's state (s).
func itemsByID(ctx context.Context, tx *sql.Tx, v Viewer, acc access, list []int64, where string) ([]Item, error) {
	if len(list) == 0 {
		return nil, nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+itemFrom+`i.id IN `+intList(list)+` AND `+acc.visible("i")+where, v.args()...)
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
	slices.SortFunc(items, func(a, b Item) int { return cmp.Compare(slices.Index(list, a.ID), slices.Index(list, b.ID)) })
	return items, rows.Err()
}

// titleDataTarget is how one of the file's provider codes names a title here.
var titleDataTarget = map[int]struct {
	provider string
	kinds    []ItemKind
}{
	1: {"tmdb", []ItemKind{KindMovie}}, 2: {"tmdb", []ItemKind{KindShow}}, 3: {"tvdb", []ItemKind{KindShow}},
	4: {"tvdb", []ItemKind{KindMovie}}, 5: {"anilist", []ItemKind{KindMovie, KindShow}}, 6: {"imdb", []ItemKind{KindMovie, KindShow}},
}

// MoreLikeThis lists the titles the title data names as like a film or show, best first, that
// are in the viewer's libraries and that the viewer may see. Similar titles are
// read from the file and found here by their provider ids, so a title added or matched later
// joins the row by itself. A title the viewer may not see is not found.
func (d *DB) MoreLikeThis(ctx context.Context, v Viewer, itemID string) ([]Item, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	var id int64
	var kind ItemKind
	err = tx.QueryRowContext(ctx, `SELECT i.id, i.kind FROM items i WHERE i.public_id = ? AND `+acc.visible("i"), itemID).Scan(&id, &kind)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	td := d.titleData.Load()
	if err != nil || td == nil || (kind != KindMovie && kind != KindShow) {
		return nil, err
	}
	type pair struct{ provider, id string }
	ext, err := queryAll(ctx, tx, `SELECT provider, external_id FROM item_external_ids WHERE item_id = ?`, []any{id},
		func(p *pair) []any { return []any{&p.provider, &p.id} })
	if err != nil {
		return nil, err
	}
	ids := map[string]string{}
	for _, p := range ext {
		ids[p.provider] = p.id
	}
	qid, err := titleDataWork(ctx, td, kind, ids)
	if err != nil || qid == 0 {
		return nil, d.unlessSwapped(td, err)
	}
	similar, err := td.conn.QueryContext(ctx, `SELECT s.rank, w.qid, w.provider, w.provider_id FROM work_similar s CROSS JOIN work_ids w ON w.qid = s.similar
		WHERE s.qid = ? ORDER BY s.rank, w.provider`, qid)
	if err != nil {
		return nil, d.unlessSwapped(td, err)
	}
	type target struct {
		rank int64
		qid  int64
		code int
		id   any
	}
	var targets []target
	for similar.Next() {
		var t target
		if err := similar.Scan(&t.rank, &t.qid, &t.code, &t.id); err != nil {
			similar.Close()
			return nil, err
		}
		targets = append(targets, t)
	}
	similar.Close()
	if err := similar.Err(); err != nil {
		return nil, d.unlessSwapped(td, err)
	}
	var out []Item
	seen := map[int64]bool{id: true}
	found := map[int64]bool{} // a similar work already found by another of its ids
	for _, t := range targets {
		how, ok := titleDataTarget[t.code]
		if !ok || found[t.qid] {
			continue
		}
		external := strings.ToLower(fmt.Sprint(t.id))
		kinds := make([]int64, len(how.kinds))
		for n, k := range how.kinds {
			kinds[n] = int64(k)
		}
		rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+` FROM item_external_ids x CROSS JOIN items i ON i.id = x.item_id
			LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id
			WHERE x.provider = @provider AND x.external_id = @external AND i.parent_id IS NULL AND i.kind IN `+intList(kinds)+` AND `+acc.visible("i")+`
			ORDER BY i.id`, append(v.args(), sql.Named("provider", how.provider), sql.Named("external", external))...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var it Item
			if err := scanItem(rows, &it); err != nil {
				rows.Close()
				return nil, err
			}
			found[t.qid] = true
			if !seen[it.ID] {
				seen[it.ID] = true
				it.sortValues = []any{t.rank}
				out = append(out, it)
				// One work is suggested once: another library's copy of it (its other rows
				// here) is the same suggestion.
				break
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	if err := loadImages(ctx, tx, out); err != nil {
		return nil, err
	}
	return out, loadLeafCounts(ctx, tx, v, acc, out)
}

// unlessSwapped is err, or nothing when the title data file it came from was replaced or
// switched off during the read (its connection is closed then): the reader answers as if there
// were no title data rather than failing the page.
func (d *DB) unlessSwapped(td *titleData, err error) error {
	if err != nil && d.titleData.Load() != td {
		return nil
	}
	return err
}

// MoreLikeThisPage uses the ranking's own position and a title id to continue through ties.
// The initial read costs the same as MoreLikeThis; no library-wide candidate query is added.
func (d *DB) MoreLikeThisPage(ctx context.Context, v Viewer, itemID, cursor string, limit int) (ItemPage, error) {
	if page, ok, err := d.collectionSimilarPage(ctx, v, itemID, cursor, limit); ok || err != nil {
		return page, err
	}
	enhanced, err := d.hasSimilarTitles(ctx, v, itemID)
	if err != nil {
		return ItemPage{}, err
	}
	if !enhanced {
		return d.localSimilarPage(ctx, v, itemID, cursor, limit)
	}
	items, err := d.MoreLikeThis(ctx, v, itemID)
	if err != nil {
		return ItemPage{}, err
	}
	after, err := decodeCursor(cursor, SortOrder, false)
	if err != nil {
		return ItemPage{}, err
	}
	hash := fnv.New64a()
	for _, it := range items {
		fmt.Fprintf(hash, "%d:%d\n", it.sortValues[0], it.ID)
	}
	version := int64(hash.Sum64() >> 1)
	if after != nil && (after.Nulls || !after.fits(sortSpec{columns: []string{"rank"}}) || after.Seed != version) {
		return ItemPage{}, ErrCursorExpired
	}
	if limit <= 0 {
		limit = 15
	}
	limit = min(limit, maxPageSize)
	page := ItemPage{Items: []Item{}}
	for _, it := range items {
		if after != nil {
			rank, ok := after.Values[0].(int64)
			if !ok {
				return ItemPage{}, ErrCursorExpired
			}
			at := it.sortValues[0].(int64)
			if at < rank || at == rank && it.ID <= after.ID {
				continue
			}
		}
		if len(page.Items) == limit {
			last := page.Items[len(page.Items)-1]
			page.NextCursor = (listCursor{Sort: SortOrder, Values: last.sortValues, ID: last.ID, Seed: version}).encode()
			break
		}
		page.Items = append(page.Items, it)
	}
	return page, nil
}
