package api

import (
	"bytes"
	"context"
	"image"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// Items and people without real primary artwork receive deterministic server-keyed editorial
// fallback cards through GET /v1/images/{id}, with backdrops left absent and real artwork
// replacing the fallback as soon as it arrives.
func TestItemsAndPeopleServeEditorialFallbackArtwork(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	ctx := context.Background()

	type kindExpect struct {
		libKind   string
		item      db.ImportItem
		role      string
		smallW    int
		smallH    int
		largeW    int
		largeH    int
		extraShow *db.ImportItem
	}

	one := 1
	showKey := db.ItemKey{Kind: db.KeyName, Key: "unmatched-show"}
	seasonKey := db.ItemKey{Kind: db.KeyName, Key: "unmatched-season"}
	animeKey := db.ItemKey{Kind: db.KeyName, Key: "unmatched-anime"}

	cases := []kindExpect{
		{
			libKind: db.LibraryMovies,
			item:    db.ImportItem{Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyName, Key: "unmatched-film"}}, Title: "Unmatched Film"},
			role:    "poster", smallW: 400, smallH: 600, largeW: 800, largeH: 1200,
		},
		{
			libKind: db.LibraryAnime,
			item:    db.ImportItem{Kind: db.KindShow, Keys: []db.ItemKey{animeKey}, Title: "Unmatched Anime"},
			role:    "poster", smallW: 400, smallH: 600, largeW: 800, largeH: 1200,
		},
		{
			libKind: db.LibraryMusic,
			item:    db.ImportItem{Kind: db.KindAlbum, Keys: []db.ItemKey{{Kind: db.KeyName, Key: "unmatched-album"}}, Title: "Unmatched Album"},
			role:    "poster", smallW: 480, smallH: 480, largeW: 960, largeH: 960,
		},
		{
			libKind: db.LibraryAudiobooks,
			item:    db.ImportItem{Kind: db.KindAudiobook, Keys: []db.ItemKey{{Kind: db.KeyName, Key: "unmatched-audiobook"}}, Title: "Unmatched Audiobook"},
			role:    "cover", smallW: 480, smallH: 480, largeW: 960, largeH: 960,
		},
		{
			libKind: db.LibraryBooks,
			item:    db.ImportItem{Kind: db.KindBook, Keys: []db.ItemKey{{Kind: db.KeyName, Key: "unmatched-book"}}, Title: "Unmatched Book"},
			role:    "cover", smallW: 400, smallH: 600, largeW: 800, largeH: 1200,
		},
		{
			libKind: db.LibraryComics,
			item:    db.ImportItem{Kind: db.KindComic, Keys: []db.ItemKey{{Kind: db.KeyName, Key: "unmatched-comic"}}, Title: "Unmatched Comic"},
			role:    "cover", smallW: 400, smallH: 600, largeW: 800, largeH: 1200,
		},
	}

	fetch := func(path string) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}

	var movieID, movieFallbackURL string
	for _, tc := range cases {
		lib, err := s.db.CreateLibrary(ctx, tc.libKind, tc.libKind, "en", []string{t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.db.Import(ctx, db.ImportBatch{LibraryID: lib.ID, PathID: lib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}, Items: []db.ImportItem{tc.item}}); err != nil {
			t.Fatal(err)
		}
		page := get[ItemPage](t, s, owner, "/v1/items?library="+lib.PublicID+"&kind="+tc.item.Kind.String())
		if len(page.Items) != 1 {
			t.Fatalf("%s: got %d items", tc.libKind, len(page.Items))
		}
		it := page.Items[0]
		addr := it.Images[tc.role]
		if !s.isFallbackAddress(addr) {
			t.Fatalf("%s: %s=%q is not a fallback address", tc.libKind, tc.role, addr)
		}
		if it.Images["backdrop"] != "" || it.Images["logo"] != "" {
			t.Fatalf("%s: fallback populated non-primary artwork: %v", tc.libKind, it.Images)
		}
		wantMeta := ImageMeta{Width: tc.largeW, Height: tc.largeH, Generated: true}
		if got := it.ImageMeta[tc.role]; got != wantMeta {
			t.Fatalf("%s: imageMeta[%s]=%+v; want %+v", tc.libKind, tc.role, got, wantMeta)
		}
		if tc.libKind == db.LibraryMovies {
			movieID, movieFallbackURL = it.ID, addr
		}

		// Small rendition via w/h query.
		small := fetch(addr + "?w=320&h=320")
		cfg, format, err := image.DecodeConfig(bytes.NewReader(small.Body.Bytes()))
		if small.Code != 200 || small.Header().Get("Content-Type") != "image/png" || format != "png" || err != nil ||
			cfg.Width != tc.smallW || cfg.Height != tc.smallH {
			t.Fatalf("%s small: %d %s %dx%d %v; want %dx%d", tc.libKind, small.Code, format, cfg.Width, cfg.Height, err, tc.smallW, tc.smallH)
		}
		if !strings.Contains(small.Header().Get("Cache-Control"), "immutable") || small.Header().Get("ETag") == "" {
			t.Fatalf("%s small headers missing immutable cache/ETag: %v", tc.libKind, small.Header())
		}
		// Conditional request hits 304 Not Modified.
		cond := httptest.NewRequest("GET", addr+"?w=320&h=320", nil)
		cond.Header.Set("If-None-Match", small.Header().Get("ETag"))
		cached := httptest.NewRecorder()
		s.ServeHTTP(cached, cond)
		if cached.Code != 304 {
			t.Fatalf("%s conditional small answered %d; want 304", tc.libKind, cached.Code)
		}
		// Large rendition when no size constraint is given.
		large := fetch(addr)
		lcfg, _, err := image.DecodeConfig(bytes.NewReader(large.Body.Bytes()))
		if large.Code != 200 || err != nil || lcfg.Width != tc.largeW || lcfg.Height != tc.largeH {
			t.Fatalf("%s large: %d %dx%d %v; want %dx%d", tc.libKind, large.Code, lcfg.Width, lcfg.Height, err, tc.largeW, tc.largeH)
		}
	}

	// Episodes get landscape 16:9 fallback thumbs (not posters), preserving show-poster lookup.
	showsLib, err := s.db.CreateLibrary(ctx, "Shows", db.LibraryShows, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Import(ctx, db.ImportBatch{LibraryID: showsLib.ID, PathID: showsLib.Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{}}, Items: []db.ImportItem{
		{Kind: db.KindShow, Keys: []db.ItemKey{showKey}, Title: "Unmatched Show"},
		{Kind: db.KindSeason, Keys: []db.ItemKey{seasonKey}, Parent: &showKey, Title: "Season 1", IndexNumber: &one},
		{Kind: db.KindEpisode, Parent: &seasonKey, ChildKey: "e1", Title: "Pilot", IndexNumber: &one, ParentIndex: &one},
	}}); err != nil {
		t.Fatal(err)
	}
	ep := get[ItemPage](t, s, owner, "/v1/items?library="+showsLib.PublicID+"&kind=episode").Items[0]
	if ep.Images["poster"] != "" || !s.isFallbackAddress(ep.Images["thumb"]) {
		t.Fatalf("episode images: %v; want landscape fallback thumb only", ep.Images)
	}
	if got := ep.ImageMeta["thumb"]; got != (ImageMeta{Width: 1280, Height: 720, Generated: true}) {
		t.Fatalf("episode fallback imageMeta[thumb]=%+v; want 1280x720 generated=true", got)
	}
	epRes := fetch(ep.Images["thumb"] + "?size=small")
	epCfg, _, err := image.DecodeConfig(bytes.NewReader(epRes.Body.Bytes()))
	if epRes.Code != 200 || err != nil || epCfg.Width != 640 || epCfg.Height != 360 {
		t.Fatalf("episode fallback thumb: %d %dx%d %v; want 640x360", epRes.Code, epCfg.Width, epCfg.Height, err)
	}

	// Ambient variants also work on fallback addresses so detail pages render smooth ambient washes.
	for _, variant := range []string{"ambient-v1", "ambient-v2"} {
		amb := fetch(movieFallbackURL + "?size=" + variant)
		if amb.Code != 200 || amb.Header().Get("Content-Type") != "image/png" {
			t.Fatalf("fallback %s answered %d %s", variant, amb.Code, amb.Header().Get("Content-Type"))
		}
	}

	// Real artwork immediately replaces the fallback once uploaded.
	realHash := strings.Repeat("d", 64)
	if _, err := s.db.UploadPicture(ctx, movieID, db.NewPicture{Role: db.ImagePoster, Hash: realHash, Width: 600, Height: 900}); err != nil {
		t.Fatal(err)
	}
	after := get[Item](t, s, owner, "/v1/items/"+movieID)
	if after.Images["poster"] != "/v1/images/"+realHash || s.isFallbackAddress(after.Images["poster"]) {
		t.Fatalf("real artwork did not replace fallback: %v", after.Images)
	}
	if got := after.ImageMeta["poster"]; got != (ImageMeta{Width: 600, Height: 900}) {
		t.Fatalf("real artwork imageMeta[poster]=%+v; want 600x900 generated=false", got)
	}
}
