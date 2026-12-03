package db

import (
	"context"
	"database/sql"
	"strings"
)

// loadListExtras adds what some lists carry beyond the card: on a list of one person's titles,
// that person's credits on each; on a list of one holder's children, each episode's summary.
func loadListExtras(ctx context.Context, tx *sql.Tx, person int64, children bool, items []Item) error {
	if err := loadPersonCredits(ctx, tx, person, items); err != nil || !children {
		return err
	}
	return loadEpisodeSummaries(ctx, tx, items)
}

// loadEpisodeSummaries gives each episode of a page its summary. Only a list of one holder's
// children asks for it (a season's episodes, at most a page of them), read by primary key.
func loadEpisodeSummaries(ctx context.Context, tx *sql.Tx, items []Item) error {
	at := make(map[int64]int, len(items))
	var ids []int64
	for n, it := range items {
		if it.Kind == KindEpisode {
			at[it.ID] = n
			ids = append(ids, it.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT id, summary FROM items WHERE id IN `+intList(ids)+` AND summary IS NOT NULL AND summary != ''`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var summary string
		if err := rows.Scan(&id, &summary); err != nil {
			return err
		}
		items[at[id]].Summary = summary
	}
	return rows.Err()
}

// loadExternalIDs attaches provider external ids to each item on a list page when asked.
func loadExternalIDs(ctx context.Context, tx *sql.Tx, items []Item) error {
	if len(items) == 0 {
		return nil
	}
	at := make(map[int64][]int, len(items))
	var ids []int64
	for n, it := range items {
		if _, seen := at[it.ID]; !seen {
			ids = append(ids, it.ID)
		}
		at[it.ID] = append(at[it.ID], n)
	}
	rows, err := tx.QueryContext(ctx, `SELECT item_id, provider, external_id FROM item_external_ids WHERE item_id IN `+intList(ids)+` ORDER BY provider`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var ext ExternalID
		if err := rows.Scan(&id, &ext.Provider, &ext.ID); err != nil {
			return err
		}
		for _, idx := range at[id] {
			items[idx].ExternalIDs = append(items[idx].ExternalIDs, ext)
		}
	}
	return rows.Err()
}

// ItemSummaries reads non-empty summaries for the named items (public ids) that the viewer may see.
func (d *DB) ItemSummaries(ctx context.Context, v Viewer, publicIDs []string) (map[string]string, error) {
	out := map[string]string{}
	if len(publicIDs) == 0 {
		return out, nil
	}
	seen := make(map[string]bool, len(publicIDs))
	unique := make([]string, 0, len(publicIDs))
	for _, id := range publicIDs {
		if id != "" && !seen[id] {
			seen[id] = true
			unique = append(unique, id)
		}
	}
	if len(unique) == 0 {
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
	const chunkSize = 500
	for start := 0; start < len(unique); start += chunkSize {
		chunk := unique[start:min(len(unique), start+chunkSize)]
		args := make([]any, len(chunk))
		for n, id := range chunk {
			args[n] = id
		}
		rows, err := tx.QueryContext(ctx, `SELECT i.public_id, i.summary FROM items i
			WHERE i.public_id IN (?`+strings.Repeat(", ?", len(chunk)-1)+`)
			AND i.summary IS NOT NULL AND i.summary != '' AND `+acc.visible("i"), args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id, summary string
			if err := rows.Scan(&id, &summary); err != nil {
				rows.Close()
				return nil, err
			}
			out[id] = summary
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}
