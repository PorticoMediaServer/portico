package api

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/titledata/titledatatest"
)

func TestLibraryIncludeOnHomeOptionAndFiltering(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	ctx := context.Background()

	// Create two movie libraries via the owner API so default options are exercised end-to-end.
	dirMain := t.TempDir()
	dirArchive := t.TempDir()
	var mainLib, archiveLib AdminLibrary
	if w := call(t, s, http.MethodPost, "/v1/admin/libraries", owner, LibraryCreate{
		Name: "Main Films", Kind: db.LibraryMovies, Folders: []string{dirMain},
	}, &mainLib); w.Code != http.StatusOK {
		t.Fatalf("POST main library -> %d: %s", w.Code, w.Body)
	}
	if w := call(t, s, http.MethodPost, "/v1/admin/libraries", owner, LibraryCreate{
		Name: "Archive Films", Kind: db.LibraryMovies, Folders: []string{dirArchive},
	}, &archiveLib); w.Code != http.StatusOK {
		t.Fatalf("POST archive library -> %d: %s", w.Code, w.Body)
	}
	if mainLib.Options.IncludeOnHome == nil || !*mainLib.Options.IncludeOnHome {
		t.Fatalf("new library includeOnHome = %v, want true", mainLib.Options.IncludeOnHome)
	}
	if archiveLib.Options.IncludeOnHome == nil || !*archiveLib.Options.IncludeOnHome {
		t.Fatalf("archive library includeOnHome = %v, want true", archiveLib.Options.IncludeOnHome)
	}

	// Lookup internal library rows to import test items directly.
	allLibs, err := s.db.AllLibraries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var dbMain, dbArchive db.Library
	for _, l := range allLibs {
		switch l.PublicID {
		case mainLib.ID:
			dbMain = l
		case archiveLib.ID:
			dbArchive = l
		}
	}

	// Turn off includeOnHome on Archive Films via PATCH.
	off := false
	patched := patchJSON[AdminLibrary](t, s, owner, "/v1/admin/libraries/"+archiveLib.ID, map[string]any{
		"options": map[string]any{"includeOnHome": off},
	})
	if patched.Options.IncludeOnHome == nil || *patched.Options.IncludeOnHome {
		t.Fatalf("after PATCH includeOnHome=false, got %v", patched.Options.IncludeOnHome)
	}

	// Unrelated PATCH without options preserves includeOnHome=false.
	renamed := patchJSON[AdminLibrary](t, s, owner, "/v1/admin/libraries/"+archiveLib.ID, map[string]any{
		"name": "Archive Vault",
	})
	if renamed.Name != "Archive Vault" {
		t.Fatalf("renamed.Name = %q, want Archive Vault", renamed.Name)
	}
	if renamed.Options.IncludeOnHome == nil || *renamed.Options.IncludeOnHome {
		t.Fatalf("PATCH without options reset includeOnHome to %v, want false", renamed.Options.IncludeOnHome)
	}

	// PATCH with options omitting includeOnHome also preserves false.
	depthEdited := patchJSON[AdminLibrary](t, s, owner, "/v1/admin/libraries/"+archiveLib.ID, map[string]any{
		"options": map[string]any{"depth": db.DepthComplete},
	})
	if depthEdited.Options.Depth != db.DepthComplete {
		t.Fatalf("depth = %q, want complete", depthEdited.Options.Depth)
	}
	if depthEdited.Options.IncludeOnHome == nil || *depthEdited.Options.IncludeOnHome {
		t.Fatalf("PATCH omitting includeOnHome reset it to %v, want false", depthEdited.Options.IncludeOnHome)
	}

	// Import items:
	// - Main Films: 10 movies (0..9) + shared trending duplicate ("Shared Hit", TMDB 900100)
	// - Archive Films: 4 newer/higher-rated movies (A0..A3) + a higher-res copy of "Shared Hit"
	//   (TMDB 900100) + a uniquely-named movie ("Vault Exclusive") for Search/Continue/Landing checks.
	baseAdded := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	mainBatch := db.ImportBatch{LibraryID: dbMain.ID, PathID: dbMain.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}}
	archiveBatch := db.ImportBatch{LibraryID: dbArchive.ID, PathID: dbArchive.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}}

	for n := range 10 {
		ref := db.FileRef{Name: fmt.Sprintf("main-%02d.mkv", n)}
		mainBatch.Files = append(mainBatch.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: 1000, DurationMS: 7200_000})
		mainBatch.Items = append(mainBatch.Items, db.ImportItem{
			Kind: db.KindMovie, Title: fmt.Sprintf("Main Film %02d", n), Year: 2020 + (n % 5),
			ReleaseDate: fmt.Sprintf("2025-04-%02d", n+1), AddedAt: baseAdded + int64(n)*10_000,
			CommunityRating: 8.5 - float64(n)*0.1, ContentRating: "PG-13", Summary: "A main library film.",
			Tags:        []db.TagName{{Kind: db.TagGenre, Name: "Drama"}, {Kind: db.TagGenre, Name: "SharedGenre"}},
			Keys:        []db.ItemKey{{Kind: db.KeyName, Key: fmt.Sprintf("m-%02d", n)}},
			ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: strconv.Itoa(800000 + n)}},
			Versions:    []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}},
		})
	}
	// Shared Hit in Main vs Archive (newer addedAt) so Archive would normally appear in Trending/Home.
	mainHitRef := db.FileRef{Name: "shared-hit-1080p.mkv"}
	mainBatch.Files = append(mainBatch.Files, db.ImportFile{FileRef: mainHitRef, Role: db.FileMedia, Size: 1000, DurationMS: 7200_000})
	mainBatch.Items = append(mainBatch.Items, db.ImportItem{
		Kind: db.KindMovie, Title: "Shared Hit", Year: 2025, ReleaseDate: "2025-05-01", AddedAt: baseAdded + 200_000,
		CommunityRating: 9.0, ContentRating: "PG-13", Summary: "A shared film.",
		Tags:        []db.TagName{{Kind: db.TagGenre, Name: "Drama"}},
		Keys:        []db.ItemKey{{Kind: db.KeyName, Key: "m-shared"}},
		ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: "900100"}},
		Versions:    []db.ImportVersion{{Parts: []db.ImportPart{{File: mainHitRef}}}},
	})

	archiveHitRef := db.FileRef{Name: "shared-hit-4k.mkv"}
	archiveBatch.Files = append(archiveBatch.Files, db.ImportFile{FileRef: archiveHitRef, Role: db.FileMedia, Size: 4000, DurationMS: 7200_000})
	archiveBatch.Items = append(archiveBatch.Items, db.ImportItem{
		Kind: db.KindMovie, Title: "Shared Hit", Year: 2025, ReleaseDate: "2025-05-01", AddedAt: baseAdded + 900_000,
		CommunityRating: 9.0, ContentRating: "PG-13", Summary: "A shared film.",
		Tags:        []db.TagName{{Kind: db.TagGenre, Name: "Drama"}},
		Keys:        []db.ItemKey{{Kind: db.KeyName, Key: "a-shared"}},
		ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: "900100"}},
		Versions:    []db.ImportVersion{{Parts: []db.ImportPart{{File: archiveHitRef}}}},
	})

	for n := range 4 {
		ref := db.FileRef{Name: fmt.Sprintf("archive-%02d.mkv", n)}
		title := fmt.Sprintf("Archive Film %02d", n)
		if n == 0 {
			title = "Vault Exclusive"
		}
		archiveBatch.Files = append(archiveBatch.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: 2000, DurationMS: 7200_000})
		archiveBatch.Items = append(archiveBatch.Items, db.ImportItem{
			Kind: db.KindMovie, Title: title, Year: 2026,
			ReleaseDate: fmt.Sprintf("2026-05-%02d", n+10), AddedAt: baseAdded + int64(500+n)*10_000,
			CommunityRating: 9.9 - float64(n)*0.05, ContentRating: "PG-13", Summary: "An archive-only film.",
			Tags:        []db.TagName{{Kind: db.TagGenre, Name: "Drama"}, {Kind: db.TagGenre, Name: "VaultOnlyGenre"}},
			Keys:        []db.ItemKey{{Kind: db.KeyName, Key: fmt.Sprintf("a-%02d", n)}},
			ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: strconv.Itoa(910000 + n)}},
			Versions:    []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}},
		})
	}

	if _, err := s.db.Import(ctx, mainBatch); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Import(ctx, archiveBatch); err != nil {
		t.Fatal(err)
	}

	mainItems := get[ItemPage](t, s, owner, "/v1/items?library="+mainLib.ID+"&limit=50").Items
	archiveItems := get[ItemPage](t, s, owner, "/v1/items?library="+archiveLib.ID+"&limit=50").Items
	if len(mainItems) != 11 || len(archiveItems) != 5 {
		t.Fatalf("imported main=%d archive=%d, want 11 and 5", len(mainItems), len(archiveItems))
	}

	itemByTitle := func(items []Item, title string) Item {
		t.Helper()
		for _, it := range items {
			if it.Title == title {
				return it
			}
		}
		t.Fatalf("missing item %q", title)
		return Item{}
	}
	mainHit := itemByTitle(mainItems, "Shared Hit")
	vaultExclusive := itemByTitle(archiveItems, "Vault Exclusive")

	// Seed TMDB Trending with Archive-only item, Shared Hit, and Main Film 00.
	if err := s.db.SaveTMDBTrending(ctx, []db.TMDBTrendingTitle{
		{Kind: db.KindMovie, ID: "910000"}, // Vault Exclusive (Archive only)
		{Kind: db.KindMovie, ID: "900100"}, // Shared Hit (both; Archive has 4K)
		{Kind: db.KindMovie, ID: "800000"}, // Main Film 00
	}, s.now()); err != nil {
		t.Fatal(err)
	}

	// Build mood title data covering all Main and Archive movies so both qualify for "mood:cozy".
	tdFile := titledatatest.File{
		Vocabulary: []titledatatest.Tag{
			{ID: 1, Key: "mood:cozy", RowLabel: "cozy stories"},
		},
	}
	for n := range 10 {
		tdFile.Works = append(tdFile.Works, titledatatest.Work{
			QID:  int64(100 + n),
			IDs:  map[int]string{titledatatest.TMDBMovie: strconv.Itoa(800000 + n)},
			Tags: map[int]int{1: 3},
		})
	}
	for n := range 4 {
		tdFile.Works = append(tdFile.Works, titledatatest.Work{
			QID:  int64(200 + n),
			IDs:  map[int]string{titledatatest.TMDBMovie: strconv.Itoa(910000 + n)},
			Tags: map[int]int{1: 3},
		})
	}
	tdFile.Works = append(tdFile.Works, titledatatest.Work{
		QID:  300,
		IDs:  map[int]string{titledatatest.TMDBMovie: "900100"},
		Tags: map[int]int{1: 3},
	})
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

	// Record plays so Popular, Because you watched, and Mood rows populate:
	// - Play Main Film 00, 01, 02 (3 cozy films -> triggers mood:cozy, popular, and because:Main Film 02)
	// - Play Archive Film 01 three times (would top Popular and seed Because if not excluded!)
	// - Start watching Vault Exclusive (in-progress -> MUST still appear in Continue Watching!)
	ownerAccess, err := s.tokens.CheckAccess(owner, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	rawDB, err := sql.Open("sqlite", "file:"+filepath.Join(s.dataDir, "main.db")+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	execSQL := func(q string, args ...any) {
		t.Helper()
		if _, err := rawDB.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	execSQL(`INSERT INTO preferences(profile_id,device_class,key,value,updated_at) VALUES(?,'',?,'true',0)`, ownerAccess.ProfileID, db.PrefShareActivity)
	execSQL(`INSERT INTO people(public_id,name,sort_name,updated_at) VALUES('shared_dir','Director','Director',0)`)
	execSQL(`INSERT INTO credits(item_id,position,person_id,role,library_id) SELECT id,0,(SELECT id FROM people WHERE public_id='shared_dir'),2,library_id FROM items WHERE kind=?`, db.KindMovie)

	nowMS := time.Now().Add(-time.Minute).UnixMilli()
	for idx, id := range []string{
		itemByTitle(mainItems, "Main Film 00").ID,
		itemByTitle(mainItems, "Main Film 01").ID,
		itemByTitle(mainItems, "Main Film 02").ID,
	} {
		if w := call(t, s, http.MethodPut, "/v1/items/"+id+"/state", owner, map[string]any{"positionMs": 60_000}, nil); w.Code != http.StatusOK {
			t.Fatalf("PUT position %s -> %d: %s", id, w.Code, w.Body)
		}
		if w := call(t, s, http.MethodPut, "/v1/items/"+id+"/state", owner, map[string]any{"watched": true}, nil); w.Code != http.StatusOK {
			t.Fatalf("PUT state %s -> %d: %s", id, w.Code, w.Body)
		}
		execSQL(`INSERT INTO play_history(profile_id,profile_name,account_name,item_id,client_event_id,played_at,item_kind,title)
			SELECT ?,'Owner','Owner',id,?,?,kind,title FROM items WHERE public_id=?`,
			ownerAccess.ProfileID, fmt.Sprintf("main-play-%d", idx), nowMS+int64(idx)*1000, id)
	}
	archivePlayedID := itemByTitle(archiveItems, "Archive Film 01").ID
	for idx := range 3 {
		if w := call(t, s, http.MethodPut, "/v1/items/"+archivePlayedID+"/state", owner, map[string]any{"positionMs": 60_000}, nil); w.Code != http.StatusOK {
			t.Fatalf("PUT archive position -> %d: %s", w.Code, w.Body)
		}
		if w := call(t, s, http.MethodPut, "/v1/items/"+archivePlayedID+"/state", owner, map[string]any{"watched": true}, nil); w.Code != http.StatusOK {
			t.Fatalf("PUT archive state -> %d: %s", w.Code, w.Body)
		}
		execSQL(`INSERT INTO play_history(profile_id,profile_name,account_name,item_id,client_event_id,played_at,item_kind,title)
			SELECT ?,'Owner','Owner',id,?,?,kind,title FROM items WHERE public_id=?`,
			ownerAccess.ProfileID, fmt.Sprintf("arch-play-%d", idx), nowMS+10_000+int64(idx)*1000, archivePlayedID)
	}
	if w := call(t, s, http.MethodPut, "/v1/items/"+vaultExclusive.ID+"/state", owner, map[string]any{"positionMs": 600_000}, nil); w.Code != http.StatusOK {
		t.Fatalf("PUT vault position -> %d: %s", w.Code, w.Body)
	}

	// Prime mood rows.
	_ = get[Home](t, s, owner, "/v1/home")
	if err := s.db.RefreshMoodRows(ctx); err != nil {
		t.Fatal(err)
	}

	home := get[Home](t, s, owner, "/v1/home")

	archiveIDs := map[string]bool{}
	for _, it := range archiveItems {
		archiveIDs[it.ID] = true
	}
	assertNoArchiveItems := func(where string, items []Item) {
		t.Helper()
		for _, it := range items {
			if archiveIDs[it.ID] {
				t.Fatalf("%s leaked excluded-library item %q (%s)", where, it.Title, it.ID)
			}
		}
	}

	// 1. Spotlight: only Main Films.
	if len(home.Spotlight) == 0 {
		t.Fatalf("spotlight is empty, want Main Films items")
	}
	for _, sl := range home.Spotlight {
		if archiveIDs[sl.Entry.ID] {
			t.Fatalf("spotlight leaked excluded-library item %q (%s)", sl.Entry.Title, sl.Entry.ID)
		}
	}

	// 2. Continue Watching: Vault Exclusive (in-progress) MUST remain visible.
	continueRow := findHomeRow(t, home.Rows, "continue")
	if !slices.ContainsFunc(continueRow.Items, func(it Item) bool { return it.ID == vaultExclusive.ID }) {
		t.Fatalf("Continue Watching should still show active in-progress item %q from excluded library, got %v", vaultExclusive.Title, continueRow.Items)
	}

	// 3. Cross-library discovery & recommendation rows on GET /v1/home and GET /v1/home/rows/{id}.
	for _, rowID := range []string{"recently_added", "recently_released", "popular", "trending", "mood:cozy"} {
		row := findHomeRow(t, home.Rows, rowID)
		if len(row.Items) == 0 {
			t.Fatalf("Home row %q unexpectedly empty", rowID)
		}
		assertNoArchiveItems("GET /v1/home row "+rowID, row.Items)

		full := get[HomeRow](t, s, owner, "/v1/home/rows/"+url.PathEscape(rowID)+"?total=true&limit=50")
		assertNoArchiveItems("GET /v1/home/rows/"+rowID, full.Items)
		if rowID == "recently_added" && (full.Total == nil || *full.Total != 11) {
			t.Fatalf("recently_added total = %v, want 11 (only Main Films)", full.Total)
		}
		if rowID == "recently_released" && (full.Total == nil || *full.Total != 11) {
			t.Fatalf("recently_released total = %v, want 11 (only Main Films)", full.Total)
		}
	}

	// 4. Trending picks Main's copy of Shared Hit (not Archive's higher-res copy) and omits Vault Exclusive.
	trendingRow := findHomeRow(t, home.Rows, "trending")
	if !slices.ContainsFunc(trendingRow.Items, func(it Item) bool { return it.ID == mainHit.ID }) {
		t.Fatalf("Trending should pick included-library copy of Shared Hit (%s), got %v", mainHit.ID, trendingRow.Items)
	}

	// 5. Because you watched: Archive Film 01 must NOT seed a row, and Main's seed row must exclude Archive items.
	foundMainBecause := false
	for _, row := range home.Rows {
		if row.ID == "because:"+archivePlayedID {
			t.Fatalf("excluded-library play seeded Home row %q", row.ID)
		}
		if len(row.ID) > 8 && row.ID[:8] == "because:" {
			foundMainBecause = true
			assertNoArchiveItems("GET /v1/home row "+row.ID, row.Items)
			full := get[HomeRow](t, s, owner, "/v1/home/rows/"+url.PathEscape(row.ID)+"?limit=50")
			assertNoArchiveItems("GET /v1/home/rows/"+row.ID, full.Items)
		}
	}
	if !foundMainBecause {
		t.Fatalf("expected at least one because:* row from Main Films")
	}
	// Requesting the excluded seed row directly must return 404.
	if w := call(t, s, http.MethodGet, "/v1/home/rows/because:"+archivePlayedID, owner, nil, nil); w.Code != http.StatusNotFound {
		t.Fatalf("GET /v1/home/rows/because:<excluded> = %d, want 404", w.Code)
	}

	// 6. Facets on cross-library Home rows exclude Archive-only genres.
	for _, rowID := range []string{"recently_added", "recently_released"} {
		facets := get[Facets](t, s, owner, "/v1/facets?homeRow="+rowID+"&facet=genre")
		for _, v := range facets.Values {
			if v.Label == "VaultOnlyGenre" {
				t.Fatalf("facets for homeRow=%s leaked excluded library genre %q", rowID, v.Label)
			}
		}
	}

	// 7. Excluded library remains 100% accessible on its own library landing, browse, and Search.
	landing := get[Home](t, s, owner, "/v1/libraries/"+archiveLib.ID+"/landing")
	landingAdded := findHomeRow(t, landing.Rows, "recently_added")
	if len(landingAdded.Items) != 5 {
		t.Fatalf("excluded library landing recently_added = %d, want 5", len(landingAdded.Items))
	}
	landingReleased := findHomeRow(t, landing.Rows, "recently_released")
	if len(landingReleased.Items) != 5 {
		t.Fatalf("excluded library landing recently_released = %d, want 5", len(landingReleased.Items))
	}
	landingSeeAll := get[HomeRow](t, s, owner, "/v1/home/rows/recently_added?library="+archiveLib.ID+"&limit=50")
	if len(landingSeeAll.Items) != 5 {
		t.Fatalf("library-scoped recently_added = %d, want 5", len(landingSeeAll.Items))
	}
	s.db.StartSearch(filepath.Join(t.TempDir(), "search.db"), slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := s.db.SearchCaughtUp(ctx); err != nil {
		t.Fatal(err)
	}
	searchRes := get[SearchResults](t, s, owner, "/v1/search?q="+url.QueryEscape("Vault Exclusive"))
	foundInSearch := false
	for _, g := range searchRes.Groups {
		for _, it := range g.Items {
			if it.ID == vaultExclusive.ID {
				foundInSearch = true
			}
		}
	}
	if !foundInSearch {
		t.Fatalf("Search did not find %q from excluded library", vaultExclusive.Title)
	}

	// 8. Turning includeOnHome OFF on the remaining library leaves Home empty cleanly (no errors),
	// and also immediately hides its mood row items even before RefreshMoodRows runs.
	patchJSON[AdminLibrary](t, s, owner, "/v1/admin/libraries/"+mainLib.ID, map[string]any{
		"options": map[string]any{"includeOnHome": false},
	})
	emptyHome := get[Home](t, s, owner, "/v1/home")
	if len(emptyHome.Spotlight) != 0 {
		t.Fatalf("all libraries excluded: spotlight len = %d, want 0", len(emptyHome.Spotlight))
	}
	for _, row := range emptyHome.Rows {
		if row.ID == "continue" {
			continue
		}
		if len(row.Items) != 0 {
			t.Fatalf("all libraries excluded: row %q still has %d items", row.ID, len(row.Items))
		}
	}

	// 9. Re-enabling includeOnHome = true on Archive Vault brings Vault Exclusive onto Home!
	reEnabled := patchJSON[AdminLibrary](t, s, owner, "/v1/admin/libraries/"+archiveLib.ID, map[string]any{
		"options": map[string]any{"includeOnHome": true},
	})
	if reEnabled.Options.IncludeOnHome == nil || !*reEnabled.Options.IncludeOnHome {
		t.Fatalf("re-enabled includeOnHome = %v, want true", reEnabled.Options.IncludeOnHome)
	}
	restoredHome := get[Home](t, s, owner, "/v1/home")
	restoredAdded := findHomeRow(t, restoredHome.Rows, "recently_added")
	if !slices.ContainsFunc(restoredAdded.Items, func(it Item) bool { return it.ID == vaultExclusive.ID }) {
		t.Fatalf("after re-enabling includeOnHome, Recently Added missing %q", vaultExclusive.Title)
	}
}

func findHomeRow(t *testing.T, rows []HomeRow, id string) HomeRow {
	t.Helper()
	for _, r := range rows {
		if r.ID == id {
			return r
		}
	}
	t.Fatalf("missing Home row %q", id)
	return HomeRow{}
}

func patchJSON[T any](t *testing.T, s *Server, token, path string, body any) T {
	t.Helper()
	var out T
	if w := call(t, s, http.MethodPatch, path, token, body, &out); w.Code != http.StatusOK {
		t.Fatalf("PATCH %s -> %d: %s", path, w.Code, w.Body)
	}
	return out
}
