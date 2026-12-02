package db

import (
	"context"
	"database/sql"
)

// loadImages attaches chosen pictures, falling back to a visible album for a track with none.
func loadImages(ctx context.Context, tx *sql.Tx, items []Item) error {
	ids := make([]int64, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.ID)
		if item.imageParentID != 0 {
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
	rows, err := q.QueryContext(ctx, `SELECT item_id, id, role, ifnull(file_hash, ''), ifnull(width, 0), ifnull(height, 0),
		ifnull(placeholder, '') FROM images WHERE item_id IN `+intList(ids)+` AND selected = 1 ORDER BY item_id, role`)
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
