package hardcover

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
)

func TestHardcoverSearchDetailsAndAuth(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer secret-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req struct {
			Query     string         `json:"query"`
			Variables map[string]any `json:"variables"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch {
		case strings.Contains(req.Query, "books_by_pk"):
			json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"books_by_pk": map[string]any{
						"id": 77, "title": "The Left Hand of Darkness", "description": "An envoy travels to Winter.",
						"release_date": "1969-03-01", "release_year": 1969, "rating": 4.3,
						"image":         map[string]any{"url": srv.URL + "/cover77.jpg"},
						"contributions": []map[string]any{{"author": map[string]any{"id": 9, "name": "Ursula K. Le Guin"}}},
						"book_series":   []map[string]any{{"position": 4, "series": map[string]any{"name": "Hainish Cycle"}}},
						"taggings":      []map[string]any{{"tag": map[string]any{"tag": "Science Fiction"}}},
						"editions":      []map[string]any{{"isbn_13": "9780441478125", "publisher": map[string]any{"name": "Ace Books"}}},
					},
				},
			})
		case strings.Contains(req.Query, "editions("):
			json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"editions": []map[string]any{{
						"book": map[string]any{
							"id": 77, "title": "The Left Hand of Darkness", "release_year": 1969,
							"description": "An envoy travels to Winter.", "image": map[string]any{"url": srv.URL + "/cover77.jpg"},
						},
					}},
				},
			})
		case strings.Contains(req.Query, "search("):
			json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"search": map[string]any{
						"results": map[string]any{
							"hits": []map[string]any{{
								"document": map[string]any{
									"id": "77", "title": "The Left Hand of Darkness", "release_year": 1969,
									"description": "An envoy travels to Winter.", "users_count": 1200,
									"image": map[string]any{"url": srv.URL + "/cover77.jpg"},
								},
							}},
						},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer srv.Close()

	// Accepts token with or without "Bearer " prefix.
	c := New("Bearer secret-token", srv.URL, 0)
	ctx := context.Background()

	isbnHits, err := c.Search(ctx, metadata.Query{Kind: "book", IDs: []metadata.Ref{{Provider: "isbn", ID: "9780441478125"}}})
	if err != nil || len(isbnHits) != 1 || !isbnHits[0].Exact || isbnHits[0].Ref.ID != "77" {
		t.Fatalf("ISBN search = %+v, err=%v", isbnHits, err)
	}

	hits, err := c.Search(ctx, metadata.Query{Kind: "book", Title: "Left Hand of Darkness", Creator: "Le Guin"})
	if err != nil || len(hits) != 1 || hits[0].Ref.ID != "77" || hits[0].PosterURL != srv.URL+"/cover77.jpg" {
		t.Fatalf("search = %+v, err=%v", hits, err)
	}

	rec, err := c.Details(ctx, metadata.Ref{Provider: "hardcover", Kind: "book", ID: "77"}, metadata.Locale{Language: "en"})
	if err != nil {
		t.Fatalf("Details: %v", err)
	}
	if rec.Title != "The Left Hand of Darkness" || rec.Year != 1969 || rec.Rating != 8.6 {
		t.Fatalf("record = %+v", rec)
	}
	if rec.SeriesName != "Hainish Cycle" || rec.SeriesPosition != 4 {
		t.Fatalf("series = %q #%d", rec.SeriesName, rec.SeriesPosition)
	}
	if len(rec.Credits) != 1 || rec.Credits[0].Name != "Ursula K. Le Guin" || rec.Credits[0].Role != "author" {
		t.Fatalf("credits = %+v", rec.Credits)
	}
	if len(rec.Studios) != 1 || rec.Studios[0] != "Ace Books" {
		t.Fatalf("studios = %+v", rec.Studios)
	}
	if len(rec.Pictures) != 1 || rec.Pictures[0].Role != "cover" {
		t.Fatalf("pictures = %+v", rec.Pictures)
	}
}
