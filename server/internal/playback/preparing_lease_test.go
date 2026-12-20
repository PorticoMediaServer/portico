package playback

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestAwaitReadyRenewsLeaseDuring202Polling(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)
	eng := &rollbackEngine{
		readyErrs: []error{
			context.DeadlineExceeded,
			context.DeadlineExceeded,
			context.DeadlineExceeded,
			context.DeadlineExceeded,
			nil,
		},
	}
	f.svc.SetEngine(eng, eng)

	in := StartInput{
		Caller: f.caller, Key: "k-slow-202", Hash: "h-slow-202", ItemID: f.movieID,
	}

	// Poll 1: 202 preparing.
	sess, ready, created, err := f.svc.Start(ctx, in)
	if err != nil || ready || created {
		t.Fatalf("poll 1: ready=%v created=%v err=%v", ready, created, err)
	}
	prevLease := sess.LeaseUntil

	// Polls 2..4 advance 1 minute each (total > 2-minute lease) with Sweep in between.
	for poll := 2; poll <= 4; poll++ {
		f.now = f.now.Add(time.Minute)
		f.svc.Sweep(ctx)
		s, rdy, _, err := f.svc.Start(ctx, in)
		if err != nil || rdy {
			t.Fatalf("poll %d: ready=%v err=%v", poll, rdy, err)
		}
		if !s.LeaseUntil.After(prevLease) {
			t.Fatalf("poll %d: LeaseUntil did not renew: prev=%v got=%v", poll, prevLease, s.LeaseUntil)
		}
		prevLease = s.LeaseUntil
	}

	// Poll 5: stream becomes ready and returns 201 Created semantics (ready=true, created=true).
	f.now = f.now.Add(time.Minute)
	f.svc.Sweep(ctx)
	finalSess, ready, created, err := f.svc.Start(ctx, in)
	if err != nil || !ready || !created {
		t.Fatalf("poll 5: ready=%v created=%v err=%v", ready, created, err)
	}
	if finalSess.State != StatePlaying {
		t.Fatalf("poll 5 state = %s, want playing", finalSess.State)
	}
}

func TestAwaitReadyReturnsStoredErrorOnEndedSessionNever201(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)
	eng := &rollbackEngine{
		readyErrs: []error{
			context.DeadlineExceeded,
			nil, // would succeed if awaitReady ignored ended state
		},
	}
	f.svc.SetEngine(eng, eng)

	in := StartInput{
		Caller: f.caller, Key: "k-ended-202", Hash: "h-ended-202", ItemID: f.movieID,
	}
	sess, ready, _, err := f.svc.Start(ctx, in)
	if err != nil || ready {
		t.Fatalf("initial poll: ready=%v err=%v", ready, err)
	}

	// Simulate an async storage-full failure while preparing.
	eng.mu.Lock()
	hook := eng.failedHooks[sess.ID]
	eng.mu.Unlock()
	prob := NewProblem(CodeConversionStorageFull, nil)
	hook(Stream{
		Grant:          sess.Stream.Grant,
		Problem:        prob.Message,
		ProblemCode:    CodeConversionStorageFull,
		ProblemMessage: prob.Message,
		ProblemOwner:   OwnerStorage,
	})

	// Next poll with the same Idempotency-Key MUST return the stored failure error, never ready=true.
	_, ready, created, err := f.svc.Start(ctx, in)
	if ready || created {
		t.Fatalf("ended preparing session returned ready=%v created=%v, want false/false", ready, created)
	}
	if !errors.Is(err, ErrConversionStorageFull) {
		t.Fatalf("ended preparing session returned err=%v, want ErrConversionStorageFull", err)
	}
}

func TestAwaitReadyReturnsErrEndedWhenStoppedWhilePreparing(t *testing.T) {
	ctx := context.Background()
	f := newPlaybackFixture(t)
	eng := &rollbackEngine{
		readyErrs: []error{
			context.DeadlineExceeded,
			nil,
		},
	}
	f.svc.SetEngine(eng, eng)

	in := StartInput{
		Caller: f.caller, Key: "k-stopped-202", Hash: "h-stopped-202", ItemID: f.movieID,
	}
	sess, ready, _, err := f.svc.Start(ctx, in)
	if err != nil || ready {
		t.Fatalf("initial poll: ready=%v err=%v", ready, err)
	}

	// Stop the session while it is still preparing.
	f.svc.Stop(ctx, sess.ID, f.caller.Viewer.UserID, f.caller.SignInID, nil)

	_, ready, created, err := f.svc.Start(ctx, in)
	if ready || created {
		t.Fatalf("stopped preparing session returned ready=%v created=%v, want false/false", ready, created)
	}
	if !errors.Is(err, ErrEnded) {
		t.Fatalf("stopped preparing session returned err=%v, want ErrEnded", err)
	}
}
