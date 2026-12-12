package audnexus

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
)

func TestAudnexusSearchAndDetails(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/1.0/catalog/products":
			if r.URL.Query().Get("title") != "Project Hail Mary" || r.URL.Query().Get("author") != "Andy Weir" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{
				"products": []map[string]any{{
					"asin":              "B08G9PRS1K",
					"title":             "Project Hail Mary",
					"release_date":      "2021-05-04",
					"publisher_summary": "<p>Ryland Grace is the sole survivor.</p>",
					"product_images":    map[string]string{"500": srv.URL + "/500.jpg", "1024": srv.URL + "/1024.jpg"},
				}},
			})
		case "/books/B08G9PRS1K":
			json.NewEncoder(w).Encode(map[string]any{
				"asin":          "B08G9PRS1K",
				"title":         "Project Hail Mary",
				"subtitle":      "A Novel",
				"summary":       "<p>Ryland Grace wakes up millions of miles from home.</p>",
				"releaseDate":   "2021-05-04T00:00:00.000Z",
				"publisherName": "Audible Studios",
				"language":      "english",
				"rating":        "4.9",
				"isbn":          "9780593135204",
				"image":         srv.URL + "/cover.jpg",
				"authors":       []map[string]string{{"asin": "B00G0WYW92", "name": "Andy Weir"}},
				"narrators":     []map[string]string{{"name": "Ray Porter"}},
				"genres":        []map[string]string{{"name": "Science Fiction", "type": "genre"}},
				"seriesPrimary": map[string]string{"name": "Hail Mary", "position": "1"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := New(srv.URL, srv.URL, 0)
	ctx := context.Background()

	// Direct ASIN lookup returns Exact candidate.
	exact, err := c.Search(ctx, metadata.Query{Kind: "audiobook", IDs: []metadata.Ref{{Provider: "asin", ID: "B08G9PRS1K"}}})
	if err != nil || len(exact) != 1 || !exact[0].Exact || exact[0].Ref.ID != "B08G9PRS1K" {
		t.Fatalf("ASIN search = %+v, err=%v", exact, err)
	}

	// Title + author discovery.
	hits, err := c.Search(ctx, metadata.Query{Kind: "audiobook", Title: "Project Hail Mary", Creator: "Andy Weir"})
	if err != nil || len(hits) != 1 || hits[0].Ref.ID != "B08G9PRS1K" || hits[0].PosterURL != srv.URL+"/1024.jpg" {
		t.Fatalf("catalog search = %+v, err=%v", hits, err)
	}

	// Details returns narrators, authors, series, genres and cover.
	rec, err := c.Details(ctx, metadata.Ref{Provider: "audnexus", Kind: "audiobook", ID: "B08G9PRS1K"}, metadata.Locale{Region: "US"})
	if err != nil {
		t.Fatalf("Details: %v", err)
	}
	if rec.Title != "Project Hail Mary" || rec.Year != 2021 || rec.ReleaseDate != "2021-05-04" || rec.Rating != 9.8 {
		t.Fatalf("record = %+v", rec)
	}
	if strings.Contains(rec.Overview, "<p>") || !strings.Contains(rec.Overview, "Ryland Grace") {
		t.Fatalf("overview = %q", rec.Overview)
	}
	if rec.SeriesName != "Hail Mary" || rec.SeriesPosition != 1 {
		t.Fatalf("series = %q #%d", rec.SeriesName, rec.SeriesPosition)
	}
	if len(rec.Credits) != 2 || rec.Credits[0].Role != "author" || rec.Credits[1].Role != "narrator" || rec.Credits[1].Name != "Ray Porter" {
		t.Fatalf("credits = %+v", rec.Credits)
	}
	if len(rec.Pictures) != 1 || rec.Pictures[0].Role != "cover" || rec.Pictures[0].URL != srv.URL+"/cover.jpg" {
		t.Fatalf("pictures = %+v", rec.Pictures)
	}
}
