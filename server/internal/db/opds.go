package db

import (
	"context"
	"database/sql"
	"errors"
)

// OPDSVersion is one non-missing file version of a book or comic for OPDS acquisition links.
type OPDSVersion struct {
	PublicID   string
	Name       string
	FileID     int64
	FileName   string
	Size       int64
	ModifiedNS int64
}

// OPDSItemMeta carries the extra catalog fields an OPDS 1.2 acquisition entry needs beyond
// what a list card already holds.
type OPDSItemMeta struct {
	Summary   string
	UpdatedAt int64
	Language  string
	Authors   []string
	Versions  []OPDSVersion
}

// OPDSItemMetadata loads OPDS entry metadata (summary, update time, language, authors and
// downloadable file versions) for a page of reading items in one read-only transaction,
// re-applying the viewer's library, rating and blocked-label visibility checks.
func (d *DB) OPDSItemMetadata(ctx context.Context, v Viewer, itemIDs []int64) (map[int64]OPDSItemMeta, error) {
	out := make(map[int64]OPDSItemMeta, len(itemIDs))
	if len(itemIDs) == 0 {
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
	encodedIDs := encodeInt64s(itemIDs)

	rows, err := tx.QueryContext(ctx, `SELECT i.id, ifnull(i.summary, ''), i.updated_at,
		coalesce(nullif(i.extra ->> '$.originalLanguage', ''), nullif(l.language, ''), '')
		FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value
		JOIN libraries l ON l.id = i.library_id
		WHERE i.kind IN (@book, @comic, @issue) AND `+acc.visible("i"),
		append(v.args(), sql.Named("ids", encodedIDs),
			sql.Named("book", KindBook), sql.Named("comic", KindComic), sql.Named("issue", KindIssue))...)
	if err != nil {
		return nil, err
	}
	visibleIDs := make([]int64, 0, len(itemIDs))
	for rows.Next() {
		var id int64
		var meta OPDSItemMeta
		if err := rows.Scan(&id, &meta.Summary, &meta.UpdatedAt, &meta.Language); err != nil {
			rows.Close()
			return nil, err
		}
		out[id] = meta
		visibleIDs = append(visibleIDs, id)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil || len(visibleIDs) == 0 {
		return out, err
	}
	visibleEncoded := encodeInt64s(visibleIDs)

	authorRows, err := tx.QueryContext(ctx, `SELECT c.item_id, p.name
		FROM json_each(@ids) j CROSS JOIN credits c ON c.item_id = j.value
		JOIN people p ON p.id = c.person_id
		WHERE c.role IN (@author, @writer)
		ORDER BY c.item_id, CASE WHEN c.role = @author THEN 0 ELSE 1 END, c.position`,
		sql.Named("ids", visibleEncoded), sql.Named("author", RoleAuthor), sql.Named("writer", RoleWriter))
	if err != nil {
		return nil, err
	}
	seenAuthor := make(map[int64]map[string]bool, len(visibleIDs))
	for authorRows.Next() {
		var id int64
		var name string
		if err := authorRows.Scan(&id, &name); err != nil {
			authorRows.Close()
			return nil, err
		}
		if name == "" {
			continue
		}
		if seenAuthor[id] == nil {
			seenAuthor[id] = map[string]bool{}
		}
		if !seenAuthor[id][name] {
			seenAuthor[id][name] = true
			meta := out[id]
			meta.Authors = append(meta.Authors, name)
			out[id] = meta
		}
	}
	if err := authorRows.Close(); err != nil {
		return nil, err
	}
	if err := authorRows.Err(); err != nil {
		return nil, err
	}

	verRows, err := tx.QueryContext(ctx, `SELECT m.item_id, m.public_id, ifnull(m.name, ''), f.id, f.name, f.size, f.modified_ns
		FROM json_each(@ids) j CROSS JOIN media m ON m.item_id = j.value
		JOIN media_parts mp ON mp.media_id = m.id AND mp.position = 0
		JOIN files f ON f.id = mp.file_id
		WHERE f.missing_since_at IS NULL
		ORDER BY m.item_id, m.position, m.id`,
		sql.Named("ids", visibleEncoded))
	if err != nil {
		return nil, err
	}
	for verRows.Next() {
		var id int64
		var ver OPDSVersion
		if err := verRows.Scan(&id, &ver.PublicID, &ver.Name, &ver.FileID, &ver.FileName, &ver.Size, &ver.ModifiedNS); err != nil {
			verRows.Close()
			return nil, err
		}
		meta := out[id]
		meta.Versions = append(meta.Versions, ver)
		out[id] = meta
	}
	if err := verRows.Close(); err != nil {
		return nil, err
	}
	return out, verRows.Err()
}

// OPDSCoverHash returns the selected cover artwork hash of a reading item the viewer may see.
// Hidden, non-reading, missing or coverless items return ErrNotFound.
func (d *DB) OPDSCoverHash(ctx context.Context, v Viewer, publicID string) (string, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return "", err
	}
	var hash string
	err = tx.QueryRowContext(ctx, `SELECT ifnull(im.file_hash, '')
		FROM items i JOIN images im ON im.item_id = i.id AND im.selected = 1
		WHERE i.public_id = @id AND i.kind IN (@book, @comic, @issue) AND `+acc.visible("i")+`
		AND im.role IN (@cover, @poster, @thumb) AND im.file_hash IS NOT NULL AND im.file_hash != ''
		ORDER BY CASE im.role WHEN @cover THEN 0 WHEN @poster THEN 1 ELSE 2 END, im.id
		LIMIT 1`,
		append(v.args(), sql.Named("id", publicID),
			sql.Named("book", KindBook), sql.Named("comic", KindComic), sql.Named("issue", KindIssue),
			sql.Named("cover", ImageCover), sql.Named("poster", ImagePoster), sql.Named("thumb", ImageThumb))...).
		Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) || err == nil && hash == "" {
		return "", ErrNotFound
	}
	return hash, err
}
