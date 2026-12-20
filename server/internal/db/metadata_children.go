package db

import "database/sql"

// childrenByNumber reads the children of a title in one group, by their number, in one read:
// looked up one at a time, each child of a long show in absolute order read every episode of
// the show. A negative group is any: episodes in absolute order are numbered through the
// show. Where two children have a number, the one in the earliest group and then the oldest
// is the one found, as it always was.
func childrenByNumber(tx *sql.Tx, holder string, itemID int64, kind ItemKind, group int) (map[int]int64, error) {
	in, args := "", []any{itemID, kind}
	if group >= 0 {
		in, args = " AND parent_index = ?", append(args, group)
	}
	rows, err := tx.Query(`SELECT index_number, parent_index, id FROM items WHERE `+holder+` = ? AND kind = ?`+in+`
		AND index_number IS NOT NULL`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type child struct {
		group sql.NullInt64
		id    int64
	}
	// before says whether a comes first by group and then id; no group sorts before any.
	before := func(a, b child) bool {
		if a.group != b.group {
			return !a.group.Valid || b.group.Valid && a.group.Int64 < b.group.Int64
		}
		return a.id < b.id
	}
	first := map[int]child{}
	for rows.Next() {
		var number int
		var c child
		if err := rows.Scan(&number, &c.group, &c.id); err != nil {
			return nil, err
		}
		if had, seen := first[number]; !seen || before(c, had) {
			first[number] = c
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make(map[int]int64, len(first))
	for number, c := range first {
		out[number] = c.id
	}
	return out, nil
}
