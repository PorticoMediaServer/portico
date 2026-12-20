package db

import (
	"context"
	"database/sql"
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
	at := make(map[int64][]int, len(items))
	var ids []int64
	for n, it := range items {
		if it.Kind == KindEpisode {
			if len(at[it.ID]) == 0 {
				ids = append(ids, it.ID)
			}
			at[it.ID] = append(at[it.ID], n)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT i.id, i.summary
		FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value
		WHERE i.summary IS NOT NULL AND i.summary != ''`,
		sql.Named("ids", encodeInt64s(ids)))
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
		for _, idx := range at[id] {
			items[idx].Summary = summary
		}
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
	rows, err := tx.QueryContext(ctx, `SELECT x.item_id, x.provider, x.external_id
		FROM json_each(@ids) j CROSS JOIN item_external_ids x ON x.item_id = j.value
		ORDER BY x.provider`, sql.Named("ids", encodeInt64s(ids)))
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
	rows, err := tx.QueryContext(ctx, `SELECT i.public_id, i.summary
		FROM json_each(@ids) j CROSS JOIN items i ON i.public_id = j.value
		WHERE i.summary IS NOT NULL AND i.summary != '' AND `+acc.visible("i"),
		sql.Named("ids", encodeStrings(unique)))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, summary string
		if err := rows.Scan(&id, &summary); err != nil {
			return nil, err
		}
		out[id] = summary
	}
	return out, rows.Err()
}
