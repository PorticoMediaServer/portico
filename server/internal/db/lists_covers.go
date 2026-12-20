package db

import (
	"context"
	"database/sql"
)

// loadCovers attaches the first four entries the viewer may see to each non-empty list in
// three batched queries regardless of how many lists are on the page.
func loadCovers(ctx context.Context, tx *sql.Tx, v Viewer, acc access, lists []*List) error {
	var listIDs []int64
	byList := map[int64]*List{}
	for _, l := range lists {
		if l.Kind == ListSavedView || l.Count == 0 {
			continue
		}
		if _, seen := byList[l.ID]; !seen {
			listIDs = append(listIDs, l.ID)
		}
		byList[l.ID] = l
	}
	if len(listIDs) == 0 {
		return nil
	}
	type coverRef struct {
		listID, itemID int64
	}
	var coverQuery string
	if acc.unrestricted() {
		coverQuery = `SELECT e.list_id, e.item_id
			FROM json_each(@lists) j
			CROSS JOIN list_entries e ON e.list_id = j.value
			WHERE e.position <= ifnull(
				(SELECT e2.position FROM list_entries e2 WHERE e2.list_id = j.value ORDER BY e2.position LIMIT 1 OFFSET 3),
				9223372036854775807)
			ORDER BY e.list_id, e.position`
	} else {
		coverQuery = `SELECT e.list_id, e.item_id
			FROM json_each(@lists) j
			CROSS JOIN list_entries e ON e.list_id = j.value
			CROSS JOIN items i ON i.id = e.item_id
			WHERE ` + acc.visible("i") + ` AND e.position <= ifnull(
				(SELECT e2.position FROM list_entries e2 CROSS JOIN items i2 ON i2.id = e2.item_id
				 WHERE e2.list_id = j.value AND ` + acc.visible("i2") + ` ORDER BY e2.position LIMIT 1 OFFSET 3),
				9223372036854775807)
			ORDER BY e.list_id, e.position`
	}
	refs, err := queryAll(ctx, tx, coverQuery, []any{sql.Named("lists", encodeInt64s(listIDs))},
		func(r *coverRef) []any { return []any{&r.listID, &r.itemID} })
	if err != nil || len(refs) == 0 {
		return err
	}
	var itemIDs []int64
	seenItem := map[int64]bool{}
	perList := map[int64][]int64{}
	for _, r := range refs {
		if len(perList[r.listID]) >= 4 {
			continue
		}
		perList[r.listID] = append(perList[r.listID], r.itemID)
		if !seenItem[r.itemID] {
			seenItem[r.itemID] = true
			itemIDs = append(itemIDs, r.itemID)
		}
	}
	fetched, err := queryAll(ctx, tx, `SELECT `+itemColumns(acc)+` FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value`+stateJoin+`1`,
		append(v.args(), sql.Named("ids", encodeInt64s(itemIDs))),
		func(it *Item) []any { return it.dest() })
	if err != nil {
		return err
	}
	if err := loadImages(ctx, tx, fetched); err != nil {
		return err
	}
	byItem := make(map[int64]Item, len(fetched))
	for _, it := range fetched {
		byItem[it.ID] = it
	}
	for _, id := range listIDs {
		l := byList[id]
		for _, itemID := range perList[id] {
			if it, ok := byItem[itemID]; ok {
				l.Covers = append(l.Covers, it)
			}
		}
	}
	return nil
}
