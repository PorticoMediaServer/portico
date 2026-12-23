package segments

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/jobs"
	"github.com/PorticoMediaServer/portico/server/internal/seed"
	"github.com/PorticoMediaServer/portico/server/internal/segmentdetect"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
)

// showsBench is a seeded library of shows and a detector whose reading a test supplies.
func showsBench(t *testing.T) (*Service, db.Library, func() error) {
	t.Helper()
	ctx := context.Background()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	if _, err := seed.Import(ctx, d, seed.Config{Seed: 7, Items: 400}, nil); err != nil {
		t.Fatal(err)
	}
	docs, _, err := settings.Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}
	libs, err := d.AllLibraries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var lib db.Library
	for _, l := range libs {
		if l.Kind == db.LibraryShows {
			lib = l
		}
	}
	s := &Service{DB: d, Settings: docs, Now: time.Now}
	return s, lib, func() error {
		return s.Kind().Run(ctx, jobs.Work{Request: jobs.Request{Target: jobs.Target{Library: lib.PublicID}}, Progress: func(int64, int64) {}})
	}
}

func (s *Service) states(t *testing.T, lib db.Library) (counts db.SegmentCounts, revisions map[int64]int64) {
	t.Helper()
	counts, _, err := s.DB.SegmentCounts(t.Context(), lib.PublicID, "", "standard")
	if err != nil {
		t.Fatal(err)
	}
	entries, err := s.DB.SegmentEntries(t.Context(), lib.PublicID, "", 0, 4096)
	if err != nil {
		t.Fatal(err)
	}
	revisions = map[int64]int64{}
	for _, e := range entries {
		if e.State == "complete" {
			revisions[e.MediaID] = e.Revision
		}
	}
	return counts, revisions
}

// Detection stopped before its last files are measured: the episodes already measured are
// still pending, and the next run compares every one of them with the rest of its show.
func TestARunCutShortComparesWhatItMeasured(t *testing.T) {
	s, lib, run := showsBench(t)
	before, _ := s.states(t, lib)
	if before.Pending < 10 {
		t.Fatalf("the seeded library has %d episodes", before.Pending)
	}
	reads := 0
	s.readEvidence = func(_ context.Context, e db.SegmentEntry, _ string) (segmentdetect.Evidence, []segmentdetect.Detection, error) {
		if reads++; reads == 30 {
			return segmentdetect.Evidence{}, nil, errNoDecoder
		}
		return segmentdetect.Evidence{DurationUS: e.DurationMS * 1000}, nil, nil
	}
	if err := run(); err == nil {
		t.Fatal("the run was not cut short")
	}
	half, _ := s.states(t, lib)
	if half.Pending < 3 || half.Measured == 0 || half.Complete+half.Pending+half.Unsupported != before.Pending {
		t.Fatalf("after a run cut short: %+v of %d", half, before.Pending)
	}
	s.readEvidence = func(_ context.Context, e db.SegmentEntry, _ string) (segmentdetect.Evidence, []segmentdetect.Detection, error) {
		return segmentdetect.Evidence{DurationUS: e.DurationMS * 1000}, nil, nil
	}
	if err := run(); err != nil {
		t.Fatal(err)
	}
	after, revisions := s.states(t, lib)
	if after.Pending != 0 || after.Measured != 0 || after.Complete+after.Unsupported != before.Pending {
		t.Fatalf("after the next run: %+v of %d", after, before.Pending)
	}
	// Measuring stores a row's first revision; a comparison is the next.
	for media, revision := range revisions {
		if revision == 0 {
			t.Errorf("version %d was measured and never compared", media)
		}
	}
}

// Files on storage that is away are left to be measured, the run ends, and detection does not
// start there by itself again at once. A single unreadable file is still recorded as failed.
func TestFilesThatCannotBeReachedStayPending(t *testing.T) {
	saved := readRetries
	readRetries = []time.Duration{0}
	t.Cleanup(func() { readRetries = saved })
	s, lib, run := showsBench(t)
	before, _ := s.states(t, lib)
	reads := 0
	s.readEvidence = func(context.Context, db.SegmentEntry, string) (segmentdetect.Evidence, []segmentdetect.Detection, error) {
		reads++
		return segmentdetect.Evidence{}, nil, errNotNow
	}
	var done jobs.DoneWith
	if err := run(); !errors.As(err, &done) || reads != unreachableInARow {
		t.Fatalf("the run ended with %v after %d files", err, reads)
	}
	if after, _ := s.states(t, lib); after.Pending+after.Unsupported != before.Pending || after.Failed != 0 {
		t.Fatalf("files that could not be reached: %+v", after)
	}
	if !s.Resting(lib.PublicID) {
		t.Fatal("detection would start again at once")
	}
	s.Now = func() time.Time { return time.Now().Add(2 * restAfterUnreachable) }
	if s.Resting(lib.PublicID) {
		t.Fatal("detection never starts again")
	}
}

// A file that will not open is its storage's fault; one that opened as another file than the
// one scanned is not.
func TestNotNowTellsStorageFromFile(t *testing.T) {
	ctx := t.Context()
	if err := notNow(ctx, db.ErrConflict); errors.Is(err, errNotNow) {
		t.Error("a changed file was taken for storage that is away")
	}
	if err := notNow(ctx, errors.New("host is down")); !errors.Is(err, errNotNow) {
		t.Error("storage that is away was blamed on the file")
	}
}
