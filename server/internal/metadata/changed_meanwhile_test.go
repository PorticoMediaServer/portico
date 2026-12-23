package metadata_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/metadata"
)

// slowProvider lets something else happen while it is asked for a title's details, once, and
// can fail on a title's children.
type slowProvider struct {
	metadata.Provider
	meanwhile  func()
	noChildren bool
}

func (p *slowProvider) Details(ctx context.Context, ref metadata.Ref, locale metadata.Locale) (metadata.Record, error) {
	record, err := p.Provider.Details(ctx, ref, locale)
	if then := p.meanwhile; then != nil {
		p.meanwhile = nil
		then()
	}
	return record, err
}

func (p *slowProvider) Children(ctx context.Context, ref metadata.Ref, group int, locale metadata.Locale) ([]metadata.Record, error) {
	if p.noChildren {
		return nil, errors.New("tmdb answered 503")
	}
	return p.Provider.Children(ctx, ref, group, locale)
}

// The owner chooses a match while the library's lookup is waiting for its answer about the
// same title. The owner's choice stands, whole.
func TestAMatchChosenDuringTheLookupStands(t *testing.T) {
	f := newFixture(t, db.LibraryMovies, "the.matrix.1999.1080p.mkv")
	film := f.title(db.KindMovie, "the matrix").PublicID
	p := &slowProvider{Provider: f.s.Providers["tmdb"]}
	p.meanwhile = func() {
		if _, err := f.s.Identify(ctx, film, metadata.Ref{ID: "949"}); err != nil {
			t.Error(err)
		}
	}
	f.s.Providers["tmdb"] = p
	if stats := f.match(); stats.Matched != 0 || stats.Failed != 0 {
		t.Errorf("the overtaken lookup counted as %+v", stats)
	}
	heat := f.title(db.KindMovie, "Heat")
	if heat.PublicID != film || heat.Year != 1995 {
		t.Fatalf("the title is %q (%d)", heat.Title, heat.Year)
	}
	for _, c := range heat.Credits {
		if c.Name == "Keanu Reeves" {
			t.Error("the other film's cast was stored")
		}
	}
}

// The same while a refresh is waiting for its answer.
func TestAMatchChosenDuringARefreshStands(t *testing.T) {
	f := newFixture(t, db.LibraryMovies, "the.matrix.1999.1080p.mkv")
	f.match()
	film := f.title(db.KindMovie, "The Matrix").PublicID
	p := &slowProvider{Provider: f.s.Providers["tmdb"]}
	p.meanwhile = func() {
		if _, err := f.s.Identify(ctx, film, metadata.Ref{ID: "949"}); err != nil {
			t.Error(err)
		}
	}
	f.s.Providers["tmdb"] = p
	if _, err := f.s.Refresh(ctx, film); err != nil && !errors.Is(err, db.ErrMatchChanged) {
		t.Fatal(err)
	}
	if heat := f.title(db.KindMovie, "Heat"); heat.PublicID != film {
		t.Fatalf("the title is %q", heat.Title)
	}
}

// A provider that gives a show and then fails on its episodes leaves the show due, and the
// next refresh completes it.
func TestAShowWithoutItsEpisodesIsAskedAboutAgain(t *testing.T) {
	f := newFixture(t, db.LibraryShows, "Breaking Bad/Season 01/Breaking Bad - S01E01.mkv")
	p := &slowProvider{Provider: f.s.Providers["tmdb"], noChildren: true}
	f.s.Providers["tmdb"] = p
	f.s.MatchLibrary(ctx, f.lib.ID) // the error is the job's to report
	f.title(db.KindShow, "Breaking Bad")
	due := func(at time.Time) int {
		t.Helper()
		items, err := f.d.DueForRefresh(ctx, f.lib.ID, at.UnixMilli(), nil, 50)
		if err != nil {
			t.Fatal(err)
		}
		return len(items)
	}
	if due(time.Now().Add(48*time.Hour)) == 0 {
		t.Fatal("the show is not due though its episodes were never stored")
	}
	p.noChildren = false
	if _, err := f.s.RefreshLibrary(ctx, f.lib.ID, time.Now().Add(48*time.Hour), 50); err != nil {
		t.Fatal(err)
	}
	f.title(db.KindEpisode, "Pilot")
	if n := due(time.Now().Add(time.Minute)); n != 0 {
		t.Fatalf("%d titles are still due at once", n)
	}
}
