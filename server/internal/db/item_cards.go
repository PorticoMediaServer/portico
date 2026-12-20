package db

import (
	"context"
	"database/sql"
)

// ItemCards reads the titles named (public ids) that the viewer may see, as cards with
// their pictures, in one read. A title the viewer may not see is not in the answer.
func (d *DB) ItemCards(ctx context.Context, v Viewer, publicIDs []string) (map[string]Item, error) {
	out := map[string]Item{}
	if len(publicIDs) == 0 {
		return out, nil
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
	rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+itemFrom+`i.public_id IN (SELECT value FROM json_each(@ids))
		AND `+acc.visible("i"), append(v.args(), sql.Named("ids", encodeStrings(publicIDs)))...)
	if err != nil {
		return nil, err
	}
	var items []Item
	for rows.Next() {
		var it Item
		if err := scanItem(rows, &it); err != nil {
			rows.Close()
			return nil, err
		}
		items = append(items, it)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := loadImages(ctx, tx, items); err != nil {
		return nil, err
	}
	for _, it := range items {
		out[it.PublicID] = it
	}
	return out, nil
}
