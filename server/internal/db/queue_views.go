package db

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
)

// containerView is a view whose cards hold playable titles, rather than being playable.
func containerView(q ItemQuery) bool {
	if q.homeRecent || q.homeIDs != nil || q.homePopular != 0 {
		return true
	}
	for _, kind := range q.Kinds {
		if kind == KindShow || kind == KindSeason || kind == KindArtist || kind == KindAlbum {
			return true
		}
	}
	return false
}

// containerCursor keeps both positions: the card in the view and the child within it.
// Keeping the ordinary view cursor also keeps a random view's chosen order across refills.
type containerCursor struct {
	Holder int64    `json:"holder"`
	Kind   ItemKind `json:"kind"`
	Next   string   `json:"next"`
	Child  string   `json:"child"`
}

func (c containerCursor) encode() string {
	raw, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(raw)
}

// cardBatch is how many of a view's cards are read at once to fill a queue from what they hold:
// few to begin with, as one artist can fill a queue alone, and more each time the cards turn
// out to hold little.
const cardBatch, cardBatchGrowth = 4, 4

// containerViewItems reads the playable titles under a view's cards, in the view's order and
// each card's own, up to limit, and says where to carry on. The cards come a batch at a time
// and a batch's titles are read in one transaction: a card at a time, each with a transaction
// for the card and another for its titles, a queue of a thousand albums took two thousand.
func (d *DB) containerViewItems(ctx context.Context, v Viewer, q ItemQuery, limit int) (items []int64, next string, err error) {
	var at containerCursor
	if q.Cursor != "" {
		raw, err := base64.RawURLEncoding.DecodeString(q.Cursor)
		if err != nil || json.Unmarshal(raw, &at) != nil || at.Holder == 0 && at.Next == "" {
			return nil, "", ErrCursorExpired
		}
	}
	q.WithTotal, q.Cursor = false, at.Next
	batch := cardBatch
	for len(items) < limit {
		cards := []containerCursor{at}
		if at.Holder == 0 {
			q.Limit = min(batch, limit-len(items), maxPageSize)
			batch *= cardBatchGrowth
			page, err := d.queueCard(ctx, v, q)
			if err != nil || len(page.Items) == 0 {
				return items, "", err
			}
			cards = cards[:0]
			for n, card := range page.Items {
				cards = append(cards, containerCursor{Holder: card.ID, Kind: card.Kind, Next: page.cursors[n]})
			}
		}
		var done bool
		if items, next, done, err = d.queueCardChildren(ctx, v, cards, items, limit); err != nil || done {
			return items, next, err
		}
		at = containerCursor{}
		q.Cursor = cards[len(cards)-1].Next
	}
	return items, "", nil
}

// queueCardChildren adds the playable titles under some cards, in order, to items. done says
// the read is over, with next where to carry on ("" at the end of the view): the limit was
// reached or the view has no more cards. Otherwise every card was read whole and more follow.
func (d *DB) queueCardChildren(ctx context.Context, v Viewer, cards []containerCursor, items []int64, limit int) ([]int64, string, bool, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, "", false, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, "", false, err
	}
	for _, at := range cards {
		children, childNext, err := queueChildren(ctx, tx, v, acc, at, limit-len(items))
		if err != nil {
			return nil, "", false, err
		}
		items = append(items, children...)
		at.Child = childNext
		switch {
		case childNext != "":
			return items, at.encode(), true, nil
		case at.Next == "":
			return items, "", true, nil
		case len(items) == limit:
			return items, (containerCursor{Next: at.Next}).encode(), true, nil
		}
	}
	return items, "", false, nil
}

// queueChildren reads up to limit of the playable titles under one card, in the card's own
// order, from where at.Child left off, and says where to carry on within the card.
func queueChildren(ctx context.Context, tx *sql.Tx, v Viewer, acc access, at containerCursor, limit int) ([]int64, string, error) {
	if at.Kind.Playable() {
		items, err := ids(ctx, tx, `SELECT i.id FROM items i WHERE i.id = @holder AND `+acc.visible("i"),
			append(v.args(), sql.Named("holder", at.Holder))...)
		return items, "", err
	}
	w := newQuery(v)
	w.from = `items i LEFT JOIN items p ON p.id = i.parent_id`
	w.add(`i.kind IN `, playableKindsSQL, ` AND (i.root_id = `, w.arg(at.Holder), ` OR i.parent_id = `, w.arg(at.Holder), `)`)
	w.add(` AND `, acc.visible("i"), ` AND EXISTS (SELECT 1 FROM items holder WHERE holder.id = `, w.arg(at.Holder), ` AND `, acc.visible("holder"), `)`)
	spec := queueChildOrder(at.Kind)
	after, err := decodeCursor(at.Child, SortOrder, false)
	if err != nil || after != nil && !after.fits(spec) {
		return nil, "", ErrCursorExpired
	}
	// Only the ids are wanted, so only the ids are read.
	found, values, err := pageIDs(ctx, tx, w, spec, false, after, false, limit+1)
	if err != nil {
		return nil, "", err
	}
	next := ""
	if len(found) > limit {
		next = (listCursor{Sort: SortOrder, ID: found[limit-1], Values: values[limit-1]}).encode()
		found = found[:limit]
	}
	return found, next, nil
}

func queueChildOrder(kind ItemKind) sortSpec {
	spec := sortSpecs[SortOrder]
	if kind == KindArtist {
		spec.columns = append([]string{"ifnull(p.year, 0)", "ifnull(p.sort_title, '')", "ifnull(p.id, 0)"}, spec.columns...)
	}
	return spec
}

// queueLeaves narrows playable leaves to the matching cards. The same statement serves a
// count and shuffle, so both apply the view's conditions to containers and limits to leaves.
func queueLeaves(ctx context.Context, tx *sql.Tx, v Viewer, q ItemQuery, acc access) (*query, error) {
	w := newQuery(v)
	q.Sort = SortTitle
	found, err := q.filters(ctx, tx, w, acc)
	if err != nil {
		return nil, err
	}
	match := `SELECT i.id FROM ` + w.from + ` WHERE ` + w.pageWhere()
	if !found {
		match = `SELECT id FROM items WHERE 0`
	}
	w.sql.Reset()
	w.from = `(` + match + `) card CROSS JOIN items i ON i.id = card.id OR i.parent_id = card.id OR i.root_id = card.id`
	w.add(`i.kind IN `, playableKindsSQL, ` AND `, acc.visible("i"))
	// The match already substituted its list-specific placeholders.
	w.labels, w.holders = "", ""
	return w, nil
}

// ViewPlayableCount counts entries, rather than the containers shown by the view.
func (d *DB) ViewPlayableCount(ctx context.Context, v Viewer, q ItemQuery) (int, error) {
	if !containerView(q) {
		q.WithTotal, q.Limit, q.Cursor = true, 1, ""
		page, err := d.Items(ctx, v, q)
		return page.Total, err
	}
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return 0, err
	}
	w, err := queueLeaves(ctx, tx, v, q, acc)
	if err != nil {
		return 0, err
	}
	var count int
	err = tx.QueryRowContext(ctx, `SELECT count(*) FROM `+w.from+` WHERE `+w.pageWhere(), w.args...).Scan(&count)
	return count, err
}

// containerViewCursorAt resumes the matching container at the leaf that is playing.
func (d *DB) containerViewCursorAt(ctx context.Context, tx *sql.Tx, v Viewer, q ItemQuery, leaf Item) (string, error) {
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return "", err
	}
	w := newQuery(v)
	if found, err := q.filters(ctx, tx, w, acc); err != nil || !found {
		return "", err
	}
	var at containerCursor
	err = tx.QueryRowContext(ctx, `SELECT i.id, i.kind FROM `+w.from+` WHERE `+w.pageWhere()+` AND i.id IN `+
		intList([]int64{leaf.ID, leaf.ParentID, leaf.RootID})+` LIMIT 1`, w.args...).Scan(&at.Holder, &at.Kind)
	if err != nil {
		return "", notFound(err)
	}
	if q.homeIDs != nil && q.Sort == SortOrder {
		index := slices.Index(q.homeIDs, at.Holder)
		at.Next = (listCursor{Sort: SortOrder, Desc: q.Desc, ID: at.Holder, Values: []any{int64(index)}}).encode()
	} else if q.homePopular != 0 && q.Sort == SortOrder {
		var score int64
		err := tx.QueryRowContext(ctx, `SELECT popular.score FROM `+w.from+` WHERE `+w.pageWhere()+` AND i.id = @holder`,
			append(w.args, sql.Named("holder", at.Holder))...).Scan(&score)
		if err != nil {
			return "", err
		}
		at.Next = (listCursor{Sort: SortOrder, Desc: q.Desc, ID: at.Holder, Values: []any{score}, AsOf: q.homePopular}).encode()
	} else if at.Next, err = cursorAt(ctx, tx, v, q, at.Holder); err != nil {
		return "", err
	}
	if !at.Kind.Playable() {
		spec := queueChildOrder(at.Kind)
		child := listCursor{Sort: SortOrder, ID: leaf.ID, Values: make([]any, len(spec.columns))}
		dest := make([]any, len(child.Values))
		for n := range dest {
			dest[n] = &child.Values[n]
		}
		err = tx.QueryRowContext(ctx, `SELECT `+strings.Join(spec.columns, ", ")+` FROM items i LEFT JOIN items p ON p.id = i.parent_id WHERE i.id = @leaf`,
			append(v.args(), sql.Named("leaf", leaf.ID))...).Scan(dest...)
		if err != nil {
			return "", err
		}
		at.Child = child.encode()
	} else {
		at.Holder = 0
	}
	return at.encode(), nil
}
