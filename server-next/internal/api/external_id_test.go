package api

import (
	"context"
	"slices"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func TestExternalIDLookupIncludeAndQueryParity(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	ctx := context.Background()

	lib, err := s.db.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Items: []db.ImportItem{
			{
				Kind:        db.KindMovie,
				Title:       "Fight Club",
				Year:        1999,
				Keys:        []db.ItemKey{{Kind: db.KeyName, Key: "fight-club"}},
				ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: "550"}, {Provider: "imdb", ID: "tt0137523"}},
			},
			{
				Kind:        db.KindMovie,
				Title:       "The Matrix",
				Year:        1999,
				Keys:        []db.ItemKey{{Kind: db.KeyName, Key: "the-matrix"}},
				ExternalIDs: []db.ExternalID{{Provider: "tmdb", ID: "603"}, {Provider: "imdb", ID: "tt0133093"}},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Single externalId lookup works across all visible libraries without passing library=.
	page := get[ItemPage](t, s, owner, "/v1/items?externalId=tmdb:550")
	if len(page.Items) != 1 || page.Items[0].Title != "Fight Club" || len(page.Items[0].ExternalIDs) != 0 {
		t.Fatalf("single externalId lookup: %+v", page.Items)
	}
	fcID := page.Items[0].ID

	// Multi-value any: lookup with opt-in include=externalIds returns both items and their maps.
	page = get[ItemPage](t, s, owner, "/v1/items?externalId=any:tmdb:550,imdb:tt0133093&include=externalIds")
	if len(page.Items) != 2 {
		t.Fatalf("any externalId lookup got %d items, want 2", len(page.Items))
	}
	var mxID string
	for _, it := range page.Items {
		if it.ExternalIDs["tmdb"] == "" || it.ExternalIDs["imdb"] == "" {
			t.Fatalf("expected externalIds included on card: %+v", it)
		}
		if it.Title == "The Matrix" {
			mxID = it.ID
		}
	}

	// all: requires every specified external ID on the same item.
	page = get[ItemPage](t, s, owner, "/v1/items?externalId=all:tmdb:550,imdb:tt0137523")
	if len(page.Items) != 1 || page.Items[0].Title != "Fight Club" {
		t.Fatalf("all externalId lookup: %+v", page.Items)
	}
	page = get[ItemPage](t, s, owner, "/v1/items?externalId=all:tmdb:550,imdb:tt0133093")
	if len(page.Items) != 0 {
		t.Fatalf("mismatched all externalId lookup got %d items, want 0", len(page.Items))
	}

	// none: excludes matching items within a scoped query.
	page = get[ItemPage](t, s, owner, "/v1/items?library="+lib.PublicID+"&externalId=none:tmdb:550")
	if len(page.Items) != 1 || page.Items[0].Title != "The Matrix" {
		t.Fatalf("none externalId lookup: %+v", page.Items)
	}

	// Malformed externalId or unknown include value is refused with 400.
	if w := call(t, s, "GET", "/v1/items?externalId=not-a-pair", owner, nil, nil); w.Code != 400 {
		t.Fatalf("bad externalId answered %d, want 400", w.Code)
	}
	if w := call(t, s, "GET", "/v1/items?library="+lib.PublicID+"&include=unknown", owner, nil, nil); w.Code != 400 {
		t.Fatalf("bad include answered %d, want 400", w.Code)
	}

	// POST /v1/items/query supports externalId conditions, include=externalIds, at, and list parity.
	var created ListCreated
	if w := call(t, s, "POST", "/v1/lists", owner, ListCreate{Kind: "playlist", Name: "Favorites"}, &created); w.Code != 201 {
		t.Fatalf("create list: %d %s", w.Code, w.Body)
	}
	if w := call(t, s, "POST", "/v1/lists/"+created.ID+"/entries", owner, ListAdd{Items: []string{fcID, mxID}}, nil); w.Code != 200 {
		t.Fatalf("add list entries: %d %s", w.Code, w.Body)
	}
	var queried ItemPage
	if w := call(t, s, "POST", "/v1/items/query", owner, ItemQueryRequest{
		List:    created.ID,
		Include: []string{"externalIds"},
	}, &queried); w.Code != 200 || len(queried.Items) != 2 || queried.Items[0].ExternalIDs["tmdb"] != "550" {
		t.Fatalf("POST /v1/items/query list + include: %d %+v", w.Code, queried.Items)
	}
	atOne := 1
	if w := call(t, s, "POST", "/v1/items/query", owner, ItemQueryRequest{
		Library: lib.PublicID,
		Sort:    "title",
		Order:   "asc",
		At:      &atOne,
		Include: []string{"externalIds"},
	}, &queried); w.Code != 200 || len(queried.Items) != 1 || queried.Items[0].Title != "The Matrix" || queried.Items[0].ExternalIDs["tmdb"] != "603" {
		t.Fatalf("POST /v1/items/query at=1: %d %+v", w.Code, queried.Items)
	}
	if w := call(t, s, "POST", "/v1/items/query", owner, ItemQueryRequest{
		Filter:  []Condition{{Field: "externalId", Values: []string{"imdb:tt0137523"}}},
		Include: []string{"externalIds"},
	}, &queried); w.Code != 200 || len(queried.Items) != 1 || queried.Items[0].ExternalIDs["tmdb"] != "550" {
		t.Fatalf("POST /v1/items/query externalId: %d %+v", w.Code, queried.Items)
	}

	// Enabling Assistants adds "mcp" truthfully to GET /v1/system capabilities.
	on := true
	if w := call(t, s, "PUT", "/v1/admin/settings/integrations", owner, IntegrationSettingsEdit{Assistants: &on}, nil); w.Code != 200 {
		t.Fatalf("enable assistants: %d %s", w.Code, w.Body)
	}
	var sys System
	if w := call(t, s, "GET", "/v1/system", "", nil, &sys); w.Code != 200 || !slices.Contains(sys.Capabilities, "mcp") {
		t.Fatalf("expected mcp capability once enabled: %+v", sys.Capabilities)
	}
}
