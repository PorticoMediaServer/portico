package db

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
)

// SpotlightEntry is one spotlight film or show with its summary detail and, for a show, its
// playable resume target when available.
type SpotlightEntry struct {
	Detail       ItemDetail
	ResumeTarget *Item
}

var spotlightLibraryKinds = map[string][]ItemKind{
	LibraryMovies: {KindMovie},
	LibraryShows:  {KindShow},
	LibraryAnime:  {KindMovie, KindShow},
}

// Spotlight lists at most five distinct films or shows, newest added first. Each library
// and kind is read through its added index, as on Home's Recently added row. Missing titles,
// empty shows and Not interested are never featured. It does not rank recommendations.
func (d *DB) Spotlight(ctx context.Context, v Viewer) ([]Item, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	if acc, err = acc.forHome(ctx, tx); err != nil {
		return nil, err
	}
	details, err := spotlightPickDetails(ctx, tx, v, acc)
	if err != nil {
		return nil, err
	}
	items := make([]Item, len(details))
	for n, det := range details {
		items[n] = det.Item
	}
	return items, nil
}

// SpotlightDetails returns up to five spotlight entries with summary metadata, tags, images,
// leaf counts and (for shows) resume episode items in one read transaction. continuingShows
// maps show row IDs to an already-known Continue Watching episode public ID.
func (d *DB) SpotlightDetails(ctx context.Context, v Viewer, continuingShows map[int64]string) ([]SpotlightEntry, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	if acc, err = acc.forHome(ctx, tx); err != nil {
		return nil, err
	}
	details, err := spotlightPickDetails(ctx, tx, v, acc)
	if err != nil || len(details) == 0 {
		return nil, err
	}
	items := make([]Item, len(details))
	ids := make([]int64, len(details))
	for n := range details {
		items[n] = details[n].Item
		ids[n] = details[n].ID
	}
	if err := loadImages(ctx, tx, items); err != nil {
		return nil, err
	}
	if err := loadLeafCounts(ctx, tx, v, acc, items); err != nil {
		return nil, err
	}
	for n := range details {
		details[n].Item = items[n]
	}
	rawIDs, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	type tagRow struct {
		itemID int64
		Tag
	}
	tags, err := queryAll(ctx, tx, `SELECT it.item_id, t.public_id, t.kind, t.name
		FROM json_each(@ids) j CROSS JOIN item_tags it ON it.item_id = j.value
		JOIN tags t ON t.id = it.tag_id
		WHERE t.kind <> 'mood' ORDER BY it.item_id, t.kind, t.name`,
		[]any{sql.Named("ids", string(rawIDs))},
		func(r *tagRow) []any { return []any{&r.itemID, &r.PublicID, &r.Kind, &r.Name} })
	if err != nil {
		return nil, err
	}
	tagsByItem := map[int64][]Tag{}
	for _, r := range tags {
		tagsByItem[r.itemID] = append(tagsByItem[r.itemID], r.Tag)
	}
	for n := range details {
		details[n].Tags = tagsByItem[details[n].ID]
	}

	// Resolve resume episode public IDs for show picks in the same transaction.
	targetIDs := make([]string, len(details))
	var fetchTargets []string
	seenTarget := map[string]bool{}
	for n := range details {
		if details[n].Kind != KindShow {
			continue
		}
		targetID := continuingShows[details[n].ID]
		if targetID == "" {
			targetID, err = spotlightEpisodeInTx(ctx, tx, v, acc, details[n].ID)
			if err != nil {
				return nil, err
			}
		}
		if targetID == "" {
			continue
		}
		targetIDs[n] = targetID
		if !seenTarget[targetID] {
			seenTarget[targetID] = true
			fetchTargets = append(fetchTargets, targetID)
		}
	}
	targetByPublicID := map[string]Item{}
	if len(fetchTargets) > 0 {
		rawTargets, err := json.Marshal(fetchTargets)
		if err != nil {
			return nil, err
		}
		rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+`
			FROM json_each(@ids) j CROSS JOIN items i ON i.public_id = j.value`+stateJoin+
			`i.available = 1 AND `+acc.visibleLeaf("i"),
			append(v.args(), sql.Named("ids", string(rawTargets)))...)
		if err != nil {
			return nil, err
		}
		var epItems []Item
		for rows.Next() {
			var it Item
			if err := scanItem(rows, &it); err != nil {
				rows.Close()
				return nil, err
			}
			epItems = append(epItems, it)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
		if err := loadImages(ctx, tx, epItems); err != nil {
			return nil, err
		}
		for _, ep := range epItems {
			targetByPublicID[ep.PublicID] = ep
		}
	}

	out := make([]SpotlightEntry, 0, len(details))
	for n := range details {
		if !details[n].Available || details[n].State.Hidden {
			continue
		}
		entry := SpotlightEntry{Detail: details[n]}
		if details[n].Kind == KindShow {
			tid := targetIDs[n]
			ep, ok := targetByPublicID[tid]
			if !ok {
				continue
			}
			entry.ResumeTarget = &ep
		}
		out = append(out, entry)
	}
	return out, nil
}

func spotlightPickDetails(ctx context.Context, tx *sql.Tx, v Viewer, acc access) ([]ItemDetail, error) {
	type libRow struct {
		id   int64
		kind string
	}
	libraries, err := queryAll(ctx, tx, `SELECT id, kind FROM libraries WHERE `+acc.libraryVisible("id"), nil,
		func(l *libRow) []any { return []any{&l.id, &l.kind} })
	if err != nil {
		return nil, err
	}
	var details []ItemDetail
	movieLibs, showLibs := 0, 0
	for _, lib := range libraries {
		kinds := spotlightLibraryKinds[lib.kind]
		if len(kinds) == 0 {
			continue
		}
		for _, kind := range kinds {
			if kind == KindMovie {
				movieLibs++
			} else if kind == KindShow {
				showLibs++
			}
			rated, err := acc.ratedIn(ctx, tx, lib.id, fmt.Sprintf("(%d)", kind))
			if err != nil {
				return nil, err
			}
			if rated == 0 {
				continue
			}
			from, may := "items i", acc.visible("i")
			if kind == KindMovie {
				may = acc.visibleLeaf("i")
			}
			if rated < sparseRated {
				if kind == KindMovie {
					from, may = "items i INDEXED BY items_by_rating", "(1"+acc.rated("i", "")+acc.unblocked("i")+")"
				} else {
					from, may = "items i INDEXED BY items_by_rating", "(1"+acc.rated("i", "")+acc.unblocked("i")+acc.filled("i")+")"
				}
			}
			rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+`,
				ifnull(i.original_title, ''), ifnull(i.summary, ''), ifnull(i.tagline, ''), ifnull(i.edition, ''),
				ifnull(i.critic_rating, 0), i.available FROM `+from+`
				LEFT JOIN user_item_state s ON s.item_id = i.id AND s.profile_id = @viewer_profile
				WHERE i.library_id = @library AND i.kind = @kind AND `+may+`
				AND i.available = 1 AND (i.kind != @show OR i.leaf_count > 0) AND ifnull(s.hidden, 0) = 0
				ORDER BY i.added_at DESC, i.id DESC LIMIT 15`,
				append(v.args(), sql.Named("library", lib.id), sql.Named("kind", kind), sql.Named("show", KindShow))...)
			if err != nil {
				return nil, err
			}
			for rows.Next() {
				var det ItemDetail
				if err := scanItem(rows, &det.Item, &det.OriginalTitle, &det.Summary, &det.Tagline, &det.Edition, &det.CriticRating, &det.Available); err != nil {
					rows.Close()
					return nil, err
				}
				details = append(details, det)
			}
			err = rows.Err()
			rows.Close()
			if err != nil {
				return nil, err
			}
		}
	}
	slices.SortFunc(details, func(a, b ItemDetail) int {
		if n := cmp.Compare(b.AddedAt, a.AddedAt); n != 0 {
			return n
		}
		return cmp.Compare(b.ID, a.ID)
	})
	if (movieLibs > 1 || showLibs > 1) && len(details) > 1 {
		items := make([]Item, len(details))
		byID := make(map[int64]ItemDetail, len(details))
		for n, det := range details {
			items[n] = det.Item
			byID[det.ID] = det
		}
		deduped, err := dedupItemsCanonical(ctx, tx, items)
		if err != nil {
			return nil, err
		}
		details = make([]ItemDetail, len(deduped))
		for n, it := range deduped {
			details[n] = byID[it.ID]
		}
	}
	return details[:min(len(details), 5)], nil
}

// SpotlightEpisode is one show's playable hero target: an unfinished regular episode first,
// otherwise its first regular episode. A continuation already offered by Home takes priority
// in the API, including a special the person deliberately started.
func (d *DB) SpotlightEpisode(ctx context.Context, v Viewer, show int64) (string, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return "", err
	}
	return spotlightEpisodeInTx(ctx, tx, v, acc, show)
}

func spotlightEpisodeInTx(ctx context.Context, tx *sql.Tx, v Viewer, acc access, show int64) (string, error) {
	var id string
	err := tx.QueryRowContext(ctx, `SELECT i.public_id FROM items i
  LEFT JOIN user_item_state s ON s.item_id = i.id AND s.profile_id = @viewer_profile
  WHERE i.root_id = @show AND i.kind = @episode AND i.available = 1 AND i.parent_index > 0 AND `+acc.visibleLeaf("i")+`
  ORDER BY ifnull(s.played, 0), i.parent_index, i.index_number, i.id LIMIT 1`,
		append(v.args(), sql.Named("show", show), sql.Named("episode", KindEpisode))...).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return id, err
}
