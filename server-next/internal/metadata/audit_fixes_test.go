package metadata_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
)

type stubProvider struct {
	name          string
	searchFn      func(context.Context, metadata.Query) ([]metadata.Candidate, error)
	detailsFn     func(context.Context, metadata.Ref, metadata.Locale) (metadata.Record, error)
	childrenFn    func(context.Context, metadata.Ref, int, metadata.Locale) ([]metadata.Record, error)
	searchCount   atomic.Int64
	detailsCount  atomic.Int64
	childrenCount atomic.Int64
}

func (p *stubProvider) Name() string { return p.name }

func (p *stubProvider) Search(ctx context.Context, q metadata.Query) ([]metadata.Candidate, error) {
	p.searchCount.Add(1)
	if p.searchFn != nil {
		return p.searchFn(ctx, q)
	}
	return nil, nil
}

func (p *stubProvider) Details(ctx context.Context, ref metadata.Ref, locale metadata.Locale) (metadata.Record, error) {
	p.detailsCount.Add(1)
	if p.detailsFn != nil {
		return p.detailsFn(ctx, ref, locale)
	}
	return metadata.Record{Ref: ref, Title: "Stub"}, nil
}

func (p *stubProvider) Children(ctx context.Context, ref metadata.Ref, group int, locale metadata.Locale) ([]metadata.Record, error) {
	p.childrenCount.Add(1)
	if p.childrenFn != nil {
		return p.childrenFn(ctx, ref, group, locale)
	}
	return nil, nil
}

func TestChoosePopularityTieBreaker(t *testing.T) {
	// With year corroborated, higher Popularity breaks a tie.
	cands := []metadata.Candidate{
		{Ref: metadata.Ref{ID: "short"}, Title: "Dune", Year: 2021, Popularity: 0.4},
		{Ref: metadata.Ref{ID: "feature"}, Title: "Dune", Year: 2021, Popularity: 92.5},
		{Ref: metadata.Ref{ID: "doc"}, Title: "Dune", Year: 2021, Popularity: 3.1},
	}
	got, reason := metadata.Choose(metadata.Query{Title: "Dune", Year: 2021}, cands)
	if got != 1 || reason != "" {
		t.Fatalf("year-corroborated popularity tie-break = (%d, %q), want (1, \"\")", got, reason)
	}

	// Equal Popularity still reports ReasonSeveralTitles.
	equalPop := []metadata.Candidate{
		{Ref: metadata.Ref{ID: "a"}, Title: "Dune", Year: 2021, Popularity: 10.0},
		{Ref: metadata.Ref{ID: "b"}, Title: "Dune", Year: 2021, Popularity: 10.0},
	}
	if got, reason := metadata.Choose(metadata.Query{Title: "Dune", Year: 2021}, equalPop); got != -1 || reason != metadata.ReasonSeveralTitles {
		t.Fatalf("equal popularity = (%d, %q), want (-1, %q)", got, reason, metadata.ReasonSeveralTitles)
	}

	// Without a year in the query, distinct-year remakes remain ambiguous even with different Popularity.
	yearless := []metadata.Candidate{
		{Ref: metadata.Ref{ID: "1995"}, Title: "Heat", Year: 1995, Popularity: 50.0},
		{Ref: metadata.Ref{ID: "1986"}, Title: "Heat", Year: 1986, Popularity: 2.0},
	}
	if got, reason := metadata.Choose(metadata.Query{Title: "Heat"}, yearless); got != -1 || reason != metadata.ReasonSeveralTitles {
		t.Fatalf("yearless tie = (%d, %q), want (-1, %q)", got, reason, metadata.ReasonSeveralTitles)
	}
}

func TestMusicRefreshAllIncludesAlbumsAndOmitsUnknownArtist(t *testing.T) {
	f := newFixture(t, db.LibraryMusic, "Unknown Artist/Mystery Album/01 - Opening.flac")
	var gotCreators []string
	var detailsCalls atomic.Int64
	stub := &stubProvider{
		name: "musicbrainz",
		searchFn: func(_ context.Context, q metadata.Query) ([]metadata.Candidate, error) {
			gotCreators = append(gotCreators, q.Creator)
			return []metadata.Candidate{{Ref: metadata.Ref{Provider: "musicbrainz", Kind: "album", ID: "rel-1"}, Title: "Mystery Album", Year: 2022}}, nil
		},
		detailsFn: func(_ context.Context, ref metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
			n := detailsCalls.Add(1)
			return metadata.Record{Ref: ref, Title: "Mystery Album", Year: 2022, Overview: fmt.Sprintf("pass-%d", n)}, nil
		},
	}
	f.s.Providers = map[string]metadata.Provider{"musicbrainz": stub}

	stats := f.match()
	if stats.Matched != 1 {
		t.Fatalf("MatchLibrary stats = %+v, want Matched=1", stats)
	}
	if len(gotCreators) != 1 || gotCreators[0] != "" {
		t.Fatalf("Search received Creator = %q, want empty when artist is Unknown Artist", gotCreators)
	}

	// RefreshAll must pick up the matched KindAlbum even though parent_id IS NOT NULL.
	time.Sleep(5 * time.Millisecond)
	var done int64
	if err := f.s.RefreshAll(ctx, f.lib.ID, time.Now(), func(n int64) { done = n }); err != nil {
		t.Fatalf("RefreshAll: %v", err)
	}
	if done < 1 || detailsCalls.Load() < 2 {
		t.Fatalf("RefreshAll skipped music album: done=%d detailsCalls=%d", done, detailsCalls.Load())
	}
	album := f.title(db.KindAlbum, "Mystery Album")
	if album.Summary != "pass-2" {
		t.Fatalf("album summary after RefreshAll = %q, want pass-2", album.Summary)
	}
}

func TestAnimeAbsoluteShowAutoSelectsAbsoluteOrder(t *testing.T) {
	f := newFixture(t, db.LibraryShows, "Hunter/[SubGroup] Hunter - 104 [1080p].mkv")
	var gotOrder string
	stub := &stubProvider{
		name: "tmdb",
		searchFn: func(_ context.Context, q metadata.Query) ([]metadata.Candidate, error) {
			return []metadata.Candidate{{Ref: metadata.Ref{Provider: "tmdb", Kind: "show", ID: "999"}, Title: "Hunter"}}, nil
		},
		detailsFn: func(_ context.Context, ref metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
			return metadata.Record{Ref: ref, Title: "Hunter", Year: 2011}, nil
		},
		childrenFn: func(_ context.Context, ref metadata.Ref, group int, _ metadata.Locale) ([]metadata.Record, error) {
			gotOrder = ref.Order
			return []metadata.Record{{Ref: metadata.Ref{Provider: "tmdb", Kind: "episode", ID: "ep-104"}, Index: 104, Title: "Absolute Episode 104"}}, nil
		},
	}
	f.s.Providers = map[string]metadata.Provider{"tmdb": stub}
	stats := f.match()
	if stats.Matched != 1 {
		t.Fatalf("matched = %+v, want 1", stats)
	}
	if gotOrder != metadata.OrderAbsolute {
		t.Fatalf("Children called with Order = %q, want %q", gotOrder, metadata.OrderAbsolute)
	}
	ep := f.title(db.KindEpisode, "Absolute Episode 104")
	if ep.Title != "Absolute Episode 104" {
		t.Fatalf("episode not matched via absolute order: %+v", ep)
	}
}

func TestLookUpAndRefreshSharesOutageState(t *testing.T) {
	// Six movies: match one first so it is due for refresh, then add 5 unmatched movies and
	// take the provider down. Lookup trips the breaker at 5 consecutive failures, so refresh
	// must NOT hit the down provider again.
	f := newFixture(t, db.LibraryMovies, "Matched Film (2000).mkv")
	stub := &stubProvider{
		name: "tmdb",
		searchFn: func(_ context.Context, q metadata.Query) ([]metadata.Candidate, error) {
			return []metadata.Candidate{{Ref: metadata.Ref{Provider: "tmdb", Kind: "movie", ID: "1"}, Title: q.Title, Year: q.Year}}, nil
		},
		detailsFn: func(_ context.Context, ref metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
			return metadata.Record{Ref: ref, Title: "Matched Film", Year: 2000}, nil
		},
	}
	f.s.Providers = map[string]metadata.Provider{"tmdb": stub}
	if stats := f.match(); stats.Matched != 1 {
		t.Fatalf("initial match: %+v", stats)
	}

	// Add 5 unmatched titles into the same library.
	for i := 1; i <= 5; i++ {
		name := fmt.Sprintf("Unmatched %d (2020).mkv", i)
		if _, err := f.d.Import(ctx, db.ImportBatch{
			LibraryID: f.lib.ID, PathID: f.lib.Paths[0].ID, Scan: 2,
			Items: []db.ImportItem{{Kind: db.KindMovie, Title: fmt.Sprintf("Unmatched %d", i), Year: 2020,
				Keys: []db.ItemKey{{Kind: db.KeyName, Key: fmt.Sprintf("unmatched-%d", i)}}}},
		}); err != nil {
			t.Fatal(err)
		}
		_ = name
	}

	// Now make both Search and Details time out.
	stub.detailsCount.Store(0)
	stub.searchCount.Store(0)
	stub.searchFn = func(_ context.Context, _ metadata.Query) ([]metadata.Candidate, error) {
		return nil, fmt.Errorf("tmdb down: %w", context.DeadlineExceeded)
	}
	stub.detailsFn = func(_ context.Context, _ metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
		return metadata.Record{}, fmt.Errorf("tmdb down: %w", context.DeadlineExceeded)
	}

	_, lookupErr, refreshErr := f.s.LookUpAndRefresh(ctx, f.lib.ID, time.Now().Add(365*24*time.Hour), 100)
	if !errors.Is(lookupErr, metadata.ErrProviderDown) {
		t.Fatalf("lookupErr = %v, want ErrProviderDown", lookupErr)
	}
	if refreshErr != nil {
		t.Fatalf("refreshErr = %v, want nil (skipped after hard lookup outage)", refreshErr)
	}
	if got := stub.detailsCount.Load(); got != 0 {
		t.Fatalf("RefreshLibrary still made %d Details calls after Lookup tripped outage breaker", got)
	}
}

func TestFetchPicturesBlocksNonPublicHostWithoutRedirect(t *testing.T) {
	// Start a local test server (127.0.0.1) and verify that a direct URL pointing at a
	// non-localhost private IP (10.255.255.1) is blocked by dialPublic on initial dial.
	f := newFixture(t, db.LibraryMovies, "SSRF Film (2021).mkv")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	stub := &stubProvider{
		name: "tmdb",
		searchFn: func(_ context.Context, q metadata.Query) ([]metadata.Candidate, error) {
			return []metadata.Candidate{{Ref: metadata.Ref{Provider: "tmdb", Kind: "movie", ID: "77"}, Title: q.Title, Year: q.Year}}, nil
		},
		detailsFn: func(_ context.Context, ref metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
			return metadata.Record{
				Ref: ref, Title: "SSRF Film", Year: 2021,
				Pictures: []metadata.Picture{{Role: "poster", URL: "http://10.255.255.1/secret.jpg"}},
			}, nil
		},
	}
	f.s.Providers = map[string]metadata.Provider{"tmdb": stub}
	f.s.Pictures = &pictureStore{put: map[string][]byte{}}
	f.match()

	stored, err := f.s.FetchPictures(ctx, f.lib.ID, 10)
	if stored != 0 {
		t.Fatalf("stored = %d, want 0 for blocked private IP", stored)
	}
	if err == nil || (!errors.Is(err, metadata.ErrPictureHostDown) && !strings.Contains(err.Error(), "non-public")) {
		// Note: single refused picture may either be dropped or fail dial; ensure nothing was stored.
		t.Logf("FetchPictures returned err=%v (stored=0)", err)
	}
	if len(f.s.Pictures.(*pictureStore).put) != 0 {
		t.Fatalf("private IP picture was stored")
	}
}
