package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/sorttext"
)

// LibrarySource is where a library's details come from.
type LibrarySource struct {
	ID       int64
	Kind     string
	Provider string // "" is the default for the kind; "local" is local metadata only
	Language string
	Region   string
	Lyrics   string // a music library's lyrics source: "" for its files only, or LyricsLRCLIB
}

// ProviderLocal is the provider of a library that uses local metadata only.
const ProviderLocal = "local"

// ProviderName is the library's chosen provider, or the default for its kind.
func (s LibrarySource) ProviderName() string {
	if s.Provider != "" {
		return s.Provider
	}
	switch s.Kind {
	case LibraryMovies, LibraryShows, LibraryAnime:
		return "tmdb"
	case LibraryMusic:
		return "musicbrainz"
	default:
		return ProviderLocal
	}
}

func checkLibraryMetadata(kind, provider, region string) error {
	video := kind == LibraryMovies || kind == LibraryShows || kind == LibraryAnime
	if len(provider) > 64 || strings.IndexFunc(provider, func(r rune) bool { return r < 'a' || r > 'z' }) >= 0 {
		return invalid("invalid metadata provider name")
	}
	if region != "" && (!video || len(region) != 2 || region[0] < 'A' || region[0] > 'Z' || region[1] < 'A' || region[1] > 'Z') {
		return invalid("a video library's metadata region is a two-letter country code")
	}
	return nil
}

// LibrarySource returns how one library gets its details.
func (d *DB) LibrarySource(ctx context.Context, libraryID int64) (LibrarySource, error) {
	src := LibrarySource{ID: libraryID}
	var options sql.NullString
	err := d.read.QueryRowContext(ctx, `SELECT kind, ifnull(metadata_provider, ''), ifnull(language, ''), options FROM libraries WHERE id = ?`,
		libraryID).Scan(&src.Kind, &src.Provider, &src.Language, &options)
	if errors.Is(err, sql.ErrNoRows) {
		return src, ErrNotFound
	}
	var region struct {
		Region string `json:"region"`
		Lyrics string `json:"lyrics"`
	}
	if options.Valid {
		json.Unmarshal([]byte(options.String), &region)
	}
	src.Region, src.Lyrics = region.Region, region.Lyrics
	return src, err
}

// LibraryID is the row id of the library with this public id.
func (d *DB) LibraryID(ctx context.Context, publicID string) (int64, error) {
	var id int64
	err := d.read.QueryRowContext(ctx, `SELECT id FROM libraries WHERE public_id = ?`, publicID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	return id, err
}

// MatchItem is a title no provider has been asked about yet: a top-level title, or an album.
type MatchItem struct {
	ID          int64
	Kind        ItemKind
	Title       string
	Year        int
	ExternalIDs []ExternalID // ids its names or an NFO file gave
	// For an album: its artist, and whether a provider was asked about the artist yet.
	ParentID    int64
	ParentTitle string
	ParentAsked bool
	// Creator is, for a book or audiobook, its first credited author.
	Creator string
	// Layout is, for an album, how many tracks the library has on each disc, in disc order.
	Layout []int
	// Language is the title's own metadata language, which its details are fetched in
	// instead of its library's; "" for the library's.
	Language string
}

// refreshGrown makes a matched show or album that gained an episode or a track in this import
// due a refresh at once, so the new one gets its details now and not when the title is next
// due. Zero sorts first.
func (im *importer) refreshGrown() error {
	for id := range im.grown {
		if _, err := im.exec(`UPDATE items SET refreshed_at = 0, refresh_due = 0 WHERE id = ? AND match_state IN (?, ?) AND refreshed_at > 0`,
			id, MatchFound, MatchChosen); err != nil {
			return err
		}
	}
	return nil
}

// ToMatch lists a library's titles of the given kinds that no provider has been asked about,
// a page at a time in id order: pass the last id of one page to get the next. These are the
// top-level titles and the albums: an episode follows its show and a track its album, and an
// album is what a music provider is asked about.
func (d *DB) ToMatch(ctx context.Context, libraryID int64, kinds []ItemKind, after int64, limit int) ([]MatchItem, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	list := make([]int64, len(kinds))
	for i, kind := range kinds {
		list[i] = int64(kind)
	}
	// The condition is written as the items_to_match index has it, so the read is the index. A
	// title the provider failed on waits until its time comes round again (see ProviderFailed).
	items, err := queryAll(ctx, tx, `SELECT i.id, i.kind, i.title, ifnull(i.year, 0), ifnull(p.id, 0), ifnull(p.title, ''),
		ifnull(p.match_state, 0) != 0, ifnull(i.extra ->> '$.language', '') FROM items i LEFT JOIN items p ON p.id = i.parent_id
		WHERE i.library_id = ? AND i.match_state = 0 AND (i.parent_id IS NULL OR i.kind = 6) AND i.id > ? AND i.kind IN `+intList(list)+`
		AND ifnull(i.extra ->> '$.lookupAfter', 0) <= ?
		ORDER BY i.id LIMIT ?`, []any{libraryID, after, time.Now().UnixMilli(), limit},
		func(m *MatchItem) []any {
			return []any{&m.ID, &m.Kind, &m.Title, &m.Year, &m.ParentID, &m.ParentTitle, &m.ParentAsked, &m.Language}
		})
	if err != nil {
		return nil, err
	}
	for i := range items {
		items[i].ExternalIDs, err = queryAll(ctx, tx, `SELECT provider, external_id FROM item_external_ids WHERE item_id = ?`,
			[]any{items[i].ID}, func(e *ExternalID) []any { return []any{&e.Provider, &e.ID} })
		if err != nil {
			return nil, err
		}
		if items[i].Kind == KindAlbum {
			items[i].Layout, err = queryAll(ctx, tx, `SELECT count(*) FROM items WHERE parent_id = ? AND kind = ?
				GROUP BY ifnull(parent_index, 1) ORDER BY ifnull(parent_index, 1)`, []any{items[i].ID, KindTrack}, func(n *int) []any { return []any{n} })
			if err != nil {
				return nil, err
			}
		} else if items[i].Kind == KindBook || items[i].Kind == KindAudiobook {
			_ = tx.QueryRowContext(ctx, `SELECT p.name FROM credits c JOIN people p ON p.id = c.person_id
				WHERE c.item_id = ? AND c.role = ? ORDER BY c.position LIMIT 1`, items[i].ID, RoleAuthor).Scan(&items[i].Creator)
		}
	}
	return items, nil
}

// ChildNumbers lists the numbers of the groups directly under a title: a show's seasons, or
// the discs of an album's tracks.
func (d *DB) ChildNumbers(ctx context.Context, itemID int64) ([]int, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT index_number FROM items WHERE parent_id = ?1 AND index_number IS NOT NULL AND kind = ?2
		UNION SELECT parent_index FROM items WHERE parent_id = ?1 AND parent_index IS NOT NULL AND kind = ?3 ORDER BY 1`,
		itemID, KindSeason, KindTrack)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []int
	for rows.Next() {
		var n int
		if err := rows.Scan(&n); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// ItemDetails is what a provider said about one title. An empty field or list means the
// provider did not say, and what the title has is kept.
type ItemDetails struct {
	// JobID clears this selection job's earlier failure with the saved provider answer.
	JobID int64
	// Basis is the match the provider was asked about. When the title has another one by now,
	// nothing is written and the answer is ErrMatchChanged; once the details are stored it is
	// the match they gave the title. nil for details that answer no such question.
	Basis *MatchBasis
	// Unfinished says the title's pictures and children are still to come: the title stays due
	// a refresh until DetailsComplete.
	Unfinished bool
	// Match is MatchFound for a match the server made and MatchChosen for one a person
	// picked. Zero leaves the match as it is: a refresh.
	Match MatchState
	// ExternalIDs are the title's ids at the provider and elsewhere. ProviderKey is the key
	// the title is found by from now on ("tmdb:movie:603"), or "".
	ExternalIDs     []ExternalID
	ProviderKey     string
	Title           string
	OriginalTitle   string
	Summary         string
	Tagline         string
	Year            int
	ReleaseDate     string
	ContentRating   string
	RatingAge       *int // the age ContentRating stands for; nil when it is not known
	CommunityRating float64
	// Series is, for a film, the series the provider says it belongs to; nil when it said none.
	Series *SeriesRef
	// BookSeries and BookSeriesPosition are, for a book or audiobook, the series and volume
	// number a provider reported.
	BookSeries         string
	BookSeriesPosition int
	// Numbering is, for a show whose match a person chose, the episode order and number offset
	// they chose with it; nil leaves what the show has.
	Numbering *EpisodeNumbering
	// Continuing says whether a show is still running, which a refresh comes sooner for.
	// nil means the provider did not say.
	Continuing *bool
	// OriginalLanguage is the provider's word for the language the title was made in; kept as a
	// fact for playback's "original language" audio choice, not a field a person edits.
	OriginalLanguage string
	Tags             []TagName // genres, studios, networks and countries; each kind given replaces that list
	Credits          []ImportCredit
	// Index is, for a child, its number under its parent: an episode's number.
	Index int
	// Replace says the title is now a different one (its match was changed): what the provider
	// does not say is emptied instead of kept, so nothing of the wrong title is left. Locked
	// fields and the files' own are still left alone.
	Replace bool
}

// ApplyDetails stores what a provider said about a title, in one transaction. It is the one
// place that decides what a provider may change: never a field or list a person locked, never
// one the title's own files gave, never labels or anyone's state, and nothing is blanked
// because the provider did not say. Background work passes Background.
//
// details.Basis is the match the provider was asked about; when the title has another by now
// nothing is written and the answer is ErrMatchChanged.
func (d *DB) ApplyDetails(ctx context.Context, p Priority, itemID int64, details ItemDetails) error {
	return d.storeAnswer(ctx, p, details.Basis, func(b *batchTx, now int64) error {
		if err := applyDetails(b, itemID, &details, now); err != nil {
			return err
		}
		return b.settleWatchedForAll(now)
	})
}

// storeAnswer runs the write of a provider's answer in one transaction, after checking that the
// title still has the match the answer is about, and then moves basis on to the match the
// write left.
func (d *DB) storeAnswer(ctx context.Context, p Priority, basis *MatchBasis, store func(b *batchTx, now int64) error) error {
	var after MatchBasis
	err := d.write(ctx, p, func(tx *sql.Tx) error {
		b := newBatchTx(tx)
		defer b.close()
		if err := basis.holds(b); err != nil {
			return err
		}
		if err := store(b, time.Now().UnixMilli()); err != nil || basis == nil {
			return err
		}
		var err error
		if after, err = basis.moved(b); errors.Is(err, sql.ErrNoRows) {
			after, err = *basis, nil // merged into the title that already had the match
		}
		return err
	})
	if err == nil && basis != nil {
		*basis = after
	}
	return err
}

// ApplyChildren stores what a provider said about the children of a title in one group: the
// episodes of one season of a show, the tracks of one disc of an album. A child the library
// does not have is passed over. It answers each child's id, in the order given, 0 for one
// passed over, so the provider's pictures of it can be recorded. basis is the title's match, as
// in ItemDetails.
func (d *DB) ApplyChildren(ctx context.Context, p Priority, basis MatchBasis, kind ItemKind, group int, children []ItemDetails) ([]int64, error) {
	// An episode is found under its show, past the season; a track or comic issue is directly under its parent.
	holder := "root_id"
	if kind == KindTrack || kind == KindIssue {
		holder = "parent_id"
	}
	ids := make([]int64, len(children))
	err := d.write(ctx, p, func(tx *sql.Tx) error {
		b := newBatchTx(tx)
		defer b.close()
		now := time.Now().UnixMilli()
		clear(ids)
		if err := basis.holds(b); err != nil {
			return err
		}
		numbered, err := childrenByNumber(tx, holder, basis.ItemID, kind, group)
		if err != nil {
			return err
		}
		for i := range children {
			id, has := numbered[children[i].Index]
			if !has {
				continue
			}
			if err := applyDetails(b, id, &children[i], now); err != nil {
				return err
			}
			ids[i] = id
		}
		return b.settleWatchedForAll(now)
	})
	return ids, err
}

// Seasons answers the ids of a show's seasons, by season number.
func (d *DB) Seasons(ctx context.Context, showID int64) (map[int]int64, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT index_number, id FROM items WHERE parent_id = ? AND kind = ? AND index_number IS NOT NULL`,
		showID, KindSeason)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int]int64{}
	for rows.Next() {
		var n int
		var id int64
		if err := rows.Scan(&n, &id); err != nil {
			return nil, err
		}
		out[n] = id
	}
	return out, rows.Err()
}

// says is whether the answer gives a value for a field; a field it cannot speak to counts as
// given, as it did before.
func (d *ItemDetails) says(field string) bool {
	switch field {
	case FieldTitle:
		return d.Title != ""
	case FieldOriginalTitle:
		return d.OriginalTitle != ""
	case FieldSummary:
		return d.Summary != ""
	case FieldTagline:
		return d.Tagline != ""
	case FieldYear:
		return d.Year != 0
	case FieldReleaseDate:
		return d.ReleaseDate != ""
	case FieldContentRating:
		return d.ContentRating != ""
	case FieldRating:
		return d.CommunityRating != 0
	}
	return true
}

func applyDetails(b *batchTx, itemID int64, d *ItemDetails, now int64) error {
	if err := metadataJobItem(b.tx, d.JobID, itemID); err != nil {
		return err
	}
	var library int64
	var kind ItemKind
	var locked, local, language sql.NullString
	var root, ratedBefore sql.NullInt64
	err := b.queryRow(`SELECT i.library_id, i.kind, i.root_id, i.rating_age, i.locked_fields, i.local_fields, l.language FROM items i
		JOIN libraries l ON l.id = i.library_id WHERE i.id = ?`, itemID).Scan(&library, &kind, &root, &ratedBefore, &locked, &local, &language)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	sources := fieldSources(local)
	keep := keptFields(locked, sources)
	sets, args := "refreshed_at = ?, updated_at = ?, revision = revision + 1", []any{now, now}
	// A field a person edited and later unlocked is the provider's again from the answer that
	// gives it; an answer that says nothing for it leaves it the person's.
	unlocked := false
	for field, source := range sources {
		if source == SourceEdit && !keep[field] && (d.Replace || d.says(field)) {
			delete(sources, field)
			unlocked = true
		}
	}
	if unlocked {
		sets += ", local_fields = ?"
		args = append(args, sourceJSON(sources))
	}
	set := func(field, column string, value any, said bool) {
		if (said || d.Replace) && !keep[field] {
			sets += ", " + column + " = ?"
			if !said {
				value = nil
			}
			args = append(args, value)
		}
	}
	if d.Title != "" && !keep[FieldTitle] {
		sets += ", title = ?"
		args = append(args, d.Title)
		if !keep[FieldSortTitle] {
			sets += ", sort_title = ?"
			args = append(args, sorttext.Key(d.Title, "", language.String))
		}
	}
	set(FieldOriginalTitle, "original_title", d.OriginalTitle, d.OriginalTitle != "")
	set(FieldSummary, "summary", d.Summary, d.Summary != "")
	set(FieldTagline, "tagline", d.Tagline, d.Tagline != "")
	set(FieldYear, "year", d.Year, d.Year != 0)
	set(FieldReleaseDate, "release_date", d.ReleaseDate, d.ReleaseDate != "")
	set(FieldContentRating, "content_rating", d.ContentRating, d.ContentRating != "")
	set(FieldContentRating, "rating_age", d.RatingAge, d.ContentRating != "")
	set(FieldRating, "community_rating", d.CommunityRating, d.CommunityRating != 0)
	if d.Match != MatchNone && !keep[FieldMatch] {
		// A match a person chose is never made the server's own again.
		sets += ", match_state = CASE WHEN match_state = ? AND ? = ? THEN match_state ELSE ? END"
		args = append(args, MatchChosen, d.Match, MatchFound, d.Match)
	}
	// One assignment to extra with every path in it: SQLite keeps only the last of several
	// assignments to one column, so separate ones lost all but one of these.
	var extra []any
	if d.OriginalLanguage != "" {
		extra = append(extra, "$.originalLanguage", d.OriginalLanguage)
	}
	if d.Continuing != nil {
		extra = append(extra, "$.continuing", *d.Continuing)
	}
	if d.Numbering != nil {
		extra = append(extra, "$.episodeOrder", d.Numbering.Order, "$.episodeOffset", d.Numbering.Offset)
	}
	if len(extra) > 0 {
		sets += ", extra = json_set(ifnull(extra, '{}')" + strings.Repeat(", ?", len(extra)) + ")"
		args = append(args, extra...)
	}
	if _, err := b.exec(`UPDATE items SET `+sets+` WHERE id = ?`, append(args, itemID)...); err != nil {
		return err
	}
	if err := keepProviderValues(b, itemID, d, keep); err != nil {
		return err
	}
	due := b.scheduleRefresh
	if d.Unfinished {
		due = b.dueAtOnce
	}
	if err := due(itemID, now); err != nil {
		return err
	}
	var ratedNow sql.NullInt64
	if err := b.queryRow(`SELECT rating_age FROM items WHERE id = ?`, itemID).Scan(&ratedNow); err != nil {
		return err
	}
	rated := ratedNow != ratedBefore
	// An episode with no rating of its own uses its show's.
	if (d.ContentRating != "" || d.Replace) && !keep[FieldContentRating] && !root.Valid {
		res, err := b.exec(`UPDATE items SET rating_age = ?1 WHERE root_id = ?2 AND content_rating IS NULL AND rating_age IS NOT ?1`, d.RatingAge, itemID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			rated = true
		}
	}
	for _, ext := range d.ExternalIDs {
		if _, err := b.exec(`INSERT INTO item_external_ids (item_id, provider, external_id) VALUES (?, ?, ?)
			ON CONFLICT (item_id, provider) DO UPDATE SET external_id = excluded.external_id`, itemID, ext.Provider, ext.ID); err != nil {
			return err
		}
	}
	if d.Series != nil && kind == KindMovie && !root.Valid {
		if _, err := b.exec(`INSERT INTO item_external_ids (item_id, provider, external_id) VALUES (?, ?, ?)
			ON CONFLICT (item_id, provider) DO UPDATE SET external_id = excluded.external_id`, itemID, d.Series.idProvider(), d.Series.ID); err != nil {
			return err
		}
		if err := joinSeries(b, library, itemID, *d.Series, now); err != nil {
			return err
		}
	}
	if d.BookSeries != "" && (kind == KindBook || kind == KindAudiobook) && !keep[FieldNumber] {
		if err := joinBookSeries(b, library, itemID, d.BookSeries, d.BookSeriesPosition, language.String, now); err != nil {
			return err
		}
	}
	if d.ProviderKey != "" && !keep[FieldMatch] {
		// Another title that already has this id keeps the key: the server never merges two
		// titles by itself, or a version a person split off would be merged straight back.
		if _, err := b.exec(`INSERT INTO item_keys (library_id, kind, key, item_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
			library, KeyProvider, d.ProviderKey, itemID); err != nil {
			return err
		}
	}
	// The importer's lookups of tags and people by name, so a provider's genre or person is
	// the same row a scan would make.
	im := &importer{batchTx: b, now: now, tags: map[TagName]int64{}, people: map[string]int64{}}
	given := map[string]bool{}
	if d.Replace {
		for kind, field := range tagFields {
			if !keep[field] {
				given[kind] = true
				if _, err := b.exec(`DELETE FROM item_tags WHERE item_id = ? AND tag_id IN (SELECT id FROM tags WHERE kind = ?)`, itemID, kind); err != nil {
					return err
				}
			}
		}
	}
	for _, tag := range d.Tags {
		field, known := tagFields[tag.Kind]
		if !known || keep[field] {
			continue
		}
		if !given[tag.Kind] {
			given[tag.Kind] = true
			if _, err := b.exec(`DELETE FROM item_tags WHERE item_id = ? AND tag_id IN (SELECT id FROM tags WHERE kind = ?)`, itemID, tag.Kind); err != nil {
				return err
			}
		}
		tagID, err := im.tagID(tag)
		if err != nil {
			return err
		}
		if err := b.tagItem(itemID, tagID); err != nil {
			return err
		}
	}
	// Where the rating changed, on the title or on what is under it that has none of its own,
	// the copies of it and the watched marks it decides follow in this transaction. A tag
	// written just above took the present rating with it.
	if rated {
		if err := b.ratingChanged(itemID); err != nil {
			return err
		}
	}
	if (len(d.Credits) > 0 || d.Replace) && !keep[FieldCredits] {
		if _, err := b.exec(`DELETE FROM credits WHERE item_id = ?`, itemID); err != nil {
			return err
		}
		for position, credit := range d.Credits {
			personID, err := im.personID(credit)
			if err != nil {
				return err
			}
			if err := b.insertCredit(itemID, position, personID, credit.Role, credit.Character); err != nil {
				return err
			}
		}
	}
	return appendChange(b.tx, Change{At: now, Topic: TopicItem, Op: OpUpdated, RefID: itemID, LibraryID: library})
}

// SetUnmatched records that a provider was asked about a title and gave no confident answer:
// the title joins its library's Unmatched items list with the reason and the closest matches
// (JSON, kept on the title so the list is read without asking the provider again).
func (d *DB) SetUnmatched(ctx context.Context, p Priority, itemID int64, reason, candidates string) error {
	return d.setUnmatched(ctx, p, itemID, reason, candidates, 0)
}

// SetJobUnmatched stores a completed lookup with no match and clears its earlier failure.
func (d *DB) SetJobUnmatched(ctx context.Context, jobID, itemID int64, reason, candidates string) error {
	return d.setUnmatched(ctx, Background, itemID, reason, candidates, jobID)
}

func (d *DB) setUnmatched(ctx context.Context, p Priority, itemID int64, reason, candidates string, jobID int64) error {
	return d.write(ctx, p, func(tx *sql.Tx) error {
		if err := metadataJobItem(tx, jobID, itemID); err != nil {
			return err
		}
		if candidates == "" {
			candidates = "[]"
		}
		now := time.Now().UnixMilli()
		_, err := tx.Exec(`UPDATE items SET match_state = ?, refreshed_at = ?,
			extra = json_set(ifnull(extra, '{}'), '$.unmatched', json_object('reason', ?, 'matches', json(?)))
			WHERE id = ? AND match_state IN (?, ?, ?)`, MatchNeedsAttention, now, reason, candidates, itemID,
			MatchNone, MatchNeedsAttention, MatchKept)
		if err != nil {
			return err
		}
		// No provider named the title, so local details are all there is: a film or an
		// episode takes the title written inside its file, where it has one and nothing
		// better names it (an NFO file, a person's edit, a lock).
		b := newBatchTx(tx)
		defer b.close()
		return useEmbeddedTitle(b, itemID, now)
	})
}

// UnmatchedItem is one line of a library's Unmatched items list.
type UnmatchedItem struct {
	PublicID string
	Kind     ItemKind
	Title    string
	Year     int
	Reason   string
	Matches  string // the closest matches as JSON, as SetUnmatched was given them

	id        int64
	sortTitle string
}

// Unmatched lists the titles of a library that a provider was asked about without a confident
// answer, by title, leaving out any the viewer may not see. after is the last line of the page
// before, or nil for the first page. It reads along the items_unmatched index, however large
// the library.
func (d *DB) Unmatched(ctx context.Context, v Viewer, libraryID int64, after *UnmatchedItem, limit int) ([]UnmatchedItem, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	// "Kept as it is" titles share the index and are passed over.
	where, args := `library_id = :library AND match_state IN (3, 4) AND match_state = 3 AND `+acc.visible("i"),
		append(v.args(), sql.Named("library", libraryID))
	if after != nil {
		where += ` AND (sort_title, id) > (:sort, :after)`
		args = append(args, sql.Named("sort", after.sortTitle), sql.Named("after", after.id))
	}
	return queryAll(ctx, tx, `SELECT id, sort_title, public_id, kind, title, ifnull(year, 0), ifnull(extra ->> '$.unmatched.reason', ''),
		ifnull(extra ->> '$.unmatched.matches', '[]') FROM items i WHERE `+where+` ORDER BY sort_title, id LIMIT :limit`,
		append(args, sql.Named("limit", limit)),
		func(u *UnmatchedItem) []any {
			return []any{&u.id, &u.sortTitle, &u.PublicID, &u.Kind, &u.Title, &u.Year, &u.Reason, &u.Matches}
		})
}

// MatchTarget is a title as the matcher needs it to look it up again or give it a new match.
type MatchTarget struct {
	MatchItem
	LibraryID int64
	Match     MatchState
}

// MatchTarget returns one title for the matcher.
func (d *DB) MatchTarget(ctx context.Context, publicID string) (MatchTarget, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return MatchTarget{}, err
	}
	defer tx.Rollback()
	var t MatchTarget
	err = tx.QueryRowContext(ctx, `SELECT id, kind, title, ifnull(year, 0), library_id, match_state, ifnull(extra ->> '$.language', '')
		FROM items WHERE public_id = ?`, publicID).Scan(&t.ID, &t.Kind, &t.Title, &t.Year, &t.LibraryID, &t.Match, &t.Language)
	if errors.Is(err, sql.ErrNoRows) {
		return t, ErrNotFound
	}
	if err != nil {
		return t, err
	}
	t.ExternalIDs, err = queryAll(ctx, tx, `SELECT provider, external_id FROM item_external_ids WHERE item_id = ?`, []any{t.ID},
		func(e *ExternalID) []any { return []any{&e.Provider, &e.ID} })
	if err == nil && (t.Kind == KindBook || t.Kind == KindAudiobook) {
		_ = tx.QueryRowContext(ctx, `SELECT p.name FROM credits c JOIN people p ON p.id = c.person_id
			WHERE c.item_id = ? AND c.role = ? ORDER BY c.position LIMIT 1`, t.ID, RoleAuthor).Scan(&t.Creator)
	}
	return t, err
}

// ChangeMatch makes a title the one a provider's record describes, in one transaction: a
// match a person chose (details.Match is MatchChosen), or one the server found on looking the
// title up again. The title keeps its id, so its page, links, everyone's state, its lists,
// its locked fields and its chosen pictures all stay; its old provider ids go and the new
// record's details replace what is not locked.
//
// When a person chooses a match that another title of the library already has, the two
// become one, as MergeItems does, and the id of the title that remains is returned.
//
// With details.Match MatchKept a person takes a wrong match off the title (Keep as is on a
// matched title): its ids, key, provider details, cast and pictures go, it takes the name its
// files give (details.Title), and it is kept as it is: off Unmatched items and not looked up
// again until its files change or a person asks.
//
// details.Basis is checked as in ApplyDetails, so a lookup that began before a person chose a
// match does not replace it.
func (d *DB) ChangeMatch(ctx context.Context, p Priority, itemID int64, details ItemDetails) (string, error) {
	var remaining string
	err := d.storeAnswer(ctx, p, details.Basis, func(b *batchTx, now int64) error {
		var library int64
		if err := b.queryRow(`SELECT library_id FROM items WHERE id = ?`, itemID).Scan(&library); errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return err
		}
		var holder int64
		err := b.queryRow(`SELECT item_id FROM item_keys WHERE library_id = ? AND kind = ? AND key = ?`, library, KeyProvider, details.ProviderKey).Scan(&holder)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil && holder != itemID && details.Match == MatchChosen {
			if err := mergeItems(b, itemID, holder, now); err != nil {
				return err
			}
			if err := b.settleWatchedForAll(now); err != nil {
				return err
			}
			return b.queryRow(`SELECT public_id FROM items WHERE id = ?`, holder).Scan(&remaining)
		}
		// A match a person chose, or took off with Keep as is, is in the title's History; looking
		// it up again is not.
		byPerson := details.Match == MatchChosen || details.Match == MatchKept
		if byPerson {
			if err := remember(b, itemID, HistoryMatch, now); err != nil {
				return err
			}
		}
		// A show that becomes another show, or is numbered another way, first loses what the old
		// answer gave its episodes; the new show's episodes then fill in what it has.
		var oldKey string
		if err := b.queryRow(`SELECT ifnull(max(key), '') FROM item_keys WHERE item_id = ? AND kind = ?`, itemID, KeyProvider).Scan(&oldKey); err != nil {
			return err
		}
		renumbered := false
		if details.Numbering != nil {
			old, err := episodeNumbering(b, itemID)
			if err != nil {
				return err
			}
			renumbered = old != *details.Numbering
		}
		// The title is another one now: it leaves the automatic collections of the old.
		if err := leaveSeries(b, library, itemID, now); err != nil {
			return err
		}
		// The old match goes: its ids, the key it was found by, and its place on the Unmatched
		// items list.
		for _, query := range []string{`DELETE FROM item_keys WHERE item_id = ? AND kind = ` + strconv.Itoa(int(KeyProvider)),
			`DELETE FROM item_external_ids WHERE item_id = ?`, `UPDATE items SET extra = json_remove(extra, '$.unmatched') WHERE id = ? AND extra IS NOT NULL`} {
			if _, err := b.exec(query, itemID); err != nil {
				return err
			}
		}
		if byPerson {
			// A person choosing again, or keeping the title as it is, is the owner's own act: a
			// lock on the match does not hold against it, and a new choice is itself locked by
			// being chosen.
			if _, err := b.exec(`UPDATE items SET locked_fields = (SELECT nullif(json_group_array(value), '[]') FROM json_each(locked_fields)
				WHERE value <> ?) WHERE id = ? AND locked_fields IS NOT NULL`, FieldMatch, itemID); err != nil {
				return err
			}
		}
		details.Replace = true
		if err := applyDetails(b, itemID, &details, now); err != nil {
			return err
		}
		if oldKey != details.ProviderKey || renumbered {
			if err := resetEpisodes(b, itemID, now); err != nil {
				return err
			}
		}
		if details.Match == MatchKept {
			// Without a match the provider's pictures go too, from the title and from what it
			// holds; a picture a person chose stays. A film named by its file takes the title
			// written inside it, as an unmatched film does.
			if err := dropProviderPictures(b, itemID); err != nil {
				return err
			}
			if err := useEmbeddedTitle(b, itemID, now); err != nil {
				return err
			}
		}
		if err := b.settleWatchedForAll(now); err != nil {
			return err
		}
		if byPerson {
			if err := rememberAfter(b, itemID); err != nil {
				return err
			}
		}
		return b.queryRow(`SELECT public_id FROM items WHERE id = ?`, itemID).Scan(&remaining)
	})
	return remaining, err
}

// KeepAsIs takes an unmatched title off its library's Unmatched items list until its files
// change. It still counts as unmatched. Doing it twice changes nothing.
func (d *DB) KeepAsIs(ctx context.Context, publicID string) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		res, err := tx.Exec(`UPDATE items SET match_state = ? WHERE public_id = ? AND match_state IN (?, ?, ?)`, MatchKept, publicID,
			MatchNone, MatchNeedsAttention, MatchKept)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			var matched bool
			if err := tx.QueryRow(`SELECT true FROM items WHERE public_id = ?`, publicID).Scan(&matched); errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			return ErrConflict // a matched title has nothing to keep as it is
		}
		return nil
	})
}

// EpisodeNumbering is how a show's episodes are numbered at its provider: the episode order
// ("" for aired, "dvd" or "absolute") and a whole number added to every episode number the
// files give before the provider is asked. Both are the owner's and no refresh changes them.
type EpisodeNumbering struct {
	Order  string
	Offset int
}

// EpisodeNumbering returns a show's episode order and number offset.
func (d *DB) EpisodeNumbering(ctx context.Context, showID int64) (EpisodeNumbering, error) {
	var n EpisodeNumbering
	err := d.read.QueryRowContext(ctx, `SELECT ifnull(extra ->> '$.episodeOrder', ''), ifnull(extra ->> '$.episodeOffset', 0) FROM items
		WHERE id = ?`, showID).Scan(&n.Order, &n.Offset)
	if errors.Is(err, sql.ErrNoRows) {
		return n, ErrNotFound
	}
	return n, err
}

func episodeNumbering(b *batchTx, showID int64) (EpisodeNumbering, error) {
	var n EpisodeNumbering
	err := b.queryRow(`SELECT ifnull(extra ->> '$.episodeOrder', ''), ifnull(extra ->> '$.episodeOffset', 0) FROM items WHERE id = ?`,
		showID).Scan(&n.Order, &n.Offset)
	return n, err
}

// resetEpisodes takes from a show's seasons and episodes everything a provider gave them, as
// if no provider had been asked: each is named from its number again, and its ids,
// description, dates, rating, genres and credits go. A field a person locked or the files gave
// stays.
func resetEpisodes(b *batchTx, showID, now int64) error {
	type child struct {
		id    int64
		kind  ItemKind
		index sql.NullInt64
	}
	children, err := queryAll(context.Background(), b.tx, `SELECT id, kind, index_number FROM items WHERE root_id = ? AND kind IN (?, ?)`,
		[]any{showID, KindSeason, KindEpisode}, func(c *child) []any { return []any{&c.id, &c.kind, &c.index} })
	if err != nil {
		return err
	}
	for _, c := range children {
		blank := ItemDetails{Replace: true}
		switch {
		case !c.index.Valid:
		case c.kind == KindEpisode:
			blank.Title = fmt.Sprintf("Episode %d", c.index.Int64)
		case c.index.Int64 == 0:
			blank.Title = "Specials"
		default:
			blank.Title = fmt.Sprintf("Season %d", c.index.Int64)
		}
		if err := applyDetails(b, c.id, &blank, now); err != nil {
			return err
		}
		if _, err := b.exec(`DELETE FROM item_external_ids WHERE item_id = ?`, c.id); err != nil {
			return err
		}
	}
	// An episode with no rating of its own uses its show's, and the copies of each episode's
	// rating on its tag rows follow.
	if _, err = b.exec(`UPDATE items SET rating_age = (SELECT rating_age FROM items WHERE id = ?1) WHERE root_id = ?1 AND content_rating IS NULL`,
		showID); err != nil {
		return err
	}
	return b.ratingChanged(showID)
}

// dropProviderPictures removes the provider's pictures of a title and of what it holds (a
// show's seasons and episodes), except one a person chose, and shows the next best of each.
func dropProviderPictures(b *batchTx, itemID int64) error {
	type shown struct {
		item int64
		role ImageRole
	}
	gone, err := queryAll(context.Background(), b.tx, `SELECT DISTINCT item_id, role FROM images WHERE source = ?1 AND locked = 0
		AND (item_id = ?2 OR item_id IN (SELECT id FROM items WHERE root_id = ?2))`, []any{ImageFromProvider, itemID},
		func(p *shown) []any { return []any{&p.item, &p.role} })
	if err != nil {
		return err
	}
	if _, err := b.exec(`DELETE FROM images WHERE source = ?1 AND locked = 0 AND (item_id = ?2 OR item_id IN (SELECT id FROM items WHERE root_id = ?2))`,
		ImageFromProvider, itemID); err != nil {
		return err
	}
	for _, p := range gone {
		if err := selectPicture(b, p.item, p.role); err != nil {
			return err
		}
	}
	return nil
}

// FirstFile answers the path, inside its library folder, of the first file a title plays, or
// of a show's first episode: what a scan named it by.
func (d *DB) FirstFile(ctx context.Context, itemID int64) (string, error) {
	var rel string
	err := d.read.QueryRowContext(ctx, `SELECT CASE WHEN dir.rel_path = '' THEN f.name ELSE dir.rel_path || '/' || f.name END
		FROM items i JOIN media m ON m.item_id = i.id JOIN media_parts p ON p.media_id = m.id AND p.position = 0
		JOIN files f ON f.id = p.file_id JOIN directories dir ON dir.id = f.directory_id
		WHERE i.id = ?1 OR i.root_id = ?1 ORDER BY i.id = ?1 DESC, i.parent_index, i.index_number, m.position, m.id LIMIT 1`, itemID).Scan(&rel)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return rel, err
}

// providerValueFields are the fields whose provider value the editor offers beside a value a
// person or the files gave (for the editor's "Use it" action).
var providerValueFields = []string{FieldTitle, FieldOriginalTitle, FieldSummary, FieldTagline, FieldYear, FieldReleaseDate, FieldContentRating}

// keepProviderValues keeps, beside a field the provider's answer could not change (locked, or
// given by the files), the value the provider gave, in extra.provider, for "Use it". A field the
// answer did change shows the provider's value itself and keeps none. A title that became another
// one drops every kept value first.
func keepProviderValues(b *batchTx, itemID int64, d *ItemDetails, keep map[string]bool) error {
	said := map[string]any{FieldTitle: d.Title, FieldOriginalTitle: d.OriginalTitle, FieldSummary: d.Summary, FieldTagline: d.Tagline,
		FieldReleaseDate: d.ReleaseDate, FieldContentRating: d.ContentRating}
	if d.Year != 0 {
		said[FieldYear] = d.Year
	}
	expr, args := "ifnull(extra, '{}')", []any{}
	if d.Replace {
		expr = "json_remove(" + expr + ", '$.provider')"
	}
	for _, field := range providerValueFields {
		value, given := said[field]
		if !given || value == "" {
			continue
		}
		if keep[field] {
			expr, args = "json_set("+expr+", ?, ?)", append(args, "$.provider."+field, value)
		} else {
			expr, args = "json_remove("+expr+", ?)", append(args, "$.provider."+field)
		}
	}
	if len(args) == 0 && !d.Replace {
		return nil
	}
	_, err := b.exec(`UPDATE items SET extra = nullif(`+expr+`, '{}') WHERE id = ?`, append(args, itemID)...)
	return err
}

// joinBookSeries attaches a book or audiobook to the series a provider reported when the item
// does not already belong to a series (local file metadata wins).
func joinBookSeries(b *batchTx, library, itemID int64, seriesName string, position int, language string, now int64) error {
	var hasSeries bool
	if err := b.queryRow(`SELECT EXISTS (SELECT 1 FROM item_relations WHERE related_item_id = ? AND kind = ?)`,
		itemID, RelationSeriesMember).Scan(&hasSeries); err != nil || hasSeries {
		return err
	}
	key := "series|" + strings.ToLower(strings.Join(strings.Fields(seriesName), " "))
	var seriesID int64
	created := false
	err := b.queryRow(`SELECT item_id FROM item_keys WHERE library_id = ? AND kind = ? AND key = ?`,
		library, KeyName, key).Scan(&seriesID)
	if errors.Is(err, sql.ErrNoRows) {
		seriesID, err = b.insertItem(itemRow{
			ImportItem: &ImportItem{Kind: KindSeries, Title: seriesName, Language: language},
			libraryID:  library,
			publicID:   NewID("itm"),
			addedAt:    now,
		})
		if err != nil {
			return err
		}
		if err := b.insertItemKey(library, ItemKey{Kind: KeyName, Key: key}, seriesID); err != nil {
			return err
		}
		created = true
	} else if err != nil {
		return err
	}
	if _, err := b.exec(`INSERT INTO item_relations (item_id, kind, related_item_id, position) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
		seriesID, RelationSeriesMember, itemID, max(position, 0)); err != nil {
		return err
	}
	if position > 0 {
		if _, err := b.exec(`UPDATE items SET index_number = ? WHERE id = ? AND index_number IS NULL`, position, itemID); err != nil {
			return err
		}
	}
	if err := b.collectionsRated(seriesID); err != nil {
		return err
	}
	op := OpUpdated
	if created {
		op = OpCreated
	}
	return appendChange(b.tx, Change{At: now, Topic: TopicItem, Op: op, RefID: seriesID, LibraryID: library})
}
