package playback

import (
	"context"
	"errors"
	"testing"
	"time"
)

// A media address leads to its session for as long as that session plays it, and no longer.
func TestAMediaAddressLeadsToTheSessionPlayingIt(t *testing.T) {
	ctx := context.Background()
	_, svc, caller, _, itemID, _, _ := newEscalationHarness(t, &ladderEngine{})
	sess, _, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "one", ItemID: itemID})
	if err != nil {
		t.Fatal(err)
	}
	first := sess.Stream.Grant
	if found, ok := svc.ByGrant(first); !ok || found.ID != sess.ID || svc.GrantUser(first) != caller.Viewer.UserID {
		t.Fatalf("the playing address leads to %v, %v", found.ID, ok)
	}
	if _, ok := svc.ByGrant(""); ok {
		t.Fatal("an empty address leads to a session")
	}
	moved, err := svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error", Generation: 1}})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := svc.ByGrant(first); ok {
		t.Fatal("the address of a stream that was replaced still leads to the session")
	}
	if found, ok := svc.ByGrant(moved.Stream.Grant); !ok || found.ID != sess.ID {
		t.Fatal("the new address leads nowhere")
	}
	svc.Stop(ctx, sess.ID, caller.Viewer.UserID, caller.SignInID, nil)
	if _, ok := svc.ByGrant(moved.Stream.Grant); ok {
		t.Fatal("the address of an ended session still leads to it")
	}
}

// The server's own trouble with one way of playing sends the session another way, and leaves
// nothing behind that would keep the device from the first one tomorrow.
func TestAServerFaultReroutesTheSessionAndBlamesNoDevice(t *testing.T) {
	ctx := context.Background()
	eng := &ladderEngine{readyErrs: []error{&ProblemError{APICode: "conversion_unavailable", Owner: OwnerServer, Status: 503, Retryable: true, Reroute: true}, nil}}
	d, svc, caller, device, itemID, _, now := newEscalationHarness(t, eng)
	sess, ready, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "one", ItemID: itemID})
	if err != nil || !ready || sess.Generation != 2 || sess.Plan.Strategy != StrategyVideoConverted {
		t.Fatalf("not sent another way: ready=%v generation=%d strategy=%s err=%v", ready, sess.Generation, sess.Plan.Strategy, err)
	}
	item, err := d.PlaybackItem(ctx, caller.Viewer, itemID)
	if err != nil {
		t.Fatal(err)
	}
	if kept, err := d.RouteFailures(ctx, device.ID, item.Versions[0].FileID, now.Add(-time.Hour)); err != nil || len(kept) != 0 {
		t.Fatalf("the device was blamed: %+v, %v", kept, err)
	}

	// With no other way to go, the person is told of the trouble, not that the device cannot
	// play the title.
	trouble := &ProblemError{APICode: "conversion_unavailable", Owner: OwnerServer, Status: 503, Retryable: true, Reroute: true}
	eng = &ladderEngine{readyErrs: []error{trouble}, plans: func(r PlanRequest) (Plan, error) {
		if len(r.Failures) > 0 {
			return Plan{}, ErrUnsupported
		}
		return Plan{Key: "only", Mode: "direct", Player: "native", Route: RouteOriginal, Strategy: StrategyOriginal, Container: "mp4"}, nil
	}}
	_, svc, caller, _, itemID, _, _ = newEscalationHarness(t, eng)
	if _, _, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "one", ItemID: itemID}); !errors.Is(err, trouble) {
		t.Fatalf("answered %v", err)
	}
}

// failsWhileStarting reports its second stream failed before Start has returned it.
type failsWhileStarting struct{ *ladderEngine }

func (e failsWhileStarting) Start(ctx context.Context, r StartRequest) (Stream, error) {
	stream, err := e.ladderEngine.Start(ctx, r)
	if err == nil && stream.Grant == "grant-2" {
		r.Failed(stream)
	}
	return stream, err
}

// The engine reports a failure once. One that comes before its stream is stored is acted on
// when it is, so the app is not left with a dead address.
func TestAStreamThatFailsBeforeItIsStoredIsReplaced(t *testing.T) {
	ctx := context.Background()
	eng := &ladderEngine{}
	_, svc, caller, _, itemID, _, _ := newEscalationHarness(t, eng)
	svc.SetEngine(eng, failsWhileStarting{eng})
	sess, _, _, err := svc.Start(ctx, StartInput{Caller: caller, Key: "one", ItemID: itemID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: "decode_error", Generation: 1}}); err != nil {
		t.Fatal(err)
	}
	for wait := 0; ; wait++ {
		now, err := svc.Get(sess.ID, caller.Viewer, caller.SignInID)
		if err != nil {
			t.Fatal(err)
		}
		if now.Stream.Grant == "grant-3" && now.State != StateEnded {
			break
		}
		if wait > 200 {
			t.Fatalf("still on %q, state %s", now.Stream.Grant, now.State)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
