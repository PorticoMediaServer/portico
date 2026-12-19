package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"slices"
	"strconv"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/sorttext"
)

// FolderKey is the key that says a folder is a title's. See KeyFolder.
func FolderKey(pathID int64, rel string) ItemKey {
	return ItemKey{Kind: KeyFolder, Key: strconv.FormatInt(pathID, 10) + "/" + rel}
}

// FileKey is the key that says a file plays a title; n is 0, or the place of the episode or
// track among several in one file. See KeyFile.
func FileKey(pathID int64, rel string, n int) ItemKey {
	key := strconv.FormatInt(pathID, 10) + "/" + rel
	if n > 0 {
		key += "#" + strconv.Itoa(n)
	}
	return ItemKey{Kind: KeyFile, Key: key}
}

// ImportMove says a stored file is now at another place: the same size and modified time
// where its old place has nothing. The file keeps its row, everything read from it and its title.
type ImportMove struct {
	FileID int64
	To     FileRef
	// KeepTitle says the title comes from inside the file (its tags), which did not change: the
	// file's keys move with it and nothing about its title is read again. Without it the old
	// place's keys are dropped and the file is read again under its new names.
	KeepTitle bool
}

func (im *importer) moveFile(move ImportMove) error {
	dir, err := im.dirID(move.To.Dir)
	if err != nil {
		return err
	}
	var oldPath int64
	var oldDir, oldName string
	err = im.queryRow(`SELECT d.library_path_id, d.rel_path, f.name FROM files f JOIN directories d ON d.id = f.directory_id WHERE f.id = ?`,
		move.FileID).Scan(&oldPath, &oldDir, &oldName)
	if err != nil {
		return err
	}
	if _, err := im.exec(`UPDATE files SET directory_id = ?, name = ?, seen_scan = ?, missing_since_at = NULL WHERE id = ?`,
		dir, move.To.Name, im.batch.Scan, move.FileID); err != nil {
		return err
	}
	// The old place no longer plays the title: a different file put there later is a new title.
	old := FileKey(oldPath, path.Join(oldDir, oldName), 0).Key
	change := `DELETE FROM item_keys`
	args := []any{im.batch.LibraryID, KeyFile, old, old + "#", old + "$"}
	if move.KeepTitle {
		// SQLite counts characters where Go counts bytes, so the old key's length is taken
		// there: a folder named in anything but ASCII would otherwise lose the "#3" of its tracks.
		change = `UPDATE item_keys SET key = ? || substr(key, length(?) + 1)`
		args = append([]any{FileKey(im.batch.PathID, path.Join(move.To.Dir, move.To.Name), 0).Key, old}, args...)
	}
	if _, err := im.exec(change+` WHERE library_id = ? AND kind = ? AND (key = ? OR key > ? AND key < ?)`, args...); err != nil {
		return err
	}
	delete(im.files, move.To)
	f, err := im.file(move.To)
	if err != nil {
		return err
	}
	f.touched, f.moved = true, true
	im.changedFiles = append(im.changedFiles, f.id)
	return nil
}

// goneFile handles a file its folder no longer lists. A file that plays a title is kept and
// marked missing, so the title can wait in the trash and come back. Any other file is forgotten.
func (im *importer) goneFile(ref FileRef) error {
	dir, err := im.dirID(ref.Dir)
	if err != nil {
		return err
	}
	return goneFiles(im.batchTx, im.now, &im.changedFiles, `directory_id = ? AND name = ?`, dir, ref.Name)
}

func goneFiles(b *batchTx, now int64, changed *[]int64, where string, args ...any) error {
	rows, err := b.tx.Query(`SELECT id, EXISTS (SELECT 1 FROM media_parts p WHERE p.file_id = files.id) FROM files
		WHERE missing_since_at IS NULL AND `+where, args...)
	if err != nil {
		return err
	}
	var plays, others []int64
	for rows.Next() {
		var id int64
		var played bool
		if err := rows.Scan(&id, &played); err != nil {
			rows.Close()
			return err
		}
		if played {
			plays = append(plays, id)
		} else {
			others = append(others, id)
		}
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, id := range plays {
		if _, err := b.exec(`UPDATE files SET missing_since_at = ? WHERE id = ?`, now, id); err != nil {
			return err
		}
	}
	for _, id := range others {
		// A picture that was this file goes with it, and the next best is shown.
		shown, err := shownPictures(b, id)
		if err != nil {
			return err
		}
		if _, err := b.exec(`DELETE FROM files WHERE id = ?`, id); err != nil {
			return err
		}
		for _, picture := range shown {
			if err := selectPicture(b, picture.item, picture.role); err != nil {
				return err
			}
		}
	}
	*changed = append(*changed, plays...)
	return nil
}

// errNothingToReread: an item that only re-reads local details names a parent that is not stored.
var errNothingToReread = errors.New("nothing to read again")

// place finds an item's parent and turns its keys into the ones stored: a ChildKey becomes a
// name key under the parent.
func (im *importer) place(it *ImportItem) (*importedItem, []ItemKey, error) {
	var parent *importedItem
	switch {
	case it.ParentRow > 0:
		if it.ParentRow > len(im.rows) {
			return nil, nil, invalid("item %q names a parent that comes after it in the batch", it.Title)
		}
		parent = im.rows[it.ParentRow-1]
	case it.Parent != nil:
		found, err := im.itemByKey(*it.Parent)
		if err != nil {
			return nil, nil, err
		}
		if found == nil && it.Reread && len(it.Versions) == 0 {
			return nil, nil, errNothingToReread
		}
		if found == nil {
			return nil, nil, invalid("item %q names a parent that is not in this batch or an earlier one", it.Title)
		}
		parent = found
	}
	keys := it.Keys
	if it.ChildKey != "" {
		if parent == nil {
			return nil, nil, invalid("item %q has a place under a parent and no parent", it.Title)
		}
		// The place under the parent is a name: it goes ahead of any folder key.
		child := ItemKey{Kind: KeyName, Key: fmt.Sprintf("%d/%s", parent.id, it.ChildKey)}
		at := len(keys)
		for at > 0 && keys[at-1].Kind == KeyFolder {
			at--
		}
		keys = append(append(append([]ItemKey(nil), keys[:at]...), child), keys[at:]...)
	}
	return parent, keys, nil
}

// movedItem returns the stored item a moved file brings with it, renamed to what the new
// names say, or nil when the item's files did not move.
func (im *importer) movedItem(it *ImportItem, parent *importedItem) (*importedItem, error) {
	var id int64
	switch {
	case it.Follow != nil:
		f := im.files[*it.Follow]
		if f == nil || !f.moved {
			return nil, nil
		}
		// The container of this kind above the item the file plays.
		err := im.queryRow(`SELECT c.id FROM media_parts p JOIN media m ON m.id = p.media_id JOIN items i ON i.id = m.item_id
			JOIN items c ON c.id IN (i.parent_id, i.root_id) WHERE p.file_id = ? AND c.kind = ? LIMIT 1`, f.id, it.Kind).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if _, err := im.exec(`DELETE FROM item_keys WHERE item_id = ? AND kind = ?`, id, KeyFolder); err != nil {
			return nil, err
		}
	default:
		var err error
		if id, err = im.movedFrom(it); err != nil || id == 0 {
			return nil, err
		}
	}
	return im.rename(id, it, parent)
}

// movedFrom is the item a moved file played before this batch, or 0 when the item's file did
// not move. One file can play several items (two episodes): the one with this number.
func (im *importer) movedFrom(it *ImportItem) (int64, error) {
	if len(it.Versions) == 0 || len(it.Versions[0].Parts) == 0 {
		return 0, nil
	}
	part := it.Versions[0].Parts[0]
	f := im.files[part.File]
	if f == nil || !f.moved {
		return 0, nil
	}
	var id int64
	err := im.queryRow(`SELECT i.id FROM media_parts p JOIN media m ON m.id = p.media_id JOIN items i ON i.id = m.item_id
		WHERE p.file_id = ? AND p.position = 0 AND p.start_ms IS ? AND i.kind = ?
		ORDER BY i.index_number IS ? DESC, i.id LIMIT 1`, f.id, part.StartMS, it.Kind, it.IndexNumber).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return id, err
}

// pinnedItem returns the item a moved file stays with because a person put it there: a title
// whose match the owner chose, or one that has no name or id key of its own, which is what a
// version split off by hand is.
func (im *importer) pinnedItem(it *ImportItem) (*importedItem, error) {
	id, err := im.movedFrom(it)
	if err != nil || id == 0 {
		return nil, err
	}
	item := &importedItem{id: id}
	var root, parent, rating sql.NullInt64
	var pinned bool
	err = im.queryRow(`SELECT root_id, parent_id, rating_age, match_state = ? OR NOT EXISTS (SELECT 1 FROM item_keys
		WHERE item_id = items.id AND kind IN (?, ?, ?)) FROM items WHERE id = ?`, MatchChosen, KeyName, KeyProvider, KeyEmbedded, id).
		Scan(&root, &parent, &rating, &pinned)
	if err != nil || !pinned {
		return nil, err
	}
	item.rootID, item.parentID = root.Int64, parent.Int64
	if rating.Valid {
		age := int(rating.Int64)
		item.ratingAge = &age
	}
	return item, nil
}

func fileKeys(keys []ItemKey) []ItemKey {
	var out []ItemKey
	for _, key := range keys {
		if key.Kind == KeyFile {
			out = append(out, key)
		}
	}
	return out
}

// rename gives a stored item the names its files now have. Its details are only rewritten
// while nobody has matched it and each field is unlocked; its place under a parent always
// follows the files.
func (im *importer) rename(id int64, it *ImportItem, parent *importedItem) (*importedItem, error) {
	item := &importedItem{id: id}
	var root, oldParent, rating sql.NullInt64
	var curTitle string
	var locked sql.NullString
	var match MatchState
	err := im.queryRow(`SELECT root_id, parent_id, rating_age, match_state, title, locked_fields FROM items WHERE id = ?`, id).
		Scan(&root, &oldParent, &rating, &match, &curTitle, &locked)
	if err != nil {
		return nil, err
	}
	item.rootID, item.parentID = root.Int64, oldParent.Int64
	if rating.Valid {
		age := int(rating.Int64)
		item.ratingAge = &age
	}
	locks := fieldSet(locked)
	if match == MatchNone && !it.RereadLocal {
		sets, args := "updated_at = ?", []any{im.now}
		effectiveTitle := curTitle
		if !locks[FieldTitle] {
			effectiveTitle = it.Title
			sets += ", title = ?"
			args = append(args, it.Title)
		}
		if !locks[FieldSortTitle] {
			sets += ", sort_title = ?"
			args = append(args, sorttext.Key(effectiveTitle, it.SortTitle, it.Language))
		}
		if !locks[FieldYear] {
			sets += ", year = ?"
			args = append(args, nz(it.Year))
		}
		if len(args) > 1 {
			if _, err := im.exec(`UPDATE items SET `+sets+` WHERE id = ?`, append(args, id)...); err != nil {
				return nil, err
			}
			if !locks[FieldSortTitle] {
				if err := im.ownSortTitle(id, it.SortTitle); err != nil {
					return nil, err
				}
			}
			// A renamed file is not read again, so the title written inside it is put back here.
			if !locks[FieldTitle] {
				if err := useEmbeddedTitle(im.batchTx, id, im.now); err != nil {
					return nil, err
				}
			}
		}
	}
	if parent != nil && (parent.id != item.parentID || it.IndexNumber != nil) {
		newRoot := parent.rootID
		if newRoot == 0 {
			newRoot = parent.id
		}
		// A volume's number a person set stays, and its volume with it (as on a re-read).
		if _, err := im.exec(`UPDATE items SET parent_id = ?, root_id = ?, index_number = CASE WHEN `+numberLocked+` THEN index_number ELSE ? END,
			parent_index = CASE WHEN `+numberLocked+` THEN parent_index ELSE ? END, updated_at = ? WHERE id = ?`,
			parent.id, newRoot, it.IndexNumber, it.ParentIndex, im.now, id); err != nil {
			return nil, err
		}
		if parent.id != item.parentID {
			// What a title inherits from its holder moves with it, in this same write: the
			// rating that decides which profiles may see it, and the top of its tree, for it
			// and for everything under it. An episode moved from a show rated 8 into one
			// rated 18 is then hidden from a profile limited to 8 at once.
			rating := it.RatingAge
			if rating == nil {
				rating = parent.ratingAge
			}
			if err := im.movedUnder(id, newRoot, rating); err != nil {
				return nil, err
			}
			item.ratingAge = rating
			leaf := 0
			if it.Kind.Playable() {
				leaf = 1
			}
			for holder, by := range map[int64]int{item.parentID: -1, parent.id: 1} {
				im.count(holder).children += by
				im.count(holder).leaves += by * leaf
			}
			if item.rootID != item.parentID {
				im.count(item.rootID).leaves -= leaf
			}
			if newRoot != parent.id {
				im.count(newRoot).leaves += leaf
			}
			im.unsettled = append(im.unsettled, item.parentID)
			// It may arrive already watched by some, and its old show may now be finished.
			im.leavesChanged(item.parentID, item.rootID, parent.id, newRoot)
			// It and what is under it are now covered by the labels of where it has moved to.
			if err := im.labelsChanged(id); err != nil {
				return nil, err
			}
			item.parentID, item.rootID = parent.id, newRoot
		}
	}
	return item, appendChange(im.tx, Change{At: im.now, Topic: TopicItem, Op: OpUpdated, RefID: id, LibraryID: im.batch.LibraryID})
}

// reread brings a stored title up to date with a file that changed where it is: its name,
// year and place (a track retagged onto another album moves there), and its artists and
// genres. A title that was matched keeps its provider details and only changes place; an
// unmatched title respects per-field locks so locking one field does not freeze the rest.
func (im *importer) reread(found *importedItem, it *ImportItem, parent *importedItem, keys []ItemKey) error {
	var match MatchState
	var locked sql.NullString
	if err := im.queryRow(`SELECT match_state, locked_fields FROM items WHERE id = ?`, found.id).Scan(&match, &locked); err != nil {
		return err
	}
	renamed, err := im.rename(found.id, it, parent)
	if err != nil {
		return err
	}
	*found = *renamed
	names := map[string]bool{}
	for _, key := range keys {
		if key.Kind == KeyName {
			names[key.Key] = true
		}
	}
	rows, err := im.tx.Query(`SELECT key FROM item_keys WHERE item_id = ? AND kind = ?`, found.id, KeyName)
	if err != nil {
		return err
	}
	var old []string
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			rows.Close()
			return err
		}
		old = append(old, key)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, key := range old {
		if names[key] {
			continue
		}
		if _, err := im.exec(`DELETE FROM item_keys WHERE library_id = ? AND kind = ? AND key = ?`, im.batch.LibraryID, KeyName, key); err != nil {
			return err
		}
		delete(im.items, ItemKey{Kind: KeyName, Key: key})
	}
	if it.RereadLocal {
		return im.rereadSeries(found.id, it)
	}
	if match != MatchNone {
		return nil
	}
	if err := im.rereadSeries(found.id, it); err != nil {
		return err
	}
	if err := im.describeReading(found.id, it); err != nil {
		return err
	}
	locks := fieldSet(locked)
	if !locks[FieldCredits] {
		if _, err := im.exec(`DELETE FROM credits WHERE item_id = ?`, found.id); err != nil {
			return err
		}
		for position, credit := range it.Credits {
			personID, err := im.personID(credit)
			if err != nil {
				return err
			}
			if err := im.insertCredit(found.id, position, personID, credit.Role, credit.Character); err != nil {
				return err
			}
		}
	}
	// Replace only unlocked file-driven tag kinds; owner labels and title-data moods stay.
	for _, spec := range []struct{ kind, field string }{{TagGenre, FieldGenres}, {TagStudio, FieldStudios}, {TagCountry, FieldCountries}} {
		if locks[spec.field] {
			continue
		}
		if _, err := im.exec(`DELETE FROM item_tags WHERE item_id = ? AND tag_id IN (SELECT id FROM tags WHERE kind = ?)`, found.id, spec.kind); err != nil {
			return err
		}
		for _, tag := range it.Tags {
			if tag.Kind != spec.kind {
				continue
			}
			tagID, err := im.tagID(tag)
			if err != nil {
				return err
			}
			if err := im.tagItem(found.id, tagID); err != nil {
				return err
			}
		}
	}
	return im.flagHolders(found.id)
}

// applyImportExtras persists NFO and folder-derived item extras (edition, lockdata,
// displaySeason/displayEpisode, auto episode order, and reread labels).
func (im *importer) applyImportExtras(id int64, it *ImportItem, reread bool) error {
	if !reread && it.Edition == "" && it.DisplaySeason == nil && it.DisplayEpisode == nil && it.AutoOrder == "" && it.ExtraSubtype == "" && !it.LockAll {
		return nil
	}
	var locked sql.NullString
	if err := im.queryRow(`SELECT locked_fields FROM items WHERE id = ?`, id).Scan(&locked); err != nil {
		return err
	}
	locks := fieldSet(locked)
	if it.Edition != "" && (!reread || (slices.Contains(it.LocalFields, FieldEdition) && !locks[FieldEdition])) {
		if _, err := im.exec(`UPDATE items SET edition = ? WHERE id = ?`, it.Edition, id); err != nil {
			return err
		}
	}
	if it.DisplaySeason != nil {
		if _, err := im.exec(`UPDATE items SET extra = json_set(ifnull(extra, '{}'), '$.displaySeason', ?) WHERE id = ?`, *it.DisplaySeason, id); err != nil {
			return err
		}
	}
	if it.DisplayEpisode != nil {
		if _, err := im.exec(`UPDATE items SET extra = json_set(ifnull(extra, '{}'), '$.displayEpisode', ?) WHERE id = ?`, *it.DisplayEpisode, id); err != nil {
			return err
		}
	}
	if it.AutoOrder != "" {
		if err := im.setAutoOrder(id, it.AutoOrder); err != nil {
			return err
		}
	}
	if it.ExtraSubtype != "" {
		if _, err := im.exec(`UPDATE items SET extra = json_set(ifnull(extra, '{}'), '$.extraType', ?) WHERE id = ?`, it.ExtraSubtype, id); err != nil {
			return err
		}
	}
	if it.LockAll {
		for _, field := range LockableFields {
			locks[field] = true
		}
		if _, err := im.exec(`UPDATE items SET locked_fields = ? WHERE id = ?`, fieldList(sortedFields(locks)), id); err != nil {
			return err
		}
	}
	if reread {
		addedLabel := false
		for _, tag := range it.Tags {
			if tag.Kind != TagLabel {
				continue
			}
			tagID, err := im.tagID(tag)
			if err != nil {
				return err
			}
			if err := im.tagItem(id, tagID); err != nil {
				return err
			}
			addedLabel = true
		}
		if addedLabel {
			return im.labelsChanged(id)
		}
	}
	return nil
}

// setAutoOrder records a scanner-inferred episode order (such as "absolute" for anime) on
// a show only when no order has been set yet, so an owner's choice is never overwritten.
func (im *importer) setAutoOrder(id int64, order string) error {
	_, err := im.exec(`UPDATE items SET extra = json_set(ifnull(extra, '{}'), '$.episodeOrder', ?)
		WHERE id = ? AND ifnull(extra ->> '$.episodeOrder', '') = ''`, order, id)
	return err
}

// recordAdded notes a newly inserted title's row ID for post-scan title.added webhooks.
func (im *importer) recordAdded(stats *ImportStats, kind ItemKind, id int64) {
	if stats != nil && kind != KindSeason && kind != KindExtra {
		stats.AddedIDs = append(stats.AddedIDs, id)
	}
}

// relate ties an extra to the title it belongs to.
func (im *importer) relate(id int64, it *ImportItem) error {
	if len(it.ExtraOf) == 0 {
		return nil
	}
	owner, err := im.findItem(it.ExtraOf)
	if err != nil || owner == nil {
		return err
	}
	if err := checkCode("item_relations.kind", relationKindNames, it.ExtraKind); err != nil {
		return err
	}
	if _, err = im.exec(`INSERT INTO item_relations (item_id, kind, related_item_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`, owner.id, it.ExtraKind, id); err != nil {
		return err
	}
	if it.ExtraKind == RelationCollectionMember || it.ExtraKind == RelationSeriesMember {
		return im.collectionsRated(owner.id)
	}
	return nil
}

// ensureParts rewrites a stored version's parts when the files that make it up changed: the
// second half of a split film turned up.
func (im *importer) ensureParts(mediaID int64, v *ImportVersion, facts versionFacts) error {
	rows, err := im.tx.Query(`SELECT file_id FROM media_parts WHERE media_id = ? ORDER BY position`, mediaID)
	if err != nil {
		return err
	}
	var stored []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		stored = append(stored, id)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	same := len(stored) == len(facts.fileIDs)
	for i := 0; same && i < len(stored); i++ {
		same = stored[i] == facts.fileIDs[i]
	}
	if same {
		return nil
	}
	if _, err := im.exec(`DELETE FROM media_parts WHERE media_id = ?`, mediaID); err != nil {
		return err
	}
	for i, part := range v.Parts {
		if _, err := im.exec(`INSERT INTO media_parts (media_id, position, file_id, start_ms, end_ms) VALUES (?, ?, ?, ?, ?)`,
			mediaID, i, facts.fileIDs[i], part.StartMS, part.EndMS); err != nil {
			return err
		}
	}
	if _, err = im.exec(`UPDATE media SET size = ?, duration_ms = ? WHERE id = ?`, nz(facts.size), nz(facts.durationMS), mediaID); err != nil {
		return err
	}
	// The version's size on disk changed with its files, and so the title's.
	items, err := queryInts(im.tx, `SELECT item_id FROM media WHERE id = ?`, mediaID)
	if err != nil {
		return err
	}
	return im.versionsChanged(items...)
}

// settle works out again what is available, for every item whose files came, went or moved.
func (im *importer) settle() error {
	items := append([]int64(nil), im.unsettled...)
	for _, file := range im.changedFiles {
		rows, err := im.tx.Query(`SELECT DISTINCT m.item_id FROM media_parts p JOIN media m ON m.id = p.media_id WHERE p.file_id = ?`, file)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			items = append(items, id)
		}
		if err := rows.Close(); err != nil {
			return err
		}
	}
	for _, id := range items {
		if err := settleItem(im.batchTx, im.batch.LibraryID, id, im.now); err != nil {
			return err
		}
	}
	return nil
}

// linkSidecars ties subtitle and similar files to their version. For a version that already
// existed, only files this batch added or changed can need tying.
func (im *importer) linkSidecars(mediaID int64, v *ImportVersion, onlyTouched bool) error {
	for _, ref := range v.Sidecars {
		f, err := im.file(ref)
		if err != nil {
			return err
		}
		if onlyTouched && !f.touched {
			continue
		}
		if _, err := im.exec(`UPDATE files SET media_id = ? WHERE id = ? AND media_id IS NOT ?`, mediaID, f.id, mediaID); err != nil {
			return err
		}
	}
	return nil
}

// FetchedPicture pairs an images row id with the hash and stored large-tier dimensions of
// the fetched artwork file.
type FetchedPicture struct {
	ID     int64
	Hash   string
	Width  int
	Height int
}

// PicturesFetched records a batch of fetched pictures and removes gone ones in a single
// background transaction so FetchPictures does not fsync once per image.
func (d *DB) PicturesFetched(ctx context.Context, fetched []FetchedPicture, gone []int64) error {
	if len(fetched) == 0 && len(gone) == 0 {
		return nil
	}
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		b := newBatchTx(tx)
		defer b.close()
		for _, id := range gone {
			if _, err := b.exec(`DELETE FROM images WHERE id = ? AND file_hash IS NULL AND source = 3`, id); err != nil {
				return err
			}
		}
		now := time.Now().UnixMilli()
		changed := map[int64]int64{} // item_id -> library_id
		for _, pic := range fetched {
			var item, library int64
			var role ImageRole
			err := b.queryRow(`SELECT i.item_id, i.role, t.library_id FROM images i JOIN items t ON t.id = i.item_id WHERE i.id = ?`, pic.ID).
				Scan(&item, &role, &library)
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if _, err := b.exec(`UPDATE images SET file_hash = ?, width = COALESCE(NULLIF(?, 0), width), height = COALESCE(NULLIF(?, 0), height) WHERE id = ? AND file_hash IS NULL`,
				pic.Hash, pic.Width, pic.Height, pic.ID); err != nil {
				return err
			}
			if err := selectPicture(b, item, role); err != nil {
				return err
			}
			changed[item] = library
		}
		for item, library := range changed {
			if err := appendChange(tx, Change{At: now, Topic: TopicItem, Op: OpUpdated, RefID: item, LibraryID: library}); err != nil {
				return err
			}
		}
		return nil
	})
}
