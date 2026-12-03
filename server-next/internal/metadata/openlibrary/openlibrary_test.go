package openlibrary

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
)

func TestOpenLibrarySearchISBNTitleAndDetails(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/search.json":
			if r.URL.Query().Get("isbn") == "9780441172719" {
				w.Write([]byte(`{"docs":[{"key":"/works/OL893415W","title":"Dune","author_name":["Frank Herbert"],"first_publish_year":1965,"cover_i":10521270,"edition_count":412}]}`))
				return
			}
			if r.URL.Query().Get("title") == "Dune" && r.URL.Query().Get("author") == "Frank Herbert" {
				w.Write([]byte(`{"docs":[{"key":"/works/OL893415W","title":"Dune","author_name":["Frank Herbert"],"first_publish_year":1965,"cover_i":10521270,"edition_count":412}]}`))
				return
			}
			w.Write([]byte(`{"docs":[]}`))
		case "/works/OL893415W.json":
			w.Write([]byte(`{"key":"/works/OL893415W","title":"Dune",` +
				`"description":{"type":"/type/text","value":"Set on the desert planet Arrakis."},` +
				`"first_publish_date":"1965","covers":[10521270],` +
				`"subjects":["Science Fiction","Politics"],"authors":[{"author":{"key":"/authors/OL79034A"}}]}`))
		case "/authors/OL79034A.json":
			w.Write([]byte(`{"name":"Frank Herbert"}`))
		case "/works/OL893415W/editions.json":
			w.Write([]byte(`{"entries":[{"publishers":["Chilton Books"],"isbn_13":["9780441172719"]}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := New(srv.URL, srv.URL, 0)
	ctx := context.Background()

	// ISBN exact search.
	isbnHits, err := c.Search(ctx, metadata.Query{Kind: "book", IDs: []metadata.Ref{{Provider: "isbn", ID: "978-0-441-17271-9"}}})
	if err != nil || len(isbnHits) != 1 || !isbnHits[0].Exact || isbnHits[0].Ref.ID != "OL893415W" {
		t.Fatalf("ISBN search = %+v, err=%v", isbnHits, err)
	}

	// Title + author search.
	hits, err := c.Search(ctx, metadata.Query{Kind: "book", Title: "Dune", Creator: "Frank Herbert"})
	if err != nil || len(hits) != 1 || hits[0].Year != 1965 || !strings.HasSuffix(hits[0].PosterURL, "/b/id/10521270-L.jpg") {
		t.Fatalf("title search = %+v, err=%v", hits, err)
	}

	// Non-book kind returns nil without calling server.
	if other, err := c.Search(ctx, metadata.Query{Kind: "movie", Title: "Dune"}); err != nil || len(other) != 0 {
		t.Fatalf("non-book search = %+v, %v", other, err)
	}

	// Details fetches work, author, editions and cover.
	rec, err := c.Details(ctx, metadata.Ref{Provider: "openlibrary", Kind: "book", ID: "OL893415W"}, metadata.Locale{Language: "en"})
	if err != nil {
		t.Fatalf("Details: %v", err)
	}
	if rec.Title != "Dune" || rec.Year != 1965 || !strings.Contains(rec.Overview, "Arrakis") {
		t.Fatalf("record = %+v", rec)
	}
	if len(rec.Credits) != 1 || rec.Credits[0].Name != "Frank Herbert" || rec.Credits[0].Role != "author" {
		t.Fatalf("credits = %+v", rec.Credits)
	}
	if len(rec.Studios) != 1 || rec.Studios[0] != "Chilton Books" {
		t.Fatalf("studios = %+v", rec.Studios)
	}
	if len(rec.Pictures) != 1 || rec.Pictures[0].Role != "cover" {
		t.Fatalf("pictures = %+v", rec.Pictures)
	}

	// Invalid work ID rejected safely.
	if _, err := c.Details(ctx, metadata.Ref{Provider: "openlibrary", Kind: "book", ID: "../evil"}, metadata.Locale{}); err != metadata.ErrNotFound {
		t.Fatalf("bad ID err = %v, want ErrNotFound", err)
	}
}
