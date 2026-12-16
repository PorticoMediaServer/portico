package api

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func TestHomeTrimSummary(t *testing.T) {
	t.Parallel()
	if got := trimSummary("   \n\t  ", 300); got != "" {
		t.Fatalf("whitespace-only = %q, want empty", got)
	}
	if got := trimSummary("  Short overview.  ", 300); got != "Short overview." {
		t.Fatalf("short = %q, want trimmed", got)
	}
	exact := strings.Repeat("a", 300)
	if got := trimSummary(exact, 300); got != exact {
		t.Fatalf("exact 300 runes len = %d, want 300", utf8.RuneCountInString(got))
	}
	// Trailing whitespace right before the 300-rune cut must be trimmed cleanly.
	withSpaceAtCut := strings.Repeat("x", 295) + "     trailing words beyond limit"
	got := trimSummary(withSpaceAtCut, 300)
	if !utf8.ValidString(got) || utf8.RuneCountInString(got) > 300 || got != strings.Repeat("x", 295) {
		t.Fatalf("space-at-cut = %q (runes=%d)", got, utf8.RuneCountInString(got))
	}
	// Multi-byte UTF-8 (CJK + emoji) must never split a rune.
	multi := strings.Repeat("映画🎬", 200) // 400 runes
	gotMulti := trimSummary(multi, 300)
	if !utf8.ValidString(gotMulti) || utf8.RuneCountInString(gotMulti) != 300 {
		t.Fatalf("multi-byte valid=%v runes=%d, want true and 300", utf8.ValidString(gotMulti), utf8.RuneCountInString(gotMulti))
	}
}

func TestHomeAndLandingRowsIncludeBoundedSummaries(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	ctx := context.Background()

	movieLib, err := s.db.CreateLibrary(ctx, "Films", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	showLib, err := s.db.CreateLibrary(ctx, "Shows", db.LibraryShows, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	audioLib, err := s.db.CreateLibrary(ctx, "Audiobooks", db.LibraryAudiobooks, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC()
	longMovieSummary := "  A cyborg assassin is sent back in time to 1984 to kill Sarah Connor. " +
		strings.Repeat("Action café 🎬 ", 35)
	if utf8.RuneCountInString(strings.TrimSpace(longMovieSummary)) <= 300 {
		t.Fatal("test fixture movie summary must exceed 300 runes")
	}
	wantMovieSummary := trimSummary(longMovieSummary, homeSummaryMaxRunes)

	longEpSummary := strings.Repeat("Mystery unfolds in Winden. ", 20)
	if utf8.RuneCountInString(strings.TrimSpace(longEpSummary)) <= 300 {
		t.Fatal("test fixture episode summary must exceed 300 runes")
	}
	wantEpSummary := trimSummary(longEpSummary, homeSummaryMaxRunes)

	showSummary := "A missing child sets four families on a frantic hunt for answers."
	bookSummary := "Paul Atreides navigates politics and prophecy on desert planet Arrakis."

	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: movieLib.ID, PathID: movieLib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Items: []db.ImportItem{
			{
				Kind: db.KindMovie, Title: "The Terminator", Year: 1984, ReleaseDate: "1984-10-26",
				AddedAt: now.UnixMilli(), ContentRating: "R", DurationMS: 6_420_000, Summary: longMovieSummary,
				Keys: []db.ItemKey{{Kind: db.KeyName, Key: "terminator"}},
			},
			{
				Kind: db.KindMovie, Title: "No Summary Film", Year: 2020, ReleaseDate: "2020-05-01",
				AddedAt: now.Add(-time.Minute).UnixMilli(), ContentRating: "PG", DurationMS: 5_400_000, Summary: "",
				Keys: []db.ItemKey{{Kind: db.KeyName, Key: "nosummary"}},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	one := 1
	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: showLib.ID, PathID: showLib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Items: []db.ImportItem{
			{
				Kind: db.KindShow, Title: "Dark", Year: 2017, ReleaseDate: "2017-12-01",
				AddedAt: now.Add(-2 * time.Minute).UnixMilli(), ContentRating: "TV-MA", Summary: showSummary,
				Keys: []db.ItemKey{{Kind: db.KeyName, Key: "dark"}},
			},
			{
				Kind: db.KindSeason, Title: "Season 1", IndexNumber: &one,
				AddedAt: now.Add(-2 * time.Minute).UnixMilli(),
				Keys:    []db.ItemKey{{Kind: db.KeyName, Key: "dark/1"}},
				Parent:  &db.ItemKey{Kind: db.KeyName, Key: "dark"},
			},
			{
				Kind: db.KindEpisode, Title: "Secrets", IndexNumber: &one, ParentIndex: &one,
				AddedAt: now.Add(-2 * time.Minute).UnixMilli(), DurationMS: 3_000_000, Summary: longEpSummary,
				Keys:   []db.ItemKey{{Kind: db.KeyName, Key: "dark/1/1"}},
				Parent: &db.ItemKey{Kind: db.KeyName, Key: "dark/1"},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: audioLib.ID, PathID: audioLib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}},
		Items: []db.ImportItem{
			{
				Kind: db.KindAudiobook, Title: "Dune", Year: 1965, ReleaseDate: "1965-08-01",
				AddedAt: now.Add(-3 * time.Minute).UnixMilli(), DurationMS: 75_600_000, Summary: bookSummary,
				Keys: []db.ItemKey{{Kind: db.KeyName, Key: "dune"}},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Look up public IDs for playback progress setup.
	movies := get[ItemPage](t, s, owner, "/v1/items?library="+movieLib.PublicID+"&kind=movie").Items
	var terminatorID, noSummaryID string
	for _, it := range movies {
		if it.Summary != "" {
			t.Fatalf("regular browse GET /v1/items should not include movie summary, got %q on %s", it.Summary, it.Title)
		}
		switch it.Title {
		case "The Terminator":
			terminatorID = it.ID
		case "No Summary Film":
			noSummaryID = it.ID
		}
	}
	shows := get[ItemPage](t, s, owner, "/v1/items?library="+showLib.PublicID+"&kind=show").Items
	showID := shows[0].ID
	episodes := get[ItemPage](t, s, owner, "/v1/items?parent="+showID+"&kind=episode").Items
	episodeID := episodes[0].ID
	books := get[ItemPage](t, s, owner, "/v1/items?library="+audioLib.PublicID+"&kind=audiobook").Items
	bookID := books[0].ID

	// Put movie, episode, and audiobook in progress so they populate Continue rows.
	for _, id := range []string{terminatorID, episodeID, bookID} {
		if code := status(t, s, "PUT", "/v1/items/"+id+"/state", owner, map[string]any{"positionMs": 120_000}); code != 200 {
			t.Fatalf("PUT state %s = %d", id, code)
		}
	}

	checkBounded := func(label string, it Item, want string) {
		t.Helper()
		if it.Summary != want {
			t.Fatalf("%s (%s): Summary = %q, want %q", label, it.Title, it.Summary, want)
		}
		if !utf8.ValidString(it.Summary) {
			t.Fatalf("%s (%s): Summary is not valid UTF-8", label, it.Title)
		}
		if n := utf8.RuneCountInString(it.Summary); n > 300 {
			t.Fatalf("%s (%s): Summary has %d runes, want <= 300", label, it.Title, n)
		}
		if it.Summary != "" {
			last, _ := utf8.DecodeLastRuneInString(it.Summary)
			if unicode.IsSpace(last) {
				t.Fatalf("%s (%s): Summary has trailing whitespace: %q", label, it.Title, it.Summary)
			}
		}
	}
	itemByID := func(label string, items []Item, id string) Item {
		t.Helper()
		for _, it := range items {
			if it.ID == id {
				return it
			}
		}
		t.Fatalf("%s: item %s not found in %d items", label, id, len(items))
		return Item{}
	}
	rowByID := func(label string, rows []HomeRow, id string) HomeRow {
		t.Helper()
		for _, row := range rows {
			if row.ID == id {
				return row
			}
		}
		t.Fatalf("%s: row %q not found", label, id)
		return HomeRow{}
	}

	// 1. GET /v1/home
	home := get[Home](t, s, owner, "/v1/home")
	cont := rowByID("GET /v1/home", home.Rows, "continue")
	checkBounded("home continue movie", itemByID("home continue", cont.Items, terminatorID), wantMovieSummary)
	checkBounded("home continue episode", itemByID("home continue", cont.Items, episodeID), wantEpSummary)

	contBooks := rowByID("GET /v1/home", home.Rows, "continue_books")
	checkBounded("home continue_books", itemByID("home continue_books", contBooks.Items, bookID), bookSummary)

	added := rowByID("GET /v1/home", home.Rows, "recently_added")
	checkBounded("home recently_added movie", itemByID("home recently_added", added.Items, terminatorID), wantMovieSummary)
	checkBounded("home recently_added empty", itemByID("home recently_added", added.Items, noSummaryID), "")
	checkBounded("home recently_added show", itemByID("home recently_added", added.Items, showID), showSummary)
	checkBounded("home recently_added audiobook", itemByID("home recently_added", added.Items, bookID), bookSummary)

	released := rowByID("GET /v1/home", home.Rows, "recently_released")
	checkBounded("home recently_released movie", itemByID("home recently_released", released.Items, terminatorID), wantMovieSummary)
	checkBounded("home recently_released show", itemByID("home recently_released", released.Items, showID), showSummary)

	// 2. GET /v1/home/rows/{id}
	for _, tc := range []struct {
		path, id, want string
	}{
		{"/v1/home/rows/continue", terminatorID, wantMovieSummary},
		{"/v1/home/rows/continue", episodeID, wantEpSummary},
		{"/v1/home/rows/continue_books", bookID, bookSummary},
		{"/v1/home/rows/recently_added", terminatorID, wantMovieSummary},
		{"/v1/home/rows/recently_added", noSummaryID, ""},
		{"/v1/home/rows/recently_added", showID, showSummary},
		{"/v1/home/rows/recently_added", bookID, bookSummary},
		{"/v1/home/rows/recently_released", terminatorID, wantMovieSummary},
	} {
		row := get[HomeRow](t, s, owner, tc.path)
		checkBounded("GET "+tc.path, itemByID("GET "+tc.path, row.Items, tc.id), tc.want)
	}

	// 3. GET /v1/libraries/{id}/landing
	movieLanding := get[Home](t, s, owner, "/v1/libraries/"+movieLib.PublicID+"/landing")
	checkBounded("movie landing continue", itemByID("movie landing continue", rowByID("movie landing", movieLanding.Rows, "continue").Items, terminatorID), wantMovieSummary)
	checkBounded("movie landing recently_added", itemByID("movie landing recently_added", rowByID("movie landing", movieLanding.Rows, "recently_added").Items, terminatorID), wantMovieSummary)
	checkBounded("movie landing recently_added empty", itemByID("movie landing recently_added", rowByID("movie landing", movieLanding.Rows, "recently_added").Items, noSummaryID), "")
	checkBounded("movie landing recently_released", itemByID("movie landing recently_released", rowByID("movie landing", movieLanding.Rows, "recently_released").Items, terminatorID), wantMovieSummary)

	showLanding := get[Home](t, s, owner, "/v1/libraries/"+showLib.PublicID+"/landing")
	checkBounded("show landing continue", itemByID("show landing continue", rowByID("show landing", showLanding.Rows, "continue").Items, episodeID), wantEpSummary)
	checkBounded("show landing recently_added", itemByID("show landing recently_added", rowByID("show landing", showLanding.Rows, "recently_added").Items, showID), showSummary)

	audioLanding := get[Home](t, s, owner, "/v1/libraries/"+audioLib.PublicID+"/landing")
	checkBounded("audio landing continue", itemByID("audio landing continue", rowByID("audio landing", audioLanding.Rows, "continue").Items, bookID), bookSummary)
	checkBounded("audio landing recently_added", itemByID("audio landing recently_added", rowByID("audio landing", audioLanding.Rows, "recently_added").Items, bookID), bookSummary)
}
