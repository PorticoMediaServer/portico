package api

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/webhooks"
)

// Home's reads run side by side, never more than homeReadsAtOnce at a time, and answer as
// one after another would: every read runs, and the first failure in the given order is the
// answer, whichever finished first.
func TestSideBySideAnswersAsInOrder(t *testing.T) {
	t.Parallel()
	var running, most atomic.Int32
	first, second := errors.New("first"), errors.New("second")
	read := func(err error, wait time.Duration) func() error {
		return func() error {
			now := running.Add(1)
			defer running.Add(-1)
			for {
				seen := most.Load()
				if now <= seen || most.CompareAndSwap(seen, now) {
					break
				}
			}
			time.Sleep(wait)
			return err
		}
	}
	var ran atomic.Int32
	counted := func(f func() error) func() error {
		return func() error { ran.Add(1); return f() }
	}
	reads := []func() error{
		counted(read(nil, 5*time.Millisecond)),
		counted(read(first, 20*time.Millisecond)),
		counted(read(second, time.Millisecond)),
		counted(read(nil, 5*time.Millisecond)),
		counted(read(nil, 5*time.Millisecond)),
	}
	if err := sideBySide(reads...); err != first {
		t.Fatalf("answered %v, want the earlier read's failure", err)
	}
	if ran.Load() != int32(len(reads)) {
		t.Fatalf("%d of %d reads ran", ran.Load(), len(reads))
	}
	if most.Load() > homeReadsAtOnce {
		t.Fatalf("%d reads ran at once; the limit is %d", most.Load(), homeReadsAtOnce)
	}
	if err := sideBySide(read(nil, 0), read(nil, 0)); err != nil {
		t.Fatalf("reads that all succeed answered %v", err)
	}
}

// A read that panics panics again on the caller's goroutine, where the server's own recovery
// answers for it, after the other reads have finished.
func TestSideBySideRaisesAFaultOnTheCaller(t *testing.T) {
	t.Parallel()
	var finished atomic.Bool
	defer func() {
		if recover() != "broken" {
			t.Fatal("the read's fault was not raised again")
		}
		if !finished.Load() {
			t.Fatal("the fault was raised before the other read finished")
		}
	}()
	sideBySide(func() error { panic("broken") }, func() error {
		time.Sleep(10 * time.Millisecond)
		finished.Store(true)
		return nil
	})
}

// The first scan of a large library adds every title in it: only the first titlesAddedMost
// get a title.added message each, and scan.finished says how many did not. Nothing is queued
// while no webhook wants title.added.
func TestScanTitlesAddedAreCapped(t *testing.T) {
	t.Parallel()
	th := newTheatre(t)
	ids := make([]int64, titlesAddedMost+50)
	for n := range ids {
		ids[n] = int64(n + 1)
	}
	if omitted := th.s.emitTitlesAdded(context.Background(), ids); omitted != 0 {
		t.Fatalf("with no webhook for title.added, %d titles were counted as left out", omitted)
	}
	var made WebhookSecret
	if w := call(t, th.s, "POST", "/v1/admin/webhooks", th.owner.AccessToken, WebhookCreate{
		Name: "Added", URL: "http://hook.invalid/events", Events: []string{webhooks.TitleAdded},
	}, &made); w.Code != 200 {
		t.Fatalf("creating the webhook answered %d: %s", w.Code, w.Body)
	}
	if omitted := th.s.emitTitlesAdded(context.Background(), ids); omitted != 50 {
		t.Fatalf("%d titles were left out, want the 50 past %d", omitted, titlesAddedMost)
	}
	if omitted := th.s.emitTitlesAdded(context.Background(), ids[:3]); omitted != 0 {
		t.Fatalf("a scan that added 3 titles left %d out", omitted)
	}
}
