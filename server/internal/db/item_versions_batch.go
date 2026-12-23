package db

import (
	"context"
	"database/sql"
	"path"
	"path/filepath"
)

// PlacedVersion is a version that can be played and, when the paths were asked for, where its
// first file is on the server.
type PlacedVersion struct {
	Version
	Path string
}

// VersionsOf returns the versions that can be played of each item named, by the item's public
// id, in a fixed number of reads however many items there are. An item the viewing profile may
// not see is left out. withPaths adds each version's first file; paths are for the owner and
// administrators, which the caller checks.
func (d *DB) VersionsOf(ctx context.Context, v Viewer, publicIDs []string, withPaths bool) (map[string][]PlacedVersion, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	type itemRow struct {
		id       int64
		publicID string
	}
	items, err := queryAll(ctx, tx, `SELECT i.id, i.public_id FROM json_each(@ids) j CROSS JOIN items i ON i.public_id = j.value
		WHERE `+acc.visible("i"), []any{sql.Named("ids", encodeStrings(publicIDs))},
		func(r *itemRow) []any { return []any{&r.id, &r.publicID} })
	if err != nil || len(items) == 0 {
		return nil, err
	}
	ids, names := make([]int64, len(items)), make(map[int64]string, len(items))
	for n, item := range items {
		ids[n], names[item.id] = item.id, item.publicID
	}
	versions, err := versionsOfItems(ctx, tx, ids)
	if err != nil {
		return nil, err
	}
	paths := map[int64]string{}
	if withPaths {
		if paths, err = firstPaths(ctx, tx, versions); err != nil {
			return nil, err
		}
	}
	out := make(map[string][]PlacedVersion, len(items))
	for _, version := range versions {
		if version.Available {
			name := names[version.itemID]
			out[name] = append(out[name], PlacedVersion{Version: version, Path: paths[version.id]})
		}
	}
	return out, nil
}

// firstPaths is where the first file of each version is on the server, by the version's row id.
func firstPaths(ctx context.Context, tx *sql.Tx, versions []Version) (map[int64]string, error) {
	ids := make([]int64, len(versions))
	for n, version := range versions {
		ids[n] = version.id
	}
	type placeRow struct {
		mediaID         int64
		root, dir, name string
	}
	rows, err := queryAll(ctx, tx, `SELECT p.media_id, lp.path, d.rel_path, f.name FROM json_each(@ids) j
		CROSS JOIN media_parts p ON p.media_id = j.value JOIN files f ON f.id = p.file_id
		JOIN directories d ON d.id = f.directory_id JOIN library_paths lp ON lp.id = d.library_path_id
		ORDER BY p.media_id, p.position`, []any{sql.Named("ids", encodeInt64s(ids))},
		func(r *placeRow) []any { return []any{&r.mediaID, &r.root, &r.dir, &r.name} })
	if err != nil {
		return nil, err
	}
	out := make(map[int64]string, len(versions))
	for _, row := range rows {
		if _, first := out[row.mediaID]; !first {
			out[row.mediaID] = filepath.Join(row.root, filepath.FromSlash(path.Join(row.dir, row.name)))
		}
	}
	return out, nil
}
