package db

import (
	"context"
	"database/sql"
)

// loadLeafCounts fills Leaves and WatchedLeaves for the items that hold others, and from them
// whether the viewer has watched the whole of each. For a profile with a rating limit or a
// blocked label it also counts each holder's children again, so a show's seasons or an
// artist's albums are only those the profile can list. A series or a library collection holds
// its titles as relations, and each title it holds counts once.
func loadLeafCounts(ctx context.Context, tx *sql.Tx, v Viewer, acc access, items []Item) error {
	var rootIDs, parentIDs, childHolderIDs, groupingIDs []int64
	byID := map[int64][]*Item{}
	for n := range items {
		it := &items[n]
		if it.Kind.Playable() {
			continue
		}
		first := len(byID[it.ID]) == 0
		if it.Kind == KindSeries || it.Kind == KindCollection {
			byID[it.ID] = append(byID[it.ID], it)
			if first {
				groupingIDs = append(groupingIDs, it.ID)
			}
			continue
		}
		if it.ChildCount == 0 {
			continue
		}
		byID[it.ID] = append(byID[it.ID], it)
		if !first {
			continue
		}
		childHolderIDs = append(childHolderIDs, it.ID)
		switch it.Kind {
		case KindShow, KindArtist:
			rootIDs = append(rootIDs, it.ID)
		default:
			parentIDs = append(parentIDs, it.ID)
		}
	}
	if len(byID) == 0 {
		return nil
	}
	// Shows and artists own their leaves by root_id; seasons and albums own theirs by parent_id.
	// Querying only the matching index per holder kind avoids scanning non-leaf children on shows.
	for _, spec := range []struct {
		ids    []int64
		column string
		index  string
	}{
		{rootIDs, "c.root_id", "items_descendants"},
		{parentIDs, "c.parent_id", "items_children"},
	} {
		if len(spec.ids) == 0 {
			continue
		}
		rows, err := tx.QueryContext(ctx, `SELECT `+spec.column+`, count(*), count(w.item_id)
			FROM json_each(@ids) j CROSS JOIN items c INDEXED BY `+spec.index+` ON `+spec.column+` = j.value
			LEFT JOIN user_item_state w ON w.profile_id = @viewer_profile AND w.item_id = c.id AND w.played = 1
			WHERE c.kind IN `+playableKindsSQL+` AND `+acc.visibleLeaf("c")+` GROUP BY 1`,
			append(v.args(), sql.Named("ids", encodeInt64s(spec.ids)))...)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id int64
			var leaves, watched int
			if err := rows.Scan(&id, &leaves, &watched); err != nil {
				rows.Close()
				return err
			}
			for _, it := range byID[id] {
				it.Leaves, it.WatchedLeaves = leaves, watched
				it.State.Watched = leaves > 0 && watched == leaves
			}
		}
		if err := rows.Close(); err != nil {
			return err
		}
	}
	// The stored child count is right while every child is visible: a child is always in its
	// holder's library, so only a rating limit or a blocked label can hide one. Otherwise the
	// children are counted under the list's own condition, through the parent index; this
	// reads the children of one page of holders, fewer rows than the leaves read above.
	if len(childHolderIDs) > 0 && (acc.maxAge != nil || len(acc.blockedTags) > 0) {
		for _, id := range childHolderIDs {
			for _, it := range byID[id] {
				it.ChildCount = 0
			}
		}
		rows, err := tx.QueryContext(ctx, `SELECT c.parent_id, count(*)
			FROM json_each(@ids) j CROSS JOIN items c INDEXED BY items_children ON c.parent_id = j.value
			WHERE `+acc.visible("c")+` GROUP BY 1`, sql.Named("ids", encodeInt64s(childHolderIDs)))
		if err != nil {
			return err
		}
		for rows.Next() {
			var id int64
			var children int
			if err := rows.Scan(&id, &children); err != nil {
				rows.Close()
				return err
			}
			for _, it := range byID[id] {
				it.ChildCount = children
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		if err := rows.Close(); err != nil {
			return err
		}
	}
	if len(groupingIDs) == 0 {
		return nil
	}
	// A series page lists both direct children and related volumes. UNION counts a volume
	// only once when it is held both ways, under the same visibility rules as that page. A
	// collection's titles are only related, and one counts as watched when its own mark says so.
	for _, id := range groupingIDs {
		for _, it := range byID[id] {
			it.ChildCount, it.Leaves, it.WatchedLeaves, it.State.Watched = 0, 0, 0, false
		}
	}
	rows, err := tx.QueryContext(ctx, `SELECT g.holder, count(*), count(w.item_id) FROM (
		SELECT c.parent_id AS holder, c.id FROM json_each(@ids) j CROSS JOIN items c INDEXED BY items_children ON c.parent_id = j.value WHERE `+acc.visible("c")+`
		UNION SELECT r.item_id, c.id FROM json_each(@ids) j CROSS JOIN item_relations r ON r.item_id = j.value JOIN items c ON c.id = r.related_item_id
		WHERE r.kind IN (`+itoa(int64(RelationSeriesMember))+`, `+itoa(int64(RelationCollectionMember))+`) AND `+acc.visible("c")+`
	) g LEFT JOIN user_item_state w ON w.profile_id = @viewer_profile AND w.item_id = g.id AND w.played = 1 GROUP BY g.holder`,
		append(v.args(), sql.Named("ids", encodeInt64s(groupingIDs)))...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var count, watched int
		if err := rows.Scan(&id, &count, &watched); err != nil {
			return err
		}
		for _, it := range byID[id] {
			it.ChildCount, it.Leaves, it.WatchedLeaves = count, count, watched
			it.State.Watched = count > 0 && watched == count
		}
	}
	return rows.Err()
}

// listTotal counts the whole list when the request asked for its total.
func listTotal(ctx context.Context, tx *sql.Tx, where *query, q ItemQuery, acc access, page *ItemPage) error {
	if !q.WithTotal {
		return nil
	}
	var err error
	page.Total, err = total(ctx, tx, where, acc)
	return err
}
