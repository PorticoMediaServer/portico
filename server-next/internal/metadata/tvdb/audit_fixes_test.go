package tvdb_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/tvdb"
)

func TestTVDBArtworkTypesCachedAndSearchOmitsYear(t *testing.T) {
	var artworkTypeCalls atomic.Int64
	var sawYearParam atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/login":
			w.Write([]byte(`{"status":"success","data":{"token":"test-token-12345"}}`))
		case "/artwork/types":
			artworkTypeCalls.Add(1)
			w.Write([]byte(`{"status":"success","data":[{"id":2,"name":"Poster","recordType":"series"},{"id":3,"name":"Background","recordType":"series"}]}`))
		case "/search":
			if r.URL.Query().Get("year") != "" {
				sawYearParam.Store(true)
			}
			// Return a candidate 1 year off so Choose() can still match it.
			w.Write([]byte(`{"status":"success","data":[{"tvdb_id":"42","name":"Quiet Harbour","year":"2020","type":"series"}]}`))
		case "/series/42/extended":
			w.Write([]byte(`{"status":"success","data":{"id":42,"name":"Quiet Harbour","firstAired":"2020-01-01",` +
				`"artworks":[{"image":"https://artworks.thetvdb.com/banners/p.jpg","type":2,"language":"eng"}]}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := tvdb.New("key", srv.URL, 0)
	ctx := context.Background()
	locale := metadata.Locale{Language: "en"}

	// Search with year=2021 must NOT pass ?year=2021 to TVDB, allowing Choose() ±1 match.
	cands, err := client.Search(ctx, metadata.Query{Kind: "show", Title: "Quiet Harbour", Year: 2021, Locale: locale})
	if err != nil || len(cands) != 1 {
		t.Fatalf("search: %+v, %v", cands, err)
	}
	if sawYearParam.Load() {
		t.Fatal("TVDB Search sent exact year query parameter, preventing +/-1 year matching")
	}
	if idx, reason := metadata.Choose(metadata.Query{Title: "Quiet Harbour", Year: 2021}, cands); idx != 0 || reason != "" {
		t.Fatalf("Choose with +/-1 year candidate = %d, %q; want 0, \"\"", idx, reason)
	}

	// Multiple Details calls on the same client must fetch /artwork/types only once.
	for range 3 {
		rec, err := client.Details(ctx, metadata.Ref{Kind: "show", ID: "42"}, locale)
		if err != nil || len(rec.Pictures) != 1 || rec.Pictures[0].Role != "poster" {
			t.Fatalf("details: %+v, %v", rec, err)
		}
	}
	if got := artworkTypeCalls.Load(); got != 1 {
		t.Fatalf("/artwork/types fetched %d times across 3 Details calls; want 1", got)
	}
}
