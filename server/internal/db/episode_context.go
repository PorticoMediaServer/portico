package db

import (
	"context"
	"database/sql"
)

// EpisodeContext is what Home's hero says about an episode in Continue Watching beyond its
// card (tv-1: "2023 · Drama · 1 season" and a two-line story): the episode's summary, and its
// show's year, first two genres, regular season count, and selected clearlogo (with dimensions).
type EpisodeContext struct {
	Summary  string
	ShowYear int
	Genres   []string
	Seasons  int
	Logo     *Image
}

// EpisodeContexts reads the context of the episodes named (public ids), for those the profile
// may see with a show it may see; an episode not in the answer has none.
func (d *DB) EpisodeContexts(ctx context.Context, v Viewer, episodes []string) (map[string]EpisodeContext, error) {
	out := map[string]EpisodeContext{}
	if len(episodes) == 0 {
		return out, nil
	}
	seen := make(map[string]bool, len(episodes))
	unique := make([]string, 0, len(episodes))
	for _, id := range episodes {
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
	rows, err := tx.QueryContext(ctx, `SELECT e.public_id, ifnull(e.summary, ''), s.id, ifnull(s.year, 0),
		(SELECT count(*) FROM items c WHERE c.parent_id = s.id AND c.kind = @season AND ifnull(c.index_number, 0) > 0 AND `+acc.visible("c")+`)
		FROM json_each(@ids) j CROSS JOIN items e ON e.public_id = j.value
		JOIN items s ON s.id = e.root_id
		WHERE e.kind = `+itoa(int64(KindEpisode))+` AND s.kind = `+itoa(int64(KindShow))+`
		AND `+acc.visibleLeaf("e")+` AND `+acc.visible("s"),
		sql.Named("season", KindSeason), sql.Named("ids", encodeStrings(unique)))
	if err != nil {
		return nil, err
	}
	shows := map[int64][]string{}
	for rows.Next() {
		var id string
		var show int64
		var c EpisodeContext
		if err := rows.Scan(&id, &c.Summary, &show, &c.ShowYear, &c.Seasons); err != nil {
			rows.Close()
			return nil, err
		}
		out[id] = c
		shows[show] = append(shows[show], id)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(shows) == 0 {
		return out, err
	}
	ids := make([]int64, 0, len(shows))
	for show := range shows {
		ids = append(ids, show)
	}
	genres, err := tx.QueryContext(ctx, `SELECT it.item_id, t.name
		FROM json_each(@ids) j CROSS JOIN item_tags it ON it.item_id = j.value
		JOIN tags t ON t.id = it.tag_id
		WHERE t.kind = 'genre' ORDER BY it.item_id, t.name`, sql.Named("ids", encodeInt64s(ids)))
	if err != nil {
		return nil, err
	}
	defer genres.Close()
	for genres.Next() {
		var show int64
		var name string
		if err := genres.Scan(&show, &name); err != nil {
			return nil, err
		}
		for _, id := range shows[show] {
			if c := out[id]; len(c.Genres) < 2 {
				c.Genres = append(c.Genres, name)
				out[id] = c
			}
		}
	}
	if err := genres.Err(); err != nil {
		return nil, err
	}
	logos, err := tx.QueryContext(ctx, `SELECT im.item_id, im.id, ifnull(im.file_hash, ''), ifnull(im.width, 0), ifnull(im.height, 0)
		FROM json_each(@ids) j CROSS JOIN images im ON im.item_id = j.value
		WHERE im.item_id IS NOT NULL AND im.role = @logo AND im.selected = 1`,
		sql.Named("ids", encodeInt64s(ids)), sql.Named("logo", ImageLogo))
	if err != nil {
		return nil, err
	}
	defer logos.Close()
	for logos.Next() {
		var show int64
		var img Image
		img.Role = ImageLogo
		if err := logos.Scan(&show, &img.ID, &img.FileHash, &img.Width, &img.Height); err != nil {
			return nil, err
		}
		if img.FileHash == "" {
			continue
		}
		for _, id := range shows[show] {
			c := out[id]
			if c.Logo == nil {
				copyImg := img
				c.Logo = &copyImg
				out[id] = c
			}
		}
	}
	return out, logos.Err()
}
