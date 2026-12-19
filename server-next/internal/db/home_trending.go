package db

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// This is provider input, not a ranking derived from this server's activity or catalogue.
type TMDBTrendingTitle struct {
	Kind ItemKind
	ID   string
}

const trendingChecked = "metadata.tmdb.trending.checked"
const tmdbLibrary = `l.kind IN ('movies','shows','anime') AND ifnull(nullif(l.metadata_provider,''),'tmdb')='tmdb'`

func (d *DB) TMDBTrendingEnabled(ctx context.Context) (bool, error) {
	var enabled bool
	err := d.read.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM libraries l WHERE `+tmdbLibrary+`)`).Scan(&enabled)
	return enabled, err
}

func (d *DB) TMDBTrendingCheckedAt(ctx context.Context) (time.Time, error) {
	var at int64
	err := d.read.QueryRowContext(ctx, `SELECT updated_at FROM settings WHERE key=?`, trendingChecked).Scan(&at)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, nil
	}
	return time.UnixMilli(at), err
}

// BeginTMDBTrending records an attempt before contacting the provider. Failed attempts
// wait the same day as successful ones; the last successful input version stays unchanged.
func (d *DB) BeginTMDBTrending(ctx context.Context, now time.Time) (bool, error) {
	const attempted = "metadata.tmdb.trending.attempted"
	due := false
	err := d.write(ctx, Background, func(tx *sql.Tx) error {
		var at int64
		err := tx.QueryRowContext(ctx, `SELECT updated_at FROM settings WHERE key=?`, attempted).Scan(&at)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil && now.Before(time.UnixMilli(at).Add(24*time.Hour)) {
			return nil
		}
		due = true
		return putSetting(tx, attempted, "{}", now.UnixMilli())
	})
	return due, err
}

func (d *DB) SaveTMDBTrending(ctx context.Context, titles []TMDBTrendingTitle, now time.Time) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM tmdb_trending`); err != nil {
			return err
		}
		insert, err := tx.PrepareContext(ctx, `INSERT OR IGNORE INTO tmdb_trending(kind,external_id,position) VALUES(?,?,?)`)
		if err != nil {
			return err
		}
		defer insert.Close()
		for n, t := range titles {
			if t.ID == "" || (t.Kind != KindMovie && t.Kind != KindShow) {
				continue
			}
			if _, err := insert.ExecContext(ctx, t.Kind, t.ID, n); err != nil {
				return err
			}
		}
		if err := putSetting(tx, trendingChecked, "{}", now.UnixMilli()); err != nil {
			return err
		}
		libraries, err := ids(ctx, tx, `SELECT l.id FROM libraries l WHERE `+tmdbLibrary)
		if err != nil {
			return err
		}
		for _, id := range libraries {
			if err := appendChange(tx, Change{At: now.UnixMilli(), Topic: TopicLibrary, Op: OpUpdated, RefID: id, LibraryID: id}); err != nil {
				return err
			}
		}
		return nil
	})
}

func (d *DB) TrendingPage(ctx context.Context, v Viewer, q ItemQuery) (ItemPage, error) {
	q.homeTrending = true
	q.homeOnly = q.Library == ""
	if q.Sort == "" {
		q.Sort, q.Desc = SortOrder, false
	}
	checked, err := d.TMDBTrendingCheckedAt(ctx)
	if err != nil {
		return ItemPage{}, err
	}
	if !checked.IsZero() {
		q.trendingVersion = checked.UnixMilli()
	}
	after, err := decodeCursor(q.Cursor, q.Sort, q.Desc)
	if err != nil {
		return ItemPage{}, err
	}
	if after != nil && after.Version != q.trendingVersion {
		return ItemPage{}, ErrCursorExpired
	}
	if q.trendingIDs, err = d.trendingIDsFor(ctx, v, q.Library); err != nil || len(q.trendingIDs) == 0 {
		return ItemPage{Items: []Item{}}, err
	}
	return d.Items(ctx, v, q)
}

// trendingIDsFor reads this server's titles on TMDB's trending lists in TMDB's order,
// filtered to what the viewer may see and (for cross-library Home) deduplicated by
// canonical identity so multi-library copies appear once. The joins are written in the
// order to read them: the few dozen trending rows first, each looked up by its id. Left
// to choose, SQLite read every TMDB id of the library for each Home (84 ms at 400,000
// items with an empty list; 110 ms with forty titles in it).
func (d *DB) trendingIDsFor(ctx context.Context, v Viewer, library string) ([]int64, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	raw, err := ids(ctx, tx, trendingIDsSQL)
	if err != nil || len(raw) == 0 {
		return nil, err
	}
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	if library == "" {
		if acc, err = acc.forHome(ctx, tx); err != nil {
			return nil, err
		}
	}
	within := ""
	if library != "" {
		libraries, err := librariesInScope(ctx, tx, acc, library)
		if err != nil {
			return nil, err
		}
		within = " AND i.library_id IN " + intList(libraries)
	}
	type vis struct {
		id     int64
		hidden bool
	}
	visRows, err := queryAll(ctx, tx, `SELECT i.id, ifnull(s.hidden, 0) <> 0
		FROM json_each(@raw) j CROSS JOIN items i ON i.id = j.value
		LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id
		WHERE `+acc.visible("i")+within,
		append(v.args(), sql.Named("raw", encodeInt64s(raw))),
		func(r *vis) []any { return []any{&r.id, &r.hidden} })
	if err != nil || len(visRows) == 0 {
		return nil, err
	}
	visMap := make(map[int64]bool, len(visRows))
	hiddenMap := make(map[int64]bool)
	visIDs := make([]int64, len(visRows))
	for n, r := range visRows {
		visMap[r.id] = true
		if r.hidden {
			hiddenMap[r.id] = true
		}
		visIDs[n] = r.id
	}
	if library != "" {
		out := make([]int64, 0, len(visRows))
		seenID := map[int64]bool{}
		for _, id := range raw {
			if visMap[id] && !hiddenMap[id] && !seenID[id] {
				seenID[id] = true
				out = append(out, id)
			}
		}
		return out, nil
	}
	cids, err := loadCanonicalIdentitiesByID(ctx, tx, visIDs)
	if err != nil {
		return nil, err
	}
	excluded := newCanonicalSet()
	for id := range hiddenMap {
		excluded.add(cids[id])
	}
	seen := newCanonicalSet()
	out := make([]int64, 0, len(visRows))
	for _, id := range raw {
		if !visMap[id] || hiddenMap[id] {
			continue
		}
		cid := cids[id]
		if excluded.seen(cid) || !seen.addIfNew(cid) {
			continue
		}
		out = append(out, id)
	}
	return out, nil
}

const trendingIDsSQL = `SELECT matched.id FROM tmdb_trending trending
	CROSS JOIN item_external_ids x ON x.provider='tmdb' AND x.external_id=trending.external_id
	CROSS JOIN items matched ON matched.id=x.item_id AND matched.kind=trending.kind
	CROSS JOIN libraries l ON l.id=matched.library_id AND ` + tmdbLibrary + `
	ORDER BY trending.position, matched.available DESC, ifnull(matched.best_width, 0) DESC, l.position, matched.id`

func (q ItemQuery) trendingSource(w *query) {
	idsArg := w.arg(encodeInt64s(q.trendingIDs))
	source := `(SELECT value AS item_id, key AS pos FROM json_each(` + idsArg + `)) trending`
	w.tagTotal, w.plainKinds, w.plainLibrary, w.whole = "", "", 0, false
	w.scope = `SELECT value FROM json_each(` + idsArg + `)`
	w.from = source + " CROSS JOIN items i ON i.id = trending.item_id"
	w.countFrom = source + " CROSS JOIN items i ON i.id = trending.item_id"
	w.add(` AND ifnull(`, ownState("hidden"), `,0)=0`)
}
