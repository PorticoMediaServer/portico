package playback

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

type rollbackEngine struct {
	mu           sync.Mutex
	started      int
	startErr     error
	stopped      []string
	lastReq      StartRequest
	failedHooks  map[string]func(Stream)
	readyErrs    []error
	qualityCount int
}

func (e *rollbackEngine) CheckCapabilities(json.RawMessage) error { return nil }

func (e *rollbackEngine) Qualities(db.PlaybackVersion, db.ItemKind, string) []QualityOption {
	return []QualityOption{
		{Mode: QualityOriginal},
		{Mode: QualityFixed, ID: "720p", MaxHeight: 720, MaxVideoBitrateKbps: 4000, MaxAudioBitrateKbps: 192},
	}
}

func (e *rollbackEngine) Plan(r PlanRequest) (Plan, error) {
	route, strategy, mode := RouteOriginal, StrategyOriginal, "direct"
	if r.Choice.Quality.Mode == QualityFixed {
		route, strategy, mode = RouteConverted, StrategyVideoConverted, "stream"
	}
	return Plan{
		Key:        fmt.Sprintf("%s-%s-%s", r.Version.PublicID, strategy, r.Choice.Quality.ID),
		Mode:       mode,
		Player:     "native",
		Route:      route,
		Strategy:   strategy,
		VideoCodec: "h264",
		AudioCodec: "aac",
		Container:  "mp4",
		Quality:    r.Choice.Quality,
		Video:      &Decision{Action: "direct"},
		Audio:      &Decision{Action: "direct"},
	}, nil
}

func (e *rollbackEngine) Start(_ context.Context, r StartRequest) (Stream, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.lastReq = r
	if e.startErr != nil {
		return Stream{}, e.startErr
	}
	e.started++
	if e.failedHooks == nil {
		e.failedHooks = map[string]func(Stream){}
	}
	e.failedHooks[r.SessionID] = r.Failed
	grant := fmt.Sprintf("grant-%d", e.started)
	return Stream{
		Grant: grant,
		URL:   fmt.Sprintf("/v1/media/%s/master.m3u8", grant),
		Mode:  r.Plan.Mode,
	}, nil
}

func (e *rollbackEngine) Stop(sessionID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.stopped = append(e.stopped, sessionID)
}

func (e *rollbackEngine) Ready(_ context.Context, _ string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.readyErrs) == 0 {
		return nil
	}
	err := e.readyErrs[0]
	e.readyErrs = e.readyErrs[1:]
	return err
}

func (e *rollbackEngine) stopCount(id string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	n := 0
	for _, s := range e.stopped {
		if s == id {
			n++
		}
	}
	return n
}

func TestChangeKeepsOldStreamAliveWhenReplacementFails(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)
	eng := &rollbackEngine{}
	f.svc.SetEngine(eng, eng)

	sess, ready, _, err := f.svc.Start(ctx, StartInput{
		Caller: f.caller, Key: "k-change-1", Hash: "h1", ItemID: f.movieID,
	})
	if err != nil || !ready {
		t.Fatalf("Start: ready=%v err=%v", ready, err)
	}
	origGrant := sess.Stream.Grant

	// Replacement fails with capacity error: old stream must NEVER be stopped.
	eng.mu.Lock()
	eng.startErr = ErrBusy
	eng.mu.Unlock()

	_, err = f.svc.Change(ctx, sess.ID, f.caller, Change{
		Ask: Ask{Quality: &Quality{Mode: QualityFixed, ID: "720p"}},
	})
	if !errors.Is(err, ErrBusy) {
		t.Fatalf("expected ErrBusy on failed replacement, got %v", err)
	}
	if stops := eng.stopCount(sess.ID); stops != 0 {
		t.Fatalf("old stream was stopped %d times before replacement admitted, want 0", stops)
	}
	live, err := f.svc.Get(sess.ID, f.caller.Viewer, f.caller.SignInID)
	if err != nil {
		t.Fatalf("Get after failed change: %v", err)
	}
	if live.State != StatePlaying || live.Generation != 1 || live.Stream.Grant != origGrant {
		t.Fatalf("old session mutated after failed change: state=%s gen=%d grant=%s", live.State, live.Generation, live.Stream.Grant)
	}

	// Once capacity frees up, replacement succeeds and bumps generation.
	eng.mu.Lock()
	eng.startErr = nil
	eng.mu.Unlock()
	next, err := f.svc.Change(ctx, sess.ID, f.caller, Change{
		Ask: Ask{Quality: &Quality{Mode: QualityFixed, ID: "720p"}},
	})
	if err != nil {
		t.Fatalf("second Change failed: %v", err)
	}
	if next.Generation != 2 || next.Stream.Grant == origGrant {
		t.Fatalf("expected gen 2 with new grant, got gen=%d grant=%s", next.Generation, next.Stream.Grant)
	}
	eng.mu.Lock()
	gotGen := eng.lastReq.Generation
	eng.mu.Unlock()
	if gotGen != 2 {
		t.Fatalf("StartRequest.Generation = %d, want 2", gotGen)
	}
}

func TestCreateKeepsExistingDeviceSessionAliveWhenNewStartFails(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)
	eng := &rollbackEngine{}
	f.svc.SetEngine(eng, eng)

	first, ready, _, err := f.svc.Start(ctx, StartInput{
		Caller: f.caller, Key: "k-first", Hash: "h-first", ItemID: f.movieID,
	})
	if err != nil || !ready {
		t.Fatalf("first Start: ready=%v err=%v", ready, err)
	}

	// Second start on the same device fails during Streams().Start().
	eng.mu.Lock()
	eng.startErr = NewProblem(CodeConversionStorageFull, nil)
	eng.mu.Unlock()

	_, _, _, err = f.svc.Start(ctx, StartInput{
		Caller: f.caller, Key: "k-second-fail", Hash: "h-second", ItemID: f.trackID,
	})
	if !errors.Is(err, ErrConversionStorageFull) {
		t.Fatalf("expected ErrConversionStorageFull, got %v", err)
	}
	if stops := eng.stopCount(first.ID); stops != 0 {
		t.Fatalf("existing device session was stopped %d times on failed new start, want 0", stops)
	}
	stillPlaying, err := f.svc.Get(first.ID, f.caller.Viewer, f.caller.SignInID)
	if err != nil {
		t.Fatalf("Get first session: %v", err)
	}
	if stillPlaying.State != StatePlaying || stillPlaying.End != nil {
		t.Fatalf("existing device session should stay playing, got state=%s end=%+v", stillPlaying.State, stillPlaying.End)
	}

	// Now allow second start to succeed: first session ends with EndReplaced only after Start admits.
	eng.mu.Lock()
	eng.startErr = nil
	eng.mu.Unlock()

	second, ready, _, err := f.svc.Start(ctx, StartInput{
		Caller: f.caller, Key: "k-second-ok", Hash: "h-second-ok", ItemID: f.trackID,
	})
	if err != nil || !ready || second.ID == first.ID {
		t.Fatalf("second Start: ready=%v id=%s err=%v", ready, second.ID, err)
	}
	eng.mu.Lock()
	replacing := append([]string(nil), eng.lastReq.Replacing...)
	eng.mu.Unlock()
	if len(replacing) != 1 || replacing[0] != first.ID {
		t.Fatalf("StartRequest.Replacing = %v, want [%s]", replacing, first.ID)
	}
	endedFirst, err := f.svc.Get(first.ID, f.caller.Viewer, f.caller.SignInID)
	if err != nil {
		t.Fatalf("Get replaced session: %v", err)
	}
	if endedFirst.State != StateEnded || endedFirst.End == nil || endedFirst.End.Reason != EndReplaced {
		t.Fatalf("replaced session state=%s end=%+v, want ended/replaced", endedFirst.State, endedFirst.End)
	}
}

func TestNonDeviceFailureEndsSessionWithoutRecordingDeviceMemory(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name        string
		code        string
		owner       FailureOwner
		wantAPICode string
	}{
		{"storage_full", CodeConversionStorageFull, OwnerStorage, CodeConversionStorageFull},
		{"source_unreadable", CodeSourceUnreadable, OwnerSource, CodeSourceUnavailable},
		{"encoder_unavailable", CodeEncoderUnavailable, OwnerServer, CodeConversionUnavailable},
		{"filter_unavailable", CodeFilterUnavailable, OwnerServer, CodeConversionUnavailable},
		{"dv_reshaping", CodeDolbyVisionReshapingUnavailable, OwnerServer, CodeDolbyVisionReshapingUnavailable},
		{"codec_not_decodable", CodeSourceCodecNotDecodable, OwnerMedia, CodeUnsupportedMedia},
		{"account_unavailable", CodeAccountUnavailable, OwnerPolicy, CodeAccountUnavailable},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newPlaybackFixture(t)
			eng := &rollbackEngine{}
			f.svc.SetEngine(eng, eng)

			sess, ready, _, err := f.svc.Start(ctx, StartInput{
				Caller: f.caller, Key: "k-" + tc.name, Hash: "h-" + tc.name, ItemID: f.movieID,
			})
			if err != nil || !ready {
				t.Fatalf("Start: ready=%v err=%v", ready, err)
			}
			eng.mu.Lock()
			hook := eng.failedHooks[sess.ID]
			eng.mu.Unlock()
			prob := NewProblem(tc.code, nil)
			hook(Stream{
				Grant:          sess.Stream.Grant,
				Problem:        prob.Message,
				ProblemCode:    tc.code,
				ProblemMessage: prob.Message,
				ProblemOwner:   tc.owner,
			})
			after, err := f.svc.Get(sess.ID, f.caller.Viewer, f.caller.SignInID)
			if err != nil {
				t.Fatalf("Get after failure: %v", err)
			}
			if after.State != StateEnded || after.End == nil || after.End.Reason != EndFailed {
				t.Fatalf("expected ended/failed, got state=%s end=%+v", after.State, after.End)
			}
			if after.End.Code != tc.wantAPICode || after.End.Message == "" {
				t.Fatalf("End = %+v, want code=%s with message", after.End, tc.wantAPICode)
			}
			failures, err := f.db.RouteFailures(ctx, f.device.ID, f.fileID, f.now)
			if err != nil {
				t.Fatalf("RouteFailures: %v", err)
			}
			if len(failures) != 0 {
				t.Fatalf("non-device failure %s (%s) must not record device failure memory, got %+v", tc.code, tc.owner, failures)
			}
		})
	}
}

func TestReportErrorDoesNotExtendLeaseAndTransitionsOutOfPlaying(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)
	eng := &rollbackEngine{}
	f.svc.SetEngine(eng, eng)

	sess, ready, _, err := f.svc.Start(ctx, StartInput{
		Caller: f.caller, Key: "k-err-lease", Hash: "h-err-lease", ItemID: f.movieID,
	})
	if err != nil || !ready {
		t.Fatalf("Start: ready=%v err=%v", ready, err)
	}

	// Healthy playing report at +30s establishes position and lease deadline (+2m30s).
	f.now = f.now.Add(30 * time.Second)
	playing, err := f.svc.Report(ctx, sess.ID, f.caller.Viewer, f.caller.SignInID, Report{
		State:      StatePlaying,
		PositionMs: 45_000,
		PlayedMs:   30_000,
	})
	if err != nil {
		t.Fatalf("playing Report: %v", err)
	}
	leaseBeforeError := playing.LeaseUntil

	// Abandoned error screen reports state: "error" with PositionMs: 0 at +1m30s.
	f.now = f.now.Add(time.Minute)
	errored, err := f.svc.Report(ctx, sess.ID, f.caller.Viewer, f.caller.SignInID, Report{
		State:      StateError,
		PositionMs: 0,
	})
	if err != nil {
		t.Fatalf("error Report: %v", err)
	}
	if !errored.LeaseUntil.Equal(leaseBeforeError) {
		t.Fatalf("state=error extended lease from %v to %v", leaseBeforeError, errored.LeaseUntil)
	}
	if errored.State == StatePlaying {
		t.Fatalf("state=error left session in playing state")
	}
	if errored.PositionMs != 45_000 {
		t.Fatalf("state=error overwrote last valid position: got %d, want 45000", errored.PositionMs)
	}

	// Advancing past the original lease deadline expires the session on Sweep.
	f.now = leaseBeforeError.Add(time.Second)
	f.svc.Sweep(ctx)
	afterSweep, err := f.svc.Get(sess.ID, f.caller.Viewer, f.caller.SignInID)
	if err != nil {
		t.Fatalf("Get after Sweep: %v", err)
	}
	if afterSweep.State != StateEnded || afterSweep.End == nil || afterSweep.End.Reason != EndLeaseExpired {
		t.Fatalf("expected ended/lease_expired after sweep, got state=%s end=%+v", afterSweep.State, afterSweep.End)
	}
	if stops := eng.stopCount(sess.ID); stops == 0 {
		t.Fatalf("expected expired error-screen stream to be stopped")
	}
}
