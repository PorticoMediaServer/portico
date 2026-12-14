package db

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"strings"
)

// recentEpisode is the episode of a show a profile watched last, and when.
type recentEpisode struct {
	root, last, season, number, at int64
	// The episode's own season and number as stored, which break a tie between two episodes
	// of a show marked watched at the same moment: the later one stands for the show.
	parentIndex, indexNumber sql.NullInt64
}

const (
	// nextEpisodeBatch is how many shows' next episodes are looked for at once.
	nextEpisodeBatch = 40
	// watchedPage is how many watched episodes are read at a time for a Home row, and
	// watchedPageAll for the whole of its source.
	watchedPage    = 200
	watchedPageAll = 2000
)

// later reports whether episode a stands for its show ahead of b, both watched at the same
// moment: the higher season, then the higher number, then the newer row, with an episode that
// has no season or number behind one that has.
func (a recentEpisode) later(b recentEpisode) bool {
	for _, pair := range [][2]sql.NullInt64{{a.parentIndex, b.parentIndex}, {a.indexNumber, b.indexNumber}} {
		if pair[0].Valid != pair[1].Valid {
			return pair[0].Valid
		}
		if pair[0].Int64 != pair[1].Int64 {
			return pair[0].Int64 > pair[1].Int64
		}
	}
	return a.last > b.last
}

// oneWatchedShow gives the episode of one show the profile watched last, once.
func oneWatchedShow(ctx context.Context, tx *sql.Tx, v Viewer, acc access, show int64) func() ([]recentEpisode, error) {
	done := false
	return func() ([]recentEpisode, error) {
		if done {
			return nil, nil
		}
		done = true
		return queryAll(ctx, tx, `SELECT root, last, season, number, at FROM (
			SELECT e.root_id AS root, e.id AS last, ifnull(e.parent_index, 0) AS season,
				ifnull(e.index_number, 0) AS number, p.last_played_at AS at,
				row_number() OVER (PARTITION BY e.root_id ORDER BY p.last_played_at DESC,
					e.parent_index DESC, e.index_number DESC, e.id DESC) AS chosen
			FROM items e CROSS JOIN user_item_state p ON p.item_id=e.id
			WHERE p.profile_id = @viewer_profile AND p.played = 1 AND p.last_played_at IS NOT NULL
				AND e.root_id = `+strconv.FormatInt(show, 10)+`
				AND e.kind = @episode AND e.root_id IS NOT NULL AND `+acc.visibleLeaf("e")+`
			) WHERE chosen = 1 ORDER BY at DESC`,
			append(v.args(), sql.Named("episode", KindEpisode)),
			func(e *recentEpisode) []any { return []any{&e.root, &e.last, &e.season, &e.number, &e.at} })
	}
}

// watchedShows gives, a few at a time, the shows a profile has watched an episode of and has
// not finished or taken off Continue Watching since, each with the episode it watched last,
// the most recently watched show first. It reads the profile's watched episodes newest first
// from their own index and stops when the caller does, so Home costs the same for a profile
// with fifty thousand played songs and twenty thousand watched episodes as for a new one:
// reading every state row the profile has, to keep the episodes and sort them by show, cost
// that profile a pass over all seventy thousand on every Home. limit < 0 reads in larger steps.
func watchedShows(ctx context.Context, tx *sql.Tx, v Viewer, acc access, within string, limit int) func() ([]recentEpisode, error) {
	page := watchedPage
	if limit < 0 {
		page = watchedPageAll
	}
	query := `SELECT e.root_id, e.id, ifnull(e.parent_index, 0), ifnull(e.index_number, 0), p.last_played_at, e.parent_index, e.index_number
		FROM user_item_state p INDEXED BY user_item_state_watched_episodes CROSS JOIN items e ON e.id = p.item_id
		WHERE p.profile_id = @viewer_profile AND p.played = 1 AND p.item_kind = ` + strconv.Itoa(int(KindEpisode)) + ` AND p.last_played_at IS NOT NULL
			AND (p.last_played_at, p.item_id) < (@at, @item) AND p.last_played_at > ifnull(p.continue_dismissed_at, 0)
			AND e.kind = @episode AND e.root_id IS NOT NULL AND ` + acc.visibleLeaf("e") + within + `
			AND NOT EXISTS (SELECT 1 FROM user_item_state done WHERE done.profile_id = @viewer_profile AND done.item_id = e.root_id AND done.played = 1)
		ORDER BY p.last_played_at DESC, p.item_id DESC LIMIT @page`
	at, item, exhausted := int64(1<<62), int64(1<<62), false
	chosen := map[int64]int{} // each show met so far: its place in order
	var order []recentEpisode
	given := 0
	return func() ([]recentEpisode, error) {
		for {
			// A show is settled once the read has passed the moment it was last watched: no
			// episode of it watched at that same moment is still to come.
			settled := given
			for settled < len(order) && (exhausted || order[settled].at > at) {
				settled++
			}
			if settled > given || exhausted {
				out := order[given:settled]
				given = settled
				return out, nil
			}
			rows, err := queryAll(ctx, tx, query,
				append(v.args(), sql.Named("episode", KindEpisode), sql.Named("at", at), sql.Named("item", item), sql.Named("page", page)),
				func(e *recentEpisode) []any {
					return []any{&e.root, &e.last, &e.season, &e.number, &e.at, &e.parentIndex, &e.indexNumber}
				})
			if err != nil {
				return nil, err
			}
			for _, row := range rows {
				n, met := chosen[row.root]
				switch {
				case !met:
					chosen[row.root] = len(order)
					order = append(order, row)
				case n >= given && order[n].at == row.at && row.later(order[n]):
					order[n] = row
				}
			}
			if exhausted = len(rows) < page; !exhausted {
				at, item = rows[len(rows)-1].at, rows[len(rows)-1].last
			}
		}
	}
}

// nextEpisode is the episode to offer after the one a profile watched last, and when the
// profile last took it off Continue Watching (0 for never).
type nextEpisode struct {
	Item
	dismissedAt int64
}

// nextEpisodes finds, for each of some shows, the first episode after the one watched last
// that the viewer may see and has not watched, by the show's id. A show with none has no
// entry. It is one statement for all the shows and one for the episodes found, where each show
// was a statement of its own.
func nextEpisodes(ctx context.Context, tx *sql.Tx, v Viewer, acc access, shows []recentEpisode) (map[int64]nextEpisode, error) {
	out := map[int64]nextEpisode{}
	if len(shows) == 0 {
		return out, nil
	}
	var after strings.Builder
	after.WriteByte('[')
	for n, show := range shows {
		if n > 0 {
			after.WriteByte(',')
		}
		fmt.Fprintf(&after, "[%d,%d,%d,%d]", show.root, show.season, show.number, show.last)
	}
	after.WriteByte(']')
	// The shows' own order in the list is the order their next episodes are looked for in.
	found, err := ids(ctx, tx, `SELECT ifnull((SELECT i.id FROM items i
			LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id
			WHERE i.root_id = j.value ->> 0 AND i.kind = @episode
				AND (ifnull(i.parent_index, 0), ifnull(i.index_number, 0), i.id) > (j.value ->> 1, j.value ->> 2, j.value ->> 3)
				AND (j.value ->> 1 = 0 OR ifnull(i.parent_index, 0) > 0) AND `+acc.visibleLeaf("i")+`
				AND ifnull(s.played, 0) = 0
			ORDER BY i.parent_index, i.index_number, i.id LIMIT 1), 0)
		FROM json_each(@shows) j ORDER BY j.key`,
		append(v.args(), sql.Named("episode", KindEpisode), sql.Named("shows", after.String()))...)
	if err != nil {
		return nil, err
	}
	var episodes []int64
	for _, id := range found {
		if id != 0 {
			episodes = append(episodes, id)
		}
	}
	if len(episodes) == 0 {
		return out, nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT `+itemColumns(acc)+`, ifnull(s.continue_dismissed_at, 0)
		FROM json_each(@ids) j CROSS JOIN items i ON i.id = j.value`+stateJoin+`1`,
		append(v.args(), sql.Named("ids", encodeInt64s(episodes)))...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var next nextEpisode
		if err := scanItem(rows, &next.Item, &next.dismissedAt); err != nil {
			return nil, err
		}
		out[next.RootID] = next
	}
	return out, rows.Err()
}
