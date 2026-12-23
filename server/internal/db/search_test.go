package db_test

import (
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// shelf is a small hand-made library with search running. dir holds main.db and search.db.
type shelf struct {
	t      *testing.T
	dir    string
	d      *db.DB
	v      db.Viewer
	films  db.Library
	shows  db.Library
	music  db.Library
	nextID int
}

// open opens the two files in the shelf's folder; search is left out when asked.
func (s *shelf) open(search bool) {
	s.t.Helper()
	d, err := db.Open(ctx, filepath.Join(s.dir, "main.db"))
	if err != nil {
		s.t.Fatal(err)
	}
	if search {
		d.StartSearch(filepath.Join(s.dir, "search.db"), slog.New(slog.DiscardHandler))
	}
	s.d = d
}

func (s *shelf) add(lib db.Library, items ...db.ImportItem) {
	s.t.Helper()
	for n := range items {
		if len(items[n].Keys) == 0 {
			s.nextID++
			items[n].Keys = []db.ItemKey{{Kind: db.KeyFolder, Key: fmt.Sprint("made-", s.nextID)}}
		}
	}
	if _, err := s.d.Import(ctx, db.ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Items: items}); err != nil {
		s.t.Fatal(err)
	}
}

func film(title string, people ...string) db.ImportItem {
	it := db.ImportItem{Kind: db.KindMovie, Title: title}
	for _, name := range people {
		it.Credits = append(it.Credits, db.ImportCredit{Name: name, Role: db.RoleActor})
	}
	return it
}

func key(name string) db.ItemKey { return db.ItemKey{Kind: db.KeyName, Key: name} }

func newShelf(t *testing.T) *shelf {
	t.Helper()
	s := &shelf{t: t, dir: t.TempDir()}
	s.open(true)
	t.Cleanup(func() { s.d.Close() })
	var err error
	for _, lib := range []struct {
		into *db.Library
		kind string
	}{{&s.films, db.LibraryMovies}, {&s.shows, db.LibraryShows}, {&s.music, db.LibraryMusic}} {
		if *lib.into, err = s.d.CreateLibrary(ctx, lib.kind, lib.kind, "en", []string{"/media/" + lib.kind}); err != nil {
			t.Fatal(err)
		}
	}
	if s.v, err = s.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "viewer"}); err != nil {
		t.Fatal(err)
	}
	spirited := film("Spirited Away")
	spirited.OriginalTitle = "千と千尋の神隠し"
	s.add(s.films, film("Amélie", "Zoë Saldaña"), film("Spider-Man: Homecoming"), film("The Amazing Spider-Man"),
		film("The Godfather Part II"), film("The Godfather", "Marlon Brando"), film("WALL·E"), film("Don't Look Up"),
		film("Father of the Bride"), spirited)
	show, season := key("breaking bad"), key("breaking bad/1")
	s.add(s.shows,
		db.ImportItem{Kind: db.KindShow, Keys: []db.ItemKey{show}, Title: "Breaking Bad"},
		db.ImportItem{Kind: db.KindSeason, Keys: []db.ItemKey{season}, Parent: &show, Title: "Season 5"},
		db.ImportItem{Kind: db.KindEpisode, Parent: &season, Title: "Ozymandias"},
		db.ImportItem{Kind: db.KindEpisode, Parent: &season, Title: "Felina"})
	artist, album := key("the beatles"), key("the beatles/help")
	s.add(s.music,
		db.ImportItem{Kind: db.KindArtist, Keys: []db.ItemKey{artist}, Title: "The Beatles"},
		db.ImportItem{Kind: db.KindAlbum, Keys: []db.ItemKey{album}, Parent: &artist, Title: "Help!"},
		db.ImportItem{Kind: db.KindTrack, Parent: &album, Title: "Yesterday"})
	return s
}

// search waits for the index to catch up and returns one group of a search.
func (s *shelf) search(text, kind string) db.SearchGroup {
	s.t.Helper()
	if err := s.d.SearchCaughtUp(ctx); err != nil {
		s.t.Fatal(err)
	}
	found, err := s.d.Search(ctx, s.v, db.SearchQuery{Text: text})
	if err != nil {
		s.t.Fatalf("search %q: %v", text, err)
	}
	for _, g := range found.Groups {
		if g.Kind == kind {
			return g
		}
	}
	s.t.Fatalf("search %q returned no %s group", text, kind)
	return db.SearchGroup{}
}

func names(g db.SearchGroup) string {
	var out []string
	for _, item := range g.Items {
		out = append(out, item.Title)
	}
	for _, person := range g.People {
		out = append(out, person.Name)
	}
	return strings.Join(out, " | ")
}

// expect checks that a search finds exactly these titles of a kind, in this order.
func (s *shelf) expect(text, kind, want string) {
	s.t.Helper()
	g := s.search(text, kind)
	if got := names(g); got != want {
		s.t.Errorf("search %q, %s: got %q, want %q", text, kind, got, want)
	}
	if want := len(g.Items) + len(g.People); g.Total != want || g.TotalIsMinimum {
		s.t.Errorf("search %q, %s: total %d (minimum %v), want %d", text, kind, g.Total, g.TotalIsMinimum, want)
	}
}

// Search matches whole words and the beginnings of words, ignoring case, accents and
// punctuation, never the middle of a word and never a misspelling, and puts the best match first.
func TestSearchMatchesWordsAndTheirBeginnings(t *testing.T) {
	t.Parallel()
	s := newShelf(t)
	for _, c := range []struct{ text, kind, want string }{
		{"amelie", "movie", "Amélie"},
		{"AMÉLIE", "movie", "Amélie"},
		{"am", "movie", "Amélie | The Amazing Spider-Man"},
		{"spider man", "movie", "Spider-Man: Homecoming | The Amazing Spider-Man"},
		{"spiderman", "movie", "Spider-Man: Homecoming | The Amazing Spider-Man"},
		{"Spider-Man", "movie", "Spider-Man: Homecoming | The Amazing Spider-Man"},
		{"spider-ma", "movie", "Spider-Man: Homecoming | The Amazing Spider-Man"},
		{"man spider", "movie", "Spider-Man: Homecoming | The Amazing Spider-Man"},
		{"the godfather", "movie", "The Godfather | The Godfather Part II"}, // the exact title first, though it was added later
		{"godf", "movie", "The Godfather Part II | The Godfather"},
		{"the godfather part", "movie", "The Godfather Part II"},
		{"father", "movie", "Father of the Bride"}, // not the middle of "Godfather"
		{"godfahter", "movie", ""},                 // typing mistakes are not corrected
		{"wall-e", "movie", "WALL·E"},
		{"walle", "movie", "WALL·E"},
		{"wall e", "movie", "WALL·E"},
		{"dont look", "movie", "Don't Look Up"},
		{"don't look up", "movie", "Don't Look Up"},
		{"千尋", "movie", "Spirited Away"}, // through its original title
		{"breaking bad", "show", "Breaking Bad"},
		{"breaking", "episode", "Ozymandias | Felina"}, // through the show's name
		{"breaking ozy", "episode", "Ozymandias"},
		{"season", "episode", ""}, // a season's name says nothing
		{"beatles", "artist", "The Beatles"},
		{"beatles", "album", "Help!"},
		{"beatles yesterday", "track", "Yesterday"},
		{"help", "track", "Yesterday"},
		{"zoe", "person", "Zoë Saldaña"},
		{"saldana zoe", "person", "Zoë Saldaña"},
		{"brando", "person", "Marlon Brando"},
		{"brando", "movie", ""}, // a film is not matched by its cast; the person is
	} {
		s.expect(c.text, c.kind, c.want)
	}
	for _, text := range []string{"", "   ", "!!!", strings.Repeat("a", 129), "a b c d e f g h i"} {
		if _, err := s.d.Search(ctx, s.v, db.SearchQuery{Text: text}); !errors.Is(err, db.ErrInvalid) {
			t.Errorf("search %q: %v, want a refusal", text, err)
		}
	}

	// One kind, a page at a time, to its end; then sorted by title.
	var seen []string
	q := db.SearchQuery{Text: "the", Kind: "movie", Limit: 2}
	for {
		found, err := s.d.Search(ctx, s.v, q)
		if err != nil {
			t.Fatal(err)
		}
		groups := found.Groups
		if q.Cursor == "" && (len(groups) != 9 || groups[0].Total != 4 || groups[4].Kind != "artist" || groups[4].Total != 1) {
			t.Fatalf("the first page of one kind carries every kind's total: %+v", groups)
		}
		for _, item := range groups[0].Items {
			seen = append(seen, item.Title)
		}
		if q.Cursor = groups[0].NextCursor; q.Cursor == "" {
			break
		}
	}
	if got := strings.Join(seen, " | "); got != "The Amazing Spider-Man | The Godfather Part II | The Godfather | Father of the Bride" {
		t.Errorf("paging through films matching \"the\": %s", got)
	}
	byTitle, err := s.d.Search(ctx, s.v, db.SearchQuery{Text: "the", Kind: "movie", Sort: db.SortTitle})
	if err != nil {
		t.Fatal(err)
	}
	if got := names(byTitle.Groups[0]); got != "The Amazing Spider-Man | Father of the Bride | The Godfather | The Godfather Part II" {
		t.Errorf("films matching \"the\" by title: %s, %v", got, err)
	}

	// An episode says which show it belongs to.
	episodes, err := s.d.Search(ctx, s.v, db.SearchQuery{Text: "ozymandias", Kind: "episode"})
	if err != nil || len(episodes.Groups[2].Items) != 1 || episodes.Above[episodes.Groups[2].Items[0].RootPublicID].Title != "Breaking Bad" {
		t.Errorf("the episode's show: %+v, %v", episodes.Above, err)
	}

	suggestions, err := s.d.SearchSuggestions(ctx, s.v, "b", 5)
	var offered []string
	for _, sug := range suggestions {
		offered = append(offered, sug.Kind+" "+sug.Title)
	}
	if got := strings.Join(offered, " | "); err != nil || got != "show Breaking Bad | movie Father of the Bride | person Marlon Brando | artist The Beatles" {
		t.Errorf("suggestions for \"b\": %s, %v", got, err)
	}
}

// A new, a renamed and a deleted title each reach search, and so does everything that
// carries a renamed or deleted title's name.
func TestSearchFollowsChanges(t *testing.T) {
	t.Parallel()
	s := newShelf(t)
	id := func(text, kind string) string {
		t.Helper()
		g := s.search(text, kind)
		if len(g.Items) != 1 {
			t.Fatalf("search %q, %s: %q, want one title", text, kind, names(g))
		}
		return g.Items[0].PublicID
	}
	s.expect("zardoz", "movie", "")
	s.add(s.films, film("Zardoz", "Sean Connery"))
	s.expect("zardoz", "movie", "Zardoz")
	s.expect("connery", "person", "Sean Connery")

	if err := s.d.RenameItem(ctx, id("zardoz", "movie"), "Solaris"); err != nil {
		t.Fatal(err)
	}
	s.expect("zardoz", "movie", "")
	s.expect("solaris", "movie", "Solaris")

	if err := s.d.DeleteItem(ctx, id("solaris", "movie")); err != nil {
		t.Fatal(err)
	}
	s.expect("solaris", "movie", "")

	if err := s.d.RenameItem(ctx, id("breaking bad", "show"), "Better Call Saul"); err != nil {
		t.Fatal(err)
	}
	s.expect("breaking", "episode", "")
	s.expect("saul ozymandias", "episode", "Ozymandias")

	if err := s.d.DeleteItem(ctx, id("better call saul", "show")); err != nil {
		t.Fatal(err)
	}
	s.expect("ozymandias", "episode", "")
	s.expect("saul", "episode", "")
}

// agrees checks that what a profile finds for a word, and the count it is told, of a kind in
// the shows library, is exactly what it can list there with that word in its title or its show's.
func (s *shelf) agrees(v db.Viewer, text, kind string, want int) {
	s.t.Helper()
	everyone := s.v
	s.v = v
	g := s.search(text, kind)
	s.v = everyone
	var listed []string
	for _, k := range []db.ItemKind{db.KindShow, db.KindEpisode} {
		if k.String() != kind {
			continue
		}
		for _, item := range everything(s.t, s.d, v, db.ItemQuery{Library: s.shows.PublicID, Kinds: []db.ItemKind{k}, Limit: 200}) {
			listed = append(listed, item.PublicID)
		}
	}
	var found []string
	for _, item := range g.Items {
		found = append(found, item.PublicID)
	}
	slices.Sort(listed)
	slices.Sort(found)
	if !slices.Equal(found, listed) || g.Total != len(listed) || g.TotalIsMinimum || len(listed) != want {
		s.t.Fatalf("search %q: told of %d %s results and shown %q; the profile can list %d, and %d were expected", text, g.Total, kind, names(g), len(listed), want)
	}
}

// A label put on a show or a season hides it and everything under it from a profile that
// blocks the label, in the results and in the counts, as soon as the index has followed the
// change; and a show left with nothing the profile may see is hidden with it.
func TestSearchFollowsALabel(t *testing.T) {
	t.Parallel()
	s := newShelf(t)
	kids := film("Zardoz")
	kids.Tags = []db.TagName{{Kind: db.TagLabel, Name: "Not for kids"}}
	s.add(s.films, kids)
	labels, err := s.d.Tags(ctx, db.TagLabel)
	if err != nil || len(labels) != 1 {
		t.Fatalf("labels: %v, %v", labels, err)
	}
	child, err := s.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "child", BlockedTags: []string{labels[0].PublicID}})
	if err != nil {
		t.Fatal(err)
	}
	everyone := s.v
	s.v = child
	s.expect("zardoz", "movie", "")
	s.v = everyone
	s.expect("zardoz", "movie", "Zardoz")
	s.agrees(child, "breaking", "show", 1)
	s.agrees(child, "breaking", "episode", 2)

	seasons := everything(t, s.d, everyone, db.ItemQuery{Library: s.shows.PublicID, Kinds: []db.ItemKind{db.KindSeason}, Limit: 200})
	if len(seasons) != 1 {
		t.Fatalf("%d seasons, want the one", len(seasons))
	}
	if err := s.d.LabelItem(ctx, seasons[0].PublicID, labels[0].PublicID); err != nil {
		t.Fatal(err)
	}
	// The show's only season is hidden, so the show holds nothing the profile may see: it is
	// neither listed nor found.
	s.agrees(child, "breaking", "show", 0)
	s.agrees(child, "breaking", "episode", 0)
	s.agrees(everyone, "breaking", "episode", 2)

	// Taking the label away gives the episodes back, after a restart too: what the index holds
	// is then all there is to say which of them the label had hidden.
	if err := s.d.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	s.d.Close()
	s.open(true)
	if err := s.d.UnlabelItem(ctx, seasons[0].PublicID, labels[0].PublicID); err != nil {
		t.Fatal(err)
	}
	s.agrees(child, "breaking", "episode", 2)
	if err := s.d.LabelItem(ctx, seasons[0].PublicID, labels[0].PublicID); err != nil {
		t.Fatal(err)
	}

	if err := s.d.LabelItem(ctx, s.search("breaking bad", "show").Items[0].PublicID, labels[0].PublicID); err != nil {
		t.Fatal(err)
	}
	s.agrees(child, "breaking", "show", 0)
	s.agrees(child, "breaking", "episode", 0)
	s.agrees(everyone, "breaking", "episode", 2)
}

// A show kept from a profile for its own label, and also left with nothing under it the profile
// may see, is left out of the show count once: the count already leaves it out for its label,
// so it must not be taken away again for being empty.
func TestSearchCountsAShowHiddenTwiceOnce(t *testing.T) {
	t.Parallel()
	s := newShelf(t)
	label := []db.TagName{{Kind: db.TagLabel, Name: "Not for kids"}}
	show, season := key("breaking point"), key("breaking point/1")
	s.add(s.shows,
		db.ImportItem{Kind: db.KindShow, Keys: []db.ItemKey{show}, Title: "Breaking Point", Tags: label},
		db.ImportItem{Kind: db.KindSeason, Keys: []db.ItemKey{season}, Parent: &show, Title: "Season 1", Tags: label},
		db.ImportItem{Kind: db.KindEpisode, Parent: &season, Title: "Pilot"})
	labels, err := s.d.Tags(ctx, db.TagLabel)
	if err != nil || len(labels) != 1 {
		t.Fatalf("labels: %v, %v", labels, err)
	}
	child, err := s.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "child", BlockedTags: []string{labels[0].PublicID}})
	if err != nil {
		t.Fatal(err)
	}
	s.agrees(s.v, "breaking", "show", 2)
	s.agrees(child, "breaking", "show", 1) // Breaking Bad
}

// A show's rating is copied to its episodes with one change, for the show. A profile with a
// rating limit finds the episodes when the new rating lets it, and not when it does not.
func TestSearchFollowsAShowsRating(t *testing.T) {
	t.Parallel()
	s := newShelf(t)
	thirteen := 13
	child, err := s.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "child", MaxRatingAge: &thirteen})
	if err != nil {
		t.Fatal(err)
	}
	unrated, err := s.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "allows unrated", MaxRatingAge: &thirteen, AllowUnrated: true})
	if err != nil {
		t.Fatal(err)
	}
	show := s.search("breaking bad", "show").Items[0].PublicID
	s.agrees(child, "breaking", "episode", 0) // not rated yet
	s.agrees(unrated, "breaking", "episode", 2)

	if err := s.d.RateShow(ctx, show, 12); err != nil {
		t.Fatal(err)
	}
	s.agrees(child, "breaking", "show", 1)
	s.agrees(child, "breaking", "episode", 2)

	if err := s.d.RateShow(ctx, show, 16); err != nil {
		t.Fatal(err)
	}
	s.agrees(child, "breaking", "show", 0)
	s.agrees(child, "breaking", "episode", 0)
	s.agrees(unrated, "breaking", "episode", 0)
	s.agrees(s.v, "breaking", "episode", 2)
}

// The answers a shelf gives after the edits below, whatever state its index was in before.
func (s *shelf) expectEdited() {
	s.t.Helper()
	s.expect("zardoz", "movie", "Zardoz")
	s.expect("amelie", "movie", "")
	s.expect("delicatessen", "movie", "Delicatessen")
	s.expect("godfather", "movie", "The Godfather Part II")
	s.expect("the", "movie", "The Amazing Spider-Man | The Godfather Part II | Father of the Bride")
}

// A stop between a write to the main database and the index hearing of it, at any point,
// leaves search correct once it has caught up: whether the index is merely behind, or is an
// older copy that is given changes it has already seen.
func TestSearchCatchesUpAfterAStop(t *testing.T) {
	t.Parallel()
	s := newShelf(t)
	amelie, godfather := s.search("amelie", "movie").Items[0].PublicID, s.search("the godfather", "movie").Items[0].PublicID
	s.d.Close()
	index := filepath.Join(s.dir, "search.db")
	early, err := os.ReadFile(index)
	if err != nil {
		t.Fatal(err)
	}

	// The server ran and stopped before search heard of any of this.
	s.open(false)
	s.add(s.films, film("Zardoz"))
	if err := errors.Join(s.d.RenameItem(ctx, amelie, "Delicatessen"), s.d.DeleteItem(ctx, godfather)); err != nil {
		t.Fatal(err)
	}
	s.d.Close()

	s.open(true)
	s.expectEdited()
	s.d.Close()

	// The index is put back as it was before those changes, with the newer file's leftovers
	// gone, and is given all of them again.
	if err := os.WriteFile(index, early, 0o600); err != nil {
		t.Fatal(err)
	}
	s.open(true)
	s.expectEdited()
}

// The index is rebuilt when it is missing, when it is not a file search can read, when it
// was folded under other rules, and when the changes it needs are gone. Searches are answered
// throughout a rebuild of an index that could already answer.
func TestSearchRebuildsItself(t *testing.T) {
	s := newShelf(t)
	amelie, godfather := s.search("amelie", "movie").Items[0].PublicID, s.search("the godfather", "movie").Items[0].PublicID
	s.add(s.films, film("Zardoz"))
	if err := errors.Join(s.d.RenameItem(ctx, amelie, "Delicatessen"), s.d.DeleteItem(ctx, godfather)); err != nil {
		t.Fatal(err)
	}
	s.expectEdited()
	index := filepath.Join(s.dir, "search.db")
	replaced := func(old os.FileInfo) {
		t.Helper()
		deadline := time.NewTimer(10 * time.Second)
		defer deadline.Stop()
		poll := time.NewTicker(time.Millisecond)
		defer poll.Stop()
		for {
			if now, err := os.Stat(index); err == nil && !os.SameFile(old, now) {
				return
			}
			// The old index may already be caught up while its replacement is still building.
			select {
			case <-poll.C:
			case <-deadline.C:
				t.Fatal("the index was not rebuilt")
			}
		}
	}

	s.d.Close()
	if err := os.Remove(index); err != nil {
		t.Fatal(err)
	}
	s.open(true)
	s.expectEdited()

	s.d.Close()
	if err := os.WriteFile(index, []byte("this is not a database, however long it is made to be"), 0o600); err != nil {
		t.Fatal(err)
	}
	s.open(true)
	s.expectEdited()

	// Built by a server with other Unicode tables: it answers at once and is replaced.
	s.d.Close()
	old, _ := os.Stat(index)
	defer db.SetSearchFolding("other rules")()
	s.open(true)
	if _, err := s.d.Search(ctx, s.v, db.SearchQuery{Text: "zardoz"}); err != nil {
		t.Fatalf("an index folded under other rules must keep answering: %v", err)
	}
	replaced(old)
	s.expectEdited()

	// The server ran without search for so long that the changes it missed were pruned.
	s.d.Close()
	db.SetChangesKeepRows(5)
	defer db.SetChangesKeepRows(200_000)
	s.open(false)
	for n := range 20 {
		s.add(s.films, film(fmt.Sprint("Sequel ", n)))
	}
	if deleted, err := s.d.PruneChanges(ctx); err != nil || deleted == 0 {
		t.Fatalf("pruned %d changes: %v", deleted, err)
	}
	s.d.Close()
	old, _ = os.Stat(index)
	s.open(true)
	replaced(old)
	s.expectEdited()
	s.expect("sequel 19", "movie", "Sequel 19")

	// Asked for by hand, with people searching all the while.
	var wg sync.WaitGroup
	stop := make(chan struct{})
	failed := make(chan error, 1)
	wg.Go(func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			found, err := s.d.Search(ctx, s.v, db.SearchQuery{Text: "zardoz"})
			if err == nil && names(found.Groups[0]) != "Zardoz" {
				err = fmt.Errorf("found %q", names(found.Groups[0]))
			}
			if err != nil {
				select {
				case failed <- err:
				default:
				}
			}
		}
	})
	for range 3 {
		if err := s.d.RebuildSearch(ctx); err != nil {
			t.Fatal(err)
		}
	}
	close(stop)
	wg.Wait()
	select {
	case err := <-failed:
		t.Fatalf("a search during a rebuild: %v", err)
	default:
	}
	s.expectEdited()
}

// A restricted profile never receives a restricted title from search: not in a group, a
// page, a sorted page or a suggestion, and never in a count, over a few thousand random
// queries. What each profile may see is worked out here from what the unrestricted profile
// sees, not by the query under test.
func TestSearchNeverShowsARestrictedTitle(t *testing.T) {
	items := 3000
	if db.RaceEnabled {
		items = 1500
	}
	l := newLibrary(t, items)
	l.d.StartSearch(filepath.Join(t.TempDir(), "search.db"), slog.New(slog.DiscardHandler))
	byRating, byLibrary := l.viewers[9], l.viewers[8]

	type fact struct {
		library, rating string
		labels          []string
	}
	facts := map[string]*fact{}
	creditedOn := map[string][]*fact{} // by person
	var vocabulary []string
	for _, lib := range l.libs {
		for _, kind := range []db.ItemKind{db.KindMovie, db.KindShow, db.KindSeason, db.KindEpisode, db.KindArtist, db.KindAlbum, db.KindTrack, db.KindBook} {
			for _, item := range everything(t, l.d, l.all, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{kind}, Limit: 200}) {
				detail, err := l.d.Item(ctx, l.all, item.PublicID)
				if err != nil {
					t.Fatal(err)
				}
				f := &fact{library: lib.Kind, rating: detail.ContentRating}
				for _, tag := range detail.Tags {
					if tag.Kind == db.TagLabel {
						f.labels = append(f.labels, tag.PublicID)
					}
				}
				if detail.Root != nil { // a show's rating and labels cover its seasons and episodes
					f.rating, f.labels = facts[detail.Root.PublicID].rating, append(f.labels, facts[detail.Root.PublicID].labels...)
				}
				if detail.Parent != nil {
					f.labels = append(f.labels, facts[detail.Parent.PublicID].labels...)
				}
				for _, credit := range detail.Credits {
					creditedOn[credit.PersonID] = append(creditedOn[credit.PersonID], f)
					vocabulary = append(vocabulary, strings.Fields(credit.Name)...)
				}
				facts[item.PublicID] = f
				vocabulary = append(vocabulary, strings.Fields(item.Title)...)
			}
		}
	}
	var blocked string
	for _, f := range facts {
		if len(f.labels) > 0 {
			blocked = f.labels[0]
		}
	}
	byLabel, err := l.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "no-label", BlockedTags: []string{blocked}})
	if err != nil || blocked == "" {
		t.Fatalf("a profile with a blocked label: %v", err)
	}
	// And one with all three restrictions at once, as a child's profile has.
	teen := 13
	child, err := l.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "child", MaxRatingAge: &teen, BlockedTags: []string{blocked},
		Libraries: []int64{l.libs[0].ID, l.libs[1].ID}})
	if err != nil || l.libs[0].Kind != db.LibraryMovies || l.libs[1].Kind != db.LibraryShows {
		t.Fatalf("a profile with every restriction: %v", err)
	}
	// What each profile can list, read the way a library page reads it.
	listable := map[db.Viewer]map[string]bool{}
	for _, v := range []db.Viewer{byRating, byLibrary, byLabel, child} {
		listable[v] = map[string]bool{}
		for _, lib := range l.libs {
			for _, kind := range []db.ItemKind{db.KindMovie, db.KindShow, db.KindEpisode, db.KindArtist, db.KindAlbum, db.KindTrack, db.KindBook} {
				items, err := l.d.Items(ctx, v, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{kind}, Limit: 200})
				for err == nil {
					for _, item := range items.Items {
						listable[v][item.PublicID] = true
					}
					if items.NextCursor == "" {
						break
					}
					items, err = l.d.Items(ctx, v, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{kind}, Limit: 200, Cursor: items.NextCursor})
				}
				if err != nil && !errors.Is(err, db.ErrNotFound) { // a library the profile may not open
					t.Fatal(err)
				}
			}
		}
	}
	// pagedErr reads every result of one kind, best first, and the count its first page gave.
	pagedErr := func(v db.Viewer, text, kind string) (ids []string, total int, err error) {
		q := db.SearchQuery{Text: text, Kind: kind, Limit: 50}
		for {
			found, err := l.d.Search(ctx, v, q)
			if err != nil {
				return nil, 0, fmt.Errorf("search %+v: %w", q, err)
			}
			for _, g := range found.Groups {
				if g.Kind != kind {
					continue
				}
				for _, item := range g.Items {
					ids = append(ids, item.PublicID)
				}
				if g.Counted {
					total = g.Total
				}
				q.Cursor = g.NextCursor
			}
			if q.Cursor == "" {
				slices.Sort(ids)
				return ids, total, nil
			}
		}
	}
	allowed := func(v db.Viewer, f *fact) bool {
		age, rated := ratingAges[f.rating]
		switch v {
		case byRating:
			return rated && age <= 13
		case byLibrary:
			return f.library == db.LibraryMovies || f.library == db.LibraryMusic
		case byLabel:
			return !slices.Contains(f.labels, blocked)
		case child:
			return rated && age <= 13 && (f.library == db.LibraryMovies || f.library == db.LibraryShows) && !slices.Contains(f.labels, blocked)
		}
		return true
	}
	if err := l.d.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	// A cap this small makes wide searches stop checking early, as they do in a large library.
	defer db.SetSearchCheckCap(60)()

	sorts := []string{db.SearchBest, db.SortTitle, db.SortYear, db.SortAdded}
	kinds := []string{"movie", "show", "episode", "artist", "album", "track", "book"}
	viewers := []db.Viewer{byRating, byLibrary, byLabel, child}
	rounds := 150
	minQueries, minShown := int64(2000), int64(6000)
	if db.RaceEnabled {
		rounds = 40
		minQueries, minShown = 500, 1500
	}
	var queries, shown atomic.Int64
	errs := make([]error, len(viewers))
	var wg sync.WaitGroup
	for idx, v := range viewers {
		wg.Add(1)
		go func(vi int, v db.Viewer) {
			defer wg.Done()
			r := rand.New(rand.NewPCG(uint64(3+vi), uint64(4+vi)))
			word := func() string {
				w := vocabulary[r.IntN(len(vocabulary))]
				return w[:1+r.IntN(len(w))]
			}
			check := func(text string, g db.SearchGroup) error {
				for _, item := range g.Items {
					if shown.Add(1); !allowed(v, facts[item.PublicID]) {
						return fmt.Errorf("search %q showed restricted %s %q", text, g.Kind, item.Title)
					}
				}
				for _, person := range g.People {
					if shown.Add(1); !slices.ContainsFunc(creditedOn[person.PublicID], func(f *fact) bool { return allowed(v, f) }) {
						return fmt.Errorf("search %q showed %q, who is on no title this profile may see", text, person.Name)
					}
				}
				return nil
			}
			for range rounds {
				text := word()
				if r.IntN(3) == 0 {
					text += " " + word()
				}
				found, err := l.d.Search(ctx, v, db.SearchQuery{Text: text})
				if err != nil {
					errs[vi] = fmt.Errorf("search %q: %w", text, err)
					return
				}
				unrestricted, err := l.d.Search(ctx, l.all, db.SearchQuery{Text: text})
				if err != nil {
					errs[vi] = err
					return
				}
				groups, everyone := found.Groups, unrestricted.Groups
				queries.Add(2)
				for n, g := range groups {
					if err := check(text, g); err != nil {
						errs[vi] = err
						return
					}
					if g.Total > everyone[n].Total || g.Total < len(g.Items)+len(g.People) && !g.TotalIsMinimum {
						errs[vi] = fmt.Errorf("search %q: %d %s results for a restricted profile, %d for everyone", text, g.Total, g.Kind, everyone[n].Total)
						return
					}
				}
				// One kind, sorted some way, paged to its end: every row is allowed, and there are
				// as many as the count said.
				q := db.SearchQuery{Text: text, Kind: kinds[r.IntN(len(kinds))], Sort: sorts[r.IntN(len(sorts))], Desc: r.IntN(2) == 0, Limit: 25}
				if q.Kind == "artist" && q.Sort != db.SearchBest {
					q.Sort = db.SortTitle
				}
				total, rows, minimum := -1, 0, false
				for {
					found, err := l.d.Search(ctx, v, q)
					groups := found.Groups
					if errors.Is(err, db.ErrInvalid) && q.Sort != db.SearchBest {
						total, rows = 0, 0 // too many matches to sort
						break
					}
					if err != nil {
						errs[vi] = fmt.Errorf("search %+v: %w", q, err)
						return
					}
					queries.Add(1)
					for _, g := range groups {
						if g.Kind == q.Kind {
							if err := check(text, g); err != nil {
								errs[vi] = err
								return
							}
							if rows += len(g.Items); g.Counted {
								total, minimum = g.Total, g.TotalIsMinimum
							}
							q.Cursor = g.NextCursor
						}
					}
					if q.Cursor == "" {
						break
					}
				}
				if rows != total || minimum {
					errs[vi] = fmt.Errorf("search %+v: counted %d (a minimum: %v), paged through %d; a count of titles is exact", q, total, minimum, rows)
					return
				}
				// What the profile finds, and how many it is told there are, is exactly what
				// everyone finds less what the profile cannot list.
				mine, counted, err := pagedErr(v, text, q.Kind)
				if err != nil {
					errs[vi] = err
					return
				}
				all, _, err := pagedErr(l.all, text, q.Kind)
				if err != nil {
					errs[vi] = err
					return
				}
				all = slices.DeleteFunc(all, func(id string) bool { return !listable[v][id] })
				if !slices.Equal(mine, all) || counted != len(all) {
					errs[vi] = fmt.Errorf("search %q, %s: the profile was shown %d and told %d; it can list %d of what matches", text, q.Kind, len(mine), counted, len(all))
					return
				}
				suggestions, err := l.d.SearchSuggestions(ctx, v, text, 20)
				if err != nil {
					errs[vi] = err
					return
				}
				queries.Add(1)
				for _, sug := range suggestions {
					if f := facts[sug.PublicID]; sug.Kind != "person" && !allowed(v, f) {
						errs[vi] = fmt.Errorf("search %q suggested restricted %q", text, sug.Title)
						return
					}
				}
			}
		}(idx, v)
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("%d queries showed %d results", queries.Load(), shown.Load())
	if queries.Load() < minQueries || shown.Load() < minShown {
		t.Fatalf("%d queries showed %d results; the test should show many", queries.Load(), shown.Load())
	}
}

// The recent searches are the last twenty, newest first, without repeats, per profile.
func TestSearchHistory(t *testing.T) {
	t.Parallel()
	s := newShelf(t)
	other, err := s.d.CreateSeedProfile(ctx, db.SeedProfile{Name: "other"})
	if err != nil {
		t.Fatal(err)
	}
	for n := range 25 {
		if err := s.d.RememberSearch(ctx, s.v, fmt.Sprint("query ", n)); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(s.d.RememberSearch(ctx, s.v, "  Query   20 "), s.d.RememberSearch(ctx, other, "theirs")); err != nil {
		t.Fatal(err)
	}
	history, err := s.d.SearchHistory(ctx, s.v)
	if err != nil || len(history) != 20 || history[0] != "Query 20" || history[1] != "query 24" || history[19] != "query 5" {
		t.Fatalf("history: %q, %v", history, err)
	}
	if err := s.d.ForgetSearches(ctx, s.v, "query 24"); err != nil {
		t.Fatal(err)
	}
	if history, _ = s.d.SearchHistory(ctx, s.v); len(history) != 19 || history[1] != "query 23" {
		t.Fatalf("history after forgetting one: %q", history)
	}
	if err := s.d.ForgetSearches(ctx, s.v, ""); err != nil {
		t.Fatal(err)
	}
	if history, _ = s.d.SearchHistory(ctx, s.v); len(history) != 0 {
		t.Fatalf("history after clearing: %q", history)
	}
	if history, _ = s.d.SearchHistory(ctx, other); len(history) != 1 {
		t.Fatalf("another profile's history: %q", history)
	}
}
