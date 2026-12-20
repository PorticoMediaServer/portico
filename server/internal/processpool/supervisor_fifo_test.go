package processpool

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"runtime"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

func waitQueuedCount(t *testing.T, s *Supervisor, p pool, want int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		s.mu.Lock()
		n := len(s.waitQueues[p])
		s.mu.Unlock()
		if n >= want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %d queued waiters in pool %d (got %d)", want, p, n)
		}
		runtime.Gosched()
		time.Sleep(time.Millisecond)
	}
}

func TestFIFOAdmitWakesSuccessorWhenMultipleSlotsFree(t *testing.T) {
	previous := PlaybackAdmissionWait
	PlaybackAdmissionWait = 250 * time.Millisecond
	defer func() { PlaybackAdmissionWait = previous }()

	for iter := range 40 {
		s := &Supervisor{Limit: 3}
		holders := []string{
			fmt.Sprintf("playback:reader:h0-%d", iter),
			fmt.Sprintf("playback:reader:h1-%d", iter),
			fmt.Sprintf("playback:reader:h2-%d", iter),
		}
		for _, k := range holders {
			if _, err := s.admit(context.Background(), k, true); err != nil {
				t.Fatalf("iter %d holder %s: %v", iter, k, err)
			}
		}

		type outcome struct {
			idx int
			key string
			err error
		}
		admitted := make(chan outcome, 3)
		for i := range 3 {
			key := fmt.Sprintf("playback:reader:w%d-%d", i, iter)
			go func(idx int, key string) {
				p, err := s.admit(context.Background(), key, true)
				admitted <- outcome{idx: idx, key: key, err: err}
				if err == nil {
					// Hold briefly so all 3 waiters must use the 3 freed slots concurrently,
					// not sequentially via release().
					time.Sleep(10 * time.Millisecond)
					s.release(key, p)
				}
			}(i, key)
			waitQueuedCount(t, s, poolPlayback, i+1)
		}

		// Free all 3 slots back-to-back while all 3 waiters are queued.
		for _, k := range holders {
			s.release(k, poolPlayback)
		}

		var got []outcome
		for range 3 {
			select {
			case out := <-admitted:
				if out.err != nil {
					t.Fatalf("iter %d waiter %d starved with err=%v despite 3 free slots", iter, out.idx, out.err)
				}
				got = append(got, out)
			case <-time.After(2 * time.Second):
				t.Fatalf("iter %d waiter hung despite 3 free slots", iter)
			}
		}
		if len(got) != 3 {
			t.Fatalf("iter %d admitted %d waiters, want 3", iter, len(got))
		}
	}
}

func TestLimitIncreaseWakesAllNewlyAdmissibleWaiters(t *testing.T) {
	if runtime.NumCPU() < 2 {
		t.Skip("needs at least 2 CPUs so full capacity exceeds DefaultBackgroundLimit=1")
	}
	previous := DefaultBackgroundLimit
	DefaultBackgroundLimit = 1
	defer func() { DefaultBackgroundLimit = previous }()

	extraSlots := runtime.NumCPU() - 1
	cases := []struct {
		name      string
		pool      pool
		keyPrefix string
		increase  func(*Supervisor)
	}{
		{
			name:      "SetBackgroundFullCapacity",
			pool:      poolBackground,
			keyPrefix: "optimization:",
			increase:  func(s *Supervisor) { s.SetBackgroundFullCapacity(true) },
		},
		{
			name:      "SetBackgroundTaskPriorityNormal",
			pool:      poolScanProbe,
			keyPrefix: "scan:",
			increase: func(s *Supervisor) {
				if err := s.SetBackgroundTaskPriority("normal"); err != nil {
					t.Errorf("SetBackgroundTaskPriority: %v", err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := &Supervisor{}
				p, err := s.admit(context.Background(), tc.keyPrefix+"held", true)
				if err != nil {
					t.Fatal(err)
				}
				if p != tc.pool {
					t.Fatalf("pool = %d, want %d", p, tc.pool)
				}
				defer s.release(tc.keyPrefix+"held", p)

				totalWaiters := extraSlots + 1
				releaseWaiters := make(chan struct{})
				defer close(releaseWaiters)
				admittedOrder := make(chan int, totalWaiters)

				for i := range totalWaiters {
					key := fmt.Sprintf("%sw%d", tc.keyPrefix, i)
					go func(idx int, key string) {
						wp, werr := s.admit(context.Background(), key, true)
						if werr != nil {
							return
						}
						admittedOrder <- idx
						<-releaseWaiters
						s.release(key, wp)
					}(i, key)
					synctest.Wait()
				}

				// Increase capacity from 1 to runtime.NumCPU(); extraSlots waiters must
				// immediately be admitted in FIFO order while held slot remains occupied.
				tc.increase(s)
				synctest.Wait()

				if len(admittedOrder) != extraSlots {
					t.Fatalf("admitted %d waiters after capacity increase, want %d", len(admittedOrder), extraSlots)
				}
				for want := range extraSlots {
					got := <-admittedOrder
					if got != want {
						t.Fatalf("admitted waiter %d out of FIFO order (want %d)", got, want)
					}
				}
			})
		})
	}
}

func TestFIFOAdmissionWorkConservingProperty(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		previous := DefaultBackgroundLimit
		DefaultBackgroundLimit = 1
		defer func() { DefaultBackgroundLimit = previous }()

		rng := rand.New(rand.NewPCG(42, 99))
		for round := range 12 {
			s := &Supervisor{}
			if round%2 == 0 {
				s.Limit = 2 + round%3
			}
			const total = 18
			var wg sync.WaitGroup
			var errsMu sync.Mutex
			var errs []error

			for i := range total {
				wg.Add(1)
				cancelable := rng.IntN(4) == 0
				hold := time.Duration(1+rng.IntN(5)) * time.Millisecond
				delay := time.Duration(rng.IntN(4)) * time.Millisecond
				poolChoice := i % 2
				var key string
				if poolChoice == 0 {
					key = fmt.Sprintf("optimization:r%d-j%d", round, i)
				} else {
					key = fmt.Sprintf("playback:reader:r%d-j%d", round, i)
				}
				go func(key string, cancelable bool, delay, hold time.Duration) {
					defer wg.Done()
					if delay > 0 {
						time.Sleep(delay)
					}
					ctx := context.Background()
					var cancel context.CancelFunc
					if cancelable {
						ctx, cancel = context.WithTimeout(ctx, 2*time.Millisecond)
						defer cancel()
					}
					p, err := s.admit(ctx, key, true)
					if err != nil {
						if cancelable && errors.Is(err, context.DeadlineExceeded) {
							return
						}
						errsMu.Lock()
						errs = append(errs, fmt.Errorf("round %d key %s unexpected err: %w", round, key, err))
						errsMu.Unlock()
						return
					}
					time.Sleep(hold)
					s.release(key, p)
				}(key, cancelable, delay, hold)
			}

			// Toggle dynamic capacity mid-flight on dynamic rounds.
			if s.Limit == 0 {
				go func() {
					time.Sleep(2 * time.Millisecond)
					s.SetBackgroundFullCapacity(true)
					time.Sleep(2 * time.Millisecond)
					s.SetBackgroundFullCapacity(false)
					time.Sleep(2 * time.Millisecond)
					_ = s.SetBackgroundTaskPriority("normal")
					time.Sleep(2 * time.Millisecond)
					_ = s.SetBackgroundTaskPriority("lower")
				}()
			}

			wg.Wait()
			if len(errs) > 0 {
				t.Fatalf("work-conserving admission failures: %v", errs[0])
			}
			if active := s.Active(); active != 0 {
				t.Fatalf("round %d leaked %d active slots", round, active)
			}
			s.mu.Lock()
			for p, q := range s.waitQueues {
				if len(q) != 0 {
					t.Fatalf("round %d pool %d left %d queued entries", round, p, len(q))
				}
			}
			s.mu.Unlock()
		}
	})
}
