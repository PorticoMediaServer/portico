package jobs

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// Cancelling a running job right as its worker finishes and immediately starting a new run
// on the same (kind, target) must never let the stale worker overwrite the newly queued job.
func TestCancelAndImmediateRestartNeverClobbersNewRun(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	var runs atomic.Int32
	firstStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	secondDone := make(chan struct{}, 1)

	r := New(ctx, d, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer func() {
		stop()
		waitCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		r.Wait(waitCtx)
	}()

	r.Register(Kind{
		Name:   "scan_like",
		Access: Admins,
		Lane:   "library",
		Run: func(runCtx context.Context, work Work) error {
			n := runs.Add(1)
			if n == 1 {
				select {
				case firstStarted <- struct{}{}:
				default:
				}
				// Ignore runCtx cancellation and return nil right after Cancel fires,
				// exercising the stale-completion window.
				<-releaseFirst
				return nil
			}
			select {
			case secondDone <- struct{}{}:
			default:
			}
			return nil
		},
	})

	req := Request{Target: Target{Library: "lib_race"}}
	first, err := r.Start(ctx, "scan_like", req)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-firstStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("first run did not start")
	}

	if err := r.Cancel(ctx, first); err != nil {
		t.Fatal(err)
	}
	second, err := r.Start(ctx, "scan_like", req)
	if err != nil {
		t.Fatal(err)
	}
	// Let the stale worker finish AFTER the new run has already been queued on the same row.
	close(releaseFirst)

	select {
	case <-secondDone:
	case <-time.After(5 * time.Second):
		job, _ := d.Job(ctx, second.PublicID)
		t.Fatalf("second run was skipped or clobbered (runs=%d, job=%+v)", runs.Load(), job)
	}
	wait(t, d, second.PublicID, db.JobDone)
	if got := runs.Load(); got != 2 {
		t.Fatalf("expected 2 runs, got %d", got)
	}
}

// Stress loop interleaving Start, fast Run, Cancel, and immediate re-Start under -race.
func TestCancelRestartStressRace(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	d, err := db.Open(ctx, filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()

	var (
		mu       sync.Mutex
		runCount = map[string]int{}
	)
	r := New(ctx, d, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer func() {
		stop()
		waitCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		r.Wait(waitCtx)
	}()

	r.Register(Kind{
		Name:   "fast",
		Access: Admins,
		Lane:   "stress",
		Run: func(runCtx context.Context, work Work) error {
			time.Sleep(time.Millisecond)
			mu.Lock()
			runCount[work.Target.Library]++
			mu.Unlock()
			return nil
		},
	})

	for i := range 25 {
		target := fmt.Sprintf("lib_%d", i%3)
		req := Request{Target: Target{Library: target}}
		job, err := r.Start(ctx, "fast", req)
		if err != nil {
			t.Fatalf("iter %d start: %v", i, err)
		}
		if i%2 == 0 {
			time.Sleep(500 * time.Microsecond)
		}
		_ = r.Cancel(ctx, job)
		mu.Lock()
		before := runCount[target]
		mu.Unlock()

		restarted, err := r.Start(ctx, "fast", req)
		if err != nil {
			t.Fatalf("iter %d restart: %v", i, err)
		}
		wait(t, d, restarted.PublicID, db.JobDone)
		mu.Lock()
		after := runCount[target]
		mu.Unlock()
		if after <= before {
			t.Fatalf("iter %d: post-cancel Start completed as JobDone without executing Run (before=%d after=%d)", i, before, after)
		}
	}
}

// Concurrent Start and Wait calls (including right as the runner's context ends) must never
// trigger a WaitGroup Add/Wait data race.
func TestConcurrentStartAndWaitNoRace(t *testing.T) {
	d, err := db.Open(context.Background(), filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	for iter := range 10 {
		ctx, stop := context.WithCancel(context.Background())
		r := New(ctx, d, slog.New(slog.NewTextHandler(io.Discard, nil)))
		r.Register(Kind{
			Name:     "quick",
			Access:   Admins,
			Distinct: true,
			Run:      func(context.Context, Work) error { return nil },
		})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			for j := range 5 {
				_, _ = r.Start(context.Background(), "quick", Request{Target: Target{Library: fmt.Sprintf("lib_%d_%d", iter, j)}})
			}
		}()
		go func() {
			defer wg.Done()
			stop()
			waitCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			r.Wait(waitCtx)
		}()
		wg.Wait()
		waitCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		r.Wait(waitCtx)
		cancel()
	}
}
