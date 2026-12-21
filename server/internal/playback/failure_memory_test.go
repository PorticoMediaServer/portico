package playback

import (
	"context"
	"testing"
)

func TestPreReadyReplanPreservesSessionTransientFailures(t *testing.T) {
	ctx := context.Background()
	// 1st Start returns 202 preparing (DeadlineExceeded) on StrategyOriginal (gen 1).
	// Client reports a transient decoder startup timeout via Change -> escalates to StrategyVideoConverted (gen 2).
	// Subsequent preparing poll encounters a pre-ready failure (ErrUnsupported) on StrategyVideoConverted,
	// triggering replanPreReady; the replanned stream then succeeds (nil).
	eng := &ladderEngine{
		readyErrs: []error{context.DeadlineExceeded, ErrUnsupported, nil},
	}
	d, svc, caller, device, singleID, _, now := newEscalationHarness(t, eng)

	item, err := d.PlaybackItem(ctx, caller.Viewer, singleID)
	if err != nil {
		t.Fatal(err)
	}

	sess, ready, created, err := svc.Start(ctx, StartInput{
		Caller: caller,
		Key:    "pre-ready-transient-replan",
		ItemID: singleID,
	})
	if err != nil || ready || created || sess.Generation != 1 || sess.Plan.Strategy != StrategyOriginal {
		t.Fatalf("initial preparing start: gen=%d strat=%s ready=%v created=%v err=%v",
			sess.Generation, sess.Plan.Strategy, ready, created, err)
	}

	// Transient decoder timeout on gen 1 escalates the session to video_converted without
	// persisting a strike in playback_route_failures.
	moved, err := svc.Change(ctx, sess.ID, caller, Change{
		Failure: &Failure{
			Code:       "engine_error",
			Detail:     "media3 4001 ERROR_CODE_DECODER_INIT_FAILED / DecoderInitializationException [transient_decoder_timeout]",
			Generation: 1,
		},
	})
	if err != nil || moved.Generation != 2 || moved.Plan.Strategy != StrategyVideoConverted {
		t.Fatalf("transient timeout escalation: gen=%d strat=%s err=%v", moved.Generation, moved.Plan.Strategy, err)
	}

	// Polling start readiness now fails pre-ready on video_converted; replanPreReady must
	// carry the session's transient failure exclusions so it advances to safe_fallback
	// instead of immediately retrying the original route that just timed out.
	replanned, ready, _, err := svc.Start(ctx, StartInput{
		Caller: caller,
		Key:    "pre-ready-transient-replan",
		ItemID: singleID,
	})
	if err != nil || !ready {
		t.Fatalf("pre-ready replan after transient timeout: ready=%v err=%v", ready, err)
	}
	if replanned.Generation != 3 || replanned.Plan.Strategy != StrategySafeFallback {
		t.Fatalf("expected replan to skip timed-out original and reach safe_fallback (gen 3), got gen=%d strat=%s",
			replanned.Generation, replanned.Plan.Strategy)
	}

	// Only the pre-ready conversion failure should be persisted; the timed-out original route
	// remains session-scoped and must not be recorded as a persistent strike.
	failures, err := d.RouteFailures(ctx, device.ID, item.Versions[0].FileID, *now)
	if err != nil {
		t.Fatal(err)
	}
	if len(failures) != 1 || failures[0].Strategy != StrategyVideoConverted {
		t.Fatalf("expected only video_converted persistent failure, got %+v", failures)
	}
}
