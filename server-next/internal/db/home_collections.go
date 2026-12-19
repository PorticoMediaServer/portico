package db

import (
	"context"
	"database/sql"
)

// HomeCollection names a nonempty library collection the profile may see.
type HomeCollection struct{ ID, Title, Library string }

func (d *DB) HomeCollections(ctx context.Context, v Viewer, library, collection string) ([]HomeCollection, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	manual := ""
	if library != "" && collection == "" {
		manual = ` AND NOT EXISTS(SELECT 1 FROM item_keys k WHERE k.item_id=i.id AND k.kind=` + itoa(int64(KeyProvider)) + `)`
	}
	return queryAll(ctx, tx, `SELECT i.public_id,i.title,l.public_id FROM libraries l CROSS JOIN items i ON i.library_id=l.id
  WHERE i.kind=`+itoa(int64(KindCollection))+` AND (?='' OR l.public_id=?) AND (?='' OR i.public_id=?) AND `+acc.visible("i")+manual+`
  AND EXISTS(SELECT 1 FROM item_relations r JOIN items member ON member.id=r.related_item_id
   WHERE r.item_id=i.id AND r.kind=`+itoa(int64(RelationCollectionMember))+` AND `+acc.visible("member")+`)
  ORDER BY i.sort_title,i.id`, []any{library, library, collection, collection}, func(c *HomeCollection) []any { return []any{&c.ID, &c.Title, &c.Library} })
}

// HomeCollectionsByIDs reads the named nonempty visible collections in a single read transaction.
func (d *DB) HomeCollectionsByIDs(ctx context.Context, v Viewer, collectionIDs []string) ([]HomeCollection, error) {
	if len(collectionIDs) == 0 {
		return nil, nil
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
	return queryAll(ctx, tx, `SELECT i.public_id, i.title, l.public_id
  FROM json_each(@ids) j
  CROSS JOIN items i ON i.public_id = j.value
  JOIN libraries l ON l.id = i.library_id
  WHERE i.kind = `+itoa(int64(KindCollection))+` AND `+acc.visible("i")+`
  AND EXISTS(SELECT 1 FROM item_relations r JOIN items member ON member.id = r.related_item_id
   WHERE r.item_id = i.id AND r.kind = `+itoa(int64(RelationCollectionMember))+` AND `+acc.visible("member")+`)`,
		[]any{sql.Named("ids", encodeStrings(collectionIDs))},
		func(c *HomeCollection) []any { return []any{&c.ID, &c.Title, &c.Library} })
}
