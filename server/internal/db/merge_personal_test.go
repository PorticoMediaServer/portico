package db

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
)

// mergeHandling says, for every column that references items, what a merge does with the rows
// of the title merged away. A table that holds something a person made must be moved: the
// title is deleted at the end, and its foreign keys take what is left with it.
var mergeHandling = map[string]string{
	"items.parent_id":                "moved: children join the other title's",
	"items.root_id":                  "moved with parent_id",
	"item_keys.item_id":              "moved, so the merge holds through a scan",
	"item_external_ids.item_id":      "dropped: the remaining title has its own match",
	"media.item_id":                  "moved",
	"item_tags.item_id":              "labels are copied; the provider's tags are dropped",
	"credits.item_id":                "dropped: the remaining title keeps its details",
	"item_relations.item_id":         "moved",
	"item_relations.related_item_id": "moved",
	"images.item_id":                 "dropped: the remaining title keeps its pictures",
	"lyrics.item_id":                 "moved when the remaining title has none",
	"metadata_history.item_id":       "dropped: it undoes edits to details that are gone",
	"user_item_state.item_id":        "moved, joined per profile",
	"play_history.item_id":           "moved",
	"play_history.holder_id":         "moved",
	"list_entries.item_id":           "moved",
	"queue_entries.item_id":          "moved",
	"job_item_outcomes.item_id":      "dropped: progress of a job, tidied after 30 days",
	"annotations.item_id":            "moved",
	"downloads.item_id":              "moved, joined per device",
	"download_items.item_id":         "moved, joined per request",
	"channel_schedule.item_id":       "moved",
	"recordings.item_id":             "moved",
	"track_embeddings.item_id":       "dropped: worked out again from the file",
}

func TestAMergeAccountsForEveryTableHoldingTitles(t *testing.T) {
	t.Parallel()
	d, err := Open(t.Context(), filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	rows, err := d.read.Query(`SELECT m.name, f."from" FROM sqlite_schema m, pragma_foreign_key_list(m.name) f
		WHERE m.type = 'table' AND f."table" = 'items'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	found := map[string]bool{}
	for rows.Next() {
		var table, column string
		if err := rows.Scan(&table, &column); err != nil {
			t.Fatal(err)
		}
		found[table+"."+column] = true
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	for column := range found {
		if mergeHandling[column] == "" {
			t.Errorf("%s references items: decide in mergeInto what a merge does with it, and say so in mergeHandling", column)
		}
	}
	for column := range mergeHandling {
		if !found[column] {
			t.Errorf("mergeHandling names %s, which references no item", column)
		}
	}
}

// Everything people keep against a title is there after it is merged with another: notes,
// download requests, the recording it came from and the channel slot that shows it.
func TestAMergeKeepsWhatPeopleHoldAgainstATitle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	d, err := Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	lib, err := d.CreateLibrary(ctx, "Books", LibraryBooks, "en", []string{"/media/books"})
	if err != nil {
		t.Fatal(err)
	}
	v, err := d.CreateSeedProfile(ctx, SeedProfile{Name: "reader"})
	if err != nil {
		t.Fatal(err)
	}
	var from, into, other int64
	if err := d.write(ctx, User, func(tx *sql.Tx) error {
		b := newBatchTx(tx)
		defer b.close()
		for n, id := range []*int64{&from, &into, &other} {
			row := itemRow{ImportItem: &ImportItem{Kind: KindBook, Title: fmt.Sprint("Book ", n)}, libraryID: lib.ID, publicID: fmt.Sprint("itm_", n)}
			var err error
			if *id, err = b.insertItem(row); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO media (public_id, item_id, added_at) VALUES (?, ?, 1)`, fmt.Sprint("ver_", n), *id); err != nil {
				return err
			}
		}
		for _, s := range []struct {
			query string
			args  []any
		}{
			{`INSERT INTO annotations (profile_id, item_id, public_id, kind, location, progress, note, created_at, updated_at)
				VALUES (?1, ?2, 'mine', 1, 'x', 0.5, 'a note', 1, 1), (?1, ?3, 'theirs', 1, 'x', 0.5, NULL, 1, 1)`, []any{v.ProfileID, from, into}},
			{`INSERT INTO lyrics (item_id, source, body, updated_at) VALUES (?, 1, 'la', 1)`, []any{from}},
			{`INSERT INTO devices (id, public_id, client_id, name, created_at, last_seen_at) VALUES (901, 'dev_a', 'a', 'A', 0, 0), (902, 'dev_b', 'b', 'B', 0, 0)`, nil},
			// One device asked for both titles, the other only for the one that goes, and has a
			// request that holds both.
			{`INSERT INTO downloads (id, public_id, profile_id, device_id, item_id, quality, created_at, updated_at) VALUES
				(1, 'dl_1', ?1, 901, ?2, 'original', 1, 1), (2, 'dl_2', ?1, 901, ?3, 'original', 1, 1),
				(3, 'dl_3', ?1, 902, ?2, 'original', 1, 1), (4, 'dl_4', ?1, 902, ?4, 'original', 1, 1)`, []any{v.ProfileID, from, into, other}},
			{`INSERT INTO download_items (download_id, item_id, state) VALUES (1, ?1, 3), (2, ?2, 0), (3, ?1, 0), (4, ?1, 3), (4, ?2, 2), (4, ?3, 0)`,
				[]any{from, into, other}},
			{`INSERT INTO recordings (public_id, item_id, booked_by, channel_name, programme_key, title, starts_at, ends_at, pad_before_ms,
				pad_after_ms, state, created_at, updated_at) VALUES ('rec_1', ?, 'reader', 'One', 'p', 'Film', 1, 2, 0, 0, 'recorded', 1, 1)`, []any{from}},
		} {
			if _, err := tx.Exec(s.query, s.args...); err != nil {
				return fmt.Errorf("%s: %w", s.query, err)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := d.MergeItems(ctx, "itm_0", "itm_1"); err != nil {
		t.Fatal(err)
	}
	for what, c := range map[string]struct {
		query string
		want  string
	}{
		"annotations": {`SELECT group_concat(public_id || ifnull(note, ''), ' ' ORDER BY public_id) FROM annotations WHERE item_id = ?`, "minea note theirs"},
		"lyrics":      {`SELECT body FROM lyrics WHERE item_id = ?`, "la"},
		"downloads":   {`SELECT group_concat(id, ' ' ORDER BY id) FROM downloads WHERE item_id = ?`, "2 3"},
		"titles": {`SELECT group_concat(download_id || ':' || state, ' ' ORDER BY download_id) FROM download_items WHERE item_id = ?`,
			"2:3 3:0 4:3"},
		"recordings": {`SELECT group_concat(public_id) FROM recordings WHERE item_id = ?`, "rec_1"},
	} {
		var got sql.NullString
		if err := d.read.QueryRow(c.query, into).Scan(&got); err != nil || got.String != c.want {
			t.Errorf("%s: %q, %v; want %q", what, got.String, err, c.want)
		}
	}
	// A download of another title still holds its own.
	var kept int
	if err := d.read.QueryRow(`SELECT count(*) FROM download_items WHERE item_id = ?`, other).Scan(&kept); err != nil || kept != 1 {
		t.Errorf("another title's download: %d, %v", kept, err)
	}
}
