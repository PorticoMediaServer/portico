package playback

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

type stubEngine struct {
	mu           sync.Mutex
	lastPlanReq  PlanRequest
	stopBlock    <-chan struct{}
	stopEntered  chan struct{}
	stopFinished chan struct{}
	stopOnce     sync.Once
	started      atomic.Int64
}

func (e *stubEngine) CheckCapabilities(json.RawMessage) error { return nil }

func (e *stubEngine) Qualities(db.PlaybackVersion, db.ItemKind, string) []QualityOption {
	return []QualityOption{{Mode: QualityOriginal}}
}

func (e *stubEngine) Plan(r PlanRequest) (Plan, error) {
	e.mu.Lock()
	e.lastPlanReq = r
	e.mu.Unlock()
	return Plan{
		Key:       r.Version.PublicID + ":original",
		Mode:      "direct",
		Player:    "native",
		Route:     RouteOriginal,
		Container: "mp4",
		Quality:   r.Choice.Quality,
		Video:     &Decision{Action: "direct"},
		Audio:     &Decision{Action: "direct"},
	}, nil
}

func (e *stubEngine) Start(_ context.Context, r StartRequest) (Stream, error) {
	n := e.started.Add(1)
	return Stream{
		Grant: fmt.Sprintf("grant-%d", n),
		URL:   fmt.Sprintf("/v1/media/grant-%d/original", n),
		Mode:  r.Plan.Mode,
	}, nil
}

func (e *stubEngine) Stop(string) {
	if e.stopEntered != nil {
		e.stopOnce.Do(func() { close(e.stopEntered) })
	}
	if e.stopBlock != nil {
		<-e.stopBlock
	}
	if e.stopFinished != nil {
		select {
		case <-e.stopFinished:
		default:
			close(e.stopFinished)
		}
	}
}

func (e *stubEngine) Ready(context.Context, string) error { return nil }

type playbackFixture struct {
	db      *db.DB
	svc     *Service
	eng     *stubEngine
	caller  Caller
	device  db.SessionDevice
	movieID string
	trackID string
	fileID  int64
	now     time.Time
	logBuf  *bytes.Buffer
}

func newPlaybackFixture(tb testing.TB) *playbackFixture {
	tb.Helper()
	ctx := context.Background()
	d, err := db.Open(ctx, filepath.Join(tb.TempDir(), "main.db"))
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { d.Close() })
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	state, err := d.CreateOwner(ctx, db.NewOwner{
		Username:     "owner",
		PasswordHash: "hash",
		ProfileName:  "Main",
		Now:          now,
		Session: db.NewSession{
			RefreshHash: "refresh-1",
			ExpiresAt:   now.Add(24 * time.Hour),
			AtHome:      true,
			Device:      db.DeviceInfo{InstallationID: strings.Repeat("a", 32), Name: "Apple TV", Platform: "tvos"},
		},
	})
	if err != nil {
		tb.Fatal(err)
	}
	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{"/media/movies"})
	if err != nil {
		tb.Fatal(err)
	}
	age := 12
	_, err = d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Files: []db.ImportFile{
			{
				FileRef:    db.FileRef{Name: "movie.mp4"},
				Role:       db.FileMedia,
				Size:       10 << 20,
				Container:  "mp4",
				DurationMS: 3_600_000,
				Streams: []db.Stream{
					{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080},
					{Kind: db.StreamAudio, Codec: "aac", Channels: 2, Default: true},
				},
			},
			{
				FileRef:    db.FileRef{Name: "second.mp4"},
				Role:       db.FileMedia,
				Size:       8 << 20,
				Container:  "mp4",
				DurationMS: 2_400_000,
				Streams: []db.Stream{
					{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080},
					{Kind: db.StreamAudio, Codec: "aac", Channels: 2, Default: true},
				},
			},
		},
		Items: []db.ImportItem{
			{
				Kind:      db.KindMovie,
				Keys:      []db.ItemKey{{Kind: db.KeyFile, Key: "movie"}},
				Title:     "Fast Movie",
				RatingAge: &age,
				Versions:  []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "movie.mp4"}}}}},
			},
			{
				Kind:      db.KindMovie,
				Keys:      []db.ItemKey{{Kind: db.KeyFile, Key: "second"}},
				Title:     "Second Movie",
				RatingAge: &age,
				Versions:  []db.ImportVersion{{Parts: []db.ImportPart{{File: db.FileRef{Name: "second.mp4"}}}}},
			},
		},
	})
	if err != nil {
		tb.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, state.UserID)
	if err != nil || len(profiles) == 0 {
		tb.Fatalf("profiles: %+v %v", profiles, err)
	}
	viewer := db.Viewer{UserID: state.UserID, ProfileID: profiles[0].ID}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Sort: db.SortTitle})
	if err != nil || len(page.Items) != 2 {
		tb.Fatalf("imported items: %+v, %v", page.Items, err)
	}
	var movieID, secondID string
	for _, it := range page.Items {
		if it.Title == "Fast Movie" {
			movieID = it.PublicID
		} else {
			secondID = it.PublicID
		}
	}
	item, err := d.PlaybackItem(ctx, viewer, movieID)
	if err != nil {
		tb.Fatal(err)
	}
	device, err := d.SessionDevice(ctx, state.ID)
	if err != nil {
		tb.Fatal(err)
	}
	var logBuf bytes.Buffer
	eng := &stubEngine{}
	f := &playbackFixture{
		db:      d,
		eng:     eng,
		caller:  Caller{Viewer: viewer, SignInID: state.ID, AtHome: true},
		device:  device,
		movieID: movieID,
		trackID: secondID,
		fileID:  item.Versions[0].FileID,
		now:     now,
		logBuf:  &logBuf,
	}
	f.svc = New(d, eng, eng, slog.New(slog.NewTextHandler(&logBuf, nil)), func() time.Time { return f.now })
	return f
}

func TestCleanPlaybackStartTakesZeroSQLiteWriteLocks(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)

	// Preview (playback-options) must pass Preview=true and take 0 SQLite write locks.
	committed := f.db.NextCommit()
	if _, err := f.svc.Options(ctx, f.caller, f.movieID, Ask{}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-committed:
		t.Fatal("Options() acquired a SQLite write transaction on a clean read")
	default:
	}
	f.eng.mu.Lock()
	preview := f.eng.lastPlanReq.Preview
	f.eng.mu.Unlock()
	if !preview {
		t.Fatal("Options() did not set PlanRequest.Preview=true")
	}

	// Clean playback start must take 0 SQLite write locks.
	committed = f.db.NextCommit()
	if _, ready, created, err := f.svc.Start(ctx, StartInput{Caller: f.caller, Key: "clean-1", ItemID: f.movieID}); err != nil || !ready || !created {
		t.Fatalf("clean Start: ready=%v created=%v err=%v", ready, created, err)
	}
	select {
	case <-committed:
		t.Fatal("clean Start() acquired a SQLite write transaction (RetryRouteFailure fast-path missed)")
	default:
	}
	f.eng.mu.Lock()
	preview = f.eng.lastPlanReq.Preview
	f.eng.mu.Unlock()
	if preview {
		t.Fatal("Start() erroneously set PlanRequest.Preview=true")
	}

	// Direct RetryRouteFailure on clean state must also take 0 SQLite write locks.
	committed = f.db.NextCommit()
	retried, err := f.db.RetryRouteFailure(ctx, f.device.ID, f.fileID, "native", RouteOriginal, f.now)
	if err != nil || retried {
		t.Fatalf("clean RetryRouteFailure: retried=%v err=%v", retried, err)
	}
	select {
	case <-committed:
		t.Fatal("RetryRouteFailure acquired a SQLite write transaction when no expired failure existed")
	default:
	}

	// Record an expired failure: the next Start MUST consume it once, log the retry,
	// and subsequent Starts must again take 0 SQLite write locks.
	if err := f.db.RecordRouteFailure(ctx, f.device.ID, f.fileID, db.RouteFailure{
		Player:    "native",
		Route:     RouteOriginal,
		Code:      "decode_error",
		FailedAt:  f.now.Add(-8 * 24 * time.Hour),
		ExpiresAt: f.now.Add(-time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	committed = f.db.NextCommit()
	if _, ready, _, err := f.svc.Start(ctx, StartInput{Caller: f.caller, Key: "retry-1", ItemID: f.movieID}); err != nil || !ready {
		t.Fatalf("retry Start: ready=%v err=%v", ready, err)
	}
	select {
	case <-committed:
	default:
		t.Fatal("expected Start() to consume the expired route failure row")
	}
	if !strings.Contains(f.logBuf.String(), "Trying Original again") {
		t.Fatalf("expected retry log message, got %q", f.logBuf.String())
	}

	committed = f.db.NextCommit()
	if _, ready, _, err := f.svc.Start(ctx, StartInput{Caller: f.caller, Key: "post-retry-1", ItemID: f.movieID}); err != nil || !ready {
		t.Fatalf("post-retry Start: ready=%v err=%v", ready, err)
	}
	select {
	case <-committed:
		t.Fatal("Start() after expired failure was consumed should take 0 SQLite write locks")
	default:
	}
}

func TestFinishReplacedDoesNotBlockNewStart(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)

	// Start session 1 and mark it dirty with an unpersisted playing sample.
	first, ready, _, err := f.svc.Start(ctx, StartInput{Caller: f.caller, Key: "first-1", ItemID: f.movieID})
	if err != nil || !ready {
		t.Fatalf("first start: ready=%v err=%v", ready, err)
	}
	f.now = f.now.Add(5 * time.Second)
	if _, err := f.svc.Report(ctx, first.ID, f.caller.Viewer, f.caller.SignInID, Report{State: StatePlaying, PositionMs: 300_000, PlayedMs: 5_000}); err != nil {
		t.Fatal(err)
	}

	// Block Streams.Stop on a channel that is only released AFTER the replacing start returns.
	releaseStop := make(chan struct{})
	stopEntered := make(chan struct{})
	stopFinished := make(chan struct{})
	f.eng.stopBlock = releaseStop
	f.eng.stopEntered = stopEntered
	f.eng.stopFinished = stopFinished

	started := time.Now()
	second, ready, _, err := f.svc.Start(ctx, StartInput{Caller: f.caller, Key: "second-1", ItemID: f.trackID})
	elapsed := time.Since(started)
	if err != nil || !ready {
		t.Fatalf("replacing start failed: ready=%v err=%v", ready, err)
	}
	if elapsed > 100*time.Millisecond {
		t.Fatalf("replacing Start blocked for %v waiting on old session teardown (want <100ms)", elapsed)
	}
	oldSnap, err := f.svc.Get(first.ID, f.caller.Viewer, f.caller.SignInID)
	if err != nil || oldSnap.State != StateEnded || oldSnap.End == nil || oldSnap.End.Reason != EndReplaced {
		t.Fatalf("replaced session state: %+v err=%v", oldSnap, err)
	}
	if second.State != StatePlaying || second.ID == first.ID {
		t.Fatalf("new session state: %+v", second)
	}

	// Confirm the stop goroutine ran asynchronously and completes once unblocked.
	select {
	case <-stopEntered:
	case <-time.After(time.Second):
		t.Fatal("replaced stream Stop was never invoked")
	}
	close(releaseStop)
	select {
	case <-stopFinished:
	case <-time.After(time.Second):
		t.Fatal("replaced stream Stop did not finish after unblock")
	}
}

func BenchmarkCleanPlaybackStart(b *testing.B) {
	ctx := context.Background()
	f := newPlaybackFixture(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, ready, _, err := f.svc.Start(ctx, StartInput{Caller: f.caller, Key: fmt.Sprintf("bench-%d", i), ItemID: f.movieID}); err != nil || !ready {
			b.Fatalf("Start: ready=%v err=%v", ready, err)
		}
	}
}
