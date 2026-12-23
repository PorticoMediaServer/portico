package db

// What people keep against a title follows it into the title it is merged with. These tables
// reference items with ON DELETE CASCADE or SET NULL, so a row not moved here is lost when the
// merged-away title is deleted: every table that references items is accounted for in
// TestAMergeAccountsForEveryTableHoldingTitles.

// movePersonal moves everyone's bookmarks, highlights and notes, download requests, recordings
// and channel slots from one title to another.
func movePersonal(b *batchTx, from, into, now int64) error {
	for _, table := range []string{
		// A book that held many on both sides may now hold more than MaxAnnotations: all of them
		// are kept, and one more is refused until some are deleted.
		"annotations",
		// The library file a recording became, and the slot a channel shows it in.
		"recordings", "channel_schedule",
	} {
		if _, err := b.exec(`UPDATE `+table+` SET item_id = ? WHERE item_id = ?`, into, from); err != nil {
			return err
		}
	}
	// Lyrics someone pasted, or a fetch found, are kept unless the other title has its own.
	if _, err := b.exec(`UPDATE OR IGNORE lyrics SET item_id = ? WHERE item_id = ?`, into, from); err != nil {
		return err
	}
	return moveDownloads(b, from, into, now)
}

// downloadRank orders the states of two copies of one title in a request, for keeping the one
// that loses the person nothing: a title the device has, one it still wants, one that could
// not be included, then one the person took out.
func downloadRank(alias string) string {
	return `CASE ` + alias + `.state WHEN 3 THEN 3 WHEN 0 THEN 2 WHEN 1 THEN 1 ELSE 0 END`
}

func moveDownloads(b *batchTx, from, into, now int64) error {
	// A device that asked for both titles at the same quality keeps one request, which holds
	// the titles of both.
	type pair struct{ gone, kept int64 }
	rows, err := b.tx.Query(`SELECT f.id, t.id FROM downloads f JOIN downloads t ON t.profile_id = f.profile_id AND t.device_id = f.device_id
		AND t.quality = f.quality AND t.item_id = ? WHERE f.item_id = ?`, into, from)
	if err != nil {
		return err
	}
	var pairs []pair
	for rows.Next() {
		var p pair
		if err := rows.Scan(&p.gone, &p.kept); err != nil {
			rows.Close()
			return err
		}
		pairs = append(pairs, p)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	type step struct {
		query string
		args  []any
	}
	var steps []step
	for _, p := range pairs {
		steps = append(steps,
			step{`DELETE FROM download_items WHERE download_id = ? AND EXISTS (SELECT 1 FROM download_items o WHERE o.download_id = ?
				AND o.item_id = download_items.item_id AND ` + downloadRank("o") + ` > ` + downloadRank("download_items") + `)`, []any{p.kept, p.gone}},
			step{`UPDATE OR IGNORE download_items SET download_id = ?1, position = position + 1 +
				(SELECT ifnull(max(x.position), -1) FROM download_items x WHERE x.download_id = ?1) WHERE download_id = ?2`, []any{p.kept, p.gone}},
			// The wider of the two choices holds, so nothing either request asked for is dropped.
			step{`UPDATE downloads SET updated_at = ?1, paused = min(downloads.paused, o.paused),
				selection = CASE WHEN downloads.selection = o.selection THEN o.selection ELSE 'all' END,
				keep_next = CASE WHEN downloads.keep_next IS NOT NULL AND o.keep_next IS NOT NULL THEN max(downloads.keep_next, o.keep_next) END
				FROM downloads o WHERE downloads.id = ?2 AND o.id = ?3`, []any{now, p.kept, p.gone}},
			step{`DELETE FROM downloads WHERE id = ?`, []any{p.gone}})
	}
	steps = append(steps,
		step{`UPDATE downloads SET item_id = ?, updated_at = ? WHERE item_id = ?`, []any{into, now, from}},
		step{`UPDATE downloads SET updated_at = ? WHERE id IN (SELECT download_id FROM download_items WHERE item_id = ?)`, []any{now, from}},
		step{`DELETE FROM download_items WHERE item_id = ? AND EXISTS (SELECT 1 FROM download_items o WHERE o.download_id = download_items.download_id
			AND o.item_id = ? AND ` + downloadRank("o") + ` > ` + downloadRank("download_items") + `)`, []any{into, from}},
		step{`UPDATE OR IGNORE download_items SET item_id = ? WHERE item_id = ?`, []any{into, from}})
	for _, s := range steps {
		if _, err := b.exec(s.query, s.args...); err != nil {
			return err
		}
	}
	return nil
}
