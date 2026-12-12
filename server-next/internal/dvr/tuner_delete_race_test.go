package dvr

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/live"
)

func tsStreamServer(t *testing.T) *httptest.Server {
	t.Helper()
	pkt := make([]byte, 188*32)
	for i := 0; i < len(pkt); i += 188 {
		pkt[i] = 0x47
		pkt[i+1] = 0x40
		pkt[i+3] = 0x10
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp2t")
		flusher, _ := w.(http.Flusher)
		for r.Context().Err() == nil {
			if _, err := w.Write(pkt); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
			time.Sleep(5 * time.Millisecond)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

type dvrFixture struct {
	d        *db.DB
	tuners   *live.Tuners
	sources  *live.Service
	svc      *Service
	folder   string
	profile  db.Profile
	channels []db.SourceChannelRow
	mu       sync.Mutex
	curTime  time.Time
}

func newDVRFixture(t *testing.T, srv *httptest.Server, padAfter time.Duration) *dvrFixture {
	t.Helper()
	ctx := context.Background()
	start := time.Now()
	dir := t.TempDir()
	folder := filepath.Join(dir, "Recorded TV")
	if err := os.MkdirAll(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	d, err := db.Open(ctx, filepath.Join(dir, "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })

	owner, err := d.CreateOwner(ctx, db.NewOwner{
		Username: "owner", PasswordHash: "hash", ProfileName: "Owner", Now: start,
		Session: db.NewSession{
			ID: db.NewSessionID(), RefreshHash: "ref", ExpiresAt: start.Add(time.Hour),
			Device: db.DeviceInfo{InstallationID: "dvr1", Name: "Web", Platform: "web", App: "web", AppVersion: "1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, owner.UserID)
	if err != nil || len(profiles) == 0 {
		t.Fatalf("profiles: %v", err)
	}
	source, err := d.CreateLiveSource(ctx, owner.UserID, db.LiveSourceSave{
		Kind: "playlist", Name: "IPTV", Config: "{}", Audience: "everyone",
		Secret: []byte{}, TunerCount: 1, IdempotencyKey: "src1", RequestHash: "src1", Now: start,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := d.ImportSourceChannels(ctx, source.ID, []db.SourceChannel{
		{Key: "ch1", Name: "Channel One", Number: 1, Locator: srv.URL + "/ch1.ts", BroughtIn: true},
		{Key: "ch2", Name: "Channel Two", Number: 2, Locator: srv.URL + "/ch2.ts", BroughtIn: true},
	}, start); err != nil {
		t.Fatal(err)
	}
	channels, err := d.SourceChannels(ctx, source.ID, 0, 0, 10)
	if err != nil || len(channels) != 2 {
		t.Fatalf("channels: %+v %v", channels, err)
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	sources, err := live.New(d, log, func() time.Time { return start }, dir)
	if err != nil {
		t.Fatal(err)
	}
	tuners := live.NewTuners(filepath.Join(dir, "live"), srv.Client(), log, time.Now,
		func() live.Tuning {
			cfg := live.DefaultTuning
			cfg.Buffer = 0
			return cfg
		})
	t.Cleanup(tuners.Close)

	fx := &dvrFixture{
		d: d, tuners: tuners, sources: sources, folder: folder,
		profile: profiles[0], channels: channels, curTime: start,
	}
	nowFn := func() time.Time {
		fx.mu.Lock()
		defer fx.mu.Unlock()
		return fx.curTime
	}
	optsFn := func() Options {
		return Options{
			Folder:         folder,
			PadBefore:      0,
			PadAfter:       padAfter,
			Floor:          1 << 20,
			Countdown:      time.Second,
			CountdownFloor: time.Second,
		}
	}
	fx.svc = New(d, tuners, sources, nil, log, nowFn, optsFn)
	return fx
}

// Show A in PadAfter must release its tuner BEFORE running the slow post-recording library
// scan, so back-to-back Show B acquires the 1-tuner source promptly via yieldPadAfter.
func TestYieldPadAfterAcquiresTunerBeforeSlowPostScan(t *testing.T) {
	srv := tsStreamServer(t)
	fx := newDVRFixture(t, srv, 3*time.Minute)
	ctx := context.Background()

	scanEntered := make(chan struct{}, 2)
	releaseScan := make(chan struct{})
	fx.svc.ScanLibrary = func(scanCtx context.Context, _ db.Library) error {
		select {
		case scanEntered <- struct{}{}:
		default:
		}
		select {
		case <-releaseScan:
			return nil
		case <-scanCtx.Done():
			return scanCtx.Err()
		}
	}
	var closeScanOnce sync.Once
	unblockScan := func() { closeScanOnce.Do(func() { close(releaseScan) }) }
	defer unblockScan()

	now := fx.curTime
	// Show A is currently airing and ends in 10s (then enters its 3m PadAfter window).
	recA, _, err := fx.d.BookAiring(ctx, db.Booking{
		ProfileID: fx.profile.ID, ProfileName: fx.profile.Name, ProfilePub: fx.profile.PublicID,
		ChannelID: fx.channels[0].ID, ChannelName: "Channel One", ProgrammeKey: "showA",
		Title: "Show A", StartsAt: now.Add(-30 * time.Minute), EndsAt: now.Add(10 * time.Second), Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Start Show A while airing and wait until it has written bytes so it does not hit
	// discardEmpty, then advance clock 20s so Show A is in its PadAfter window.
	fx.svc.Tick(ctx)
	waitRecordingRunning(t, fx.svc, recA.ID)
	waitRecordingBytes(t, fx.svc, recA.ID)

	fx.mu.Lock()
	fx.curTime = fx.curTime.Add(20 * time.Second)
	now = fx.curTime
	fx.mu.Unlock()

	// Book back-to-back Show B starting right now on Channel Two (same 1-tuner source).
	recB, _, err := fx.d.BookAiring(ctx, db.Booking{
		ProfileID: fx.profile.ID, ProfileName: fx.profile.Name, ProfilePub: fx.profile.PublicID,
		ChannelID: fx.channels[1].ID, ChannelName: "Channel Two", ProgrammeKey: "showB",
		Title: "Show B", StartsAt: now.Add(-time.Second), EndsAt: now.Add(30 * time.Minute), Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Trigger Tick for Show B while Show A's post-recording ScanLibrary stays blocked!
	started := time.Now()
	fx.svc.Tick(ctx)
	elapsed := time.Since(started)

	if elapsed > 1500*time.Millisecond {
		t.Fatalf("yieldPadAfter waited %v for Show B (likely blocked on slow ScanLibrary)", elapsed)
	}
	waitRecordingRunning(t, fx.svc, recB.ID)

	// Show A should have entered ScanLibrary in the background while Show B already holds the tuner.
	select {
	case <-scanEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("Show A did not reach post-recording ScanLibrary")
	}

	// Unblock Show A's slow scan and stop Show B cleanly before cleanup.
	unblockScan()
	fx.svc.Stop(recB.ID)
	waitAllStopped(t, fx.svc)
}

// Deleting an active recording must wait for the recording goroutine to exit before deleting
// files and the DB row, leaving zero .ts/.nfo files on disk and no post-delete finish callbacks.
func TestDeleteActiveRecordingLinearizesAfterExit(t *testing.T) {
	srv := tsStreamServer(t)
	fx := newDVRFixture(t, srv, time.Minute)
	ctx := context.Background()

	var (
		scanCalls     atomic.Int32
		finishedAfter atomic.Bool
		deletedFlag   atomic.Bool
	)
	fx.svc.ScanLibrary = func(scanCtx context.Context, _ db.Library) error {
		scanCalls.Add(1)
		select {
		case <-time.After(30 * time.Millisecond):
			return nil
		case <-scanCtx.Done():
			return scanCtx.Err()
		}
	}
	fx.svc.OnFinished = func(_ db.Recording, _, _ string) {
		if deletedFlag.Load() {
			finishedAfter.Store(true)
		}
	}

	now := fx.curTime
	rec, _, err := fx.d.BookAiring(ctx, db.Booking{
		ProfileID: fx.profile.ID, ProfileName: fx.profile.Name, ProfilePub: fx.profile.PublicID,
		ChannelID: fx.channels[0].ID, ChannelName: "Channel One", ProgrammeKey: "delA",
		Title: "Delete Me Live", StartsAt: now.Add(-time.Minute), EndsAt: now.Add(30 * time.Minute), Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	fx.svc.Tick(ctx)
	waitRecordingRunning(t, fx.svc, rec.ID)
	// Let the recording actively write bytes to disk before deleting.
	time.Sleep(120 * time.Millisecond)

	curRec, err := fx.d.Recording(ctx, rec.PublicID)
	if err != nil {
		t.Fatal(err)
	}
	if err := fx.svc.Delete(ctx, curRec); err != nil {
		t.Fatalf("Delete active recording failed: %v", err)
	}
	deletedFlag.Store(true)
	// Give any stray goroutines a brief window to prove nothing recreates files or finishes.
	time.Sleep(100 * time.Millisecond)

	if finishedAfter.Load() {
		t.Fatal("OnFinished fired after Delete returned")
	}
	if _, err := fx.d.Recording(ctx, rec.PublicID); !errors.Is(err, db.ErrNotFound) {
		t.Fatalf("recording row survived Delete: %v", err)
	}

	var leftover []string
	_ = filepath.WalkDir(fx.folder, func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			base := strings.ToLower(filepath.Base(p))
			ext := strings.ToLower(filepath.Ext(p))
			if ext == ".ts" || (ext == ".nfo" && base != "tvshow.nfo") {
				leftover = append(leftover, p)
			}
		}
		return nil
	})
	if len(leftover) > 0 {
		t.Fatalf("leftover recording files after Delete: %v", leftover)
	}
}

func waitRecordingRunning(t *testing.T, svc *Service, id int64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		svc.mu.Lock()
		_, ok := svc.running[id]
		svc.mu.Unlock()
		if ok {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("recording %d did not enter running map", id)
}

func waitRecordingBytes(t *testing.T, svc *Service, id int64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		svc.mu.Lock()
		r := svc.running[id]
		svc.mu.Unlock()
		if r != nil && r.written.Load() > 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("recording %d wrote no bytes in time", id)
}

func waitAllStopped(t *testing.T, svc *Service) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		svc.mu.Lock()
		n := len(svc.running)
		svc.mu.Unlock()
		if n == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("recordings did not stop in time")
}
