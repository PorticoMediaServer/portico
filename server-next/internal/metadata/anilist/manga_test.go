package anilist

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
)

func TestAniListMangaSearchAndDetails(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Query     string         `json:"query"`
			Variables map[string]any `json:"variables"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if !strings.Contains(req.Query, "type:MANGA") {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch {
		case strings.Contains(req.Query, "Page("):
			json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"Page": map[string]any{
						"media": []map[string]any{
							{
								"id": 30002, "format": "MANGA", "isAdult": false,
								"title":       map[string]string{"english": "Berserk", "romaji": "Berserk", "native": "ベルセルク"},
								"description": "Guts, a former mercenary now known as the Black Swordsman.",
								"startDate":   map[string]int{"year": 1989, "month": 8, "day": 25},
								"popularity":  350000,
								"coverImage":  map[string]string{"extraLarge": srv.URL + "/berserk.jpg"},
							},
							{
								"id": 99999, "format": "NOVEL", "isAdult": false,
								"title": map[string]string{"english": "Berserk Light Novel"},
							},
						},
					},
				},
			})
		case strings.Contains(req.Query, "Media("):
			json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"Media": map[string]any{
						"id": 30002, "format": "MANGA", "isAdult": false,
						"title":           map[string]string{"english": "Berserk", "romaji": "Berserk", "native": "ベルセルク"},
						"description":     "<b>Dark fantasy</b> manga.",
						"startDate":       map[string]int{"year": 1989, "month": 8, "day": 25},
						"status":          "RELEASING",
						"averageScore":    94,
						"genres":          []string{"Action", "Fantasy"},
						"countryOfOrigin": "JP",
						"coverImage":      map[string]string{"extraLarge": srv.URL + "/berserk.jpg"},
						"staff": map[string]any{
							"edges": []map[string]any{{
								"role": "Story & Art",
								"node": map[string]any{"id": 96868, "name": map[string]string{"full": "Kentaro Miura"}},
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

	c := New(srv.URL, 0)
	ctx := context.Background()

	hits, err := c.Search(ctx, metadata.Query{Kind: "comic_series", Title: "Berserk", Locale: metadata.Locale{Language: "en"}})
	if err != nil || len(hits) != 1 || hits[0].Ref.ID != "30002" || hits[0].Year != 1989 {
		t.Fatalf("manga search = %+v, err=%v", hits, err)
	}

	rec, err := c.Details(ctx, metadata.Ref{Provider: "anilist", Kind: "comic_series", ID: "30002"}, metadata.Locale{Language: "en"})
	if err != nil {
		t.Fatalf("manga details: %v", err)
	}
	if rec.Title != "Berserk" || rec.ReleaseDate != "1989-08-25" || rec.Rating != 9.4 || !rec.Continuing {
		t.Fatalf("record = %+v", rec)
	}
	if strings.Contains(rec.Overview, "<b>") {
		t.Fatalf("html not stripped from overview: %q", rec.Overview)
	}
	if len(rec.Credits) != 2 || rec.Credits[0].Role != "author" || rec.Credits[1].Role != "artist" {
		t.Fatalf("manga credits = %+v, want author+artist", rec.Credits)
	}
	if len(rec.Pictures) != 1 || rec.Pictures[0].Role != "cover" {
		t.Fatalf("manga pictures = %+v, want cover role", rec.Pictures)
	}
}
