package api

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func TestOwnerReviewsSegmentsAndKeepsEditsThroughRedetection(t *testing.T) {
	t.Parallel()
	sh := newShelf(t, "Film.2020.mkv")
	ctx := context.Background()
	page := get[SegmentTitlePage](t, sh.s, sh.owner, "/v1/admin/segments/titles?libraryId="+sh.library)
	if len(page.Titles) != 1 {
		t.Fatal(page)
	}
	title := page.Titles[0]
	review := get[SegmentTitleReview](t, sh.s, sh.owner, "/v1/admin/segments/titles/"+title.ID)
	if len(review.Seasons) != 1 || len(review.Seasons[0].Entries) != 1 {
		t.Fatal(review)
	}
	entry := review.Seasons[0].Entries[0]
	if entry.SourceID == "" || entry.SourceRevision == "" || entry.DurationMs == 0 {
		t.Fatal(entry)
	}
	sendMarker := func(token, key string, rev int64, body SegmentMarkerEdit) *httptest.ResponseRecorder {
		r := newRequest("POST", "/v1/admin/items/"+entry.ItemID+"/markers", token, body)
		if key != "" {
			r.Header.Set("Idempotency-Key", key)
		}
		if rev >= 0 {
			r.Header.Set("If-Match", fmt.Sprintf(`"%d"`, rev))
		}
		return serve(sh.s, r)
	}
	req := SegmentMarkerEdit{SourceID: entry.SourceID, SourceRevision: entry.SourceRevision,
		Action: "create", Kind: "intro", StartMs: 1000, EndMs: 2000}
	if w := sendMarker(sh.owner, "", entry.MarkerRevision, req); w.Code != 400 {
		t.Fatal("missing Idempotency-Key", w.Code, w.Body)
	}
	if w := sendMarker(sh.owner, "one-intro", -1, req); w.Code != 428 {
		t.Fatal("missing If-Match", w.Code, w.Body)
	}
	for i := 0; i < 2; i++ {
		if w := sendMarker(sh.owner, "one-intro", entry.MarkerRevision, req); w.Code != 204 {
			t.Fatal(w.Code, w.Body)
		}
	}
	review = get[SegmentTitleReview](t, sh.s, sh.owner, "/v1/admin/segments/titles/"+title.ID)
	entry = review.Seasons[0].Entries[0]
	if len(entry.Markers) != 1 || !entry.Markers[0].Approved || !entry.Markers[0].AutomaticSafe ||
		entry.Markers[0].StartMs != 1000 || entry.Markers[0].EndMs != 2000 {
		t.Fatal(entry)
	}
	req.Action, req.MarkerID = "dismiss", entry.Markers[0].ID
	if w := sendMarker(sh.owner, "dismiss-intro", entry.MarkerRevision, req); w.Code != 204 {
		t.Fatal(w.Code, w.Body)
	}
	entries, err := sh.s.db.SegmentEntries(ctx, sh.library, title.ID, 0, 1)
	if err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
	found := []db.SegmentMarker{{Kind: db.MarkerIntro, Source: db.MarkerConfirmed, StartMS: 5000, EndMS: 6000, Confidence: .99}}
	if err := sh.s.db.SaveSegmentAnalysis(ctx, entries[0], "standard", "complete", "", []byte(`{}`), found); err != nil {
		t.Fatal(err)
	}
	review = get[SegmentTitleReview](t, sh.s, sh.owner, "/v1/admin/segments/titles/"+title.ID)
	entry = review.Seasons[0].Entries[0]
	if len(entry.Markers) != 1 || entry.Markers[0].ViewerVisible || entry.Markers[0].AutomaticSafe {
		t.Fatal("detection lost the dismissal", entry)
	}
	if w := sendMarker(sh.owner, "stale-edit", entry.MarkerRevision-1, req); w.Code != 412 {
		t.Fatal("stale review applied", w.Code, w.Body)
	}
	for _, token := range []string{sh.member, sh.limitedAdmin, ""} {
		for _, route := range []string{"/v1/admin/segments", "/v1/admin/segments/titles?libraryId=" + sh.library, "/v1/admin/segments/titles/" + title.ID} {
			w := call(t, sh.s, "GET", route, token, nil, nil)
			if w.Code != 403 && w.Code != 401 {
				t.Fatal(route, w.Code, w.Body)
			}
		}
		if w := sendMarker(token, "unauth", entry.MarkerRevision, req); w.Code != 403 && w.Code != 401 {
			t.Fatal(w.Code, w.Body)
		}
	}
}

func TestSegmentReviewPagesTitlesBeforeLoadingTheirMarkers(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 600, 0)
	status := get[SegmentDetectionStatus](t, s, owner, "/v1/admin/segments")
	if len(status.Libraries) != 2 || status.Mode != "standard" || status.Files.Pending == 0 {
		t.Fatal(status)
	}
	seen, posters := map[string]bool{}, 0
	for _, lib := range status.Libraries {
		cursor := ""
		for {
			page := get[SegmentTitlePage](t, s, owner, "/v1/admin/segments/titles?libraryId="+lib.LibraryID+"&cursor="+cursor)
			if len(page.Titles) > 50 {
				t.Fatal("unbounded page", len(page.Titles))
			}
			for _, title := range page.Titles {
				if seen[title.ID] {
					t.Fatal("repeated title", title.ID)
				}
				seen[title.ID] = true
				// A title's poster comes with it, for the review list to show beside its name.
				if title.Poster != "" {
					posters++
					if !strings.HasPrefix(title.Poster, "/v1/images/") {
						t.Fatalf("%s poster: %q", title.Title, title.Poster)
					}
				}
			}
			if page.NextCursor == "" {
				break
			}
			cursor = page.NextCursor
		}
	}
	if posters == 0 {
		t.Fatal("no title in the review list carries its poster")
	}
	if len(seen) < 51 {
		t.Fatal("the fixture did not exercise a second page", fmt.Sprint(len(seen)))
	}
}
