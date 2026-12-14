package db

import (
	"cmp"
	"context"
	"database/sql"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/sorttext"
)

// canonicalIdentity holds the facts used to recognize two copies of the same
// title across libraries (for example Films and 4K Movies): external provider
// IDs first, with a (kind, normalized title, year[, root]) fallback when no
// external IDs match or conflict.
type canonicalIdentity struct {
	itemID    int64
	kind      ItemKind
	normTitle string
	year      int
	normRoot  string
	extIDs    map[string]string
}

type canonicalExtKey struct {
	kind     ItemKind
	provider string
	id       string
}

type canonicalFallbackKey struct {
	kind      ItemKind
	normTitle string
	year      int
	normRoot  string
}

var canonicalQuoteReplacer = strings.NewReplacer(
	"’", "'",
	"‘", "'",
	"“", `"`,
	"”", `"`,
)

func normalizeCanonicalTitle(title string) string {
	folded := canonicalQuoteReplacer.Replace(sorttext.Fold(title))
	return strings.Join(strings.Fields(folded), " ")
}

func canonicalRootTitle(kind ItemKind, rootTitle string) string {
	switch kind {
	case KindAlbum, KindTrack, KindEpisode, KindIssue:
		return normalizeCanonicalTitle(rootTitle)
	default:
		return ""
	}
}

func normalizeExternalID(provider, id string) (string, string, bool) {
	p := strings.ToLower(strings.TrimSpace(provider))
	v := strings.ToLower(strings.TrimSpace(id))
	if p == "" || v == "" {
		return "", "", false
	}
	return p, v, true
}

func (c canonicalIdentity) fallbackKey() (canonicalFallbackKey, bool) {
	if c.year <= 0 || c.normTitle == "" {
		return canonicalFallbackKey{}, false
	}
	return canonicalFallbackKey{
		kind:      c.kind,
		normTitle: c.normTitle,
		year:      c.year,
		normRoot:  c.normRoot,
	}, true
}

// sameCanonicalTitle reports whether two items represent the same canonical
// title. Shared provider IDs (scoped by kind) win; conflicting IDs for the same
// provider prove two titles are distinct even if their title and year match;
// otherwise identical (kind, normalized title, year[, root]) with a known year
// collapses copies. Undated titles are never merged by name alone.
func sameCanonicalTitle(a, b canonicalIdentity) bool {
	if a.itemID == b.itemID {
		return true
	}
	if a.kind != b.kind {
		return false
	}
	matched, conflict := false, false
	for provider, idA := range a.extIDs {
		if idB, ok := b.extIDs[provider]; ok {
			if idA == idB {
				matched = true
			} else {
				conflict = true
			}
		}
	}
	if matched {
		return true
	}
	if conflict {
		return false
	}
	fbA, okA := a.fallbackKey()
	fbB, okB := b.fallbackKey()
	return okA && okB && fbA == fbB
}

type canonicalSet struct {
	byExt      map[canonicalExtKey]bool
	byFallback map[canonicalFallbackKey][]canonicalIdentity
}

func newCanonicalSet() *canonicalSet {
	return &canonicalSet{
		byExt:      map[canonicalExtKey]bool{},
		byFallback: map[canonicalFallbackKey][]canonicalIdentity{},
	}
}

func (s *canonicalSet) seen(id canonicalIdentity) bool {
	for provider, ext := range id.extIDs {
		if s.byExt[canonicalExtKey{kind: id.kind, provider: provider, id: ext}] {
			return true
		}
	}
	if fb, ok := id.fallbackKey(); ok {
		for _, prev := range s.byFallback[fb] {
			if sameCanonicalTitle(prev, id) {
				return true
			}
		}
	}
	return false
}

func (s *canonicalSet) add(id canonicalIdentity) {
	for provider, ext := range id.extIDs {
		s.byExt[canonicalExtKey{kind: id.kind, provider: provider, id: ext}] = true
	}
	if fb, ok := id.fallbackKey(); ok {
		s.byFallback[fb] = append(s.byFallback[fb], id)
	}
}

// addIfNew marks id as seen and returns true if no canonical copy was already
// present. When a duplicate matches via fallback and carries additional
// external IDs, those non-conflicting external IDs are also recorded so
// transitive copies (for example a localized title sharing that TMDB ID) are
// deduplicated too.
func (s *canonicalSet) addIfNew(id canonicalIdentity) bool {
	if s.seen(id) {
		for provider, ext := range id.extIDs {
			s.byExt[canonicalExtKey{kind: id.kind, provider: provider, id: ext}] = true
		}
		return false
	}
	s.add(id)
	return true
}

func loadExternalIDsFor(ctx context.Context, tx *sql.Tx, itemIDs []int64) (map[int64]map[string]string, error) {
	out := make(map[int64]map[string]string, len(itemIDs))
	if len(itemIDs) == 0 {
		return out, nil
	}
	const chunkSize = 2000
	type row struct {
		itemID   int64
		provider string
		extID    string
	}
	for start := 0; start < len(itemIDs); start += chunkSize {
		part := itemIDs[start:min(start+chunkSize, len(itemIDs))]
		rows, err := queryAll(ctx, tx, `SELECT x.item_id, x.provider, x.external_id FROM json_each(@ids) j CROSS JOIN item_external_ids x ON x.item_id = j.value`,
			[]any{sql.Named("ids", encodeInt64s(part))}, func(r *row) []any { return []any{&r.itemID, &r.provider, &r.extID} })
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			p, v, ok := normalizeExternalID(r.provider, r.extID)
			if !ok {
				continue
			}
			m := out[r.itemID]
			if m == nil {
				m = map[string]string{}
				out[r.itemID] = m
			}
			m[p] = v
		}
	}
	return out, nil
}

func loadCanonicalIdentitiesForItems(ctx context.Context, tx *sql.Tx, items []Item) (map[int64]canonicalIdentity, error) {
	out := make(map[int64]canonicalIdentity, len(items))
	if len(items) == 0 {
		return out, nil
	}
	idList := make([]int64, len(items))
	for n, it := range items {
		idList[n] = it.ID
	}
	extByID, err := loadExternalIDsFor(ctx, tx, idList)
	if err != nil {
		return nil, err
	}
	for _, it := range items {
		out[it.ID] = canonicalIdentity{
			itemID:    it.ID,
			kind:      it.Kind,
			normTitle: normalizeCanonicalTitle(it.Title),
			year:      it.Year,
			normRoot:  canonicalRootTitle(it.Kind, it.RootTitle),
			extIDs:    extByID[it.ID],
		}
	}
	return out, nil
}

const canonicalRootSQL = `CASE WHEN i.kind IN (4,6,7,11) THEN ifnull((SELECT r.title FROM items r WHERE r.id = i.root_id), '') ELSE '' END`

func loadCanonicalIdentitiesByID(ctx context.Context, tx *sql.Tx, itemIDs []int64) (map[int64]canonicalIdentity, error) {
	out := make(map[int64]canonicalIdentity, len(itemIDs))
	if len(itemIDs) == 0 {
		return out, nil
	}
	extByID, err := loadExternalIDsFor(ctx, tx, itemIDs)
	if err != nil {
		return nil, err
	}
	const chunkSize = 2000
	type meta struct {
		id        int64
		kind      ItemKind
		title     string
		year      int
		rootTitle string
	}
	for start := 0; start < len(itemIDs); start += chunkSize {
		part := itemIDs[start:min(start+chunkSize, len(itemIDs))]
		rows, err := queryAll(ctx, tx, `SELECT i.id, i.kind, i.title, ifnull(i.year, 0), `+canonicalRootSQL+` FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value`,
			[]any{sql.Named("ids", encodeInt64s(part))}, func(m *meta) []any { return []any{&m.id, &m.kind, &m.title, &m.year, &m.rootTitle} })
		if err != nil {
			return nil, err
		}
		for _, m := range rows {
			out[m.id] = canonicalIdentity{
				itemID:    m.id,
				kind:      m.kind,
				normTitle: normalizeCanonicalTitle(m.title),
				year:      m.year,
				normRoot:  canonicalRootTitle(m.kind, m.rootTitle),
				extIDs:    extByID[m.id],
			}
		}
	}
	return out, nil
}

func dedupItemsCanonical(ctx context.Context, tx *sql.Tx, items []Item) ([]Item, error) {
	if len(items) <= 1 {
		return items, nil
	}
	cids, err := loadCanonicalIdentitiesForItems(ctx, tx, items)
	if err != nil {
		return nil, err
	}
	seen := newCanonicalSet()
	out := make([]Item, 0, len(items))
	for _, it := range items {
		if seen.addIfNew(cids[it.ID]) {
			out = append(out, it)
		}
	}
	return out, nil
}

var libraryCanonicalKinds = map[string][]ItemKind{
	LibraryMovies:     {KindMovie},
	LibraryShows:      {KindShow, KindEpisode},
	LibraryAnime:      {KindMovie, KindShow, KindEpisode},
	LibraryMusic:      {KindAlbum, KindTrack},
	LibraryAudiobooks: {KindAudiobook, KindSeries},
	LibraryBooks:      {KindBook, KindComic, KindIssue, KindSeries},
	LibraryComics:     {KindComic, KindIssue, KindBook, KindSeries},
}

// overlappingLibrariesByKind returns the visible library IDs for each item kind that can
// appear in more than one visible library. Kinds present in at most one library can never
// have cross-library canonical duplicates.
func overlappingLibrariesByKind(ctx context.Context, tx *sql.Tx, acc access) (map[ItemKind][]int64, error) {
	type libRow struct {
		id   int64
		kind string
	}
	libs, err := queryAll(ctx, tx, `SELECT id, kind FROM libraries WHERE `+acc.libraryVisible("id"), nil,
		func(l *libRow) []any { return []any{&l.id, &l.kind} })
	if err != nil || len(libs) <= 1 {
		return nil, err
	}
	byKind := map[ItemKind][]int64{}
	for _, l := range libs {
		kinds := libraryCanonicalKinds[l.kind]
		if len(kinds) == 0 {
			kinds = []ItemKind{KindMovie, KindShow, KindAlbum, KindAudiobook, KindBook, KindComic, KindSeries, KindEpisode, KindTrack, KindIssue}
		}
		for _, k := range kinds {
			byKind[k] = append(byKind[k], l.id)
		}
	}
	overlaps := map[ItemKind][]int64{}
	for k, ids := range byKind {
		if len(ids) > 1 {
			overlaps[k] = ids
		}
	}
	return overlaps, nil
}

func hasMultipleVisibleLibraries(ctx context.Context, tx *sql.Tx, acc access) (bool, error) {
	overlaps, err := overlappingLibrariesByKind(ctx, tx, acc)
	return len(overlaps) > 0, err
}

// compareSortValues orders two rows identically to SQLite's ORDER BY for (spec, desc),
// where non-null sort values always precede null ones regardless of direction.
func compareSortValues(a, b []any, aID, bID int64, desc bool) int {
	aNull := len(a) == 0 || a[0] == nil
	bNull := len(b) == 0 || b[0] == nil
	if aNull != bNull {
		if aNull {
			return 1
		}
		return -1
	}
	if !aNull {
		for n := range min(len(a), len(b)) {
			if c := compareSQLValue(a[n], b[n]); c != 0 {
				if desc {
					return -c
				}
				return c
			}
		}
	}
	c := cmp.Compare(aID, bID)
	if desc {
		return -c
	}
	return c
}

func compareSQLValue(a, b any) int {
	if a == nil && b == nil {
		return 0
	}
	if a == nil {
		return -1
	}
	if b == nil {
		return 1
	}
	switch va := a.(type) {
	case int64:
		switch vb := b.(type) {
		case int64:
			return cmp.Compare(va, vb)
		case float64:
			return cmp.Compare(float64(va), vb)
		}
	case float64:
		switch vb := b.(type) {
		case float64:
			return cmp.Compare(va, vb)
		case int64:
			return cmp.Compare(va, float64(vb))
		}
	case string:
		if vb, ok := b.(string); ok {
			return cmp.Compare(va, vb)
		}
	case []byte:
		if vb, ok := b.([]byte); ok {
			return cmp.Compare(string(va), string(vb))
		}
	}
	return cmp.Compare(fmt.Sprint(a), fmt.Sprint(b))
}

// earlierCanonicalSiblings identifies items in batch that have another
// qualifying item in the same query representing the same canonical title and
// ranking strictly ahead in (spec, desc) order.
func earlierCanonicalSiblings(
	ctx context.Context, tx *sql.Tx, acc access, where *query, spec sortSpec, desc bool,
	batch []Item, batchCIDs map[int64]canonicalIdentity, overlaps map[ItemKind][]int64,
) (map[int64]bool, error) {
	skipped := map[int64]bool{}
	if len(batch) == 0 {
		return skipped, nil
	}
	batchSet := make(map[int64]bool, len(batch))
	extByProvider := map[string][]string{}
	extSeen := map[string]map[string]bool{}
	yearsByKind := map[ItemKind][]int{}
	yearSeen := map[ItemKind]map[int]bool{}
	batchFallbacks := map[canonicalFallbackKey]bool{}

	for _, it := range batch {
		batchSet[it.ID] = true
		cid := batchCIDs[it.ID]
		for provider, ext := range cid.extIDs {
			if extSeen[provider] == nil {
				extSeen[provider] = map[string]bool{}
			}
			if !extSeen[provider][ext] {
				extSeen[provider][ext] = true
				extByProvider[provider] = append(extByProvider[provider], ext)
			}
		}
		if fb, ok := cid.fallbackKey(); ok {
			batchFallbacks[fb] = true
			if yearSeen[it.Kind] == nil {
				yearSeen[it.Kind] = map[int]bool{}
			}
			if !yearSeen[it.Kind][it.Year] {
				yearSeen[it.Kind][it.Year] = true
				yearsByKind[it.Kind] = append(yearsByKind[it.Kind], it.Year)
			}
		}
	}

	candidateSibs := map[int64]bool{}

	// 1. Siblings sharing an external ID via item_external_ids_lookup.
	if len(extByProvider) > 0 {
		providers := make([]string, 0, len(extByProvider))
		for p := range extByProvider {
			providers = append(providers, p)
		}
		slices.Sort(providers)
		var clauses []string
		var args []any
		for _, p := range providers {
			vals := extByProvider[p]
			marks := make([]string, len(vals))
			args = append(args, p)
			for n, v := range vals {
				marks[n] = "?"
				args = append(args, v)
			}
			clauses = append(clauses, `(provider = ? AND external_id IN (`+strings.Join(marks, ",")+`))`)
		}
		found, err := ids(ctx, tx, `SELECT DISTINCT item_id FROM item_external_ids WHERE `+strings.Join(clauses, " OR "), args...)
		if err != nil {
			return nil, err
		}
		for _, id := range found {
			if !batchSet[id] {
				candidateSibs[id] = true
			}
		}
	}

	// 2. Siblings matching (kind, normalized title, year[, root]). A copy of a title in another
	// library sorts where the title does: under its own sort key, or the key its name has in
	// that library's language. Only the titles at those keys are read, through the title index,
	// where every title of every year on the page was read, twenty-five years of a library for
	// one page of forty. A copy whose sort title a person changed is not found this way, and is
	// then shown beside the other: no title is ever left out.
	if len(yearsByKind) > 0 {
		kinds := make([]ItemKind, 0, len(yearsByKind))
		for k := range yearsByKind {
			kinds = append(kinds, k)
		}
		slices.Sort(kinds)
		type yearRow struct {
			id        int64
			kind      ItemKind
			title     string
			year      int
			rootTitle string
		}
		for _, kind := range kinds {
			visLibs := overlaps[kind]
			if len(visLibs) <= 1 {
				continue
			}
			languages, err := queryAll(ctx, tx, `SELECT DISTINCT ifnull(language, '') FROM libraries WHERE id IN `+intList(visLibs), nil,
				func(l *string) []any { return []any{l} })
			if err != nil {
				return nil, err
			}
			keySeen := map[string]bool{}
			var keys []string
			for _, it := range batch {
				if _, ok := batchCIDs[it.ID].fallbackKey(); !ok || it.Kind != kind {
					continue
				}
				for _, key := range append([]string{it.sortTitle, sorttext.Key(it.Title, "", "")}, canonicalSortKeys(it.Title, languages)...) {
					if !keySeen[key] {
						keySeen[key] = true
						keys = append(keys, key)
					}
				}
			}
			years := make([]int64, len(yearsByKind[kind]))
			for n, y := range yearsByKind[kind] {
				years[n] = int64(y)
			}
			rows, err := queryAll(ctx, tx, `SELECT i.id, i.kind, i.title, ifnull(i.year, 0), `+canonicalRootSQL+
				` FROM items i INDEXED BY items_by_title WHERE i.library_id IN `+intList(visLibs)+` AND i.kind = `+strconv.Itoa(int(kind))+
				` AND i.sort_title IN (SELECT value FROM json_each(@titles)) AND i.year IN `+intList(years),
				[]any{sql.Named("titles", encodeStrings(keys))}, func(r *yearRow) []any { return []any{&r.id, &r.kind, &r.title, &r.year, &r.rootTitle} })
			if err != nil {
				return nil, err
			}
			for _, r := range rows {
				if batchSet[r.id] {
					continue
				}
				fb := canonicalFallbackKey{
					kind:      r.kind,
					normTitle: normalizeCanonicalTitle(r.title),
					year:      r.year,
					normRoot:  canonicalRootTitle(r.kind, r.rootTitle),
				}
				if batchFallbacks[fb] {
					candidateSibs[r.id] = true
				}
			}
		}
	}

	type rankedCand struct {
		cid        canonicalIdentity
		sortValues []any
	}
	byExt := map[canonicalExtKey][]rankedCand{}
	byFB := map[canonicalFallbackKey][]rankedCand{}
	indexCand := func(rc rankedCand) {
		for provider, ext := range rc.cid.extIDs {
			k := canonicalExtKey{kind: rc.cid.kind, provider: provider, id: ext}
			byExt[k] = append(byExt[k], rc)
		}
		if fb, ok := rc.cid.fallbackKey(); ok {
			byFB[fb] = append(byFB[fb], rc)
		}
	}

	// Index batch items themselves so intra-batch duplicates are caught too.
	for _, it := range batch {
		indexCand(rankedCand{cid: batchCIDs[it.ID], sortValues: it.sortValues})
	}

	// Filter candidate external siblings through where.pageWhere() and read their sort values.
	if len(candidateSibs) > 0 {
		sibIDs := make([]int64, 0, len(candidateSibs))
		for id := range candidateSibs {
			sibIDs = append(sibIDs, id)
		}
		slices.Sort(sibIDs)
		sibSQL := `SELECT /* dedup */ i.id, ` + strings.Join(spec.columns, ", ") + ` FROM ` + where.from +
			` WHERE ` + where.pageWhere() + ` AND i.id IN ` + intList(sibIDs)
		rows, err := tx.QueryContext(ctx, sibSQL, where.args...)
		if err != nil {
			return nil, err
		}
		var qualIDs []int64
		qualSort := map[int64][]any{}
		for rows.Next() {
			var id int64
			vals := make([]any, len(spec.columns))
			dest := make([]any, 0, len(spec.columns)+1)
			dest = append(dest, &id)
			for n := range vals {
				dest = append(dest, &vals[n])
			}
			if err := rows.Scan(dest...); err != nil {
				rows.Close()
				return nil, err
			}
			for n, v := range vals {
				if b, ok := v.([]byte); ok {
					vals[n] = string(b)
				}
			}
			qualIDs = append(qualIDs, id)
			qualSort[id] = vals
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
		if len(qualIDs) > 0 {
			sibCIDs, err := loadCanonicalIdentitiesByID(ctx, tx, qualIDs)
			if err != nil {
				return nil, err
			}
			for _, id := range qualIDs {
				indexCand(rankedCand{cid: sibCIDs[id], sortValues: qualSort[id]})
			}
		}
	}

	// For each batch item, skip it if any qualifying canonical sibling ranks strictly ahead.
	for _, it := range batch {
		cid := batchCIDs[it.ID]
		beaten := false
		for provider, ext := range cid.extIDs {
			for _, other := range byExt[canonicalExtKey{kind: cid.kind, provider: provider, id: ext}] {
				if other.cid.itemID != it.ID && sameCanonicalTitle(cid, other.cid) &&
					compareSortValues(other.sortValues, it.sortValues, other.cid.itemID, it.ID, desc) < 0 {
					beaten = true
					break
				}
			}
			if beaten {
				break
			}
		}
		if !beaten {
			if fb, ok := cid.fallbackKey(); ok {
				for _, other := range byFB[fb] {
					if other.cid.itemID != it.ID && sameCanonicalTitle(cid, other.cid) &&
						compareSortValues(other.sortValues, it.sortValues, other.cid.itemID, it.ID, desc) < 0 {
						beaten = true
						break
					}
				}
			}
		}
		if beaten {
			skipped[it.ID] = true
		}
	}
	return skipped, nil
}

// listRunDedup reads pages through listRun (preserving its covering index walks)
// while skipping cross-library canonical duplicates, continuing to fetch batches
// until limit+1 unique canonical items are gathered or the source ends.
func listRunDedup(ctx context.Context, tx *sql.Tx, acc access, where *query, spec sortSpec, q ItemQuery, after *listCursor, nulls bool, skip int, page *ItemPage) error {
	overlaps, err := overlappingLibrariesByKind(ctx, tx, acc)
	if err != nil {
		return err
	}
	scanCursor := after
	scanNulls := nulls
	seen := newCanonicalSet()
	if cap(page.Items) == 0 && q.Limit > 0 {
		page.Items = make([]Item, 0, min(q.Limit+1, maxPageSize))
	}
	for len(page.Items) <= q.Limit {
		need := q.Limit + 1 - len(page.Items) + skip
		batchLimit := max(need, 40)
		batchLimit = min(batchLimit, maxPageSize)
		batchQ := q
		batchQ.Limit = batchLimit
		var batch ItemPage
		if err := listRun(ctx, tx, acc, where, spec, batchQ, scanCursor, scanNulls, &batch); err != nil {
			return err
		}
		if len(batch.Items) == 0 {
			if !scanNulls && spec.nullable {
				scanNulls = true
				scanCursor = nil
				continue
			}
			break
		}
		var overlapBatch []Item
		for _, it := range batch.Items {
			if len(overlaps[it.Kind]) > 1 {
				if overlapBatch == nil {
					overlapBatch = make([]Item, 0, len(batch.Items))
				}
				overlapBatch = append(overlapBatch, it)
			}
		}
		var batchCIDs map[int64]canonicalIdentity
		var skipped map[int64]bool
		if len(overlapBatch) > 0 {
			batchCIDs, err = loadCanonicalIdentitiesForItems(ctx, tx, overlapBatch)
			if err != nil {
				return err
			}
			skipped, err = earlierCanonicalSiblings(ctx, tx, acc, where, spec, q.Desc, overlapBatch, batchCIDs, overlaps)
			if err != nil {
				return err
			}
		}
		for _, it := range batch.Items {
			if len(overlaps[it.Kind]) > 1 {
				cid := batchCIDs[it.ID]
				if skipped[it.ID] || !seen.addIfNew(cid) {
					continue
				}
			}
			if skip > 0 {
				skip--
				continue
			}
			page.Items = append(page.Items, it)
			if len(page.Items) > q.Limit {
				return nil
			}
		}
		if len(batch.Items) <= batchLimit {
			if !scanNulls && spec.nullable {
				scanNulls = true
				scanCursor = nil
				continue
			}
			break
		}
		last := batch.Items[len(batch.Items)-1]
		next := &listCursor{Sort: q.Sort, Desc: q.Desc, ID: last.ID}
		if scanNulls || len(last.sortValues) == 0 || last.sortValues[0] == nil {
			next.Nulls = true
		} else {
			next.Values = last.sortValues
		}
		scanCursor = next
	}
	return nil
}

// canonicalSortKeys is the sort key a title has in a library of each of these languages.
func canonicalSortKeys(title string, languages []string) []string {
	keys := make([]string, len(languages))
	for n, language := range languages {
		keys[n] = sorttext.Key(title, "", language)
	}
	return keys
}

// dedupTotal counts the titles a cross-library list shows: every title of a kind only one
// visible library holds, which the list never folds together, and each distinct canonical
// title of the kinds two libraries share. Those are read once, each with its provider ids
// beside it, and told apart as they pass: the list was held whole in memory and its ids looked
// up again two thousand at a time, for every kind, to return one number.
func dedupTotal(ctx context.Context, tx *sql.Tx, acc access, where *query) (int, error) {
	overlaps, err := overlappingLibrariesByKind(ctx, tx, acc)
	if err != nil {
		return 0, err
	}
	shared := make([]int64, 0, len(overlaps))
	for kind := range overlaps {
		shared = append(shared, int64(kind))
	}
	slices.Sort(shared)
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM `+where.from+` WHERE `+where.pageWhere()+` AND i.kind NOT IN `+intList(shared),
		where.args...).Scan(&count); err != nil || len(shared) == 0 {
		return count, err
	}
	// Each title's provider ids follow it, one row for each, so a title's rows come together.
	rows, err := tx.QueryContext(ctx, `SELECT i.id, i.kind, i.title, ifnull(i.year, 0), `+canonicalRootSQL+`, x.provider, x.external_id
		FROM `+where.from+` LEFT JOIN item_external_ids x ON x.item_id = i.id WHERE `+where.pageWhere()+` AND i.kind IN `+intList(shared), where.args...)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	seen := newCanonicalSet()
	var cid canonicalIdentity
	settle := func() {
		if cid.itemID != 0 && seen.addIfNew(cid) {
			count++
		}
	}
	for rows.Next() {
		var id int64
		var kind ItemKind
		var title, rootTitle string
		var year int
		var provider, external sql.NullString
		if err := rows.Scan(&id, &kind, &title, &year, &rootTitle, &provider, &external); err != nil {
			return 0, err
		}
		if id != cid.itemID {
			settle()
			cid = canonicalIdentity{itemID: id, kind: kind, normTitle: normalizeCanonicalTitle(title), year: year, normRoot: canonicalRootTitle(kind, rootTitle)}
		}
		if p, v, ok := normalizeExternalID(provider.String, external.String); ok {
			if cid.extIDs == nil {
				cid.extIDs = map[string]string{}
			}
			cid.extIDs[p] = v
		}
	}
	settle()
	return count, rows.Err()
}
