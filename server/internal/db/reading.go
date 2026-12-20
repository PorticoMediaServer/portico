package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

// Book is what opening a book needs: its versions' files, and whether the reader may save
// the original file.
type Book struct {
	ID           int64
	PublicID     string
	Kind         ItemKind
	Title        string
	OpeningLines string
	Versions     []BookVersion
	// MaySave says the profile, and its account, may download, which is what saving the
	// book's own file needs.
	MaySave bool
	// Place is the viewer's place in the book as the reader sent it, or "".
	Place string
	// Next is the next volume of the book's series that the viewer may see, offered when this
	// one is finished; nil when it is the last, or not in a series.
	Next *ItemRef
}

// ImageVersion is the name the scanner gives the one version of a comic made of a folder of
// pictures. It has a part for every page, in reading order.
const ImageVersion = "images"

// BookVersion is one file of a book. Path is empty for a file on remote storage. For a comic
// made of pictures, the file is its first page, Pages names every page in reading order, and
// Size and ModifiedNS are the pages' total size and newest change, which its fingerprint is
// made from.
type BookVersion struct {
	Pages      []string
	PublicID   string
	Name       string
	FileID     int64
	FileName   string
	Path       string
	Size       int64
	ModifiedNS int64
}

// Reading reports whether an item of this kind is read rather than played.
func (k ItemKind) Reading() bool { return k == KindBook || k == KindComic || k == KindIssue }

// Book returns a book, comic or issue the viewer may see, with each version's file that is
// not missing. Anything else, including a book the viewer may not see, is ErrNotFound.
func (d *DB) Book(ctx context.Context, v Viewer, publicID string) (Book, error) {
	var out Book
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return out, err
	}
	err = tx.QueryRowContext(ctx, `SELECT i.id, i.public_id, i.kind, i.title,
		(SELECT p.allow_downloads AND u.allow_downloads FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.id = @viewer_profile),
		ifnull(s.position_text, ''), ifnull(json_extract(i.extra, '$.openingLines'), '')
		FROM items i LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id
		WHERE i.public_id = @id AND `+acc.visible("i"), append(v.args(), sql.Named("id", publicID))...).
		Scan(&out.ID, &out.PublicID, &out.Kind, &out.Title, &out.MaySave, &out.Place, &out.OpeningLines)
	if errors.Is(err, sql.ErrNoRows) || err == nil && !out.Kind.Reading() {
		return Book{}, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	out.Versions, err = queryAll(ctx, tx, `SELECT m.public_id, ifnull(m.name, ''), f.id, f.name,
		CASE WHEN lp.remote_source_id IS NULL THEN rtrim(lp.path, '/') || '/' || CASE WHEN dir.rel_path = '' THEN '' ELSE dir.rel_path || '/' END || f.name
			ELSE '' END, f.size, f.modified_ns
		FROM media m JOIN media_parts mp ON mp.media_id = m.id AND mp.position = 0 JOIN files f ON f.id = mp.file_id
		JOIN directories dir ON dir.id = f.directory_id JOIN library_paths lp ON lp.id = dir.library_path_id
		WHERE m.item_id = ? AND f.missing_since_at IS NULL ORDER BY m.position, m.id`, []any{out.ID},
		func(b *BookVersion) []any {
			return []any{&b.PublicID, &b.Name, &b.FileID, &b.FileName, &b.Path, &b.Size, &b.ModifiedNS}
		})
	if err != nil {
		return out, err
	}
	for n := range out.Versions {
		if v := &out.Versions[n]; v.Name == ImageVersion {
			if v.Pages, v.Size, v.ModifiedNS, err = imagePages(ctx, tx, v.PublicID); err != nil {
				return out, err
			}
		}
	}
	out.Next, err = nextVolume(ctx, tx, v, acc, out.ID)
	return out, err
}

// maxImagePages is the most pages a comic made of pictures is read with: as many entries as a
// book's archive may hold. One more is listed, so the reader can tell the comic has too many.
const maxImagePages = 20_000

// imagePages lists the pages of a comic made of pictures, with their total size and newest
// change, up to one more than maxImagePages.
func imagePages(ctx context.Context, tx *sql.Tx, version string) (pages []string, size, newest int64, err error) {
	rows, err := tx.QueryContext(ctx, `SELECT f.name, f.size, f.modified_ns FROM media m JOIN media_parts mp ON mp.media_id = m.id
		JOIN files f ON f.id = mp.file_id WHERE m.public_id = ? ORDER BY mp.position LIMIT ?`, version, maxImagePages+1)
	if err != nil {
		return nil, 0, 0, err
	}
	defer rows.Close()
	pages = []string{}
	for rows.Next() {
		var name string
		var s, m int64
		if err := rows.Scan(&name, &s, &m); err != nil {
			return nil, 0, 0, err
		}
		pages, size, newest = append(pages, name), size+s, max(newest, m)
	}
	return pages, size, newest, rows.Err()
}

// ImagePage is page n (from 0) of the comic made of pictures whose first page is the file
// firstPage, with the whole comic's total size and newest change, which its fingerprint is
// made from. A page that is not there is ErrNotFound.
func (d *DB) ImagePage(ctx context.Context, firstPage int64, n int) (page FileOnDisk, size, newest int64, err error) {
	var mediaID, pageFile int64
	err = d.read.QueryRowContext(ctx, `SELECT m.id, ifnull((SELECT sum(f.size) FROM media_parts p JOIN files f ON f.id = p.file_id WHERE p.media_id = m.id), 0),
		ifnull((SELECT max(f.modified_ns) FROM media_parts p JOIN files f ON f.id = p.file_id WHERE p.media_id = m.id), 0),
		ifnull((SELECT file_id FROM media_parts WHERE media_id = m.id AND position = ?), 0)
		FROM media_parts mp JOIN media m ON m.id = mp.media_id WHERE mp.file_id = ? AND mp.position = 0 AND m.name = ? LIMIT 1`,
		n, firstPage, ImageVersion).Scan(&mediaID, &size, &newest, &pageFile)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (pageFile == 0 || n < 0) {
		return page, 0, 0, ErrNotFound
	}
	if err != nil {
		return page, 0, 0, err
	}
	page, err = d.FileOnDisk(ctx, pageFile)
	return page, size, newest, err
}

// BookAccess reports whether the sign-in that was given a book's address is still live and on
// the viewer's profile, the viewer may still see the book and the file is still one of its
// versions, and whether the viewer may save the file (the profile and its account may
// download). A book's address asks this, a few seconds apart, while it is read through. The
// sign-in is read here, and not only from the in-memory marks, because those are dropped once
// no access token could still carry them (16 minutes), while an address lives for hours.
func (d *DB) BookAccess(ctx context.Context, v Viewer, sessionID, itemID, fileID int64, now time.Time) (visible, maySave bool, err error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return false, false, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return false, false, err
	}
	authCheck := `EXISTS (SELECT 1 FROM sessions s WHERE s.id = @session AND s.profile_id = @viewer_profile AND s.revoked_at IS NULL
			AND s.expires_at > @now)`
	authArg := sql.Named("session", sessionID)
	if sessionID < 0 {
		// Negative sessionID carries the negated api_keys.id for a key-backed book grant.
		authCheck = `EXISTS (SELECT 1 FROM api_keys k JOIN users u ON u.id = k.user_id
			WHERE k.id = @key AND k.user_id = @viewer_user
			AND (k.profile_id = @viewer_profile OR (k.profile_id IS NULL AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = @viewer_profile AND p.is_primary = 1)))
			AND (k.kind = 'api_key' OR u.allow_tokens = 1)
			AND u.disabled_at IS NULL AND u.state = 'active'
			AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > @now))`
		authArg = sql.Named("key", -sessionID)
	}
	args := append(v.args(), sql.Named("item", itemID), sql.Named("file", fileID), authArg, sql.Named("now", now.UnixMilli()))
	if sessionID < 0 {
		args = append(args, sql.Named("viewer_user", v.UserID))
	}
	err = tx.QueryRowContext(ctx, `SELECT (SELECT p.allow_downloads AND u.allow_downloads FROM profiles p JOIN users u ON u.id = p.user_id
		WHERE p.id = @viewer_profile) FROM items i WHERE i.id = @item AND `+acc.visible("i")+`
		AND EXISTS (SELECT 1 FROM media m JOIN media_parts mp ON mp.media_id = m.id WHERE m.item_id = i.id AND mp.file_id = @file)
		AND `+authCheck, args...).Scan(&maySave)
	if errors.Is(err, sql.ErrNoRows) {
		return false, false, nil
	}
	return err == nil, maySave, err
}

// Place is what the server reads of a place in a book. The rest of it (the exact spot, in the
// reader's own notation) is the reader's, and is kept as it was sent.
type Place struct {
	// Progression is how far through the book, 0 to 1: what places it in another version or
	// in a replaced file.
	Progression float64 `json:"progression"`
	// Fingerprint is the file the place was made in (see reading.Fingerprint).
	Fingerprint string `json:"fingerprint"`
	// AtEnd says the reader reached the end of the main text, or the last page.
	AtEnd bool `json:"atEnd"`
	valid bool
}

// maxPlace bounds a place in a book.
const maxPlace = 4096

func readPlace(raw string) Place {
	var p struct {
		Place
		Progression *float64 `json:"progression"`
	}
	if len(raw) > maxPlace || json.Unmarshal([]byte(raw), &p) != nil || p.Progression == nil || *p.Progression < 0 || *p.Progression > 1 {
		return Place{}
	}
	p.Place.Progression, p.Place.valid = *p.Progression, true
	return p.Place
}

// ReadPlace reads a stored place; a place that is not one reads as the start.
func ReadPlace(raw string) Place { return readPlace(raw) }

// volumeOrder is the order of a series' volumes: by volume and number (a magazine's "Vol. 4, No. 9"),
// then those with no number by title.
const volumeOrder = `i.index_number IS NULL, ifnull(i.parent_index, 0), i.index_number, i.sort_title, i.id`

// nextVolume is the volume after this one in its series, in volumeOrder: a book in a series
// of books, or an issue of a comic series.
func nextVolume(ctx context.Context, tx *sql.Tx, v Viewer, acc access, id int64) (*ItemRef, error) {
	// The volumes beside this one, as (holder, relation) of item_relations or as the children
	// of its parent.
	siblings := `SELECT i.* FROM item_relations r JOIN items i ON i.id = r.related_item_id
		WHERE r.item_id = (SELECT item_id FROM item_relations WHERE related_item_id = @me AND kind = @series LIMIT 1) AND r.kind = @series`
	var parent sql.NullInt64
	if err := tx.QueryRowContext(ctx, `SELECT parent_id FROM items WHERE id = ? AND kind = ?`, id, KindIssue).Scan(&parent); err == nil && parent.Valid {
		siblings = `SELECT * FROM items WHERE parent_id = @parent AND kind = @issue`
	} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	ref := &ItemRef{}
	err := tx.QueryRowContext(ctx, `WITH me AS (SELECT index_number IS NULL AS u, ifnull(parent_index, 0) AS v, index_number AS n, sort_title AS t, id FROM items WHERE id = @me)
		SELECT i.public_id, i.kind, i.title, i.index_number FROM (`+siblings+`) i, me
		WHERE (i.index_number IS NULL, ifnull(i.parent_index, 0), ifnull(i.index_number, 0), i.sort_title, i.id) > (me.u, me.v, ifnull(me.n, 0), me.t, me.id)
		AND `+acc.visible("i")+` ORDER BY `+volumeOrder+` LIMIT 1`,
		append(v.args(), sql.Named("me", id), sql.Named("series", RelationSeriesMember), sql.Named("parent", parent.Int64),
			sql.Named("issue", KindIssue))...).Scan(&ref.PublicID, &ref.Kind, &ref.Title, &ref.Index)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return ref, err
}
