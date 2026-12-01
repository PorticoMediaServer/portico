package db

import (
	"cmp"
	"context"
	"database/sql"
	"fmt"
	"slices"
	"strings"
	"time"
)

type scoredItem struct {
	id, score int64
}

// popularCrossLibrary resolves the seven-day shared popular ranking across all
// visible libraries, collapsing canonical copies into one primary item whose
// score combines plays across its library copies.
func (d *DB) popularCrossLibrary(ctx context.Context, v Viewer, asOf int64) ([]scoredItem, error) {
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
	title := fmt.Sprintf(`CASE WHEN leaf.kind=%d THEN ifnull(leaf.root_id,leaf.id)
  WHEN leaf.kind=%d THEN ifnull(leaf.parent_id,leaf.id) ELSE leaf.id END`, KindEpisode, KindTrack)
	type row struct {
		id        int64
		score     int64
		available int
		bestWidth int
		libPos    int
	}
	rows, err := queryAll(ctx, tx, fmt.Sprintf(`SELECT i.id, count(*) AS score, i.available, ifnull(i.best_width, 0), l.position
  FROM play_history h
  CROSS JOIN items leaf ON leaf.id=h.item_id
  CROSS JOIN items i ON i.id=%s
  JOIN libraries l ON l.id=i.library_id
  WHERE h.played_at>=%d AND h.played_at<=%d AND %s AND %s AND %s
  GROUP BY i.id`, title, asOf-(7*24*time.Hour).Milliseconds(), asOf, sharedPlay, acc.visible("leaf"), acc.visible("i")),
		nil, func(r *row) []any { return []any{&r.id, &r.score, &r.available, &r.bestWidth, &r.libPos} })
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	// Deterministic best-copy order so the highest-played / primary copy leads each canonical group.
	slices.SortFunc(rows, func(a, b row) int {
		return cmp.Or(
			cmp.Compare(b.score, a.score),
			cmp.Compare(b.available, a.available),
			cmp.Compare(b.bestWidth, a.bestWidth),
			cmp.Compare(a.libPos, b.libPos),
			cmp.Compare(b.id, a.id),
		)
	})
	itemIDs := make([]int64, len(rows))
	for n, r := range rows {
		itemIDs[n] = r.id
	}
	cids, err := loadCanonicalIdentitiesByID(ctx, tx, itemIDs)
	if err != nil {
		return nil, err
	}
	type group struct {
		primary int64
		score   int64
		members []canonicalIdentity
	}
	var groups []*group
	byExt := map[canonicalExtKey]*group{}
	byFB := map[canonicalFallbackKey][]*group{}
	findGroup := func(cid canonicalIdentity) *group {
		for provider, ext := range cid.extIDs {
			if g := byExt[canonicalExtKey{kind: cid.kind, provider: provider, id: ext}]; g != nil {
				return g
			}
		}
		if fb, ok := cid.fallbackKey(); ok {
			for _, g := range byFB[fb] {
				for _, m := range g.members {
					if sameCanonicalTitle(m, cid) {
						return g
					}
				}
			}
		}
		return nil
	}
	for _, r := range rows {
		cid := cids[r.id]
		g := findGroup(cid)
		if g == nil {
			g = &group{primary: r.id}
			groups = append(groups, g)
			if fb, ok := cid.fallbackKey(); ok {
				byFB[fb] = append(byFB[fb], g)
			}
		}
		g.score += r.score
		g.members = append(g.members, cid)
		for provider, ext := range cid.extIDs {
			byExt[canonicalExtKey{kind: cid.kind, provider: provider, id: ext}] = g
		}
	}
	out := make([]scoredItem, len(groups))
	for n, g := range groups {
		out[n] = scoredItem{id: g.primary, score: g.score}
	}
	return out, nil
}

// Start from the seven days of plays, not from every title in every library. Fold a play
// to the show or album it belongs to only after checking that both are visible to the caller.
func (q ItemQuery) popularSource(w *query, acc access) {
	var source string
	if q.homePopularDedup {
		var vals strings.Builder
		vals.WriteString(`(SELECT column1 AS item_id, column2 AS score FROM (VALUES `)
		for n, s := range q.homePopularScored {
			if n > 0 {
				vals.WriteByte(',')
			}
			fmt.Fprintf(&vals, "(%d,%d)", s.id, s.score)
		}
		vals.WriteString(`)) popular`)
		source = vals.String()
	} else {
		title := fmt.Sprintf(`CASE WHEN leaf.kind=%d THEN ifnull(leaf.root_id,leaf.id)
  WHEN leaf.kind=%d THEN ifnull(leaf.parent_id,leaf.id) ELSE leaf.id END`, KindEpisode, KindTrack)
		source = fmt.Sprintf(`(SELECT i.id AS item_id,count(*) AS score FROM play_history h
  CROSS JOIN items leaf ON leaf.id=h.item_id CROSS JOIN items i ON i.id=%s
  WHERE h.played_at>=%d AND h.played_at<=%d AND %s AND %s AND %s GROUP BY i.id) popular`,
			title, q.homePopular-(7*24*time.Hour).Milliseconds(), q.homePopular, sharedPlay, acc.visible("leaf"), acc.visible("i"))
	}
	// Whole-library/tag shortcuts cannot count a ranked subset.
	w.tagTotal, w.plainKinds, w.plainLibrary, w.whole = "", "", 0, false
	w.scope = "SELECT item_id FROM " + source
	w.from += " JOIN " + source + " ON popular.item_id=i.id"
	w.countFrom += " JOIN " + source + " ON popular.item_id=i.id"
}
