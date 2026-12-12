package db

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// Every copy the server makes for a download is temporary (area 9 rule 24, Justin 16 Nov): a
// device says when it has a title's whole file, and a copy goes once no download waits for it,
// or once it has been ready for 48 hours without being fetched lately.

// DownloadReceived is the state of a title whose device has its whole file. It is listed and
// counted as ready, is never prepared again, and can still be fetched while its copy lasts.
const DownloadReceived = 3

// ReceiveTitle records that the device has a download's title: a title still wanted becomes
// received. It returns the copy the title used, 0 for an original. Saying it twice changes
// nothing.
func (d *DB) ReceiveTitle(ctx context.Context, downloadID, itemID int64) (preparedID int64, err error) {
	err = d.write(ctx, User, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `UPDATE download_items SET state = ? WHERE download_id = ? AND item_id = ? AND state = ?`,
			DownloadReceived, downloadID, itemID, DownloadWanted); err != nil {
			return err
		}
		var id sql.NullInt64
		err := tx.QueryRowContext(ctx, `SELECT prepared_id FROM download_items WHERE download_id = ? AND item_id = ?`, downloadID, itemID).Scan(&id)
		preparedID = id.Int64
		return err
	})
	return preparedID, err
}

// MediaAwaited reports whether a download's title still waits for a file of this version.
func (d *DB) MediaAwaited(ctx context.Context, mediaID int64) (bool, error) {
	var waiting bool
	err := d.read.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM download_items WHERE media_id = ? AND state = ?)`,
		mediaID, DownloadWanted).Scan(&waiting)
	return waiting, err
}

// FinishedPrepared pages, after the copy id after, the copies that can go: no download's
// title waits for them (with a grace window for newly wanted waiting rows not yet attached);
// they have been ready since before ready and not fetched since before used; or they could
// not be made and nobody has asked since before ready, so a download waiting for one reads
// as expired and can ask again. A copy being made is never among them.
func (d *DB) FinishedPrepared(ctx context.Context, ready, used time.Time, after int64, limit int) ([]Prepared, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT `+preparedColumns+` FROM prepared_media p WHERE p.id > ? AND p.state <> 'preparing'
		AND ((NOT EXISTS (SELECT 1 FROM download_items x WHERE x.prepared_id = p.id AND x.state = ?)
				AND (p.state <> 'waiting' OR p.last_used_at < ?))
			OR p.state = 'ready' AND ifnull(p.ready_at, p.created_at) < ? AND p.last_used_at < ?
			OR p.state = 'failed' AND p.last_used_at < ?)
		ORDER BY p.id LIMIT ?`, after, DownloadWanted, used.UnixMilli(), ready.UnixMilli(), used.UnixMilli(), ready.UnixMilli(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Prepared
	for rows.Next() {
		p, err := scanPrepared(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// RemoveFinishedPrepared deletes only those candidate copies that still satisfy the finished
// or expired rules inside the write transaction, returning the ones actually deleted.
func (d *DB) RemoveFinishedPrepared(ctx context.Context, candidates []Prepared, ready, used time.Time) ([]Prepared, error) {
	if len(candidates) == 0 {
		return nil, nil
	}
	var removed []Prepared
	err := d.write(ctx, Background, func(tx *sql.Tx) error {
		removed = removed[:0]
		stmt, err := tx.PrepareContext(ctx, `DELETE FROM prepared_media WHERE id = ? AND public_id = ? AND state <> 'preparing'
			AND ((NOT EXISTS (SELECT 1 FROM download_items x WHERE x.prepared_id = prepared_media.id AND x.state = ?)
					AND (state <> 'waiting' OR last_used_at < ?))
				OR state = 'ready' AND ifnull(ready_at, created_at) < ? AND last_used_at < ?
				OR state = 'failed' AND last_used_at < ?)`)
		if err != nil {
			return err
		}
		defer stmt.Close()
		readyMS, usedMS := ready.UnixMilli(), used.UnixMilli()
		for _, p := range candidates {
			res, err := stmt.ExecContext(ctx, p.ID, p.PublicID, DownloadWanted, usedMS, readyMS, usedMS, readyMS)
			if err != nil {
				return err
			}
			n, err := res.RowsAffected()
			if err != nil {
				return err
			}
			if n > 0 {
				removed = append(removed, p)
			}
		}
		return nil
	})
	return removed, err
}

// RemoveUnawaitedPrepared removes a copy no download's title waits for any more, and reports
// whether it did.
func (d *DB) RemoveUnawaitedPrepared(ctx context.Context, id int64) (bool, error) {
	_, removed, err := d.RemoveUnawaitedPreparedID(ctx, id)
	return removed, err
}

// RemoveUnawaitedPreparedID removes a copy no download's title waits for any more, returning
// the deleted row's public_id when it actually deleted the row.
func (d *DB) RemoveUnawaitedPreparedID(ctx context.Context, id int64) (string, bool, error) {
	var publicID string
	var removed bool
	err := d.write(ctx, Background, func(tx *sql.Tx) error {
		publicID, removed = "", false
		err := tx.QueryRowContext(ctx, `DELETE FROM prepared_media WHERE id = ? AND state <> 'preparing'
			AND NOT EXISTS (SELECT 1 FROM download_items x WHERE x.prepared_id = prepared_media.id AND x.state = ?)
			RETURNING public_id`, id, DownloadWanted).Scan(&publicID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		removed = true
		return nil
	})
	return publicID, removed, err
}
