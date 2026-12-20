package playback

import (
	"context"
	"testing"
	"time"
)

// Wave 4 P1-3: Reporting StateEnded must transition the session out of "playing",
// clear position_ms, and ignore stale pre-EOF reports or stale Stop positions.
func TestEndedReportTransitionsOutOfPlayingAndGuardsStalePosition(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)
	f.now = time.Now().Add(-time.Minute)
	eng := &rollbackEngine{readyErrs: []error{nil}}
	f.svc.SetEngine(eng, eng)

	sess, ready, _, err := f.svc.Start(ctx, StartInput{
		Caller: f.caller, Key: "k-ended-state", Hash: "h-ended-state", ItemID: f.movieID,
	})
	if err != nil || !ready {
		t.Fatalf("Start: ready=%v err=%v", ready, err)
	}
	dur := sess.Item.DurationMS
	if dur <= 0 {
		t.Fatalf("fixture movie has non-positive duration %d", dur)
	}

	// Normal progress mid-movie leaves a resume position.
	f.now = f.now.Add(10 * time.Second)
	mid := dur / 2
	if _, err := f.svc.Report(ctx, sess.ID, f.caller.Viewer, f.caller.SignInID, Report{
		State: StatePlaying, PositionMs: mid, PlayedMs: 10_000,
	}); err != nil {
		t.Fatal(err)
	}
	f.svc.Save(ctx, 0, sess.ID)

	// Natural EOF: Report StateEnded at full duration.
	f.now = f.now.Add(10 * time.Second)
	endedSnap, err := f.svc.Report(ctx, sess.ID, f.caller.Viewer, f.caller.SignInID, Report{
		State: StateEnded, PositionMs: dur, PlayedMs: 20_000,
	})
	if err != nil {
		t.Fatal(err)
	}
	if endedSnap.State == StatePlaying {
		t.Fatalf("finished session must not remain reported as %q", endedSnap.State)
	}
	if endedSnap.State != StatePaused {
		t.Fatalf("finished session state=%q, want %q", endedSnap.State, StatePaused)
	}

	// Stale pre-EOF in-flight playing report arriving 100ms later must NOT regress position or flip back to playing.
	f.now = f.now.Add(100 * time.Millisecond)
	afterStale, err := f.svc.Report(ctx, sess.ID, f.caller.Viewer, f.caller.SignInID, Report{
		State: StatePlaying, PositionMs: dur - 55_000, PlayedMs: 18_000,
	})
	if err != nil {
		t.Fatal(err)
	}
	if afterStale.State == StatePlaying {
		t.Fatalf("stale pre-EOF report flipped finished session back to playing")
	}
	if afterStale.PositionMs != dur {
		t.Fatalf("stale pre-EOF report regressed position to %d, want %d", afterStale.PositionMs, dur)
	}

	// Stopping the session with a stale pre-EOF position must NOT re-write a non-zero resume position.
	staleStopPos := dur - 55_000
	f.now = f.now.Add(2 * time.Second)
	f.svc.Stop(ctx, sess.ID, f.caller.Viewer.UserID, f.caller.SignInID, &staleStopPos)
	item, err := f.db.Item(ctx, f.caller.Viewer, f.movieID)
	if err != nil {
		t.Fatal(err)
	}
	if !item.State.Watched || item.State.PositionMS != 0 {
		t.Fatalf("after ended + stop: watched=%v position_ms=%d, want watched=true position_ms=0", item.State.Watched, item.State.PositionMS)
	}
}

type planSyncingEngine struct {
	*rollbackEngine
	synced Plan
}

func (e *planSyncingEngine) SyncPlan(sessionID string, current Plan) (Plan, bool) {
	return e.synced, true
}

// Wave 4 P0-2: When the live stream engine downgrades a copy_remux plan during startup
// before Ready returns, Service.Start must return the synced live plan so the session API
// never disagrees with the producer and master playlist.
func TestStartSyncsDowngradedProducerPlanBeforeReturning(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)
	base := &rollbackEngine{readyErrs: []error{nil}}
	eng := &planSyncingEngine{
		rollbackEngine: base,
		synced: Plan{
			Mode:       "stream",
			Route:      RouteConverted,
			Strategy:   StrategyVideoConverted,
			Container:  "fmp4_hls",
			VideoCodec: "h264",
			AudioCodec: "aac",
			Hardware:   true,
			Video:      &Decision{Action: "transcode", To: "h264"},
			Audio:      &Decision{Action: "copy", To: "aac"},
		},
	}
	f.svc.SetEngine(eng, eng)

	sess, ready, _, err := f.svc.Start(ctx, StartInput{
		Caller: f.caller, Key: "k-sync-plan", Hash: "h-sync-plan", ItemID: f.movieID,
	})
	if err != nil || !ready {
		t.Fatalf("Start: ready=%v err=%v", ready, err)
	}
	if sess.Plan.Route != RouteConverted || sess.Plan.Strategy != StrategyVideoConverted || sess.Plan.Container != "fmp4_hls" || !sess.Plan.Hardware {
		t.Fatalf("Start returned stale pre-downgrade plan: %+v", sess.Plan)
	}
}
