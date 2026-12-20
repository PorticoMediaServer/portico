package playback

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

type ladderEngine struct {
	mu          sync.Mutex
	plans       func(PlanRequest) (Plan, error)
	readyErrs   []error
	aliveFn     func(sessionID string) bool
	lastPlanReq PlanRequest
	started     int
	stopped     []string
}

func (e *ladderEngine) CheckCapabilities(json.RawMessage) error { return nil }

func (e *ladderEngine) Qualities(db.PlaybackVersion, db.ItemKind, string) []QualityOption {
	return []QualityOption{
		{Mode: QualityOriginal},
		{Mode: QualityAutomatic},
		{Mode: QualityFixed, ID: "1080p-high", MaxHeight: 1080, MaxVideoBitrateKbps: 12000},
		{Mode: QualityFixed, ID: "720p-high", MaxHeight: 720, MaxVideoBitrateKbps: 4000},
	}
}

func (e *ladderEngine) Plan(r PlanRequest) (Plan, error) {
	e.mu.Lock()
	e.lastPlanReq = r
	fn := e.plans
	e.mu.Unlock()
	if fn != nil {
		return fn(r)
	}
	failed := map[string]bool{}
	for _, f := range r.Failures {
		strat := f.Strategy
		if strat == "" {
			strat = f.Route
		}
		failed[strat] = true
	}
	switch {
	case !failed[StrategyOriginal] && r.Choice.Quality.MaxHeight == 0:
		return Plan{
			Key: r.Version.PublicID + ":original", Mode: "direct", Player: "native",
			Route: RouteOriginal, Strategy: StrategyOriginal, VideoCodec: "hevc", AudioCodec: "aac",
			Container: "mp4", Quality: r.Choice.Quality,
		}, nil
	case !failed[StrategyVideoConverted]:
		return Plan{
			Key: fmt.Sprintf("%s:video_converted:%s", r.Version.PublicID, r.Choice.Quality.ID),
			Mode: "stream", Player: "native", Route: RouteConverted, Strategy: StrategyVideoConverted,
			VideoCodec: "h264", AudioCodec: "aac", Container: "fmp4_hls", Quality: r.Choice.Quality,
		}, nil
	case !failed[StrategySafeFallback]:
		return Plan{
			Key: r.Version.PublicID + ":safe_fallback", Mode: "stream", Player: "native",
			Route: RouteConverted, Strategy: StrategySafeFallback, VideoCodec: "h264", AudioCodec: "aac",
			Container: "mpegts_hls", Quality: r.Choice.Quality,
		}, nil
	default:
		return Plan{}, ErrUnsupported
	}
}

func (e *ladderEngine) Start(_ context.Context, r StartRequest) (Stream, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.started++
	return Stream{
		Grant: fmt.Sprintf("grant-%d", e.started),
		URL:   fmt.Sprintf("/v1/media/grant-%d/master.m3u8", e.started),
		Mode:  r.Plan.Mode,
	}, nil
}

func (e *ladderEngine) Stop(id string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.stopped = append(e.stopped, id)
}

func (e *ladderEngine) Ready(_ context.Context, _ string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.readyErrs) == 0 {
		return nil
	}
	err := e.readyErrs[0]
	e.readyErrs = e.readyErrs[1:]
	return err
}

func (e *ladderEngine) Alive(sessionID string) bool {
	e.mu.Lock()
	fn := e.aliveFn
	e.mu.Unlock()
	if fn != nil {
		return fn(sessionID)
	}
	return true
}

func newEscalationHarness(t *testing.T, eng *ladderEngine) (*db.DB, *Service, Caller, db.SessionDevice, string, string, *time.Time) {
	t.Helper()
	ctx := context.Background()
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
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
			Device:      db.DeviceInfo{InstallationID: strings.Repeat("e", 32), Name: "Shield TV", Platform: "androidtv"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	lib, err := d.CreateLibrary(ctx, "Movies", db.LibraryMovies, "en", []string{"/media/movies"})
	if err != nil {
		t.Fatal(err)
	}
	age := 12
	_, err = d.Import(ctx, db.ImportBatch{
		LibraryID: lib.ID,
		PathID:    lib.Paths[0].ID,
		Scan:      1,
		Dirs:      []db.ImportDir{{}},
		Files: []db.ImportFile{
			{
				FileRef: db.FileRef{Name: "hevc4k.mkv"}, Role: db.FileMedia, Size: 20 << 20, Container: "matroska", DurationMS: 3_600_000,
				Streams: []db.Stream{
					{Kind: db.StreamVideo, Codec: "hevc", Width: 3840, Height: 2160},
					{Kind: db.StreamAudio, Codec: "aac", Channels: 2, Default: true},
				},
			},
			{
				FileRef: db.FileRef{Name: "h264_1080p.mp4"}, Role: db.FileMedia, Size: 8 << 20, Container: "mp4", DurationMS: 3_600_000,
				Streams: []db.Stream{
					{Kind: db.StreamVideo, Codec: "h264", Width: 1920, Height: 1080},
					{Kind: db.StreamAudio, Codec: "aac", Channels: 2, Default: true},
				},
			},
		},
		Items: []db.ImportItem{
			{
				Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "dual"}}, Title: "Dual Version Film", RatingAge: &age,
				Versions: []db.ImportVersion{
					{Name: "4K HEVC", Parts: []db.ImportPart{{File: db.FileRef{Name: "hevc4k.mkv"}}}},
					{Name: "1080p H264", Parts: []db.ImportPart{{File: db.FileRef{Name: "h264_1080p.mp4"}}}},
				},
			},
			{
				Kind: db.KindMovie, Keys: []db.ItemKey{{Kind: db.KeyFile, Key: "single"}}, Title: "Single HEVC Film", RatingAge: &age,
				Versions: []db.ImportVersion{
					{Name: "4K HEVC", Parts: []db.ImportPart{{File: db.FileRef{Name: "hevc4k.mkv"}}}},
				},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	profiles, err := d.Profiles(ctx, state.UserID)
	if err != nil {
		t.Fatal(err)
	}
	viewer := db.Viewer{UserID: state.UserID, ProfileID: profiles[0].ID}
	page, err := d.Items(ctx, viewer, db.ItemQuery{Library: lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Sort: db.SortTitle})
	if err != nil || len(page.Items) != 2 {
		t.Fatalf("items: %+v %v", page.Items, err)
	}
	var dualID, singleID string
	for _, it := range page.Items {
		if it.Title == "Dual Version Film" {
			dualID = it.PublicID
		} else {
			singleID = it.PublicID
		}
	}
	device, err := d.SessionDevice(ctx, state.ID)
	if err != nil {
		t.Fatal(err)
	}
	var logBuf bytes.Buffer
	svc := New(d, eng, eng, slog.New(slog.NewTextHandler(&logBuf, nil)), func() time.Time { return now })
	caller := Caller{Viewer: viewer, SignInID: state.ID, AtHome: true}
	return d, svc, caller, device, singleID, dualID, &now
}

func TestGenerationFencingIgnoresStaleFailuresAndGuardsLegacyBursts(t *testing.T) {
	ctx := context.Background()
	eng := &ladderEngine{}
	_, svc, caller, _, singleID, _, now := newEscalationHarness(t, eng)

	sess, ready, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "k1", ItemID: singleID})
	if err != nil || !ready || sess.Generation != 1 || sess.Plan.Strategy != StrategyOriginal {
		t.Fatalf("start: gen=%d strat=%s ready=%v err=%v", sess.Generation, sess.Plan.Strategy, ready, err)
	}

	// Report failure for gen 1 -> escalates to gen 2 (video_converted).
	gen2, err := svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error", Generation: 1}})
	if err != nil || gen2.Generation != 2 || gen2.Plan.Strategy != StrategyVideoConverted {
		t.Fatalf("gen1->gen2: gen=%d strat=%s err=%v", gen2.Generation, gen2.Plan.Strategy, err)
	}

	// Duplicate stale failure still carrying Generation: 1 must be ignored without poisoning gen 2!
	ignored, err := svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error", Generation: 1}})
	if err != nil || ignored.Generation != 2 || ignored.Plan.Strategy != StrategyVideoConverted {
		t.Fatalf("stale gen1 report should be ignored: gen=%d strat=%s err=%v", ignored.Generation, ignored.Plan.Strategy, err)
	}

	// Legacy duplicate burst (Generation: 0) within 1500ms and 0 bytes served is ALSO ignored.
	*now = now.Add(200 * time.Millisecond)
	legacyBurst, err := svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error"}})
	if err != nil || legacyBurst.Generation != 2 || legacyBurst.Plan.Strategy != StrategyVideoConverted {
		t.Fatalf("legacy burst within 1500ms & 0 bytes should be ignored: gen=%d strat=%s err=%v", legacyBurst.Generation, legacyBurst.Plan.Strategy, err)
	}

	// Once media bytes are served for gen 2, a legacy Generation: 0 failure is honored and escalates to safe_fallback!
	svc.RecordMediaBytes(gen2.Stream.Grant, 4096)
	gen3, err := svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error"}})
	if err != nil || gen3.Generation != 3 || gen3.Plan.Strategy != StrategySafeFallback {
		t.Fatalf("after bytes served, legacy failure should escalate to safe_fallback: gen=%d strat=%s err=%v", gen3.Generation, gen3.Plan.Strategy, err)
	}

	// Failing gen 3 (safe_fallback) terminates with ErrUnsupported and ends the session (never returns 200 no-op!).
	_, err = svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error", Generation: 3}})
	if !errors.Is(err, ErrUnsupported) {
		t.Fatalf("after safe_fallback fails: want ErrUnsupported, got %v", err)
	}
	snap, err := svc.Get(sess.ID, caller.Viewer, caller.SignInID)
	if err != nil || snap.State != StateEnded || snap.End == nil || snap.End.Reason != EndFailed {
		t.Fatalf("exhausted session must end as failed: %+v err=%v", snap, err)
	}
}

func TestClientFailureEndsSessionWhenPlanIsUnchanged(t *testing.T) {
	ctx := context.Background()
	eng := &ladderEngine{
		plans: func(r PlanRequest) (Plan, error) {
			// Stubborn planner that keeps returning the exact same plan key.
			return Plan{
				Key: "same-key", Mode: "stream", Player: "native",
				Route: RouteConverted, Strategy: StrategySafeFallback,
				VideoCodec: "h264", AudioCodec: "aac", Container: "mpegts_hls",
			}, nil
		},
	}
	_, svc, caller, _, singleID, _, _ := newEscalationHarness(t, eng)

	sess, ready, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "unchanged-1", ItemID: singleID})
	if err != nil || !ready {
		t.Fatalf("start: ready=%v err=%v", ready, err)
	}
	_, err = svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error", Generation: 1}})
	if !errors.Is(err, ErrUnsupported) {
		t.Fatalf("unchanged plan on client failure must return ErrUnsupported, got %v", err)
	}
	snap, err := svc.Get(sess.ID, caller.Viewer, caller.SignInID)
	if err != nil || snap.State != StateEnded || snap.End == nil || snap.End.Reason != EndFailed {
		t.Fatalf("unchanged plan on client failure must end session as failed: %+v err=%v", snap, err)
	}
}

func TestFailureReplanFallsBackToAlternateVersion(t *testing.T) {
	ctx := context.Background()
	eng := &ladderEngine{
		plans: func(r PlanRequest) (Plan, error) {
			// Only allow H.264 version once HEVC version has any failure.
			hasFailure := len(r.Failures) > 0
			for _, tr := range r.Version.Tracks {
				if tr.Kind == db.StreamVideo && tr.Codec == "hevc" && hasFailure {
					return Plan{}, ErrUnsupported
				}
			}
			return Plan{
				Key: r.Version.PublicID + ":original", Mode: "direct", Player: "native",
				Route: RouteOriginal, Strategy: StrategyOriginal, Container: r.Version.Container,
			}, nil
		},
	}
	_, svc, caller, _, _, dualID, _ := newEscalationHarness(t, eng)

	sess, ready, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "alt-1", ItemID: dualID})
	if err != nil || !ready {
		t.Fatalf("start: ready=%v err=%v", ready, err)
	}
	firstVersion := sess.VersionID
	moved, err := svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error", Generation: 1}})
	if err != nil {
		t.Fatalf("expected fallback to alternate version, got %v", err)
	}
	if moved.VersionID == firstVersion || moved.Generation != 2 {
		t.Fatalf("expected version switch %s -> other (gen 2), got %s (gen %d)", firstVersion, moved.VersionID, moved.Generation)
	}
}

func TestMidStreamStallStepsDownQualityBeforeBanningRoute(t *testing.T) {
	ctx := context.Background()
	eng := &ladderEngine{}
	d, svc, caller, device, singleID, _, _ := newEscalationHarness(t, eng)

	item, err := d.PlaybackItem(ctx, caller.Viewer, singleID)
	if err != nil {
		t.Fatal(err)
	}
	sess, ready, _, err := svc.Start(ctx, StartInput{
		Caller: caller, Key: "stall-1", ItemID: singleID,
		Ask: Ask{Quality: &Quality{Mode: QualityAutomatic}},
	})
	if err != nil || !ready {
		t.Fatalf("start: ready=%v err=%v", ready, err)
	}
	// Simulate active playback (bytes already served) followed by mid-stream stall.
	svc.RecordMediaBytes(sess.Stream.Grant, 65536)
	moved, err := svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "stalled_without_data", Generation: 1}})
	if err != nil || moved.Generation != 2 || moved.Choice.Quality.ID != "1080p-high" {
		t.Fatalf("mid-stream stall should step down quality to 1080p-high, got gen=%d quality=%+v err=%v", moved.Generation, moved.Choice.Quality, err)
	}
	// Route original should NOT be banned in failure memory after a clean quality step-down!
	failures, err := d.RouteFailures(ctx, device.ID, item.Versions[0].FileID, time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
	if err != nil || len(failures) != 0 {
		t.Fatalf("clean mid-stream quality step-down should not record a blanket route ban, got %+v %v", failures, err)
	}
}

func TestPreReadyStartFailureEscalatesOnceAndDropsIdempotencyOnFinalFailure(t *testing.T) {
	ctx := context.Background()
	eng := &ladderEngine{
		readyErrs: []error{ErrUnsupported, nil}, // 1st stream fails pre-ready; 2nd (escalated) succeeds!
	}
	_, svc, caller, _, singleID, _, _ := newEscalationHarness(t, eng)

	sess, ready, created, err := svc.Start(ctx, StartInput{Caller: caller, Key: "pre-ready-ok", ItemID: singleID})
	if err != nil || !ready || !created {
		t.Fatalf("expected bounded pre-ready escalation to succeed: ready=%v created=%v err=%v", ready, created, err)
	}
	if sess.Generation != 2 || sess.Plan.Strategy != StrategyVideoConverted {
		t.Fatalf("expected escalated gen 2 video_converted, got gen=%d strat=%s", sess.Generation, sess.Plan.Strategy)
	}

	// Now test when BOTH initial and bounded replan fail pre-ready: start fails, session ends,
	// and retrying with the SAME Idempotency-Key does NOT return a dead ended session as 201!
	eng2 := &ladderEngine{
		readyErrs: []error{ErrUnsupported, ErrUnsupported, nil}, // fails initial + 1 replan; next fresh retry succeeds
	}
	_, svc2, caller2, _, singleID2, _, _ := newEscalationHarness(t, eng2)

	_, _, _, err = svc2.Start(ctx, StartInput{Caller: caller2, Key: "same-idem-key", Hash: "h1", ItemID: singleID2})
	if !errors.Is(err, ErrUnsupported) {
		t.Fatalf("expected ErrUnsupported after bounded pre-ready replan fails, got %v", err)
	}
	// Retry with the EXACT SAME Idempotency-Key & Hash must start a fresh live session (not return StateEnded!).
	retried, ready, created, err := svc2.Start(ctx, StartInput{Caller: caller2, Key: "same-idem-key", Hash: "h1", ItemID: singleID2})
	if err != nil || !ready || !created || retried.State != StatePlaying {
		t.Fatalf("idempotent retry after failed start should start fresh live session: state=%s ready=%v created=%v err=%v",
			retried.State, ready, created, err)
	}
}

func TestDeadPreparedStreamFallsBackToNormalStart(t *testing.T) {
	ctx := context.Background()
	alive := true
	eng := &ladderEngine{
		aliveFn: func(string) bool { return alive },
	}
	_, svc, caller, _, singleID, _, _ := newEscalationHarness(t, eng)

	first, ready, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "prep-host", ItemID: singleID})
	if err != nil || !ready {
		t.Fatalf("host start: ready=%v err=%v", ready, err)
	}
	prep, err := svc.Prepare(ctx, caller, singleID, first.ID)
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	// Simulate prepared stream dying before promotion.
	alive = false
	promoted, ready, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "prep-use", ItemID: singleID, Prepared: prep})
	if err != nil || !ready {
		t.Fatalf("Start with dead Prepared should fall back cleanly: ready=%v err=%v", ready, err)
	}
	if promoted.ID == prep.SessionID {
		t.Fatalf("dead Prepared stream id %s was promoted instead of starting fresh", prep.SessionID)
	}
}

func TestTransientDecoderTimeoutEscalatesCurrentSessionWithoutRecordingRouteStrike(t *testing.T) {
	ctx := context.Background()
	eng := &ladderEngine{}
	d, svc, caller, device, singleID, _, now := newEscalationHarness(t, eng)

	item, err := d.PlaybackItem(ctx, caller.Viewer, singleID)
	if err != nil {
		t.Fatal(err)
	}
	sess, ready, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "transient-timeout-1", ItemID: singleID})
	if err != nil || !ready || sess.Plan.Strategy != StrategyOriginal {
		t.Fatalf("start: strat=%s ready=%v err=%v", sess.Plan.Strategy, ready, err)
	}

	// Report a transient MediaCodec.start() timeout: current session MUST immediately fall back
	// to server transcoding (gen 2), while playback_route_failures MUST stay completely clean!
	moved, err := svc.Change(ctx, sess.ID, caller, Change{
		Failure: &Failure{
			Code:       "engine_error",
			Detail:     "media3 4001 ERROR_CODE_DECODER_INIT_FAILED / DecoderInitializationException [transient_decoder_timeout]",
			Generation: 1,
		},
	})
	if err != nil || moved.Generation != 2 || moved.Plan.Strategy != StrategyVideoConverted {
		t.Fatalf("transient decoder timeout should escalate current session to video_converted, got gen=%d strat=%s err=%v",
			moved.Generation, moved.Plan.Strategy, err)
	}

	failures, err := d.RouteFailures(ctx, device.ID, item.Versions[0].FileID, *now)
	if err != nil || len(failures) != 0 {
		t.Fatalf("transient decoder timeout must NOT record a persistent strike in playback_route_failures, got %+v %v", failures, err)
	}

	// Even a legacy client sending code="decode_error" with a timeout detail must NOT poison future starts!
	sess2, ready, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "transient-timeout-2", ItemID: singleID})
	if err != nil || !ready || sess2.Plan.Strategy != StrategyOriginal {
		t.Fatalf("next session must still attempt original Direct Play, got strat=%s ready=%v err=%v", sess2.Plan.Strategy, ready, err)
	}
	moved2, err := svc.Change(ctx, sess2.ID, caller, Change{
		Failure: &Failure{
			Code:       "decode_error",
			Detail:     "previous call to start exceeded timeout in state 5/STARTING",
			Generation: 1,
		},
	})
	if err != nil || moved2.Generation != 2 || moved2.Plan.Strategy != StrategyVideoConverted {
		t.Fatalf("legacy timeout detail should still escalate current session, got gen=%d strat=%s err=%v",
			moved2.Generation, moved2.Plan.Strategy, err)
	}
	failures, err = d.RouteFailures(ctx, device.ID, item.Versions[0].FileID, *now)
	if err != nil || len(failures) != 0 {
		t.Fatalf("legacy timeout detail must NOT record a persistent strike, got %+v %v", failures, err)
	}
}
