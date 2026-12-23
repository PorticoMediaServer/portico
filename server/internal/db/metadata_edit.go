package db

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server/internal/contentrating"
	"github.com/PorticoMediaServer/portico/server/internal/sorttext"
)

// The editor's limits: a short field, a description, and a list.
const (
	maxShortField   = 300
	maxDescription  = 20_000
	maxListEntries  = 64
	maxListEntryLen = 128
)

// MetadataEdit is a person's edit to one title. A nil field is left alone. Every field and
// list the edit sets, except Language, is locked, so no scan or refresh changes it afterwards.
// Unlock lets the provider's value return at the next refresh.
type MetadataEdit struct {
	// JobID clears this selection job's earlier failure with the saved edit; zero is a person's direct edit.
	JobID           int64
	Title           *string
	SortTitle       *string
	OriginalTitle   *string
	Summary         *string
	Tagline         *string
	Year            *int
	Number          *int    // a volume's or issue's number in its series; 0 for none
	ReleaseDate     *string // YYYY-MM-DD, or "" for none
	ContentRating   *string
	PublicationType *string
	Edition         *string
	// Lists replace the whole list of one kind and lock it: genres, studios, networks,
	// countries. Labels are the owner's own: no provider or scan changes them, so they are
	// not locked.
	Genres    *[]string
	Studios   *[]string
	Networks  *[]string
	Countries *[]string
	Labels    *[]string
	// Credits replaces the cast and crew in this order and locks them.
	Credits *[]CreditEdit
	Lock    []string // field names to lock without changing them
	Unlock  []string
	// LockAll and UnlockAll lock or unlock every field, list and the match.
	LockAll, UnlockAll bool
	// Provided names fields restored to the provider's kept value ("Use it"): they are
	// unlocked and return to provider ownership.
	Provided []string
	// Language is a film's or show's own metadata language ("fr", "pt-BR"), which its details
	// are fetched in instead of its library's; "" goes back to the library's. Setting it makes
	// the title immediately due for a metadata refresh.
	Language *string
}

// CreditEdit is one line of Cast & crew. Person is a person's public id; without one the name
// joins the person of that name, ignoring case and accents, or makes a new one.
type CreditEdit struct {
	Person    string
	Name      string
	Role      string // actor, director, writer, producer, composer, author, narrator, artist, guest, crew
	Character string
}

// maxCredits bounds a title's cast and crew as a person edits it.
const maxCredits = 500

// editLists are the lists an edit can replace, by tag kind, with the field that locks each.
// Labels lock nothing.
var editLists = []struct {
	kind, field string
	value       func(*MetadataEdit) *[]string
}{
	{TagGenre, FieldGenres, func(e *MetadataEdit) *[]string { return e.Genres }},
	{TagStudio, FieldStudios, func(e *MetadataEdit) *[]string { return e.Studios }},
	{TagNetwork, FieldNetworks, func(e *MetadataEdit) *[]string { return e.Networks }},
	{TagCountry, FieldCountries, func(e *MetadataEdit) *[]string { return e.Countries }},
	{TagLabel, "", func(e *MetadataEdit) *[]string { return e.Labels }},
}

// LockableFields are the names a field, list or the match is locked by.
var LockableFields = []string{FieldPublicationType, FieldTitle, FieldSortTitle, FieldOriginalTitle, FieldSummary, FieldTagline, FieldEdition, FieldYear,
	FieldReleaseDate, FieldContentRating, FieldRating, FieldGenres, FieldStudios, FieldNetworks, FieldCountries, FieldCredits, FieldMatch, FieldNumber}

// MetadataLocks says which of a title's fields a person locked, where each value that is not
// the provider's came from (SourceFile or SourceEdit, by field), and the revision an edit
// must name. Local is the fields whose source is the files, for callers that only ask that.
type MetadataLocks struct {
	Revision int64
	Locked   []string
	Local    []string
	Sources  map[string]string
	Match    MatchState
}

// MetadataLocks returns a title's locks.
func (d *DB) MetadataLocks(ctx context.Context, publicID string) (MetadataLocks, error) {
	var out MetadataLocks
	var locked, local sql.NullString
	err := d.read.QueryRowContext(ctx, `SELECT revision, locked_fields, local_fields, match_state FROM items WHERE public_id = ?`, publicID).
		Scan(&out.Revision, &locked, &local, &out.Match)
	if errors.Is(err, sql.ErrNoRows) {
		return out, ErrNotFound
	}
	out.Locked, out.Sources = sortedFields(fieldSet(locked)), fieldSources(local)
	out.Local = []string{}
	for field, source := range out.Sources {
		if source == SourceFile {
			out.Local = append(out.Local, field)
		}
	}
	slices.Sort(out.Local)
	return out, err
}

func sortedFields(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for field := range set {
		out = append(out, field)
	}
	slices.Sort(out)
	return out
}

func checkText(field, value string, limit int, lines bool) error {
	if utf8.RuneCountInString(value) > limit {
		return invalid("%s: at most %d characters", field, limit)
	}
	for _, r := range value {
		if r == utf8.RuneError || r < ' ' && !(lines && (r == '\n' || r == '\r' || r == '\t')) {
			return invalid("%s: has a character that cannot be shown", field)
		}
	}
	return nil
}

// EditMetadata stores a person's edit to a title in one transaction and locks what it set.
// revision is the one the editor read: if the title has changed since, nothing is written and
// the answer is ErrStale. A value outside the editor's limits is refused, naming the field.
// It returns the title's new revision.
func (d *DB) EditMetadata(ctx context.Context, publicID string, revision int64, edit MetadataEdit) (int64, error) {
	type textField struct {
		name, column string
		value        *string
		limit        int
		lines        bool
	}
	texts := []textField{{FieldTitle, "title", edit.Title, maxShortField, false}, {FieldSortTitle, "", edit.SortTitle, maxShortField, false},
		{FieldOriginalTitle, "original_title", edit.OriginalTitle, maxShortField, false}, {FieldSummary, "summary", edit.Summary, maxDescription, true},
		{FieldTagline, "tagline", edit.Tagline, maxShortField, false}, {FieldReleaseDate, "release_date", edit.ReleaseDate, 10, false},
		{FieldContentRating, "content_rating", edit.ContentRating, maxShortField, false},
		{FieldEdition, "edition", edit.Edition, maxShortField, false}}
	for i, f := range texts {
		if f.value == nil {
			continue
		}
		trimmed := strings.TrimSpace(*f.value)
		texts[i].value = &trimmed
		if err := checkText(f.name, trimmed, f.limit, f.lines); err != nil {
			return 0, err
		}
	}
	if edit.Title != nil && strings.TrimSpace(*edit.Title) == "" {
		return 0, invalid("%s: a title cannot be empty", FieldTitle)
	}
	publication, publicationOK := 0, true
	if edit.PublicationType != nil {
		publication, publicationOK = ParsePublication(*edit.PublicationType)
	}
	if !publicationOK {
		return 0, invalid("publicationType: book, magazine or newspaper")
	}
	if edit.Language != nil && *edit.Language != "" && !titleLanguage.MatchString(*edit.Language) {
		return 0, invalid("metadataLanguage: a language code, as fr or pt-BR")
	}
	if edit.Year != nil && (*edit.Year < 0 || *edit.Year > 9999) {
		return 0, invalid("%s: 0 to 9999", FieldYear)
	}
	if edit.Number != nil && (*edit.Number < 0 || *edit.Number > 99999) {
		return 0, invalid("%s: 0 to 99999", FieldNumber)
	}
	if edit.ReleaseDate != nil && strings.TrimSpace(*edit.ReleaseDate) != "" {
		if _, err := time.Parse("2006-01-02", strings.TrimSpace(*edit.ReleaseDate)); err != nil {
			return 0, invalid("%s: a real date, as YYYY-MM-DD", FieldReleaseDate)
		}
	}
	lists := map[string][]TagName{}
	for _, list := range editLists {
		names := list.value(&edit)
		if names == nil {
			continue
		}
		seen := map[string]bool{}
		tags := []TagName{}
		for _, name := range *names {
			name = strings.TrimSpace(name)
			if name == "" || seen[normTag(name)] {
				continue
			}
			seen[normTag(name)] = true
			if err := checkText(list.kind+"s", name, maxListEntryLen, false); err != nil {
				return 0, err
			}
			tags = append(tags, TagName{Kind: list.kind, Name: name})
		}
		if len(tags) > maxListEntries {
			return 0, invalid("%ss: at most %d entries", list.kind, maxListEntries)
		}
		lists[list.kind] = tags
	}
	var credits []ImportCredit
	var creditPeople []string
	if edit.Credits != nil {
		if len(*edit.Credits) > maxCredits {
			return 0, invalid("%s: at most %d entries", FieldCredits, maxCredits)
		}
		for _, c := range *edit.Credits {
			role, known := creditRoleByName[c.Role]
			name, character := strings.TrimSpace(c.Name), strings.TrimSpace(c.Character)
			switch {
			case !known:
				return 0, invalid("%s: %q is not a role", FieldCredits, c.Role)
			case c.Person == "" && name == "":
				return 0, invalid("%s: each line needs a person or a name", FieldCredits)
			}
			for _, text := range []string{name, character} {
				if err := checkText(FieldCredits, text, maxShortField, false); err != nil {
					return 0, err
				}
			}
			credits = append(credits, ImportCredit{Name: name, Role: role, Character: character})
			creditPeople = append(creditPeople, c.Person)
		}
	}
	known := map[string]bool{}
	for _, field := range LockableFields {
		known[field] = true
	}
	for _, field := range append(append([]string(nil), edit.Lock...), edit.Unlock...) {
		if !known[field] {
			return 0, invalid("%s: not a field that can be locked", field)
		}
	}

	var next int64
	priority := User
	if edit.JobID != 0 {
		priority = Background
	}
	err := d.write(ctx, priority, func(tx *sql.Tx) error {
		b := newBatchTx(tx)
		defer b.close()
		now := time.Now().UnixMilli()
		var id, library, current int64
		var title string
		var locked, local, language sql.NullString
		var root sql.NullInt64
		var match MatchState
		err := b.queryRow(`SELECT i.id, i.library_id, i.revision, i.title, i.locked_fields, i.local_fields, i.root_id, l.language, i.match_state FROM items i
			JOIN libraries l ON l.id = i.library_id WHERE i.public_id = ?`, publicID).Scan(&id, &library, &current, &title, &locked, &local, &root, &language, &match)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if current != revision {
			return ErrStale
		}
		if err := metadataJobItem(tx, edit.JobID, id); err != nil {
			return err
		}
		if err := remember(b, id, HistoryFields, now); err != nil {
			return err
		}
		locks := fieldSet(locked)
		sortLocked := locks[FieldSortTitle] // a sort title a person set does not follow a new title
		// What this edit sets is a person's from now on, whatever gave it before. A field that
		// is only locked or unlocked keeps its source.
		sources := fieldSources(local)
		sets, args := "updated_at = ?, revision = revision + 1", []any{now}
		// A value the provider gave that this edit replaces is kept beside the field, so the
		// editor can offer it again ("Use it"); a field taken from the provider drops it.
		provided := map[string]bool{}
		for _, f := range edit.Provided {
			provided[f] = true
		}
		extra := "ifnull(extra, '{}')"
		var extraArgs []any
		columns := map[string]string{FieldTitle: "title", FieldOriginalTitle: "original_title", FieldSummary: "summary", FieldTagline: "tagline",
			FieldYear: "year", FieldReleaseDate: "release_date", FieldContentRating: "content_rating"}
		edited := map[string]bool{FieldYear: edit.Year != nil}
		for _, f := range texts {
			edited[f.name] = f.value != nil
		}
		for _, f := range providerValueFields {
			switch {
			case provided[f]:
				extra, extraArgs = "json_remove("+extra+", ?)", append(extraArgs, "$.provider."+f)
			case edited[f] && sources[f] == "" && (match == MatchFound || match == MatchChosen):
				extra, extraArgs = "json_set("+extra+", ?, "+columns[f]+")", append(extraArgs, "$.provider."+f)
			}
		}
		if len(extraArgs) > 0 {
			sets += ", extra = " + extra
			args = append(args, extraArgs...)
		}
		for _, f := range texts {
			if f.value == nil {
				continue
			}
			locks[f.name], sources[f.name] = true, SourceEdit
			if f.column != "" {
				sets += ", " + f.column + " = ?"
				args = append(args, nz(*f.value))
			}
		}
		if edit.Title != nil {
			title = strings.TrimSpace(*edit.Title)
		}
		if edit.SortTitle != nil || edit.Title != nil && !sortLocked {
			explicit := ""
			if edit.SortTitle != nil {
				explicit = strings.TrimSpace(*edit.SortTitle)
			}
			sets += ", sort_title = ?"
			args = append(args, sorttext.Key(title, explicit, language.String))
			if err := b.ownSortTitle(id, explicit); err != nil {
				return err
			}
		}
		if edit.PublicationType != nil {
			locks[FieldPublicationType], sources[FieldPublicationType] = true, SourceEdit
			sets += ", publication = ?"
			args = append(args, publication)
		}
		if edit.Year != nil {
			locks[FieldYear], sources[FieldYear] = true, SourceEdit
			sets += ", year = ?"
			args = append(args, nz(*edit.Year))
		}
		if edit.Number != nil {
			var kind ItemKind
			if err := b.queryRow(`SELECT kind FROM items WHERE id = ?`, id).Scan(&kind); err != nil {
				return err
			}
			if kind != KindBook && kind != KindAudiobook && kind != KindComic && kind != KindIssue {
				return invalid("%s: only a book, audiobook, comic or issue has a number set by hand", FieldNumber)
			}
			locks[FieldNumber], sources[FieldNumber] = true, SourceEdit
			sets += ", index_number = ?"
			args = append(args, nz(*edit.Number))
		}
		var age *int
		if edit.ContentRating != nil {
			// The rating's age follows the rating: it decides who may see the title.
			if n, ok := contentrating.Age(*edit.ContentRating); ok {
				age = &n
			}
			if strings.TrimSpace(*edit.ContentRating) == "" && root.Valid {
				// An episode with no rating of its own uses its show's.
				sets += ", rating_age = (SELECT r.rating_age FROM items r WHERE r.id = ?)"
				args = append(args, root.Int64)
			} else {
				sets += ", rating_age = ?"
				args = append(args, age)
			}
		}
		for _, list := range editLists {
			if _, given := lists[list.kind]; given && list.field != "" {
				locks[list.field], sources[list.field] = true, SourceEdit
			}
		}
		if edit.Credits != nil {
			locks[FieldCredits], sources[FieldCredits] = true, SourceEdit
		}
		if edit.UnlockAll {
			locks = map[string]bool{}
		}
		if edit.LockAll {
			for _, field := range LockableFields {
				locks[field] = true
			}
		}
		for _, field := range edit.Lock {
			locks[field] = true
		}
		for _, field := range edit.Unlock {
			delete(locks, field)
		}
		for field := range provided {
			delete(locks, field)
			delete(sources, field)
		}
		// A language choice has no provider field to protect; drop a previous language lock too.
		delete(locks, "language")
		delete(sources, "language")
		sets += ", locked_fields = ?, local_fields = ?"
		args = append(args, fieldList(sortedFields(locks)), sourceJSON(sources))
		if _, err := b.exec(`UPDATE items SET `+sets+` WHERE id = ?`, append(args, id)...); err != nil {
			return err
		}
		if edit.Language != nil {
			var kind ItemKind
			if err := b.queryRow(`SELECT kind FROM items WHERE id = ?`, id).Scan(&kind); err != nil {
				return err
			}
			if kind != KindMovie && kind != KindShow {
				return invalid("metadataLanguage: only a film or a show has its own metadata language")
			}
			// Due at once, so the title's details come in its own language without waiting.
			if _, err := b.exec(`UPDATE items SET extra = CASE WHEN ?1 = '' THEN json_remove(ifnull(extra, '{}'), '$.language')
				ELSE json_set(ifnull(extra, '{}'), '$.language', ?1) END, refresh_due = 0 WHERE id = ?2`, *edit.Language, id); err != nil {
				return err
			}
		}
		if edit.ContentRating != nil && !root.Valid {
			if _, err := b.exec(`UPDATE items SET rating_age = ? WHERE root_id = ? AND content_rating IS NULL`, age, id); err != nil {
				return err
			}
		}
		im := &importer{batchTx: b, now: now, tags: map[TagName]int64{}, people: map[string]int64{}}
		for kind, tags := range lists {
			if _, err := b.exec(`DELETE FROM item_tags WHERE item_id = ? AND tag_id IN (SELECT id FROM tags WHERE kind = ?)`, id, kind); err != nil {
				return err
			}
			for _, tag := range tags {
				tagID, err := im.tagID(tag)
				if err != nil {
					return err
				}
				if err := b.tagItem(id, tagID); err != nil {
					return err
				}
			}
		}
		// A label put on or taken off covers the title and everything under it, and changes what
		// a profile that blocks it sees under the title's season and show.
		if edit.Labels != nil {
			if err := b.labelsChanged(id); err != nil {
				return err
			}
			holders, err := holdersAround(b, id)
			if err != nil {
				return err
			}
			b.leavesChanged(holders...)
		}
		if edit.Credits != nil {
			if _, err := b.exec(`DELETE FROM credits WHERE item_id = ?`, id); err != nil {
				return err
			}
			for position, credit := range credits {
				var personID int64
				if creditPeople[position] != "" {
					if err := b.queryRow(`SELECT id, name FROM people WHERE public_id = ?`, creditPeople[position]).Scan(&personID, &credit.Name); errors.Is(err, sql.ErrNoRows) {
						return invalid("%s: no such person", FieldCredits)
					} else if err != nil {
						return err
					}
				} else if personID, err = im.personID(credit); err != nil {
					return err
				}
				if err := b.insertCredit(id, position, personID, credit.Role, credit.Character); err != nil {
					return err
				}
			}
		}
		if edit.ContentRating != nil {
			// The rating changed, on the title and on what is under it that has none of its
			// own: the copies of it elsewhere follow in this transaction, after the tags.
			if err := b.ratingChanged(id); err != nil {
				return err
			}
		}
		if err := rememberAfter(b, id); err != nil {
			return err
		}
		// The watched marks of the shows, seasons and albums a rating or a label changed under.
		if err := b.settleWatchedForAll(now); err != nil {
			return err
		}
		next = current + 1
		return appendChange(tx, Change{At: now, Topic: TopicItem, Op: OpUpdated, RefID: id, LibraryID: library})
	})
	return next, err
}

// RefreshItem is a matched title due to have its provider asked again.
type RefreshItem struct {
	ID          int64
	Kind        ItemKind
	RefreshedAt int64
	AddedAt     int64
	Continuing  bool         // a show that has not ended
	Due         int64        // when it is due a refresh: DueForRefresh's order
	ExternalIDs []ExternalID // filled by RefreshTarget; ToRefresh leaves it for ExternalIDs to answer
	Match       MatchState   // whether the server or a person chose its match
	Language    string       // the title's own metadata language; "" for its library's
}

// ToRefresh lists a library's matched top-level titles that were last refreshed at or before the
// given time, oldest first, a page at a time: pass the last line of one page to get the next.
// It reads along the items_to_refresh index.
func (d *DB) ToRefresh(ctx context.Context, libraryID, before int64, after *RefreshItem, limit int) ([]RefreshItem, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	where, args := `library_id = ? AND match_state IN (1, 2) AND (parent_id IS NULL OR kind = 6) AND refreshed_at <= ?`, []any{libraryID, before}
	if after != nil {
		where += ` AND (refreshed_at, id) > (?, ?)`
		args = append(args, after.RefreshedAt, after.ID)
	}
	items, err := queryAll(ctx, tx, `SELECT id, kind, refreshed_at, added_at, ifnull(extra ->> '$.continuing', 0), match_state,
		ifnull(extra ->> '$.language', '') FROM items WHERE `+where+`
		ORDER BY refreshed_at, id LIMIT ?`, append(args, limit),
		func(r *RefreshItem) []any {
			return []any{&r.ID, &r.Kind, &r.RefreshedAt, &r.AddedAt, &r.Continuing, &r.Match, &r.Language}
		})
	if err != nil {
		return nil, err
	}
	return items, nil
}

// RefreshTarget returns one title for a refresh a person asked for.
func (d *DB) RefreshTarget(ctx context.Context, publicID string) (RefreshItem, int64, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return RefreshItem{}, 0, err
	}
	defer tx.Rollback()
	var r RefreshItem
	var library int64
	err = tx.QueryRowContext(ctx, `SELECT id, kind, ifnull(refreshed_at, 0), added_at, library_id, match_state, ifnull(extra ->> '$.language', '') FROM items
		WHERE public_id = ?`, publicID).Scan(&r.ID, &r.Kind, &r.RefreshedAt, &r.AddedAt, &library, &r.Match, &r.Language)
	if errors.Is(err, sql.ErrNoRows) {
		return r, 0, ErrNotFound
	}
	if err != nil {
		return r, 0, err
	}
	r.ExternalIDs, err = queryAll(ctx, tx, `SELECT provider, external_id FROM item_external_ids WHERE item_id = ?`, []any{r.ID},
		func(e *ExternalID) []any { return []any{&e.Provider, &e.ID} })
	return r, library, err
}

// MarkRefreshed records that a provider was asked about a title and had nothing to say (it no
// longer knows the title), so it is not asked again until the title is next due.
func (d *DB) MarkRefreshed(ctx context.Context, p Priority, itemID int64) error {
	return d.markRefreshed(ctx, p, itemID, 0)
}

// MarkJobRefreshed records a completed local read or empty provider answer and clears the job's earlier failure.
func (d *DB) MarkJobRefreshed(ctx context.Context, jobID, itemID int64) error {
	return d.markRefreshed(ctx, Background, itemID, jobID)
}

func (d *DB) markRefreshed(ctx context.Context, p Priority, itemID, jobID int64) error {
	return d.write(ctx, p, func(tx *sql.Tx) error {
		if err := metadataJobItem(tx, jobID, itemID); err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		if _, err := tx.Exec(`UPDATE items SET refreshed_at = ? WHERE id = ?`, now, itemID); err != nil {
			return err
		}
		b := newBatchTx(tx)
		defer b.close()
		return b.scheduleRefresh(itemID, now)
	})
}

// ExternalIDs returns a title's ids at providers.
func (d *DB) ExternalIDs(ctx context.Context, itemID int64) ([]ExternalID, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	return queryAll(ctx, tx, `SELECT provider, external_id FROM item_external_ids WHERE item_id = ?`, []any{itemID},
		func(e *ExternalID) []any { return []any{&e.Provider, &e.ID} })
}

// creditRoleByName reads a role as the editor names it.
var creditRoleByName = func() map[string]CreditRole {
	out := map[string]CreditRole{}
	for role, name := range creditRoleNames {
		out[name] = role
	}
	return out
}()

// titleLanguage is a metadata language a title can have: a language code, with a region.
var titleLanguage = regexp.MustCompile(`^[a-z]{2,3}(-[A-Z]{2})?$`)
