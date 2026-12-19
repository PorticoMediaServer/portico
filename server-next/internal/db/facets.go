package db

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/sorttext"
)

// Facets a list can be counted by.
const (
	FacetGenre      = "genre"
	FacetStudio     = "studio"
	FacetNetwork    = "network"
	FacetLabel      = "label"
	FacetYear       = "year"   // counted by decade
	FacetDecade     = "decade" // the same as FacetYear
	FacetRating     = "contentRating"
	FacetResolution = "resolution"
	// The years and the days a series' issues came out in, by their own dates: a magazine's
	// years and a newspaper's calendar (with released= for one month).
	FacetIssueYear = "issueYear"
	FacetIssueDay  = "issueDay"
	// FacetLetter is the letter rail: the first letter of every title in the list, in title
	// order, "#" for digits and symbols, each with how many titles begin with it. A letter's
	// position in the list sorted by title is the sum of the counts before it.
	FacetLetter = "letter"
)

// maxLetters bounds the letter rail of a library in a script with thousands of first characters.
const maxLetters = 500

// FacetValue is one choice of a filter and how many items of the list it would leave.
type FacetValue struct {
	// Value is what to send back as the filter of the same name: a tag's public id,
	// "1990..1999" for the year filter, "PG-13", "4k".
	Value string
	Label string
	Count int
}

var facetTagKinds = map[string]string{FacetGenre: TagGenre, FacetStudio: TagStudio, FacetNetwork: TagNetwork, FacetLabel: TagLabel}

// Facets counts the choices of one filter over the list q describes (its sort, cursor and
// limit are ignored). Unless the list is a whole library and kind it reads every row of that
// list, so a client asks for it when someone opens the filter, not with every page.
func (d *DB) Facets(ctx context.Context, v Viewer, q ItemQuery, facet string) ([]FacetValue, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	if q.homeOnly && q.Library == "" {
		if acc, err = acc.forHome(ctx, tx); err != nil {
			return nil, err
		}
	}
	// A facet's own filter does not narrow it: with "Drama" chosen, the genre list still
	// shows what choosing "Comedy" instead would give.
	// A tag that is all that says which list this is stays: a genre's own page is still that
	// genre's list.
	placed := q.Library != "" || q.Parent != "" || q.Person != "" || q.Favorite != nil && *q.Favorite || q.InList != nil && *q.InList
	switch {
	case facet == FacetDecade:
		q.YearFrom, q.YearTo = 0, 0
	case facet == FacetResolution:
		q.Resolution = ""
	case facet == FacetGenre && placed:
		q.Genre = ""
	}
	if kind, ok := facetTagKinds[facet]; ok && q.Tag != "" && placed {
		var same bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM tags WHERE public_id = ? AND kind = ?)`, q.Tag, kind).Scan(&same); err != nil {
			return nil, err
		}
		if same {
			q.Tag = ""
		}
	}
	// A filter's own choices are counted under the other filters in use, not under itself:
	// choosing Drama must not empty the list of genres.
	if facet == FacetDecade {
		facet = FacetYear
	}
	own := facet
	q.Conditions = slices.DeleteFunc(slices.Clone(q.Conditions), func(c Condition) bool { return c.Field == own })
	w := newQuery(v)
	if found, err := q.filters(ctx, tx, w, acc); err != nil || !found {
		return nil, err
	}
	from, where := w.countFrom, w.countWhere(true)
	var query string
	switch facet {
	case FacetLetter:
		return letters(ctx, tx, w)
	case FacetGenre, FacetStudio, FacetNetwork, FacetLabel:
		// A tag counts once for an item that carries it or whose title does. Something under
		// a title counts for the title's tags unless it has the tag itself.
		under := len(q.Kinds) == 0 || slices.ContainsFunc(q.Kinds, func(k ItemKind) bool { return !k.TopLevel() })
		// byRow counts row by row: each row of the list costs a look in the tag table's key.
		// CROSS JOIN makes SQLite read the list and look each row's tags up, not read every
		// tag in the database and look each item up.
		byRow := func(sign, where string) string {
			counts := fmt.Sprintf(`SELECT it.tag_id AS tag, %scount(*) AS n FROM %s CROSS JOIN item_tags it ON it.item_id = i.id WHERE %s GROUP BY 1`, sign, from, where)
			if under {
				// On Home's cross-library rows, albums are the only items that inherit tags from a
				// root item; restricting branch two to albums skips table lookups for top-level kinds.
				rootFilter := ""
				if q.homeRecent && len(q.Kinds) == 0 {
					rootFilter = fmt.Sprintf(" AND i.kind = %d", KindAlbum)
				}
				counts += fmt.Sprintf(` UNION ALL SELECT it.tag_id, %scount(*) FROM %s CROSS JOIN item_tags it ON it.item_id = i.root_id WHERE %s%s
					AND NOT EXISTS (SELECT 1 FROM item_tags o WHERE o.item_id = i.id AND o.tag_id = it.tag_id) GROUP BY 1`, sign, from, where, rootFilter)
			}
			return counts
		}
		counts := byRow("", where)
		if w.whole {
			// A whole library and kind reads no row of the list. For each tag of the facet's
			// kind, the items that carry it are counted from item_tags' own index, and what
			// sits under a title that carries it from the index of a title's descendants.
			// Both indexes hold each item's rating, so a rating limit is checked there too.
			// What a blocked label hides is few: those rows are counted one by one and
			// taken away.
			own := fmt.Sprintf(`(SELECT count(*) FROM item_tags it WHERE it.library_id = %d AND it.kind IN %s AND it.tag_id = t.id%s)`,
				w.library, w.kinds, acc.rated("it", ""))
			n := own
			if under {
				// What is under a title that carries the tag counts too, unless it carries the
				// tag itself and was counted already. When nothing of these kinds carries the
				// tag itself, as with episodes, that needs no look at each one: the run of
				// each title's descendants in the index is simply counted.
				below := fmt.Sprintf(`SELECT count(*) FROM item_tags h CROSS JOIN items d ON d.root_id = h.item_id
					WHERE h.tag_id = t.id AND h.library_id = %d AND d.kind IN %s%s`, w.library, w.kinds, acc.rated("d", ""))
				tagged := fmt.Sprintf(`EXISTS (SELECT 1 FROM item_tags it WHERE it.library_id = %d AND it.kind IN %s AND it.tag_id = t.id)`, w.library, w.kinds)
				n = fmt.Sprintf(`%s + CASE WHEN %s THEN (%s AND NOT EXISTS (SELECT 1 FROM item_tags o WHERE o.item_id = d.id AND o.tag_id = h.tag_id))
					ELSE (%s) END`, own, tagged, below, below)
			}
			counts = fmt.Sprintf(`SELECT t.id AS tag, %s AS n FROM tags t WHERE t.kind = '%s'`, n, facetTagKinds[facet])
			if len(acc.blockedTags) > 0 {
				counts += ` UNION ALL ` + byRow("-", `i.id IN (`+acc.blockedIDs(w.library, w.kinds)+`)`+acc.rated("i", ""))
			}
			// So are the shows or albums left with nothing under them the profile may see, once
			// each: one a blocked label covers was taken away just above.
			if w.emptied != "" {
				emptied := `i.id IN (` + w.emptied + `)` + acc.rated("i", "")
				if len(acc.blockedTags) > 0 {
					emptied += ` AND i.id NOT IN (` + acc.blockedIDs(w.library, w.kinds) + `)`
				}
				counts += ` UNION ALL ` + byRow("-", emptied)
			}
		}
		// The tags are named only after counting, and at most 200 are returned. MATERIALIZED
		// has the counting done once; left to itself SQLite folds it into the outer statement
		// and counts again for the HAVING and for the ORDER BY. CROSS JOIN drives from c so
		// SQLite looks each tag up by its primary key instead of building an automatic index.
		query = fmt.Sprintf(`WITH c(tag, n) AS MATERIALIZED (%s) SELECT t.public_id, t.name, sum(c.n) FROM c
			CROSS JOIN tags t ON t.id = c.tag WHERE t.kind = '%s'
			GROUP BY t.id HAVING sum(c.n) > 0 ORDER BY 3 DESC, t.norm_name LIMIT 200`, counts, facetTagKinds[facet])
	case FacetYear:
		query = fmt.Sprintf(`SELECT (i.year / 10 * 10) || '..' || (i.year / 10 * 10 + 9), (i.year / 10 * 10) || 's', count(*) FROM %s
			WHERE %s AND i.year IS NOT NULL GROUP BY 1 ORDER BY 1 DESC`, from, where)
	case FacetRating:
		// Grouped in the order of the content-rating index, which a whole library is counted
		// from alone; the few ratings are put in order here, the most used first.
		values, err := queryAll(ctx, tx, fmt.Sprintf(`SELECT i.content_rating, i.content_rating, count(*) FROM %s
			WHERE %s AND i.content_rating IS NOT NULL GROUP BY 1`, from, where), w.args, func(f *FacetValue) []any { return []any{&f.Value, &f.Label, &f.Count} })
		slices.SortStableFunc(values, func(a, b FacetValue) int { return cmp.Or(cmp.Compare(b.Count, a.Count), cmp.Compare(a.Value, b.Value)) })
		return values, err
	case FacetResolution:
		return resolutionCounts(ctx, tx, w, from, where)
	case FacetIssueYear, FacetIssueDay:
		width := map[string]int{FacetIssueYear: 4, FacetIssueDay: 10}[facet]
		query = fmt.Sprintf(`SELECT substr(i.release_date, 1, %d), substr(i.release_date, 1, %d), count(*) FROM %s
			WHERE %s AND length(i.release_date) >= %d GROUP BY 1 ORDER BY 1 DESC`, width, width, from, where, width)
	default:
		return nil, invalid("This list has no choices to count for that.")
	}
	return queryAll(ctx, tx, query, w.args, func(f *FacetValue) []any { return []any{&f.Value, &f.Label, &f.Count} })
}

// letters reads the letter rail of a list. When the title index can walk the list in sort
// order, it seeks the first title at or after each character and counts its range so it reads
// each index entry once without sorting. Otherwise it groups by first character in one pass
// rather than repeating a full scan per letter.
func letters(ctx context.Context, tx *sql.Tx, w *query) ([]FacetValue, error) {
	if w.from != "items i" || w.library == 0 || w.kinds == "" || strings.Contains(w.kinds, ",") {
		type bucket struct {
			first string
			count int
		}
		rows, err := queryAll(ctx, tx, `SELECT substr(i.sort_title, 1, 1), count(*) FROM `+w.from+` WHERE `+w.pageWhere()+` GROUP BY 1 ORDER BY 1`, w.args,
			func(b *bucket) []any { return []any{&b.first, &b.count} })
		if err != nil {
			return nil, err
		}
		var out []FacetValue
		for _, b := range rows {
			label := "#"
			if b.first != "" {
				label = sorttext.Letter(b.first)
			}
			if n := len(out); n > 0 && out[n-1].Value == label {
				out[n-1].Count += b.count
			} else if len(out) < maxLetters {
				out = append(out, FacetValue{Value: label, Count: b.count})
			} else {
				break
			}
		}
		return out, nil
	}
	var out []FacetValue
	args := append(append([]any(nil), w.args...), nil, nil)
	from, until := &args[len(args)-2], &args[len(args)-1]
	*from = sql.Named("letter_from", "")
	for len(out) < maxLetters {
		var first string
		err := tx.QueryRowContext(ctx, `SELECT i.sort_title FROM `+w.from+` WHERE `+w.pageWhere()+` AND i.sort_title >= @letter_from
			ORDER BY i.sort_title LIMIT 1`, args[:len(args)-1]...).Scan(&first)
		if errors.Is(err, sql.ErrNoRows) {
			break
		}
		if err != nil {
			return nil, err
		}
		// The end of this character's titles is the next character. A title with no sort
		// text at all is counted with the symbols.
		label, next := "#", "\x00"
		for _, r := range first {
			label, next = sorttext.Letter(string(r)), string(r+1)
			if r+1 >= 0xD800 && r+1 <= 0xDFFF {
				next = "\uE000"
			}
			break
		}
		*from, *until = sql.Named("letter_from", first), sql.Named("letter_until", next)
		var count int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM `+w.from+` WHERE `+w.pageWhere()+` AND i.sort_title >= @letter_from
			AND i.sort_title < @letter_until`, args...).Scan(&count); err != nil {
			return nil, err
		}
		if n := len(out); n > 0 && out[n-1].Value == label {
			out[n-1].Count += count // digits and symbols are several characters and one "#"
		} else {
			out = append(out, FacetValue{Value: label, Count: count})
		}
		*from = sql.Named("letter_from", next)
	}
	return out, nil
}

// RelatedBundle holds all groups served by GET /v1/items/{id}/related, loaded in a single
// read transaction for ordinary movies, shows, and audiobooks.
type RelatedBundle struct {
	Relations      map[RelationKind][]Item
	MoreLikeThis   ItemPage
	TitleRows      []TitleRow
	MoreAudiobooks []Item
}

// ItemRelated reads item relations, more-like-this, cast/creator/genre rows, and more
// audiobooks for one item in a single read transaction whenever possible.
func (d *DB) ItemRelated(ctx context.Context, v Viewer, itemID string, limit int) (RelatedBundle, error) {
	var out RelatedBundle
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return out, err
	}
	var id, libraryID int64
	var kind ItemKind
	err = tx.QueryRowContext(ctx, `SELECT i.id, i.kind, i.library_id FROM items i WHERE i.public_id = ? AND `+acc.visible("i"), itemID).
		Scan(&id, &kind, &libraryID)
	if errors.Is(err, sql.ErrNoRows) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	out.Relations, err = relatedInTx(ctx, tx, v, acc, id)
	if err != nil {
		return out, err
	}
	if kind == KindMovie || kind == KindShow {
		out.TitleRows, err = titleRowsInTx(ctx, tx, v, acc, id, kind, libraryID)
		if err != nil {
			return out, err
		}
	}
	if kind == KindAudiobook {
		out.MoreAudiobooks, err = moreAudiobooksInTx(ctx, tx, v, acc, id, libraryID)
		if err != nil {
			return out, err
		}
	}
	needSeparateMoreLikeThis := false
	switch kind {
	case KindCollection:
		needSeparateMoreLikeThis = true
	case KindMovie, KindShow:
		enhanced, err := d.hasSimilarTitlesInTx(ctx, tx, id, kind)
		if err != nil {
			return out, err
		}
		if enhanced {
			needSeparateMoreLikeThis = true
		} else {
			out.MoreLikeThis, err = localSimilarPageInTx(ctx, tx, v, acc, id, kind, nil, limit)
			if err != nil {
				return out, err
			}
		}
	default:
		out.MoreLikeThis = ItemPage{Items: []Item{}}
	}
	if needSeparateMoreLikeThis {
		tx.Rollback()
		out.MoreLikeThis, err = d.MoreLikeThisPage(ctx, v, itemID, "", limit)
		if err != nil {
			return out, err
		}
	}
	return out, nil
}

// Related lists the items tied to one item by a relation, such as the films of a collection or
// the extras of a film, in the relation's own order. Only items the viewer may see are listed.
func (d *DB) Related(ctx context.Context, v Viewer, itemID string) (map[RelationKind][]Item, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	var id int64
	err = tx.QueryRowContext(ctx, `SELECT i.id FROM items i WHERE i.public_id = ? AND `+acc.visible("i"), itemID).Scan(&id)
	if err == sql.ErrNoRows {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return relatedInTx(ctx, tx, v, acc, id)
}

func relatedInTx(ctx context.Context, tx *sql.Tx, v Viewer, acc access, id int64) (map[RelationKind][]Item, error) {
	args := append(v.args(), sql.Named("item_id", id))
	rows, err := tx.QueryContext(ctx, `SELECT r.kind, `+itemColumns(acc)+` FROM item_relations r CROSS JOIN items i ON i.id = r.related_item_id
		LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id
		WHERE r.item_id = @item_id AND `+acc.visible("i")+`
		ORDER BY r.kind, r.position, `+volumeOrder+` LIMIT 500`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var kinds []RelationKind
	var items []Item
	for rows.Next() {
		var kind RelationKind
		var it Item
		dest := append([]any{&kind}, it.dest()...)
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		kinds, items = append(kinds, kind), append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := loadImages(ctx, tx, items); err != nil {
		return nil, err
	}
	if err := loadLeafCounts(ctx, tx, v, acc, items); err != nil {
		return nil, err
	}
	out := map[RelationKind][]Item{}
	for n, it := range items {
		out[kinds[n]] = append(out[kinds[n]], it)
	}
	return out, nil
}

// resolutionCounts counts a list's titles under each resolution they have a version in, as
// the filter matches them. Each title carries the classes of its versions (items.resolutions,
// kept by versionsChanged), so the count reads no version: a whole library and kind is added up
// from the resolution index alone, where joining every title to its versions and sorting the
// pairs read a hundred thousand version rows to open the filter.
func resolutionCounts(ctx context.Context, tx *sql.Tx, w *query, from, where string) ([]FacetValue, error) {
	if w.whole && from == "items i" {
		from = "items i INDEXED BY items_by_resolution"
	}
	var counts [4]sql.NullInt64
	err := tx.QueryRowContext(ctx, `SELECT sum(i.resolutions & 8 <> 0), sum(i.resolutions & 4 <> 0), sum(i.resolutions & 2 <> 0),
		sum(i.resolutions & 1 <> 0) FROM `+from+` WHERE `+where, w.args...).Scan(&counts[0], &counts[1], &counts[2], &counts[3])
	if err != nil {
		return nil, err
	}
	var out []FacetValue
	for n, class := range []FacetValue{{Value: "4k", Label: "4K"}, {Value: "1080p", Label: "1080p"}, {Value: "720p", Label: "720p"}, {Value: "sd", Label: "SD"}} {
		if class.Count = int(counts[n].Int64); class.Count > 0 {
			out = append(out, class)
		}
	}
	return out, nil
}
