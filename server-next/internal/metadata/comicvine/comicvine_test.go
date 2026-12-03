package comicvine

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
)

func TestComicVineSearchDetailsAndChildren(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("api_key") != "cv-secret" || r.URL.Query().Get("format") != "json" {
			json.NewEncoder(w).Encode(map[string]any{"status_code": 100, "error": "Invalid API Key"})
			return
		}
		switch r.URL.Path {
		case "/api/search/":
			json.NewEncoder(w).Encode(map[string]any{
				"status_code": 1,
				"results": []map[string]any{{
					"id": 47221, "resource_type": "volume", "name": "Saga", "start_year": "2012",
					"deck": "An epic space opera.", "count_of_issues": 66,
					"image": map[string]string{"super_url": srv.URL + "/saga.jpg"},
				}},
			})
		case "/api/volume/4050-47221/":
			json.NewEncoder(w).Encode(map[string]any{
				"status_code": 1,
				"results": map[string]any{
					"id": 47221, "name": "Saga", "start_year": "2012",
					"deck":      "Two soldiers from opposite sides fall in love.",
					"publisher": map[string]string{"name": "Image"},
					"image":     map[string]string{"super_url": srv.URL + "/saga.jpg"},
				},
			})
		case "/api/issue/4000-322871/":
			json.NewEncoder(w).Encode(map[string]any{
				"status_code": 1,
				"results": map[string]any{
					"id": 322871, "name": "Chapter One", "issue_number": "1", "cover_date": "2012-03-14",
					"description": "<p>First issue of Saga.</p>",
					"volume":      map[string]string{"name": "Saga"},
					"image":       map[string]string{"super_url": srv.URL + "/saga1.jpg"},
					"person_credits": []map[string]any{
						{"id": 10, "name": "Brian K. Vaughan", "role": "writer"},
						{"id": 11, "name": "Fiona Staples", "role": "artist, cover"},
					},
				},
			})
		case "/api/issues/":
			json.NewEncoder(w).Encode(map[string]any{
				"status_code": 1,
				"results": []map[string]any{{
					"id": 322871, "name": "Chapter One", "issue_number": "1", "cover_date": "2012-03-14",
					"deck": "First issue.", "image": map[string]string{"super_url": srv.URL + "/saga1.jpg"},
				}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := New("cv-secret", srv.URL+"/api", 0)
	ctx := context.Background()

	hits, err := c.Search(ctx, metadata.Query{Kind: "comic_series", Title: "Saga"})
	if err != nil || len(hits) != 1 || hits[0].Ref.ID != "4050-47221" || hits[0].Year != 2012 {
		t.Fatalf("search = %+v, err=%v", hits, err)
	}

	vol, err := c.Details(ctx, metadata.Ref{Provider: "comicvine", Kind: "comic_series", ID: "4050-47221"}, metadata.Locale{})
	if err != nil || vol.Title != "Saga" || len(vol.Studios) != 1 || vol.Studios[0] != "Image" {
		t.Fatalf("volume details = %+v, err=%v", vol, err)
	}

	iss, err := c.Details(ctx, metadata.Ref{Provider: "comicvine", Kind: "comic", ID: "4000-322871"}, metadata.Locale{})
	if err != nil || iss.Title != "Chapter One" || iss.ReleaseDate != "2012-03-14" || len(iss.Credits) != 2 {
		t.Fatalf("issue details = %+v, err=%v", iss, err)
	}
	if iss.Credits[0].Role != "author" || iss.Credits[1].Role != "artist" || strings.Contains(iss.Overview, "<p>") {
		t.Fatalf("issue credits/overview = %+v %q", iss.Credits, iss.Overview)
	}

	children, err := c.Children(ctx, metadata.Ref{Provider: "comicvine", Kind: "comic_series", ID: "4050-47221"}, 1, metadata.Locale{})
	if err != nil || len(children) != 1 || children[0].Index != 1 || children[0].Title != "Chapter One" {
		t.Fatalf("children = %+v, err=%v", children, err)
	}

	// Bad key returns 401 outage StatusError.
	bad := New("wrong-key", srv.URL+"/api", 0)
	_, err = bad.Search(ctx, metadata.Query{Kind: "comic_series", Title: "Saga"})
	if se, ok := err.(metadata.StatusError); !ok || se.Status != http.StatusUnauthorized {
		t.Fatalf("bad key err = %v, want 401 StatusError", err)
	}
}
