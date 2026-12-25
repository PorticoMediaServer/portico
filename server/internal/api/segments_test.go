package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/segments"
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

// Choosing detection for one library starts it there at once: nothing else would until the next
// round of housekeeping, a quarter of an hour away.
func TestLibrarySegmentChoiceQueuesDetectionAtOnce(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 60, 0)
	s.settings.PauseBackground(s.now(), true)
	ctx := t.Context()
	libs, err := s.db.AllLibraries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	library := libs[0].PublicID
	queued := func() bool {
		t.Helper()
		_, err := s.db.JobFor(ctx, segments.JobKind, library)
		if err != nil && !errors.Is(err, db.ErrNotFound) {
			t.Fatal(err)
		}
		return err == nil
	}
	edit := func(body LibraryEdit) {
		t.Helper()
		if w := call(t, s, "PATCH", "/v1/admin/libraries/"+library, owner, body, nil); w.Code != 200 {
			t.Fatal(w.Code, w.Body)
		}
	}
	choose := func(mode string) {
		t.Helper()
		edit(LibraryEdit{Options: &LibraryOptions{Depth: libs[0].Options.Depth, SegmentDetection: mode}})
	}
	name := "Renamed"
	edit(LibraryEdit{Name: &name})
	choose("standard") // what the server's own setting already gives it
	if queued() {
		t.Fatal("an edit that left detection as it was started it")
	}
	choose("off")
	if queued() {
		t.Fatal("turning detection off started it")
	}
	choose("standard")
	if !queued() {
		t.Fatal("turning detection on did not start it")
	}
}

// countedBacklog counts the reads that go through to the database.
type countedBacklog struct {
	*db.DB
	shows, failures int
}

func (c *countedBacklog) SegmentWaitingShows(ctx context.Context, library, mode string) (int, error) {
	c.shows++
	return c.DB.SegmentWaitingShows(ctx, library, mode)
}

func (c *countedBacklog) SegmentFailures(ctx context.Context, library string) ([]db.SegmentEntry, error) {
	c.failures++
	return c.DB.SegmentFailures(ctx, library)
}

// The status reads waiting shows and failures only for a library whose counts have some, and
// answers what it would have with both reads.
func TestSegmentStatusReadsOnlyWhatItsCountsPromise(t *testing.T) {
	t.Parallel()
	s, owner, _ := seededWith(t, 60, 0)
	s.settings.PauseBackground(s.now(), true)
	ctx := t.Context()
	libs, err := s.db.AllLibraries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	check := func(when string, pending, failures bool) SegmentDetectionStatus {
		t.Helper()
		var allShows, allFailed int
		for _, lib := range libs {
			mode := s.segments.MeasurementMode(lib)
			c, err := s.db.SegmentCounts(ctx, lib.PublicID, "", mode)
			if err != nil {
				t.Fatal(err)
			}
			reads := &countedBacklog{DB: s.db}
			shows, failed, err := segmentBacklog(ctx, reads, lib.PublicID, mode, c)
			if err != nil {
				t.Fatal(err)
			}
			if (reads.shows > 0) != (c.Pending > 0) || (reads.failures > 0) != (c.Failed+c.Unsupported > 0) {
				t.Fatalf("%s: %s with %+v read waiting shows %d times and failures %d times", when, lib.Name, c, reads.shows, reads.failures)
			}
			wantShows, err := s.db.SegmentWaitingShows(ctx, lib.PublicID, mode)
			if err != nil {
				t.Fatal(err)
			}
			wantFailed, err := s.db.SegmentFailures(ctx, lib.PublicID)
			if err != nil {
				t.Fatal(err)
			}
			if shows != wantShows || !reflect.DeepEqual(failed, wantFailed) && len(failed)+len(wantFailed) > 0 {
				t.Fatalf("%s: %s answered %d shows and %v, not %d and %v", when, lib.Name, shows, failed, wantShows, wantFailed)
			}
			allShows, allFailed = allShows+shows, allFailed+len(failed)
		}
		w := call(t, s, "GET", "/v1/admin/segments", owner, nil, nil)
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body)
		}
		var status SegmentDetectionStatus
		if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil {
			t.Fatal(err)
		}
		if status.Libraries == nil || status.Failures == nil {
			t.Fatal(when, "a list is null", w.Body)
		}
		if status.ShowsWaiting != allShows || len(status.Failures) != allFailed ||
			(status.Files.Pending > 0) != pending || (allFailed > 0) != failures {
			t.Fatalf("%s: %+v, want %d shows and %d failures", when, status, allShows, allFailed)
		}
		return status
	}
	if status := check("nothing measured", true, false); status.ShowsWaiting == 0 {
		t.Fatal("the fixture has no waiting show", status)
	}
	var all []db.SegmentEntry
	for _, lib := range libs {
		entries, err := s.db.SegmentEntries(ctx, lib.PublicID, "", 0, 4096)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, entries...)
	}
	save := func(e db.SegmentEntry, state string) {
		t.Helper()
		if err := s.db.SaveSegmentAnalysis(ctx, e, "standard", state, "", []byte(`{}`), nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, e := range all {
		save(e, "complete")
	}
	if status := check("everything measured", false, false); status.Files.Complete != len(all) || !status.CatchUpComplete {
		t.Fatal(status)
	}
	save(all[0], "failed")
	save(all[1], "unsupported")
	if status := check("two unreadable files", false, true); len(status.Failures) != 2 {
		t.Fatal(status)
	}
}
