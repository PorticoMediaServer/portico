package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/titledata/titledatatest"
)

// TestCrossLibraryHomeRowsDeduplicateCanonicalTitles exercises multi-library
// setups like "Films" + "Films from TMDB" (or "Movies" + "4K Movies") across
// every cross-library Home recommendation/discovery row, ensuring:
//   - identical external IDs (e.g. TMDB) across libraries appear once;
//   - identical (kind, normalized title, year) without external IDs appear once;
//   - different-year remakes (e.g. Dune 1984 vs Dune 2021) and conflicting
//     external IDs stay distinct;
//   - pagination and 40-card previews are not shortened below expected length
//     when more unique candidates exist;
//   - per-library landing pages and library-scoped rows still show their own
//     library's items.
func TestCrossLibraryHomeRowsDeduplicateCanonicalTitles(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	ctx := context.Background()

	libFilms, err := s.db.CreateLibrary(ctx, "Films", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	libFilmsTMDB, err := s.db.CreateLibrary(ctx, "Films from TMDB", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	libShows, err := s.db.CreateLibrary(ctx, "TV Shows", db.LibraryShows, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	libShowsTMDB, err := s.db.CreateLibrary(ctx, "TV Shows from TMDB", db.LibraryShows, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}

	// Build 48 distinct TMDB-matched movies duplicated across both film libraries,
	// plus unmatched title+year duplicates, different-year remakes, and conflicting-TMDB homonyms.
	baseAdded := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	filmsBatch := db.ImportBatch{LibraryID: libFilms.ID, PathID: libFilms.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}}
	tmdbBatch := db.ImportBatch{LibraryID: libFilmsTMDB.ID, PathID: libFilmsTMDB.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}}

	const matchedCount = 48
	for n := range matchedCount {
		title := fmt.Sprintf("Prestige Film %02d", n)
		switch n {
		case 0:
			title = "Interstellar"
		case 1:
			title = "Schindler's List"
		case 2:
			title = "Spirited Away"
		case 3:
			title = "The Lord of the Rings: The Return of the King"
		}
		tmdbID := strconv.Itoa(500000 + n)
		year := 2000 + (n % 24)
		release := fmt.Sprintf("%04d-05-%02d", year, (n%28)+1)
		rating := 9.5 - float64(n)*0.05
		added := baseAdded + int64(matchedCount-n)*10_000
		ext := []db.ExternalID{{Provider: "tmdb", ID: tmdbID}}

		fRef := db.FileRef{Name: fmt.Sprintf("film-%02d.mkv", n)}
		filmsBatch.Files = append(filmsBatch.Files, db.ImportFile{FileRef: fRef, Role: db.FileMedia, Size: 1000, DurationMS: 7200_000})
		filmsBatch.Items = append(filmsBatch.Items, db.ImportItem{
			Kind: db.KindMovie, Title: title, Year: year, ReleaseDate: release, AddedAt: added,
			CommunityRating: rating, ContentRating: "PG-13", Summary: "A classic film.",
			Tags:        []db.TagName{{Kind: db.TagGenre, Name: "Drama"}},
			Keys:        []db.ItemKey{{Kind: db.KeyName, Key: fmt.Sprintf("f-%02d", n)}},
			ExternalIDs: ext,
			Versions:    []db.ImportVersion{{Parts: []db.ImportPart{{File: fRef}}}},
		})

		tRef := db.FileRef{Name: fmt.Sprintf("tmdb-%02d.mkv", n)}
		tmdbBatch.Files = append(tmdbBatch.Files, db.ImportFile{FileRef: tRef, Role: db.FileMedia, Size: 2000, DurationMS: 7200_000})
		tmdbBatch.Items = append(tmdbBatch.Items, db.ImportItem{
			Kind: db.KindMovie, Title: title, Year: year, ReleaseDate: release, AddedAt: added - 1000,
			CommunityRating: rating, ContentRating: "PG-13", Summary: "A classic film.",
			Tags:        []db.TagName{{Kind: db.TagGenre, Name: "Drama"}},
			Keys:        []db.ItemKey{{Kind: db.KeyName, Key: fmt.Sprintf("t-%02d", n)}},
			ExternalIDs: ext,
			Versions:    []db.ImportVersion{{Parts: []db.ImportPart{{File: tRef}}}},
		})
	}

	// Unmatched title+year duplicate across libraries (no external IDs).
	localAdded := baseAdded + int64(matchedCount+5)*10_000
	for n, b := range []*db.ImportBatch{&filmsBatch, &tmdbBatch} {
		title := "Local Classic"
		if n == 1 {
			title = "  local classic  "
		}
		ref := db.FileRef{Name: fmt.Sprintf("local-%d.mkv", n)}
		b.Files = append(b.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: 500, DurationMS: 5400_000})
		b.Items = append(b.Items, db.ImportItem{
			Kind: db.KindMovie, Title: title, Year: 1999, ReleaseDate: "2026-05-20", AddedAt: localAdded - int64(n)*500,
			ContentRating: "PG", Summary: "An unmatched duplicate.",
			Tags:     []db.TagName{{Kind: db.TagGenre, Name: "Drama"}},
			Keys:     []db.ItemKey{{Kind: db.KeyName, Key: fmt.Sprintf("local-%d", n)}},
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}},
		})
	}

	// Different-year remakes without external IDs must stay distinct (Dune 1984 & Dune 2021).
	remakeAdded := baseAdded + int64(matchedCount+10)*10_000
	for idx, spec := range []struct {
		batch   *db.ImportBatch
		year    int
		release string
		key     string
	}{
		{&filmsBatch, 1984, "2026-05-22", "dune-1984"},
		{&tmdbBatch, 2021, "2026-05-23", "dune-2021"},
	} {
		ref := db.FileRef{Name: spec.key + ".mkv"}
		spec.batch.Files = append(spec.batch.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: 500, DurationMS: 6000_000})
		spec.batch.Items = append(spec.batch.Items, db.ImportItem{
			Kind: db.KindMovie, Title: "Dune", Year: spec.year, ReleaseDate: spec.release, AddedAt: remakeAdded + int64(idx)*1000,
			ContentRating: "PG-13", Summary: "Arrakis.",
			Tags:     []db.TagName{{Kind: db.TagGenre, Name: "Sci-Fi"}},
			Keys:     []db.ItemKey{{Kind: db.KeyName, Key: spec.key}},
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}},
		})
	}

	// Same title + same year with DIFFERENT TMDB IDs must stay distinct.
	homonymAdded := baseAdded + int64(matchedCount+8)*10_000
	for idx, spec := range []struct {
		batch  *db.ImportBatch
		tmdbID string
		key    string
	}{
		{&filmsBatch, "700001", "home-a"},
		{&tmdbBatch, "700002", "home-b"},
	} {
		ref := db.FileRef{Name: spec.key + ".mkv"}
		spec.batch.Files = append(spec.batch.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: 500, DurationMS: 5400_000})
		spec.batch.Items = append(spec.batch.Items, db.ImportItem{
			Kind: db.KindMovie, Title: "Home", Year: 2020, ReleaseDate: "2026-05-21", AddedAt: homonymAdded + int64(idx)*1000,
			ContentRating: "PG", Summary: "Distinct film.",
			Tags:        []db.TagName{{Kind: db.TagGenre, Name: "Drama"}},
			Keys:        []db.ItemKey{{Kind: db.KeyName, Key: spec.key}},
			ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: spec.tmdbID}},
			Versions:    []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}},
		})
	}

	if _, err := s.db.Import(ctx, filmsBatch); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Import(ctx, tmdbBatch); err != nil {
		t.Fatal(err)
	}

	// Build 12 distinct TMDB-matched shows duplicated across both show libraries (including Ted Lasso).
	const showCount = 12
	for libIdx, lib := range []db.Library{libShows, libShowsTMDB} {
		batch := db.ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}}
		for n := range showCount {
			title := fmt.Sprintf("Binge Series %02d", n)
			if n == 0 {
				title = "Ted Lasso"
			}
			showKey := db.ItemKey{Kind: db.KeyName, Key: fmt.Sprintf("s-%d-%02d", libIdx, n)}
			seasonKey := db.ItemKey{Kind: db.KeyName, Key: fmt.Sprintf("sn-%d-%02d", libIdx, n)}
			epKey := db.ItemKey{Kind: db.KeyName, Key: fmt.Sprintf("ep-%d-%02d", libIdx, n)}
			one := 1
			ref := db.FileRef{Name: fmt.Sprintf("ep-%d-%02d.mkv", libIdx, n)}
			added := baseAdded - int64(n+1)*10_000 - int64(libIdx)*500
			batch.Files = append(batch.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: 500, DurationMS: 2400_000})
			batch.Items = append(batch.Items,
				db.ImportItem{
					Kind: db.KindShow, Title: title, Year: 2020, ReleaseDate: "2020-08-14", AddedAt: added,
					CommunityRating: 9.0 - float64(n)*0.1, ContentRating: "TV-MA", Summary: "A show.",
					Tags:        []db.TagName{{Kind: db.TagGenre, Name: "Comedy"}},
					Keys:        []db.ItemKey{showKey},
					ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: strconv.Itoa(600000 + n)}},
				},
				db.ImportItem{
					Kind: db.KindSeason, Title: "Season 1", Parent: &showKey, IndexNumber: &one, AddedAt: added,
					Keys: []db.ItemKey{seasonKey},
				},
				db.ImportItem{
					Kind: db.KindEpisode, Title: "Pilot", Parent: &seasonKey, ParentIndex: &one, IndexNumber: &one, AddedAt: added,
					Keys:     []db.ItemKey{epKey},
					Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}},
				},
			)
		}
		if _, err := s.db.Import(ctx, batch); err != nil {
			t.Fatal(err)
		}
	}

	// Build a second profile restricted ONLY to libFilmsTMDB to verify restricted profiles
	// still see their allowed library's copy when another library's copy is invisible.
	var restrictedProfile Profile
	if w := call(t, s, "POST", "/v1/profiles", owner, ProfileCreate{Name: "TMDB Only"}, &restrictedProfile); w.Code != 200 {
		t.Fatalf("create profile: %d %s", w.Code, w.Body)
	}
	if w := call(t, s, "PUT", "/v1/profiles/"+restrictedProfile.ID+"/restrictions", owner, Restrictions{
		Libraries: []string{libFilmsTMDB.PublicID},
	}, nil); w.Code != 200 {
		t.Fatalf("set restrictions: %d %s", w.Code, w.Body)
	}
	var restrictedSession Session
	if w := call(t, s, "POST", "/v1/profiles/"+restrictedProfile.ID+"/select", signIn(t, s, 2).Session.AccessToken, ProfileSelect{}, &restrictedSession); w.Code != 200 {
		t.Fatalf("select profile: %d %s", w.Code, w.Body)
	}
	restricted := restrictedSession.AccessToken

	conn, err := sql.Open("sqlite", filepath.Join(filepath.Dir(s.setupFile), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := conn.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	// Mark libFilms as 1080p and libFilmsTMDB as 4K to verify deterministic best-copy tie-breaking.
	exec(`UPDATE items SET best_width = 1920 WHERE library_id = ?`, libFilms.ID)
	exec(`UPDATE items SET best_width = 3840 WHERE library_id = ?`, libFilmsTMDB.ID)

	// 1. Mood rows ("Prestige stories for you" & "Binge-worthy series for you").
	tdFile := titledatatest.File{
		Vocabulary: []titledatatest.Tag{
			{ID: 1, Key: "mood:prestige", RowLabel: "prestige stories"},
			{ID: 2, Key: "mood:binge", RowLabel: "binge-worthy series"},
		},
	}
	for n := range matchedCount {
		tdFile.Works = append(tdFile.Works, titledatatest.Work{
			QID:  int64(1000 + n),
			IDs:  map[int]string{titledatatest.TMDBMovie: strconv.Itoa(500000 + n)},
			Tags: map[int]int{1: 3},
		})
	}
	for n := range showCount {
		tdFile.Works = append(tdFile.Works, titledatatest.Work{
			QID:  int64(2000 + n),
			Show: true,
			IDs:  map[int]string{titledatatest.TMDBShow: strconv.Itoa(600000 + n)},
			Tags: map[int]int{2: 3},
		})
	}
	tdPath := filepath.Join(t.TempDir(), "titles.sqlite")
	titledatatest.Write(t, tdPath, tdFile)
	if err := db.PrepareTitleData(ctx, tdPath, "screen", "2026.45"); err != nil {
		t.Fatal(err)
	}
	if err := s.db.UseTitleData(tdPath); err != nil {
		t.Fatal(err)
	}
	for after := int64(0); ; {
		next, err := s.db.ApplyTitleData(ctx, after, 100)
		if err != nil {
			t.Fatal(err)
		}
		if next == 0 {
			break
		}
		after = next
	}

	// Watch the last 3 prestige films in libFilms (plus duplicate watch of the last one in libFilmsTMDB)
	// and the last 3 binge shows in libShows so both mood rows qualify.
	lib1Films := get[ItemPage](t, s, owner, "/v1/items?library="+libFilms.PublicID+"&kind=movie&sort=title&limit=200").Items
	lib2Films := get[ItemPage](t, s, owner, "/v1/items?library="+libFilmsTMDB.PublicID+"&kind=movie&sort=title&limit=200").Items
	lib1Shows := get[ItemPage](t, s, owner, "/v1/items?library="+libShows.PublicID+"&kind=show&sort=title&limit=200").Items
	findByTitle := func(items []Item, title string) Item {
		t.Helper()
		for _, it := range items {
			if it.Title == title {
				return it
			}
		}
		t.Fatalf("missing item %q", title)
		return Item{}
	}
	watchItem := func(id string) {
		t.Helper()
		if w := call(t, s, "PUT", "/v1/items/"+id+"/state", owner, map[string]any{"positionMs": 60_000}, nil); w.Code != 200 {
			t.Fatalf("progress %s: %d %s", id, w.Code, w.Body)
		}
		if w := call(t, s, "PUT", "/v1/items/"+id+"/state", owner, map[string]any{"watched": true}, nil); w.Code != 200 {
			t.Fatalf("watched %s: %d %s", id, w.Code, w.Body)
		}
	}
	for _, n := range []int{45, 46, 47} {
		watchItem(findByTitle(lib1Films, fmt.Sprintf("Prestige Film %02d", n)).ID)
	}
	// Also watch Prestige Film 47 in libFilmsTMDB to verify taste/reason dedup.
	watchItem(findByTitle(lib2Films, "Prestige Film 47").ID)
	for _, n := range []int{9, 10, 11} {
		show := findByTitle(lib1Shows, fmt.Sprintf("Binge Series %02d", n))
		eps := get[ItemPage](t, s, owner, "/v1/items?parent="+show.ID+"&kind=episode&limit=5").Items
		if len(eps) == 0 {
			t.Fatalf("show %s has no episodes", show.Title)
		}
		watchItem(eps[0].ID)
	}

	// Trigger and refresh mood rows.
	get[Home](t, s, owner, "/v1/home")
	if err := s.db.RefreshMoodRows(ctx); err != nil {
		t.Fatal(err)
	}

	home := get[Home](t, s, owner, "/v1/home")

	assertNoDuplicateTitleYear := func(rowName string, items []Item) {
		t.Helper()
		seen := map[string]string{}
		for _, it := range items {
			// Homonyms with distinct TMDB IDs (title "Home", 2020) are legitimately distinct.
			if it.Title == "Home" && it.Year == 2020 {
				continue
			}
			key := fmt.Sprintf("%s|%s|%d", it.Kind, strings.ToLower(strings.TrimSpace(it.Title)), it.Year)
			if prev, dup := seen[key]; dup {
				t.Fatalf("%s has duplicate canonical title %q (%d): %s and %s", rowName, it.Title, it.Year, prev, it.ID)
			}
			seen[key] = it.ID
		}
	}

	// Verify Spotlight has 5 distinct canonical titles.
	if len(home.Spotlight) != 5 {
		t.Fatalf("spotlight len = %d, want 5", len(home.Spotlight))
	}
	spotlightItems := make([]Item, len(home.Spotlight))
	for n, sl := range home.Spotlight {
		spotlightItems[n] = sl.Entry
	}
	assertNoDuplicateTitleYear("spotlight", spotlightItems)

	// Verify Mood rows on Home: full 40 items for prestige (45 remaining unique), 9 for binge,
	// zero duplicates, watched copies excluded across libraries, and non-duplicated Reason.
	var prestigeRow, bingeRow, recentAddedRow, recentReleasedRow HomeRow
	for _, row := range home.Rows {
		switch row.ID {
		case "mood:prestige":
			prestigeRow = row
		case "mood:binge":
			bingeRow = row
		case "recently_added":
			recentAddedRow = row
		case "recently_released":
			recentReleasedRow = row
		}
	}
	if len(prestigeRow.Items) != 40 || prestigeRow.NextCursor == "" {
		t.Fatalf("mood:prestige preview len=%d cursor=%q, want 40 with cursor", len(prestigeRow.Items), prestigeRow.NextCursor)
	}
	assertNoDuplicateTitleYear("home mood:prestige", prestigeRow.Items)
	if strings.Count(prestigeRow.Reason, "Prestige Film 47") > 1 {
		t.Fatalf("mood:prestige reason duplicated a title: %q", prestigeRow.Reason)
	}
	// Continue mood:prestige to end via See all and verify all 45 remaining unique titles appear once.
	prestigeAll := append([]Item(nil), prestigeRow.Items...)
	for cursor := prestigeRow.NextCursor; cursor != ""; {
		page := get[HomeRow](t, s, owner, "/v1/home/rows/mood:prestige?limit=7&total=true&cursor="+url.QueryEscape(cursor))
		if page.Total == nil || *page.Total != 45 {
			t.Fatalf("mood:prestige total = %v, want 45", page.Total)
		}
		prestigeAll = append(prestigeAll, page.Items...)
		cursor = page.NextCursor
	}
	if len(prestigeAll) != 45 {
		t.Fatalf("mood:prestige total paged = %d, want 45", len(prestigeAll))
	}
	assertNoDuplicateTitleYear("paged mood:prestige", prestigeAll)
	for _, it := range prestigeAll {
		if it.Title == "Prestige Film 45" || it.Title == "Prestige Film 46" || it.Title == "Prestige Film 47" {
			t.Fatalf("watched title %q leaked into mood:prestige via second library", it.Title)
		}
	}
	// Deterministic best-copy preference: libFilmsTMDB had 4K (3840w) vs libFilms 1080p (1920w).
	if prestigeRow.Items[0].LibraryID != libFilmsTMDB.PublicID {
		t.Fatalf("expected 4K copy from %s to win tie-break, got %s", libFilmsTMDB.PublicID, prestigeRow.Items[0].LibraryID)
	}

	if len(bingeRow.Items) != 9 {
		t.Fatalf("mood:binge len = %d, want 9 unique shows", len(bingeRow.Items))
	}
	assertNoDuplicateTitleYear("home mood:binge", bingeRow.Items)

	// Per-library Discover landing page for libFilms (which lost tie-breaks on Home!) MUST still
	// show its own library's items for mood:prestige, recently_added, and recently_released.
	landing1 := get[Home](t, s, owner, "/v1/libraries/"+libFilms.PublicID+"/landing")
	var lib1Prestige, lib1Added HomeRow
	for _, row := range landing1.Rows {
		if row.ID == "mood:prestige" {
			lib1Prestige = row
		}
		if row.ID == "recently_added" {
			lib1Added = row
		}
	}
	if len(lib1Prestige.Items) != 40 {
		t.Fatalf("libFilms landing mood:prestige len = %d, want 40", len(lib1Prestige.Items))
	}
	for _, it := range lib1Prestige.Items {
		if it.LibraryID != libFilms.PublicID {
			t.Fatalf("libFilms landing mood:prestige crossed library: %s", it.LibraryID)
		}
	}
	if len(lib1Added.Items) != 40 {
		t.Fatalf("libFilms landing recently_added len = %d, want 40", len(lib1Added.Items))
	}
	for _, it := range lib1Added.Items {
		if it.LibraryID != libFilms.PublicID {
			t.Fatalf("libFilms landing recently_added crossed library: %s", it.LibraryID)
		}
	}

	// 2. Cross-library Recently Added & Recently Released: full 40 items on Home, zero duplicates
	// across pages, exact totals, and remakes + conflicting-TMDB homonyms stay distinct.
	// Expected unique items across all libraries:
	//   48 matched movies + 1 Local Classic + 2 Dune remakes + 2 Home homonyms + 12 matched shows = 65.
	const wantUniqueTotal = matchedCount + 1 + 2 + 2 + showCount
	if len(recentAddedRow.Items) != 40 || recentAddedRow.NextCursor == "" {
		t.Fatalf("home recently_added len=%d cursor=%q, want 40 with cursor", len(recentAddedRow.Items), recentAddedRow.NextCursor)
	}
	assertNoDuplicateTitleYear("home recently_added", recentAddedRow.Items)

	addedPaged := append([]Item(nil), recentAddedRow.Items...)
	for cursor := recentAddedRow.NextCursor; cursor != ""; {
		page := get[HomeRow](t, s, owner, "/v1/home/rows/recently_added?limit=11&total=true&cursor="+url.QueryEscape(cursor))
		if page.Total == nil || *page.Total != wantUniqueTotal {
			t.Fatalf("recently_added total = %v, want %d", page.Total, wantUniqueTotal)
		}
		addedPaged = append(addedPaged, page.Items...)
		cursor = page.NextCursor
	}
	if len(addedPaged) != wantUniqueTotal {
		t.Fatalf("recently_added paged = %d, want %d", len(addedPaged), wantUniqueTotal)
	}
	assertNoDuplicateTitleYear("paged recently_added", addedPaged)

	// Verify Dune 1984 and Dune 2021 are BOTH present, Local Classic appears ONCE, and both Home (2020) homonyms appear.
	duneYears := []int{}
	localCount, homeCount := 0, 0
	for _, it := range addedPaged {
		if it.Title == "Dune" {
			duneYears = append(duneYears, it.Year)
		}
		if strings.EqualFold(strings.TrimSpace(it.Title), "Local Classic") {
			localCount++
		}
		if it.Title == "Home" && it.Year == 2020 {
			homeCount++
		}
	}
	slices.Sort(duneYears)
	if !slices.Equal(duneYears, []int{1984, 2021}) {
		t.Fatalf("remakes lost: Dune years = %v, want [1984 2021]", duneYears)
	}
	if localCount != 1 {
		t.Fatalf("unmatched title+year duplicate count = %d, want 1", localCount)
	}
	if homeCount != 2 {
		t.Fatalf("conflicting TMDB homonyms count = %d, want 2", homeCount)
	}

	if len(recentReleasedRow.Items) != 40 || recentReleasedRow.NextCursor == "" {
		t.Fatalf("home recently_released len=%d cursor=%q, want 40 with cursor", len(recentReleasedRow.Items), recentReleasedRow.NextCursor)
	}
	releasedPaged := append([]Item(nil), recentReleasedRow.Items...)
	for cursor := recentReleasedRow.NextCursor; cursor != ""; {
		page := get[HomeRow](t, s, owner, "/v1/home/rows/recently_released?limit=11&total=true&cursor="+url.QueryEscape(cursor))
		if page.Total == nil || *page.Total != wantUniqueTotal {
			t.Fatalf("recently_released total = %v, want %d", page.Total, wantUniqueTotal)
		}
		releasedPaged = append(releasedPaged, page.Items...)
		cursor = page.NextCursor
	}
	if len(releasedPaged) != wantUniqueTotal {
		t.Fatalf("recently_released paged = %d, want %d", len(releasedPaged), wantUniqueTotal)
	}
	assertNoDuplicateTitleYear("paged recently_released", releasedPaged)

	// 3. "Because you watched ..." cross-library dedup (seeds & candidates).
	// Link all films (including both library copies, Local Classic, Dune 1984 & 2021) via a shared director.
	exec(`INSERT INTO people(public_id,name,sort_name,updated_at) VALUES('shared_dir','Director','Director',0)`)
	exec(`INSERT INTO credits(item_id,position,person_id,role,library_id) SELECT id,0,(SELECT id FROM people WHERE public_id='shared_dir'),2,library_id FROM items WHERE kind=?`, db.KindMovie)

	ownerAccess, _ := s.tokens.CheckAccess(owner, time.Now())
	now := time.Now().Add(-time.Minute).UnixMilli()
	seed1 := findByTitle(lib1Films, "Interstellar")
	seed2 := findByTitle(lib2Films, "Interstellar")
	// Record plays on BOTH copies of Interstellar: should yield only ONE "Because you watched Interstellar" row.
	exec(`INSERT INTO play_history(profile_id,profile_name,account_name,item_id,client_event_id,played_at,item_kind,title)
		SELECT ?,'Owner','Owner',id,'bc-1',?,kind,title FROM items WHERE public_id=?`, ownerAccess.ProfileID, now-1000, seed1.ID)
	exec(`INSERT INTO play_history(profile_id,profile_name,account_name,item_id,client_event_id,played_at,item_kind,title)
		SELECT ?,'Owner','Owner',id,'bc-2',?,kind,title FROM items WHERE public_id=?`, ownerAccess.ProfileID, now, seed2.ID)

	homeAfterPlay := get[Home](t, s, owner, "/v1/home")
	becauseMatches := []HomeRow{}
	for _, row := range homeAfterPlay.Rows {
		if strings.HasPrefix(row.ID, "because:") && row.Title == "Because you watched Interstellar" {
			becauseMatches = append(becauseMatches, row)
		}
	}
	if len(becauseMatches) != 1 {
		t.Fatalf("expected 1 Because you watched Interstellar row, got %d", len(becauseMatches))
	}
	bcRow := becauseMatches[0]
	if len(bcRow.Items) != 40 || bcRow.NextCursor == "" {
		t.Fatalf("because preview len=%d cursor=%q, want 40 with cursor", len(bcRow.Items), bcRow.NextCursor)
	}
	bcAll := append([]Item(nil), bcRow.Items...)
	for cursor := bcRow.NextCursor; cursor != ""; {
		page := get[HomeRow](t, s, owner, "/v1/home/rows/"+bcRow.ID+"?limit=9&total=true&cursor="+url.QueryEscape(cursor))
		bcAll = append(bcAll, page.Items...)
		cursor = page.NextCursor
	}
	assertNoDuplicateTitleYear("paged because", bcAll)
	// Seed copy from other library + watched films 45..47 must not appear; Dune 1984 & 2021 must both appear.
	bcDune := []int{}
	for _, it := range bcAll {
		if it.Title == "Interstellar" {
			t.Fatal("other library copy of seed Interstellar was recommended in Because you watched Interstellar")
		}
		if it.Title == "Dune" {
			bcDune = append(bcDune, it.Year)
		}
	}
	slices.Sort(bcDune)
	if !slices.Equal(bcDune, []int{1984, 2021}) {
		t.Fatalf("because row lost remakes: Dune years = %v, want [1984 2021]", bcDune)
	}

	// 4. "Popular on this server": combines plays across library copies into one card.
	exec(`INSERT INTO preferences(profile_id,device_class,key,value,updated_at) VALUES(?,'',?,'true',0)`, ownerAccess.ProfileID, db.PrefShareActivity)
	filmA1 := findByTitle(lib1Films, "Schindler's List")
	filmA2 := findByTitle(lib2Films, "Schindler's List")
	filmB1 := findByTitle(lib1Films, "Spirited Away")
	// Schindler's List: 2 plays in lib1 + 2 plays in lib2 = 4 combined plays; Spirited Away: 3 plays in lib1.
	for n := range 2 {
		exec(`INSERT INTO play_history(profile_id,profile_name,account_name,item_id,client_event_id,played_at,item_kind,title)
			SELECT ?,'Owner','Owner',id,?,?,kind,title FROM items WHERE public_id=?`, ownerAccess.ProfileID, fmt.Sprintf("pop-a1-%d", n), now+int64(n), filmA1.ID)
		exec(`INSERT INTO play_history(profile_id,profile_name,account_name,item_id,client_event_id,played_at,item_kind,title)
			SELECT ?,'Owner','Owner',id,?,?,kind,title FROM items WHERE public_id=?`, ownerAccess.ProfileID, fmt.Sprintf("pop-a2-%d", n), now+10+int64(n), filmA2.ID)
	}
	for n := range 3 {
		exec(`INSERT INTO play_history(profile_id,profile_name,account_name,item_id,client_event_id,played_at,item_kind,title)
			SELECT ?,'Owner','Owner',id,?,?,kind,title FROM items WHERE public_id=?`, ownerAccess.ProfileID, fmt.Sprintf("pop-b-%d", n), now+20+int64(n), filmB1.ID)
	}
	popRow := get[HomeRow](t, s, owner, "/v1/home/rows/popular?total=true")
	assertNoDuplicateTitleYear("popular", popRow.Items)
	if len(popRow.Items) < 2 || popRow.Items[0].Title != "Schindler's List" || popRow.Items[1].Title != "Spirited Away" {
		t.Fatalf("popular did not combine canonical plays: got %+v", popRow.Items)
	}

	// 5. "Trending now": 45 trending TMDB IDs present in both film libraries appear once each,
	// with full 40-item preview, and restricted user still sees libFilmsTMDB's copies.
	type tmdbRes struct {
		ID        int64  `json:"id"`
		MediaType string `json:"media_type"`
	}
	var trendingList []tmdbRes
	for n := range 45 {
		trendingList = append(trendingList, tmdbRes{ID: int64(500000 + n), MediaType: "movie"})
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"page": 1, "total_pages": 1, "results": trendingList})
	}))
	defer upstream.Close()
	s.UseTMDBHost(upstream.URL)
	if err := s.metadata.RefreshTrending(ctx, time.Now()); err != nil {
		t.Fatal(err)
	}
	var trendPreview HomeRow
	for _, row := range get[Home](t, s, owner, "/v1/home").Rows {
		if row.ID == "trending" {
			trendPreview = row
		}
	}
	if len(trendPreview.Items) != 40 || trendPreview.NextCursor == "" {
		t.Fatalf("trending preview len=%d cursor=%q, want 40 with cursor", len(trendPreview.Items), trendPreview.NextCursor)
	}
	assertNoDuplicateTitleYear("home trending", trendPreview.Items)
	trendAll := append([]Item(nil), trendPreview.Items...)
	for cursor := trendPreview.NextCursor; cursor != ""; {
		page := get[HomeRow](t, s, owner, "/v1/home/rows/trending?limit=10&total=true&cursor="+url.QueryEscape(cursor))
		if page.Total == nil || *page.Total != 45 {
			t.Fatalf("trending total = %v, want 45", page.Total)
		}
		trendAll = append(trendAll, page.Items...)
		cursor = page.NextCursor
	}
	if len(trendAll) != 45 {
		t.Fatalf("trending paged = %d, want 45", len(trendAll))
	}
	assertNoDuplicateTitleYear("paged trending", trendAll)

	// Restricted profile (only allowed libFilmsTMDB) still sees all 45 trending titles from libFilmsTMDB.
	restrictedTrend := get[HomeRow](t, s, restricted, "/v1/home/rows/trending?limit=100&total=true")
	if len(restrictedTrend.Items) != 45 || restrictedTrend.Total == nil || *restrictedTrend.Total != 45 {
		t.Fatalf("restricted trending len=%d total=%v, want 45", len(restrictedTrend.Items), restrictedTrend.Total)
	}
	for _, it := range restrictedTrend.Items {
		if it.LibraryID != libFilmsTMDB.PublicID {
			t.Fatalf("restricted trending leaked library %s", it.LibraryID)
		}
	}
}
