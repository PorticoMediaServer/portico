package metadata_test

import (
	"context"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata"
	"github.com/PorticoMediaServer/portico/server-next/internal/seed"
)

type stubBookProvider struct {
	name     string
	calls    atomic.Int64
	overview string
}

func (p *stubBookProvider) Name() string { return p.name }

func (p *stubBookProvider) Search(_ context.Context, q metadata.Query) ([]metadata.Candidate, error) {
	p.calls.Add(1)
	if q.Kind != "book" {
		return nil, nil
	}
	return []metadata.Candidate{{
		Ref:   metadata.Ref{Provider: p.name, Kind: "book", ID: "OL100W"},
		Title: "Dune",
		Year:  1965,
	}}, nil
}

func (p *stubBookProvider) Details(_ context.Context, ref metadata.Ref, _ metadata.Locale) (metadata.Record, error) {
	p.calls.Add(1)
	return metadata.Record{
		Ref:            ref,
		Title:          "Dune",
		Overview:       p.overview,
		Year:           1965,
		Genres:         []string{"Science Fiction"},
		Credits:        []metadata.Credit{{Name: "Frank Herbert", Role: "author"}},
		OtherIDs:       []metadata.Ref{{Provider: "isbn13", Kind: "book", ID: "9780441172719"}},
		SeriesName:     "Dune Chronicles",
		SeriesPosition: 1,
	}, nil
}

func (p *stubBookProvider) Children(context.Context, metadata.Ref, int, metadata.Locale) ([]metadata.Record, error) {
	return nil, nil
}

func TestMatchLibraryBookProviderRespectsLocalAndLockedFields(t *testing.T) {
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	viewers, err := seed.Profiles(ctx, d, 1)
	if err != nil {
		t.Fatal(err)
	}
	viewer := viewers[0]

	root := t.TempDir()
	lib, err := d.CreateLibrary(ctx, "Books", db.LibraryBooks, "en", []string{root})
	if err != nil {
		t.Fatal(err)
	}
	fileRef := db.FileRef{Name: "Dune.epub"}
	if _, err := d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Files:     []db.ImportFile{{FileRef: fileRef, Role: db.FileMedia, Size: 100}},
		Items: []db.ImportItem{{
			Kind:  db.KindBook,
			Title: "Dune",
			Year:  1965,
			Keys:  []db.ItemKey{db.FileKey(lib.Paths[0].ID, "Dune.epub", 0)},
			Versions: []db.ImportVersion{{
				Name:  "epub",
				Parts: []db.ImportPart{{File: fileRef}},
			}},
		}},
	}); err != nil {
		t.Fatal(err)
	}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindBook}, Limit: 1})
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("items: %v len=%d", err, len(page.Items))
	}
	bookID := page.Items[0].PublicID

	prov := &stubBookProvider{name: "openlibrary", overview: "Provider summary from Open Library."}
	svc := &metadata.Service{DB: d}
	svc.Use(prov)

	// Default book library source is local — MatchLibrary must not invoke online provider.
	if _, err := svc.MatchLibrary(ctx, lib.ID); err != nil {
		t.Fatal(err)
	}
	if prov.calls.Load() != 0 {
		t.Fatalf("local book library invoked online provider %d times, want 0", prov.calls.Load())
	}

	// Switch library to openlibrary and lock summary before matching.
	if _, _, err := d.EditLibrary(ctx, lib.PublicID, db.LibraryEdit{MetadataProvider: text("openlibrary")}); err != nil {
		t.Fatal(err)
	}
	locks, err := d.MetadataLocks(ctx, bookID)
	if err != nil {
		t.Fatal(err)
	}
	ownerSummary := "Owner custom summary."
	if _, err := d.EditMetadata(ctx, bookID, locks.Revision, db.MetadataEdit{
		Summary: &ownerSummary,
		Lock:    []string{"summary"},
	}); err != nil {
		t.Fatal(err)
	}

	stats, err := svc.MatchLibrary(ctx, lib.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Matched != 1 || prov.calls.Load() == 0 {
		t.Fatalf("MatchLibrary stats = %+v, calls = %d", stats, prov.calls.Load())
	}

	got, err := d.Item(ctx, viewer, bookID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Summary != ownerSummary {
		t.Fatalf("locked summary overwritten: got %q, want %q", got.Summary, ownerSummary)
	}
	if got.Series == nil || got.Series.Title != "Dune Chronicles" {
		t.Fatalf("Series = %+v, want Dune Chronicles", got.Series)
	}
	if len(got.Credits) == 0 || got.Credits[0].Name != "Frank Herbert" {
		t.Fatalf("Credits = %+v, want Frank Herbert", got.Credits)
	}
	if len(got.ExternalIDs) == 0 {
		t.Fatal("expected external IDs to be populated")
	}
	if err := d.Check(ctx); err != nil {
		t.Fatalf("db invariants after book match: %v", err)
	}
}
