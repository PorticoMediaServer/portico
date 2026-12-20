package db

import (
	"context"
	"database/sql"
)

// loadImages attaches chosen pictures, falling back to a visible album for a track with none.
func loadImages(ctx context.Context, tx *sql.Tx, items []Item) error {
	if len(items) == 0 {
		return nil
	}
	ids := make([]int64, 0, len(items))
	seen := make(map[int64]bool, len(items))
	for _, item := range items {
		if !seen[item.ID] {
			seen[item.ID] = true
			ids = append(ids, item.ID)
		}
		if item.imageParentID != 0 && !seen[item.imageParentID] {
			seen[item.imageParentID] = true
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
	if len(ids) > 1 {
		seen := make(map[int64]bool, len(ids))
		unique := make([]int64, 0, len(ids))
		for _, id := range ids {
			if !seen[id] {
				seen[id] = true
				unique = append(unique, id)
			}
		}
		ids = unique
	}
	rows, err := q.QueryContext(ctx, `SELECT im.item_id, im.id, im.role, ifnull(im.file_hash, ''), ifnull(im.width, 0),
		ifnull(im.height, 0), ifnull(im.placeholder, '')
		FROM json_each(@ids) j CROSS JOIN images im ON im.item_id = j.value
		WHERE im.item_id IS NOT NULL AND im.selected = 1`,
		sql.Named("ids", encodeInt64s(ids)))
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
