package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
)

// A film's or show's page shows, after More like this, rows of other titles: one for each of
// its first three credited actors ("Starring"), one for its creator ("From its creator": a
// film's first credited director, a show's first credited writer, as there is no creator
// role), and one for its first genre as its page lists them. Each row is the start of the one
// list it opens to (a person's titles, or the genre's titles of that kind in that library),
// so it holds only what the profile may see and is in that list's order; the title itself is
// never in its own rows, and a row with nothing in it is left out.

// TitleRow is one of those rows: Relation "cast", "creator" or "genre", with the person or the
// genre it is of.
type TitleRow struct {
	Relation   string
	PersonID   string
	PersonName string
	TagID      string
	TagName    string
	Items      []Item
}

// titleRowSize is how many titles a row holds.
const titleRowSize = 20

// TitleRows reads the rows of a title's page, in the order the page draws them: cast, creator,
// genre. All row IDs and items are loaded in one read transaction. A title that is not a film
// or a show has none.
func (d *DB) TitleRows(ctx context.Context, v Viewer, itemID string) ([]TitleRow, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	var id, libraryID int64
	var kind ItemKind
	err = tx.QueryRowContext(ctx, `SELECT i.id, i.kind, i.library_id FROM items i
		WHERE i.public_id = ? AND `+acc.visible("i"), itemID).Scan(&id, &kind, &libraryID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil || (kind != KindMovie && kind != KindShow) {
		return nil, err
	}
	return titleRowsInTx(ctx, tx, v, acc, id, kind, libraryID)
}

func titleRowsInTx(ctx context.Context, tx *sql.Tx, v Viewer, acc access, id int64, kind ItemKind, libraryID int64) ([]TitleRow, error) {
	type specRow struct {
		TitleRow
		personRowID int64
		tagRowID    int64
		itemIDs     []int64
	}
	var specs []specRow
	creator := RoleDirector
	if kind == KindShow {
		creator = RoleWriter
	}
	lead := func(relation string, role CreditRole, n int) error {
		people, err := queryAll(ctx, tx, `SELECT p.id, p.public_id, p.name FROM credits c JOIN people p ON p.id = c.person_id
			WHERE c.item_id = ? AND c.role = ? ORDER BY c.position LIMIT ?`, []any{id, role, n},
			func(r *specRow) []any { return []any{&r.personRowID, &r.PersonID, &r.PersonName} })
		for _, p := range people {
			// A creator who is also one of the leads already has a row.
			if !slices.ContainsFunc(specs, func(r specRow) bool { return r.personRowID == p.personRowID }) {
				p.Relation = relation
				specs = append(specs, p)
			}
		}
		return err
	}
	if err := lead("cast", RoleActor, 3); err != nil {
		return nil, err
	}
	if err := lead("creator", creator, 1); err != nil {
		return nil, err
	}
	var genre specRow
	err := tx.QueryRowContext(ctx, `SELECT t.id, t.public_id, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id
		WHERE it.item_id = ? AND t.kind = 'genre' ORDER BY t.name LIMIT 1`, id).Scan(&genre.tagRowID, &genre.TagID, &genre.TagName)
	if err == nil {
		genre.Relation = "genre"
		specs = append(specs, genre)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if len(specs) == 0 {
		return nil, nil
	}

	personQuery := fmt.Sprintf(`SELECT i.id FROM credits c CROSS JOIN items i ON i.id = c.item_id
		WHERE c.person_id = @person AND i.id <> @self AND i.kind IN (%d, %d) AND %s
		GROUP BY i.id ORDER BY i.sort_title, i.id LIMIT @limit`, KindMovie, KindShow, acc.visible("i"))
	genreVis := acc.visible("i")
	if kind == KindMovie {
		genreVis = acc.visibleLeaf("i")
	}
	genreQuery := fmt.Sprintf(`SELECT i.id FROM item_tags it CROSS JOIN items i ON i.id = it.item_id
		WHERE it.tag_id = @tag AND it.library_id = @lib AND it.kind = @kind%s AND i.id <> @self AND %s
		ORDER BY i.community_rating IS NULL, i.community_rating DESC, i.id DESC LIMIT @limit`,
		acc.rated("it", ""), genreVis)

	var allIDs []int64
	seenIDs := map[int64]bool{}
	for n := range specs {
		var rowIDs []int64
		if specs[n].Relation == "genre" {
			rowIDs, err = ids(ctx, tx, genreQuery,
				sql.Named("tag", specs[n].tagRowID), sql.Named("lib", libraryID),
				sql.Named("kind", kind), sql.Named("self", id), sql.Named("limit", titleRowSize))
		} else {
			rowIDs, err = ids(ctx, tx, personQuery,
				sql.Named("person", specs[n].personRowID), sql.Named("self", id), sql.Named("limit", titleRowSize))
		}
		if err != nil {
			return nil, err
		}
		specs[n].itemIDs = rowIDs
		for _, itemID := range rowIDs {
			if !seenIDs[itemID] {
				seenIDs[itemID] = true
				allIDs = append(allIDs, itemID)
			}
		}
	}
	if len(allIDs) == 0 {
		return nil, nil
	}

	// Batch-load all unique items, images and leaf counts across every row once.
	fetched, err := queryAll(ctx, tx, `SELECT `+itemColumns(acc)+` FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value`+stateJoin+`1`,
		append(v.args(), sql.Named("ids", encodeInt64s(allIDs))),
		func(it *Item) []any { return it.dest() })
	if err != nil {
		return nil, err
	}
	if err := loadImages(ctx, tx, fetched); err != nil {
		return nil, err
	}
	if err := loadLeafCounts(ctx, tx, v, acc, fetched); err != nil {
		return nil, err
	}
	byID := make(map[int64]Item, len(fetched))
	for _, it := range fetched {
		byID[it.ID] = it
	}

	// Load each cast/creator person's credits on the items in their row, matching d.Items(Person).
	type creditKey struct{ person, item int64 }
	creditsByKey := map[creditKey][]Credit{}
	var personIDs []int64
	for _, s := range specs {
		if s.personRowID != 0 && len(s.itemIDs) > 0 {
			personIDs = append(personIDs, s.personRowID)
		}
	}
	if len(personIDs) > 0 {
		type creditRow struct {
			personID, itemID int64
			Credit
		}
		cRows, err := queryAll(ctx, tx, `SELECT c.person_id, c.item_id, p.public_id, p.name, c.role, ifnull(c.character, '')
			FROM json_each(@items) j CROSS JOIN credits c ON c.item_id = j.value
			JOIN people p ON p.id = c.person_id
			WHERE c.person_id IN (SELECT value FROM json_each(@people))
			ORDER BY c.item_id, c.position`,
			[]any{sql.Named("items", encodeInt64s(allIDs)), sql.Named("people", encodeInt64s(personIDs))},
			func(r *creditRow) []any { return []any{&r.personID, &r.itemID, &r.PersonID, &r.Name, &r.Role, &r.Character} })
		if err != nil {
			return nil, err
		}
		for _, r := range cRows {
			k := creditKey{r.personID, r.itemID}
			creditsByKey[k] = append(creditsByKey[k], r.Credit)
		}
	}

	out := make([]TitleRow, 0, len(specs))
	for _, s := range specs {
		if len(s.itemIDs) == 0 {
			continue
		}
		row := s.TitleRow
		row.Items = make([]Item, 0, len(s.itemIDs))
		for _, itemID := range s.itemIDs {
			it, ok := byID[itemID]
			if !ok {
				continue
			}
			if s.personRowID != 0 {
				it.Credits = creditsByKey[creditKey{s.personRowID, itemID}]
			}
			row.Items = append(row.Items, it)
		}
		if len(row.Items) > 0 {
			out = append(out, row)
		}
	}
	return out, nil
}
