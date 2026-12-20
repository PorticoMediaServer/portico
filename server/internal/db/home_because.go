package db

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// BecauseSeed is one of the profile's three most recently played films/shows. Both the
// played episode and its show must be visible. Paused/cleared history and reset taste do not seed rows.
type BecauseSeed struct {
	ID              int64
	PublicID, Title string
}

// BecauseHomeRow pairs a seed title with its first page of recommendations.
type BecauseHomeRow struct {
	Seed BecauseSeed
	Page ItemPage
}

// BecauseHomeRows discovers up to three "Because you watched" seeds and loads their initial
// pages in a single read transaction, batching item hydration, images, and leaf counts once.
func (d *DB) BecauseHomeRows(ctx context.Context, v Viewer, limit int, skipHidden func(string) bool) ([]BecauseHomeRow, error) {
	if limit <= 0 {
		limit = defaultPageSize
	}
	limit = min(limit, maxPageSize)
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	if acc, err = acc.forHome(ctx, tx); err != nil {
		return nil, err
	}
	seeds, err := becauseSeedsInTx(ctx, tx, v, acc, "")
	if err != nil || len(seeds) == 0 {
		return nil, err
	}
	type rowPlan struct {
		seed    BecauseSeed
		chosen  []scoredItem
		hasMore bool
	}
	var plans []rowPlan
	var allIDs []int64
	seenIDs := map[int64]bool{}
	for _, seed := range seeds {
		if skipHidden != nil && skipHidden("because:"+seed.PublicID) {
			continue
		}
		winners, err := becauseCandidatesInTx(ctx, tx, v, acc, seed.ID, "")
		if err != nil {
			return nil, err
		}
		slices.SortFunc(winners, func(a, b scoredItem) int {
			return -cmp.Or(cmp.Compare(a.score, b.score), cmp.Compare(a.id, b.id))
		})
		chosen := winners[:min(limit+1, len(winners))]
		hasMore := len(chosen) > limit
		if hasMore {
			chosen = chosen[:limit]
		}
		plans = append(plans, rowPlan{seed: seed, chosen: chosen, hasMore: hasMore})
		for _, s := range chosen {
			if !seenIDs[s.id] {
				seenIDs[s.id] = true
				allIDs = append(allIDs, s.id)
			}
		}
	}
	if len(plans) == 0 {
		return nil, nil
	}
	byID := make(map[int64]Item, len(allIDs))
	if len(allIDs) > 0 {
		fetched, err := queryAll(ctx, tx, `SELECT `+itemColumns(acc)+` FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value`+stateJoin+`1`,
			append(v.args(), sql.Named("ids", encodeInt64s(allIDs))),
			func(it *Item) []any { return it.dest() })
		if err != nil {
			return nil, err
		}
		if err := loadImages(ctx, tx, fetched); err != nil {
			return nil, err
		}
		if err := loadLeafCounts(ctx, tx, v, acc, fetched); err != nil {
			return nil, err
		}
		for _, it := range fetched {
			byID[it.ID] = it
		}
	}
	out := make([]BecauseHomeRow, len(plans))
	for n, p := range plans {
		items := make([]Item, 0, len(p.chosen))
		for _, s := range p.chosen {
			if it, ok := byID[s.id]; ok {
				it.sortValues = []any{s.score}
				items = append(items, it)
			}
		}
		page := ItemPage{Items: items}
		if p.hasMore && len(items) > 0 {
			last := items[len(items)-1]
			page.NextCursor = (listCursor{Sort: SortOrder, Desc: true, Values: last.sortValues, ID: last.ID}).encode()
		}
		out[n] = BecauseHomeRow{Seed: p.seed, Page: page}
	}
	return out, nil
}

func (d *DB) BecauseSeeds(ctx context.Context, v Viewer, named string) ([]BecauseSeed, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	if acc, err = acc.forHome(ctx, tx); err != nil {
		return nil, err
	}
	return becauseSeedsInTx(ctx, tx, v, acc, named)
}

func becauseSeedsInTx(ctx context.Context, tx *sql.Tx, v Viewer, acc access, named string) ([]BecauseSeed, error) {
	type play struct {
		BecauseSeed
		at, history int64
	}
	out := []BecauseSeed{}
	seen := map[int64]bool{}
	seenCanonical := newCanonicalSet()
	at, id := int64(1<<62), int64(1<<62)
	for len(out) < 3 {
		// Films and episodes each have their own run of the profile's history, newest first, so
		// the songs a profile played since are never read: a listener's last fifty thousand
		// plays stood between this and its last three films.
		played := func(kind ItemKind) string {
			return `SELECT * FROM (SELECT i.id AS id,i.public_id AS public_id,i.title AS title,h.played_at AS played_at,h.id AS history
   FROM play_history h INDEXED BY play_history_profile_kind
   CROSS JOIN items leaf ON leaf.id=h.item_id CROSS JOIN items i ON i.id=ifnull(leaf.root_id,leaf.id)
   LEFT JOIN user_item_state s ON s.profile_id=@viewer_profile AND s.item_id=i.id
   WHERE ` + historyShown + ` AND h.item_kind=` + itoa(int64(kind)) + ` AND h.played_at>` + tasteSince + ` AND (h.played_at,h.id)<(@at,@history)
    AND leaf.kind=` + itoa(int64(kind)) + ` AND i.kind IN (` + itoa(int64(KindMovie)) + `,` + itoa(int64(KindShow)) + `)
    AND (@named='' OR i.public_id=@named) AND ifnull(s.hidden,0)=0 AND ifnull(s.rating,10)>4
    AND ` + acc.visible("leaf") + ` AND ` + acc.visible("i") + ` ORDER BY h.played_at DESC,h.id DESC LIMIT 50)`
		}
		rows, err := queryAll(ctx, tx, played(KindMovie)+` UNION ALL `+played(KindEpisode)+` ORDER BY played_at DESC,history DESC LIMIT 50`,
			append(v.args(), sql.Named("at", at), sql.Named("history", id), sql.Named("named", named)),
			func(p *play) []any { return []any{&p.ID, &p.PublicID, &p.Title, &p.at, &p.history} })
		if err != nil {
			return nil, err
		}
		var batchCIDs map[int64]canonicalIdentity
		if named == "" && len(rows) > 0 {
			batchIDs := make([]int64, len(rows))
			for n, p := range rows {
				batchIDs[n] = p.ID
			}
			if batchCIDs, err = loadCanonicalIdentitiesByID(ctx, tx, batchIDs); err != nil {
				return nil, err
			}
		}
		for _, p := range rows {
			if seen[p.ID] {
				continue
			}
			seen[p.ID] = true
			if named == "" && !seenCanonical.addIfNew(batchCIDs[p.ID]) {
				continue
			}
			out = append(out, p.BecauseSeed)
			if named != "" || len(out) == 3 {
				return out, nil
			}
		}
		if len(rows) < 50 {
			break
		}
		last := rows[len(rows)-1]
		at, id = last.at, last.history
	}
	return out, nil
}

func (d *DB) BecauseWatchedPage(ctx context.Context, v Viewer, row string, q ItemQuery) (ItemPage, error) {
	seeds, err := d.BecauseSeeds(ctx, v, strings.TrimPrefix(row, "because:"))
	if err != nil {
		return ItemPage{}, err
	}
	if len(seeds) == 0 {
		return ItemPage{}, ErrNotFound
	}
	return d.BecauseWatchedSeedPage(ctx, v, seeds[0].ID, q)
}

// BecauseWatchedSeedPage reads one "Because you watched" row when the caller already verified
// the seed via BecauseSeeds, avoiding redundant seed discovery and candidate scoring.
func (d *DB) BecauseWatchedSeedPage(ctx context.Context, v Viewer, seed int64, q ItemQuery) (ItemPage, error) {
	q.homeBecause = seed
	q.homeOnly = q.Library == ""
	if q.Sort == "" {
		q.Sort, q.Desc = SortOrder, true
	}
	if q.plainBecause() {
		return d.becauseDirectPage(ctx, v, seed, q)
	}
	winners, err := d.becauseCandidates(ctx, v, seed, q.Library)
	if err != nil {
		return ItemPage{}, err
	}
	q.homeBecauseScored = winners
	return d.Items(ctx, v, q)
}

func (q ItemQuery) plainBecause() bool {
	return q.Sort == SortOrder && len(q.Kinds) == 0 && q.Parent == "" && q.Person == "" &&
		q.List == "" && q.Collection == "" && q.Series == "" && q.Tag == "" && q.Genre == "" &&
		q.YearFrom == 0 && q.YearTo == 0 && q.Resolution == "" && q.Favorite == nil &&
		q.InList == nil && q.Watched == nil && q.Publication == nil &&
		len(q.Conditions) == 0 && !q.WithExternalIDs
}

func (d *DB) becauseDirectPage(ctx context.Context, v Viewer, seed int64, q ItemQuery) (ItemPage, error) {
	page := ItemPage{Items: []Item{}}
	after, err := decodeCursor(q.Cursor, SortOrder, q.Desc)
	if err != nil {
		return page, err
	}
	if after != nil && (after.Nulls || !after.fits(sortSpec{columns: []string{"because.score"}})) {
		return page, ErrCursorExpired
	}
	if q.At > MaxAtOffset {
		return page, invalid("Use a position at or below 50,000, or page with cursor.")
	}
	if q.At > 0 && after != nil {
		return page, invalid("open a list at a position or at a cursor, not both")
	}
	limit := q.Limit
	if limit <= 0 {
		limit = defaultPageSize
	}
	limit = min(limit, maxPageSize)

	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return page, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return page, err
	}
	if q.Library == "" {
		if acc, err = acc.forHome(ctx, tx); err != nil {
			return page, err
		}
	}
	winners, err := becauseCandidatesInTx(ctx, tx, v, acc, seed, q.Library)
	if err != nil || len(winners) == 0 {
		return page, err
	}
	slices.SortFunc(winners, func(a, b scoredItem) int {
		ord := cmp.Or(cmp.Compare(a.score, b.score), cmp.Compare(a.id, b.id))
		if q.Desc {
			return -ord
		}
		return ord
	})
	if q.WithTotal {
		page.Total = len(winners)
	}
	start := 0
	if after != nil {
		afterScore, ok := after.Values[0].(int64)
		if !ok {
			if f, ok := after.Values[0].(float64); ok {
				afterScore = int64(f)
			} else {
				return page, ErrCursorExpired
			}
		}
		for start < len(winners) {
			ord := cmp.Or(cmp.Compare(winners[start].score, afterScore), cmp.Compare(winners[start].id, after.ID))
			if q.Desc && ord < 0 || !q.Desc && ord > 0 {
				break
			}
			start++
		}
	} else if q.At > 0 {
		start = q.At
	}
	if start >= len(winners) {
		return page, nil
	}
	chosen := winners[start:min(start+limit+1, len(winners))]
	hasMore := len(chosen) > limit
	if hasMore {
		chosen = chosen[:limit]
	}
	ids := make([]int64, len(chosen))
	place := make(map[int64]int, len(chosen))
	for n, s := range chosen {
		ids[n] = s.id
		place[s.id] = n
	}
	rawIDs, err := json.Marshal(ids)
	if err != nil {
		return page, err
	}
	rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+` FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value`+stateJoin+`1`,
		append(v.args(), sql.Named("ids", string(rawIDs)))...)
	if err != nil {
		return page, err
	}
	fetched := make([]Item, len(chosen))
	for rows.Next() {
		var it Item
		if err := scanItem(rows, &it); err != nil {
			rows.Close()
			return page, err
		}
		idx := place[it.ID]
		it.sortValues = []any{chosen[idx].score}
		fetched[idx] = it
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return page, err
	}
	page.Items = fetched
	if hasMore {
		last := page.Items[limit-1]
		page.NextCursor = (listCursor{Sort: SortOrder, Desc: q.Desc, Values: last.sortValues, ID: last.ID}).encode()
	}
	if err := loadImages(ctx, tx, page.Items); err != nil {
		return page, err
	}
	return page, loadLeafCounts(ctx, tx, v, acc, page.Items)
}

func (d *DB) becauseCandidates(ctx context.Context, v Viewer, seed int64, library string) ([]scoredItem, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	if library == "" {
		if acc, err = acc.forHome(ctx, tx); err != nil {
			return nil, err
		}
	}
	return becauseCandidatesInTx(ctx, tx, v, acc, seed, library)
}

func becauseCandidatesInTx(ctx context.Context, tx *sql.Tx, v Viewer, acc access, seed int64, library string) ([]scoredItem, error) {
	within := ""
	if library != "" {
		libraries, err := librariesInScope(ctx, tx, acc, library)
		if err != nil {
			return nil, err
		}
		within = " AND i.library_id IN " + intList(libraries)
	}
	type cand struct {
		id        int64
		score     int64
		available int
		bestWidth int
		libPos    int
		eligible  bool
	}
	cands, err := queryAll(ctx, tx, fmt.Sprintf(`SELECT i.id, count(*)+%s AS score, i.available, ifnull(i.best_width, 0), l.position,
   NOT EXISTS(SELECT 1 FROM user_item_state own WHERE own.profile_id=@viewer_profile AND own.item_id=i.id AND (own.played=1 OR own.hidden=1))
  FROM (%s) matches
  CROSS JOIN items i ON i.id=matches.item_id
  JOIN libraries l ON l.id=i.library_id
  WHERE i.id<>@seed AND i.kind IN (%d,%d) AND %s%s
  GROUP BY i.id`, localTagScore("@seed"), localMatches("@seed"), KindMovie, KindShow, acc.visible("i"), within),
		append(v.args(), sql.Named("seed", seed)),
		func(c *cand) []any { return []any{&c.id, &c.score, &c.available, &c.bestWidth, &c.libPos, &c.eligible} })
	if err != nil || len(cands) == 0 {
		return nil, err
	}
	allIDs := make([]int64, 0, len(cands)+1)
	allIDs = append(allIDs, seed)
	for _, c := range cands {
		allIDs = append(allIDs, c.id)
	}
	cids, err := loadCanonicalIdentitiesByID(ctx, tx, allIDs)
	if err != nil {
		return nil, err
	}
	excluded := newCanonicalSet()
	excluded.add(cids[seed])
	for _, c := range cands {
		if !c.eligible {
			excluded.add(cids[c.id])
		}
	}
	// Deterministic best-copy ordering when cross-library deduplicating: highest score,
	// available copy, higher resolution, primary library order, then item id descending.
	slices.SortFunc(cands, func(a, b cand) int {
		return cmp.Or(
			cmp.Compare(b.score, a.score),
			cmp.Compare(b.available, a.available),
			cmp.Compare(b.bestWidth, a.bestWidth),
			cmp.Compare(a.libPos, b.libPos),
			cmp.Compare(b.id, a.id),
		)
	})
	seen := newCanonicalSet()
	out := make([]scoredItem, 0, len(cands))
	for _, c := range cands {
		if !c.eligible {
			continue
		}
		cid := cids[c.id]
		if excluded.seen(cid) {
			continue
		}
		if library == "" && !seen.addIfNew(cid) {
			continue
		}
		out = append(out, scoredItem{id: c.id, score: c.score})
	}
	return out, nil
}

func (q ItemQuery) becauseSource(w *query, acc access) {
	scoredArg := w.arg(encodeScoredItems(q.homeBecauseScored))
	source := `(SELECT json_extract(b.value, '$[0]') AS item_id, json_extract(b.value, '$[1]') AS score FROM json_each(` + scoredArg + `) b) because`
	w.tagTotal, w.plainKinds, w.plainLibrary, w.whole = "", "", 0, false
	w.scope = `SELECT json_extract(b.value, '$[0]') FROM json_each(` + scoredArg + `) b`
	w.from = source + " CROSS JOIN items i ON i.id=because.item_id"
	w.countFrom = source + " CROSS JOIN items i ON i.id=because.item_id"
}
