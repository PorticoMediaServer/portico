package db

import (
	"cmp"
	"context"
	"database/sql"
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
	type play struct {
		BecauseSeed
		at, history int64
	}
	out := []BecauseSeed{}
	seen := map[int64]bool{}
	seenCanonical := newCanonicalSet()
	at, id := int64(1<<62), int64(1<<62)
	for len(out) < 3 {
		rows, err := queryAll(ctx, tx, `SELECT i.id,i.public_id,i.title,h.played_at,h.id FROM play_history h
   CROSS JOIN items leaf ON leaf.id=h.item_id CROSS JOIN items i ON i.id=ifnull(leaf.root_id,leaf.id)
   LEFT JOIN user_item_state s ON s.profile_id=@viewer_profile AND s.item_id=i.id
   WHERE `+historyShown+` AND h.played_at>`+tasteSince+` AND (h.played_at,h.id)<(@at,@history)
    AND leaf.kind IN (`+itoa(int64(KindMovie))+`,`+itoa(int64(KindEpisode))+`) AND i.kind IN (`+itoa(int64(KindMovie))+`,`+itoa(int64(KindShow))+`)
    AND (@named='' OR i.public_id=@named) AND ifnull(s.hidden,0)=0 AND ifnull(s.rating,10)>4
    AND `+acc.visible("leaf")+` AND `+acc.visible("i")+` ORDER BY h.played_at DESC,h.id DESC LIMIT 50`,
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
	seed := seeds[0].ID
	q.homeBecause = seed
	q.homeOnly = q.Library == ""
	if q.Sort == "" {
		q.Sort, q.Desc = SortOrder, true
	}
	winners, err := d.becauseCandidateIDs(ctx, v, seed, q.Library)
	if err != nil {
		return ItemPage{}, err
	}
	q.homeBecauseIDs = winners
	return d.Items(ctx, v, q)
}

func (d *DB) becauseCandidateIDs(ctx context.Context, v Viewer, seed int64, library string) ([]int64, error) {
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
  WHERE i.id<>%d AND i.kind IN (%d,%d) AND %s%s
  GROUP BY i.id`, localTagScore(seed), localMatches(seed), seed, KindMovie, KindShow, acc.visible("i"), within),
		v.args(), func(c *cand) []any { return []any{&c.id, &c.score, &c.available, &c.bestWidth, &c.libPos, &c.eligible} })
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
	out := make([]int64, 0, len(cands))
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
		out = append(out, c.id)
	}
	return out, nil
}

func (q ItemQuery) becauseSource(w *query, acc access) {
	seed := q.homeBecause
	restrict := ""
	if len(q.homeBecauseIDs) > 0 {
		restrict = " AND i.id IN " + intList(q.homeBecauseIDs)
	}
	source := fmt.Sprintf(`(SELECT i.id AS item_id,count(*)+%s AS score FROM (%s) matches
  CROSS JOIN items i ON i.id=matches.item_id WHERE i.id<>%d AND i.kind IN (%d,%d) AND %s%s
  AND NOT EXISTS(SELECT 1 FROM user_item_state own WHERE own.profile_id=@viewer_profile
   AND own.item_id=i.id AND (own.played=1 OR own.hidden=1)) GROUP BY i.id) because`,
		localTagScore(seed), localMatches(seed), seed, KindMovie, KindShow, acc.visible("i"), restrict)
	w.tagTotal, w.plainKinds, w.plainLibrary, w.whole = "", "", 0, false
	w.scope = "SELECT item_id FROM " + source
	w.from += " JOIN " + source + " ON because.item_id=i.id"
	w.countFrom += " JOIN " + source + " ON because.item_id=i.id"
}
