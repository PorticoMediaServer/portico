package db

import (
	"context"
	"database/sql"
)

// loadPersonCredits gives each item of a list of one person's titles that person's credits on
// it. person is 0 for any other list.
func loadPersonCredits(ctx context.Context, tx *sql.Tx, person int64, items []Item) error {
	if person == 0 || len(items) == 0 {
		return nil
	}
	at := make(map[int64]int, len(items))
	ids := make([]int64, len(items))
	for n, it := range items {
		at[it.ID], ids[n] = n, it.ID
	}
	rows, err := tx.QueryContext(ctx, `SELECT c.item_id, p.public_id, p.name, c.role, ifnull(c.character, '')
		FROM json_each(@ids) j CROSS JOIN credits c ON c.item_id = j.value
		JOIN people p ON p.id = c.person_id
		WHERE c.person_id = @person ORDER BY c.item_id, c.position`,
		sql.Named("ids", encodeInt64s(ids)), sql.Named("person", person))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var item int64
		var c Credit
		if err := rows.Scan(&item, &c.PersonID, &c.Name, &c.Role, &c.Character); err != nil {
			return err
		}
		items[at[item]].Credits = append(items[at[item]].Credits, c)
	}
	return rows.Err()
}
