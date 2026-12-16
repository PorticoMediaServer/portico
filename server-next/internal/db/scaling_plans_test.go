package db_test

import (
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/seed"
)

// planScan finds a step that reads a whole table or index. Reading the rows of a list of
// values (json_each) is not one, and nor is a subquery's or a CTE's own handful of rows.
var planScan = regexp.MustCompile(`SCAN (\w+)`)

// wholeScans are the tables a plan reads from end to end, other than the ones allowed.
func wholeScans(plan string, allowed ...string) []string {
	var out []string
	for _, m := range planScan.FindAllStringSubmatch(plan, -1) {
		name := m[1]
		if name == "j" || name == "json_each" || name == "CONSTANT" || name == "SUBQUERY" || strings.Contains(strings.Join(allowed, " "), name) {
			continue
		}
		out = append(out, name)
	}
	return out
}

// The reads and writes that were slow on a large library each run through the index made
// for them: none reads a table from end to end, and none sorts what it read in a temporary
// index. The plans are of the statements the calls really ran.
func TestScalingPathsUseTheirIndexes(t *testing.T) {
	t.Parallel()
	items := 1200
	if db.RaceEnabled {
		items = 1500 // reuse the cached 1500-item template under -race
	}
	l := newLibrary(t, items)
	if _, err := seed.State(ctx, l.d, l.viewers, 300, 7); err != nil {
		t.Fatal(err)
	}
	db.OneReader(l.d)
	// The sort by file size is the owner's.
	db.Exec(t, l.d, `UPDATE users SET role = 'owner'`)
	v := l.all
	byKind := map[string]db.Library{}
	for _, lib := range l.libs {
		byKind[lib.Kind] = lib
	}
	films, books := byKind[db.LibraryMovies], byKind[db.LibraryBooks]
	list := func(q db.ItemQuery) func() error {
		return func() error { _, err := l.d.Items(ctx, v, q); return err }
	}
	filmsBy := func(sort string) func() error {
		return list(db.ItemQuery{Library: films.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Sort: sort, Limit: 40})
	}
	facet := func(name string) func() error {
		return func() error {
			_, err := l.d.Facets(ctx, v, db.ItemQuery{Library: films.PublicID, Kinds: []db.ItemKind{db.KindMovie}}, name)
			return err
		}
	}
	for _, c := range []struct {
		name    string
		run     func() error
		write   string   // the write step the call runs, for a write
		markers []string // what picks the statement out of those the call ran
		index   string   // the index the plan must go through
		sorts   bool     // the plan may sort a handful of rows at the end
		scans   []string // tables the plan may read whole
	}{
		{name: "the trash list", index: "items_missing", markers: []string{"items_missing", "missing_since_at"},
			run: func() error { _, _, err := l.d.MissingItems(ctx, films.ID, 10); return err }},
		{name: "the trash to empty", index: "items_missing", write: "trash to empty",
			run: func() error { _, err := l.d.EmptyTrashItems(ctx, films.ID, time.Now()); return err }},
		{name: "Because you watched", index: "play_history_profile_kind", markers: []string{"play_history_profile_kind", "UNION ALL"}, sorts: true,
			run: func() error { _, err := l.d.BecauseSeeds(ctx, v, ""); return err }},
		{name: "songs played lately", index: "play_history_profile_kind", markers: []string{"WITH recent AS"}, sorts: true, scans: []string{"recent"},
			run: func() error { _, err := l.d.RecentPlayedSongs(ctx, v, "m", 100); return err }},
		{name: "films by file size", index: "items_by_file_size", markers: []string{"i.file_size", "@page_limit"}, run: filmsBy(db.SortFileSize)},
		{name: "films by critic rating", index: "items_by_critic_rating", markers: []string{"i.critic_rating", "@page_limit"}, run: filmsBy(db.SortCriticRating)},
		{name: "films by play count", index: "user_item_state_play_count", markers: []string{"user_item_state_play_count"}, run: filmsBy(db.SortPlayCount)},
		{name: "films by last played", index: "user_item_state_recent", markers: []string{"INDEXED BY user_item_state_recent"}, run: filmsBy(db.SortLastPlayed)},
		{name: "films by own rating", index: "user_item_state_rating", markers: []string{"user_item_state_rating"}, run: filmsBy(db.SortUserRating)},
		{name: "the ratings a list has", index: "items_by_content_rating", markers: []string{"i.content_rating", "GROUP BY"}, run: facet(db.FacetRating)},
		{name: "the resolutions a list has", index: "items_by_resolution", markers: []string{"i.resolutions &"}, run: facet(db.FacetResolution)},
		{name: "a library's authors", index: "credits_library_role", markers: []string{"WITH who(person, titles)"}, sorts: true, scans: []string{"who"},
			run: func() error { _, err := l.d.People(ctx, v, books.PublicID, "author", "", 40, true); return err }},
		{name: "what was watched last, show by show", index: "user_item_state_watched_episodes", markers: []string{"user_item_state_watched_episodes"},
			run: func() error { _, err := l.d.ContinueWatching(ctx, v); return err }},
		{name: "files with this size and time", index: "files_same", markers: []string{"files_same"},
			run: func() error {
				_, err := l.d.SameFiles(ctx, films.ID, []db.FileStamp{{Size: 1, ModifiedNS: 1}})
				return err
			}},
		{name: "forgetting what files were read as", write: "forget probes", index: "PRIMARY KEY",
			run: func() error { return l.d.ForgetProbes(ctx, films.ID) }},
		{name: "a folder that is gone", write: "folder gone step", index: "sqlite_autoindex_directories_1 (library_path_id=? AND rel_path>? AND rel_path<?)",
			run: func() error {
				all, err := l.d.AllLibraries(ctx)
				if err != nil {
					return err
				}
				for _, lib := range all {
					if lib.ID == films.ID {
						return l.d.MarkFolderGone(ctx, films.ID, lib.Paths[0].ID, "no such folder")
					}
				}
				return nil
			}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if err := c.run(); err != nil {
				t.Fatal(err)
			}
			var plan string
			if c.write != "" {
				plan = db.WritePlan(t, l.d, c.write)
			} else {
				plan = db.KeptPlan(t, l.d, c.markers...)
			}
			if !strings.Contains(plan, c.index) {
				t.Errorf("the plan does not go through %s:\n%s", c.index, plan)
			}
			if scans := wholeScans(plan, c.scans...); len(scans) > 0 {
				t.Errorf("the plan reads %v from end to end:\n%s", scans, plan)
			}
			if strings.Contains(plan, "TEMP B-TREE") && !c.sorts {
				t.Errorf("the plan sorts in a temporary index:\n%s", plan)
			}
			if testing.Verbose() {
				t.Log(plan)
			}
		})
	}
}
