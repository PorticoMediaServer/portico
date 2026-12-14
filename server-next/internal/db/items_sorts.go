package db

import (
	"context"
	"database/sql"
	"strings"
)

// sortSpec is the columns a sort orders by, before the id that makes every position unique.
// When nullable, rows without a value come last in either direction, as a second run. state,
// for a sort by the viewer's own state (their rating, last play, play count), is the condition
// on their state row that the sort has a value; own is that value's column and ownIndex the
// index that holds a profile's rows with a value in its order.
type sortSpec struct {
	columns  []string
	nullable bool
	state    string
	own      string
	ownIndex string
}

// stateFilter limits a run of a sort by the viewer's state to the titles they have such a
// value for, read from their own state rows. Without it the run looked up and sorted every
// title of the library (130 to 260 ms for a 60,000-film library), though a profile has a value
// for few of them, often none.
func (s sortSpec) stateFilter() string {
	if s.state == "" {
		return ""
	}
	return ` AND i.id IN (SELECT item_id FROM user_item_state WHERE profile_id = @viewer_profile AND ` + s.state + `)`
}

// ownSort is how a list is ordered by one of the sorts every list has. A list of playable
// titles alone sorted by file size reads each title's own stored size, which has an index; one
// that holds shows, seasons, artists or albums adds up what is under each.
func (q ItemQuery) ownSort(seed int64) (sortSpec, bool) {
	if q.Sort == SortFileSize && len(q.Kinds) > 0 {
		playable := true
		for _, kind := range q.Kinds {
			playable = playable && kind.Playable()
		}
		if playable {
			return sortSpec{columns: []string{"i.file_size"}, nullable: true}, true
		}
	}
	return sortFor(q.Sort, seed)
}

// pageIDs reads the ids of one run of a page, in order, and each one's sort values: the rows
// that have a sort value, or with nulls the rows that do not. When a list has to be sorted,
// every candidate row passes through here, so it carries only what the sort needs.
func pageIDs(ctx context.Context, tx *sql.Tx, where *query, spec sortSpec, desc bool, after *listCursor, nulls bool, limit int) ([]int64, [][]any, error) {
	run := &query{args: append([]any(nil), where.args...)}
	columns := append(append([]string(nil), spec.columns...), "i.id")
	switch {
	case nulls:
		run.add(`SELECT i.id, `, strings.Join(spec.columns, ", "), ` FROM `, where.from, ` WHERE `, where.pageWhere(), ` AND `, spec.columns[0], ` IS NULL`)
		columns = []string{"i.id"}
	case spec.own != "" && where.whole && where.from == "items i":
		// A whole library by the viewer's own state: their rows with a value are read in the
		// value's order from its index, each title looked up as it comes, and the read stops at
		// a page. Gathering every such title first and sorting them cost a profile with forty
		// thousand played songs that many lookups and a sort on every page.
		columns = []string{"st." + spec.own, "st.item_id"}
		run.add(`SELECT st.item_id, st.`, spec.own, ` FROM user_item_state st INDEXED BY `, spec.ownIndex, ` CROSS JOIN items i ON i.id = st.item_id WHERE `,
			where.pageWhere(), ` AND st.profile_id = @viewer_profile AND st.`, spec.state)
	default:
		run.add(`SELECT i.id, `, strings.Join(spec.columns, ", "), ` FROM `, where.from, ` WHERE `, where.pageWhere())
		if spec.nullable {
			run.add(` AND `, spec.columns[0], ` IS NOT NULL`, spec.stateFilter())
		}
	}
	direction, compare := "", ">"
	if desc {
		direction, compare = " DESC", "<"
	}
	if after != nil {
		names := make([]string, 0, len(columns))
		for _, value := range after.Values {
			names = append(names, run.arg(value))
		}
		names = append(names, run.arg(after.ID))
		run.add(` AND (`, strings.Join(columns, ", "), `) `, compare, ` (`, strings.Join(names, ", "), `)`)
	}
	run.add(` ORDER BY `, strings.Join(columns, direction+", "), direction, ` LIMIT @page_limit`)
	positions, err := tx.QueryContext(ctx, run.sql.String(), append(run.args, sql.Named("page_limit", limit))...)
	if err != nil {
		return nil, nil, err
	}
	defer positions.Close()
	var found []int64
	var values [][]any
	for positions.Next() {
		var id int64
		sortValues := make([]any, len(spec.columns))
		dest := []any{&id}
		for n := range sortValues {
			dest = append(dest, &sortValues[n])
		}
		if err := positions.Scan(dest...); err != nil {
			return nil, nil, err
		}
		for n, value := range sortValues {
			if text, ok := value.([]byte); ok {
				sortValues[n] = string(text)
			}
		}
		found = append(found, id)
		values = append(values, sortValues)
	}
	return found, values, positions.Err()
}

// cursorAfter is where this list carries on after one of its items, as a page's NextCursor
// says it for the page's last.
func (q ItemQuery) cursorAfter(last Item, seed int64) string {
	next := listCursor{Sort: q.Sort, Desc: q.Desc, ID: last.ID}
	if q.Sort == SortRandom {
		next.Seed = seed
	}
	if q.homePopular != 0 {
		next.AsOf = q.homePopular
	}
	if q.homeTrending {
		next.Version = q.trendingVersion
	}
	if last.sortValues[0] == nil {
		next.Nulls = true
	} else {
		next.Values = last.sortValues
	}
	return next.encode()
}
