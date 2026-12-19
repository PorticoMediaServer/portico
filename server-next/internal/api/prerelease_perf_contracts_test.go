package api

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/artwork"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func encodeTestJPEG(t *testing.T, w, h int, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func encodeTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := h / 4; y < (h*3)/4; y++ {
		for x := w / 4; x < (w*3)/4; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 255, G: 220, B: 80, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestImageThresholdNoVaryAcceptEncodingAndWeakIfNoneMatch(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	backdrop := encodeTestJPEG(t, 2400, 1350, color.RGBA{R: 40, G: 80, B: 140, A: 255})
	hash, err := s.artwork.Hash(backdrop)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.artwork.PutSized(hash, backdrop, artwork.Artwork); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		query string
		wantW int
		wantH int
	}{
		{"?w=400", 500, 281},
		{"?w=500&h=281", 500, 281},
		{"?size=small", 500, 281},
		{"?w=480&h=480", 1920, 1080},
		{"?w=551&h=310", 1920, 1080},
		{"?w=1280&h=720", 1920, 1080},
		{"?size=large", 1920, 1080},
		{"", 1920, 1080},
	} {
		req := httptest.NewRequest("GET", "/v1/images/"+hash+tc.query, nil)
		req.Header.Set("Accept-Encoding", "zstd, gzip")
		w := serve(s, req)
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s: code=%d", tc.query, w.Code)
		}
		if hasVaryToken(w.Header(), "Accept-Encoding") {
			t.Fatalf("GET %s leaked Vary: Accept-Encoding onto image response: %v", tc.query, w.Header().Values("Vary"))
		}
		if w.Header().Get("Content-Encoding") != "" {
			t.Fatalf("GET %s compressed image response: %q", tc.query, w.Header().Get("Content-Encoding"))
		}
		cfg, _, err := image.DecodeConfig(bytes.NewReader(w.Body.Bytes()))
		if err != nil || cfg.Width != tc.wantW || cfg.Height != tc.wantH {
			t.Fatalf("GET %s: got %dx%d (%v), want %dx%d", tc.query, cfg.Width, cfg.Height, err, tc.wantW, tc.wantH)
		}
	}

	// Weak ETag, comma-separated ETag list, and wildcard If-None-Match must all return 304.
	first := serve(s, httptest.NewRequest("GET", "/v1/images/"+hash+"?size=small", nil))
	etag := first.Header().Get("ETag")
	if etag == "" {
		t.Fatal("missing ETag on image response")
	}
	for _, inm := range []string{etag, "W/" + etag, `"other", ` + etag + `, "z"`, "*"} {
		cond := httptest.NewRequest("GET", "/v1/images/"+hash+"?size=small", nil)
		cond.Header.Set("If-None-Match", inm)
		cond.Header.Set("Accept-Encoding", "zstd, gzip")
		w := serve(s, cond)
		if w.Code != http.StatusNotModified {
			t.Fatalf("If-None-Match=%q answered %d, want 304", inm, w.Code)
		}
		if hasVaryToken(w.Header(), "Accept-Encoding") {
			t.Fatalf("304 image response leaked Vary: Accept-Encoding: %v", w.Header().Values("Vary"))
		}
	}
}

func TestImageMetaLegacyBackfillAndContinueWatchingShowLogo(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	ctx := context.Background()

	showsLib, err := s.db.CreateLibrary(ctx, "Shows", db.LibraryShows, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	logoBytes := encodeTestPNG(t, 1200, 480)
	logoHash, err := s.artwork.Hash(logoBytes)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.artwork.PutSized(logoHash, logoBytes, artwork.Artwork); err != nil {
		t.Fatal(err)
	}
	backdropBytes := encodeTestJPEG(t, 1920, 1080, color.RGBA{R: 20, G: 30, B: 60, A: 255})
	backdropHash, err := s.artwork.Hash(backdropBytes)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.artwork.PutSized(backdropHash, backdropBytes, artwork.Artwork); err != nil {
		t.Fatal(err)
	}
	stillBytes := encodeTestJPEG(t, 1280, 720, color.RGBA{R: 60, G: 40, B: 20, A: 255})
	stillHash, err := s.artwork.Hash(stillBytes)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.artwork.PutSized(stillHash, stillBytes, artwork.Artwork); err != nil {
		t.Fatal(err)
	}

	one := 1
	showKey := db.ItemKey{Kind: db.KeyName, Key: "hero-show"}
	s1Key := db.ItemKey{Kind: db.KeyName, Key: "hero-s1"}
	epKey := db.ItemKey{Kind: db.KeyName, Key: "hero-s1e1"}
	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: showsLib.ID,
		PathID:    showsLib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Items: []db.ImportItem{
			{
				Kind: db.KindShow, Keys: []db.ItemKey{showKey}, Title: "Hero Show", Year: 2025,
				// Deliberately leave logo Width/Height = 0 to test lazy cached fallback via artwork.Store.
				Images: []db.ImportImage{
					{Role: db.ImageLogo, Source: db.ImageFromFile, FileHash: logoHash, Width: 0, Height: 0},
					{Role: db.ImageBackdrop, Source: db.ImageFromFile, FileHash: backdropHash, Width: 1920, Height: 1080},
				},
			},
			{Kind: db.KindSeason, Keys: []db.ItemKey{s1Key}, Parent: &showKey, Title: "Season 1", IndexNumber: &one},
			{
				Kind: db.KindEpisode, Keys: []db.ItemKey{epKey}, Parent: &s1Key, Title: "Pilot", IndexNumber: &one, ParentIndex: &one,
				Summary: "Pilot episode summary.", DurationMS: 2_400_000,
				Images: []db.ImportImage{
					{Role: db.ImageThumb, Source: db.ImageFromFile, FileHash: stillHash, Width: 0, Height: 0},
				},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	show := get[ItemPage](t, s, owner, "/v1/items?library="+showsLib.PublicID+"&kind=show").Items[0]
	if show.ImageMeta["backdrop"] != (ImageMeta{Width: 1920, Height: 1080}) {
		t.Fatalf("show backdrop imageMeta = %+v, want 1920x1080", show.ImageMeta["backdrop"])
	}
	if show.ImageMeta["logo"] != (ImageMeta{Width: 1200, Height: 480}) {
		t.Fatalf("show legacy 0x0 logo imageMeta = %+v, want 1200x480", show.ImageMeta["logo"])
	}

	// Put episode in progress so it appears in Home's Continue Watching row.
	ep := get[ItemPage](t, s, owner, "/v1/items?parent="+show.ID+"&kind=episode").Items[0]
	if ep.ImageMeta["thumb"] != (ImageMeta{Width: 1280, Height: 720}) {
		t.Fatalf("episode legacy 0x0 thumb imageMeta = %+v, want 1280x720", ep.ImageMeta["thumb"])
	}
	if w := call(t, s, "PUT", "/v1/items/"+ep.ID+"/state", owner, map[string]any{"positionMs": 120_000}, nil); w.Code != 200 {
		t.Fatalf("PUT state: %d %s", w.Code, w.Body)
	}

	home := get[Home](t, s, owner, "/v1/home")
	var contRow *HomeRow
	for i := range home.Rows {
		if home.Rows[i].ID == "continue" {
			contRow = &home.Rows[i]
			break
		}
	}
	if contRow == nil || len(contRow.Items) != 1 {
		t.Fatalf("continue row = %+v, want 1 episode", contRow)
	}
	cwEp := contRow.Items[0]
	if cwEp.Images["logo"] != "/v1/images/"+logoHash {
		t.Fatalf("Continue Watching episode missing root show logo: got %q, want %q", cwEp.Images["logo"], "/v1/images/"+logoHash)
	}
	if cwEp.ImageMeta["logo"] != (ImageMeta{Width: 1200, Height: 480}) {
		t.Fatalf("Continue Watching episode imageMeta.logo = %+v, want 1200x480", cwEp.ImageMeta["logo"])
	}
}

func TestShowIncludeSeasonsEpisodesAndHomeRowLimit(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	ctx := context.Background()

	showsLib, err := s.db.CreateLibrary(ctx, "Shows", db.LibraryShows, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	moviesLib, err := s.db.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	zero, one, two := 0, 1, 2
	showKey := db.ItemKey{Kind: db.KeyName, Key: "multi-season-show"}
	s0Key := db.ItemKey{Kind: db.KeyName, Key: "s0"}
	s1Key := db.ItemKey{Kind: db.KeyName, Key: "s1"}
	s2Key := db.ItemKey{Kind: db.KeyName, Key: "s2"}
	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: showsLib.ID,
		PathID:    showsLib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Items: []db.ImportItem{
			{Kind: db.KindShow, Keys: []db.ItemKey{showKey}, Title: "Saga"},
			{Kind: db.KindSeason, Keys: []db.ItemKey{s0Key}, Parent: &showKey, Title: "Specials", IndexNumber: &zero},
			{Kind: db.KindEpisode, Parent: &s0Key, ChildKey: "s0e1", Title: "Special 1", IndexNumber: &one, ParentIndex: &zero},
			{Kind: db.KindSeason, Keys: []db.ItemKey{s1Key}, Parent: &showKey, Title: "Season 1", IndexNumber: &one},
			{Kind: db.KindEpisode, Parent: &s1Key, ChildKey: "s1e1", Title: "S1E1", IndexNumber: &one, ParentIndex: &one, DurationMS: 1_800_000},
			{Kind: db.KindSeason, Keys: []db.ItemKey{s2Key}, Parent: &showKey, Title: "Season 2", IndexNumber: &two},
			{Kind: db.KindEpisode, Parent: &s2Key, ChildKey: "s2e1", Title: "S2E1", IndexNumber: &one, ParentIndex: &two, DurationMS: 1_800_000},
			{Kind: db.KindEpisode, Parent: &s2Key, ChildKey: "s2e2", Title: "S2E2", IndexNumber: &two, ParentIndex: &two, DurationMS: 1_800_000},
		},
	}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	mb := ImportBatchHelper(moviesLib, now, 6)
	if _, err := s.db.Import(ctx, mb); err != nil {
		t.Fatal(err)
	}

	show := get[ItemPage](t, s, owner, "/v1/items?library="+showsLib.PublicID+"&kind=show").Items[0]

	// Default request without include omits seasons & episodes.
	plain := get[Item](t, s, owner, "/v1/items/"+show.ID)
	if len(plain.Seasons) != 0 || plain.Episodes != nil {
		t.Fatalf("plain GET /v1/items/{id} unexpectedly included seasons/episodes: %d / %v", len(plain.Seasons), plain.Episodes)
	}

	// Unwatched show with ?include=seasons,episodes picks first regular season (Season 1, skipping Specials).
	expanded := get[Item](t, s, owner, "/v1/items/"+show.ID+"?include=seasons,episodes")
	if len(expanded.Seasons) != 3 {
		t.Fatalf("include=seasons returned %d seasons, want 3", len(expanded.Seasons))
	}
	if expanded.Episodes == nil || len(expanded.Episodes.Items) != 1 || expanded.Episodes.Items[0].Title != "S1E1" {
		t.Fatalf("unwatched include=episodes = %+v, want Season 1 [S1E1]", expanded.Episodes)
	}
	if expanded.Episodes.Total == nil || *expanded.Episodes.Total != 1 {
		t.Fatalf("episodes total = %v, want 1", expanded.Episodes.Total)
	}

	// Mark S1E1 watched -> nextEpisode moves to S2E1 -> ?include=seasons,episodes switches to Season 2!
	if w := call(t, s, "PUT", "/v1/items/"+expanded.Episodes.Items[0].ID+"/state", owner, map[string]any{"watched": true}, nil); w.Code != 200 {
		t.Fatalf("mark S1E1 watched: %d %s", w.Code, w.Body)
	}
	afterWatch := get[Item](t, s, owner, "/v1/items/"+show.ID+"?include=seasons,episodes")
	if afterWatch.NextEpisode == nil || afterWatch.NextEpisode.Title != "S2E1" {
		t.Fatalf("nextEpisode = %+v, want S2E1", afterWatch.NextEpisode)
	}
	if afterWatch.Episodes == nil || len(afterWatch.Episodes.Items) != 2 || afterWatch.Episodes.Items[0].Title != "S2E1" {
		t.Fatalf("after watch include=episodes = %+v, want Season 2 [S2E1, S2E2]", afterWatch.Episodes)
	}

	// Invalid include value returns 400.
	if w := call(t, s, "GET", "/v1/items/"+show.ID+"?include=bogus", owner, nil, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid include answered %d, want 400", w.Code)
	}

	// Non-show with ?include=seasons,episodes stays valid 200 without seasons/episodes.
	movie := get[ItemPage](t, s, owner, "/v1/items?library="+moviesLib.PublicID+"&kind=movie&limit=1").Items[0]
	movieExpanded := get[Item](t, s, owner, "/v1/items/"+movie.ID+"?include=seasons,episodes")
	if len(movieExpanded.Seasons) != 0 || movieExpanded.Episodes != nil {
		t.Fatalf("movie include=seasons,episodes unexpectedly populated fields")
	}

	// GET /v1/home?rowLimit=N caps row item counts and clamps bounds.
	home2 := get[Home](t, s, owner, "/v1/home?rowLimit=2")
	foundAdded := false
	for _, row := range home2.Rows {
		if len(row.Items) > 2 {
			t.Fatalf("row %s returned %d items with rowLimit=2", row.ID, len(row.Items))
		}
		if row.ID == "recently_added" {
			foundAdded = true
			if len(row.Items) != 2 || row.NextCursor == "" {
				t.Fatalf("recently_added with rowLimit=2: len=%d nextCursor=%q", len(row.Items), row.NextCursor)
			}
		}
	}
	if !foundAdded {
		t.Fatal("recently_added row missing from /v1/home?rowLimit=2")
	}
	homeZero := get[Home](t, s, owner, "/v1/home?rowLimit=0")
	for _, row := range homeZero.Rows {
		if len(row.Items) > 1 {
			t.Fatalf("row %s returned %d items with clamped rowLimit=0 (->1)", row.ID, len(row.Items))
		}
	}
	if w := call(t, s, "GET", "/v1/home?rowLimit=notanumber", owner, nil, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid rowLimit answered %d, want 400", w.Code)
	}
}

func ImportBatchHelper(lib db.Library, now int64, count int) db.ImportBatch {
	b := db.ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}}
	for n := range count {
		title := "Film " + string(rune('A'+n))
		b.Items = append(b.Items, db.ImportItem{
			Kind: db.KindMovie, Title: title, AddedAt: now - int64(n)*1000,
			Keys: []db.ItemKey{{Kind: db.KeyName, Key: title}},
		})
	}
	return b
}

func TestExpandedWeakETagRoutesAndPerProfileSafety(t *testing.T) {
	t.Parallel()
	s, owner, members := seededWith(t, 40, 1)
	member := members[0]

	libs := get[Libraries](t, s, owner, "/v1/libraries")
	filmLib := libs.Items[0]
	film := get[ItemPage](t, s, owner, "/v1/items?library="+filmLib.ID+"&kind=movie&limit=1").Items[0]
	detail := get[Item](t, s, owner, "/v1/items/"+film.ID)

	paths := []string{
		"/v1/libraries/" + filmLib.ID,
		"/v1/libraries/" + filmLib.ID + "/landing",
		"/v1/items?library=" + filmLib.ID + "&kind=movie&limit=10",
		"/v1/items/" + film.ID + "/related",
		"/v1/items/" + film.ID + "/credits",
		"/v1/genres",
		"/v1/home/rows/recently_added?limit=10",
	}
	if len(detail.Credits) > 0 {
		paths = append(paths, "/v1/people/"+detail.Credits[0].PersonID)
	}

	for _, path := range paths {
		w := serve(s, newRequest("GET", path, owner, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s: code=%d", path, w.Code)
		}
		etag := w.Header().Get("ETag")
		if !strings.HasPrefix(etag, `W/"`) {
			t.Fatalf("GET %s: ETag=%q, want weak ETag", path, etag)
		}
		if cc := w.Header().Get("Cache-Control"); cc != "private, no-cache" {
			t.Fatalf("GET %s: Cache-Control=%q, want private, no-cache", path, cc)
		}
		cond := newRequest("GET", path, owner, nil)
		cond.Header.Set("If-None-Match", etag)
		w304 := serve(s, cond)
		if w304.Code != http.StatusNotModified || w304.Body.Len() != 0 {
			t.Fatalf("GET %s with matching If-None-Match: code=%d len=%d", path, w304.Code, w304.Body.Len())
		}
	}

	// Per-profile safety: member mutating state on film yields a distinct ETag from owner on /v1/items.
	if w := call(t, s, "PUT", "/v1/items/"+film.ID+"/state", member, map[string]any{"inList": true}, nil); w.Code != 200 {
		t.Fatalf("member PUT state: %d", w.Code)
	}
	itemListPath := "/v1/items?library=" + filmLib.ID + "&kind=movie&limit=10"
	ownerResp := serve(s, newRequest("GET", itemListPath, owner, nil))
	memberReq := newRequest("GET", itemListPath, member, nil)
	memberReq.Header.Set("If-None-Match", ownerResp.Header().Get("ETag"))
	memberResp := serve(s, memberReq)
	if memberResp.Code != http.StatusOK || memberResp.Header().Get("ETag") == ownerResp.Header().Get("ETag") {
		t.Fatalf("per-profile ETag collision on %s: code=%d ownerETag=%q memberETag=%q",
			itemListPath, memberResp.Code, ownerResp.Header().Get("ETag"), memberResp.Header().Get("ETag"))
	}
}
