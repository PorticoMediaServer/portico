package processpool

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"testing"
	"testing/synctest"
	"time"
)

type modelOp struct {
	id         int
	key        string
	pool       pool
	waits      bool
	cancel     context.CancelFunc
	releaseCh  chan struct{}
	admittedCh chan error
	releasedCh chan struct{}
}

func keyForModelPool(p pool, id int, waits bool) string {
	switch p {
	case poolHelper:
		return fmt.Sprintf("foreground:helper:%d", id)
	case poolPlayback:
		if waits {
			return fmt.Sprintf("playback:reader:%d", id)
		}
		return fmt.Sprintf("playback:probe:%d", id)
	case poolBackground:
		switch id % 3 {
		case 0:
			return fmt.Sprintf("optimization:%d", id)
		case 1:
			return fmt.Sprintf("analysis:%d", id)
		default:
			return fmt.Sprintf("item:%d:art", id)
		}
	case poolScanProbe:
		return fmt.Sprintf("scan:probe:%d", id)
	case poolInventoryStream:
		return fmt.Sprintf("inventory-stream:%d", id)
	default:
		return fmt.Sprintf("misc:%d", id)
	}
}

func assertSupervisorInvariants(t *testing.T, seed uint64, step int, s *Supervisor, prevCounts [5]int, modelQueues [5][]*modelOp) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()

	total := 0
	for p := poolHelper; p <= poolInventoryStream; p++ {
		c := s.counts[p]
		lim := s.limitLocked(p)
		q := s.waitQueues[p]
		total += c

		if c < 0 {
			t.Fatalf("seed %d step %d pool %d negative count %d", seed, step, p, c)
		}
		// Count may only exceed current limit if an active background job predated a
		// dynamic capacity reduction; admission must never increase count above limit.
		if c > lim && c > prevCounts[p] {
			t.Fatalf("seed %d step %d pool %d admitted past limit: count=%d prev=%d limit=%d",
				seed, step, p, c, prevCounts[p], lim)
		}
		if s.Limit > 0 || p == poolHelper || p == poolPlayback || p == poolInventoryStream {
			if c > lim {
				t.Fatalf("seed %d step %d pool %d count=%d exceeds fixed limit=%d", seed, step, p, c, lim)
			}
		}
		// Work-conserving invariant: no queued waiter may remain parked while capacity exists.
		if len(q) > 0 && c < lim {
			t.Fatalf("seed %d step %d pool %d lost wakeup: %d waiters queued while count=%d < limit=%d",
				seed, step, p, len(q), c, lim)
		}
		if len(q) != len(modelQueues[p]) {
			t.Fatalf("seed %d step %d pool %d queue len=%d, model len=%d",
				seed, step, p, len(q), len(modelQueues[p]))
		}
		for i := 1; i < len(q); i++ {
			if q[i] <= q[i-1] {
				t.Fatalf("seed %d step %d pool %d waitQueue tickets not strictly increasing: %v",
					seed, step, p, q)
			}
		}
	}
	if total != len(s.active) {
		t.Fatalf("seed %d step %d sum(counts)=%d != len(active)=%d", seed, step, total, len(s.active))
	}
}

func TestMultiPoolAdmissionModelProperty(t *testing.T) {
	prevBg := DefaultBackgroundLimit
	prevHelper := DefaultHelperLimit
	prevPlayback := DefaultPlaybackLimit
	prevWait := PlaybackAdmissionWait
	DefaultBackgroundLimit = 1
	DefaultHelperLimit = 2
	DefaultPlaybackLimit = 2
	PlaybackAdmissionWait = 200 * time.Millisecond
	defer func() {
		DefaultBackgroundLimit = prevBg
		DefaultHelperLimit = prevHelper
		DefaultPlaybackLimit = prevPlayback
		PlaybackAdmissionWait = prevWait
	}()

	const numSeeds = 6
	const stepsPerSeed = 110

	for seedIdx := range uint64(numSeeds) {
		seed := 0x90010001 + seedIdx*3571
		fixedLimit := 0
		if seedIdx%2 == 0 {
			fixedLimit = 1 + int(seedIdx%3)
		}

		synctest.Test(t, func(t *testing.T) {
			rng := rand.New(rand.NewPCG(seed, seed^0xa5a5a5a5))
			s := &Supervisor{Limit: fixedLimit}

			var active []*modelOp
			var queues [5][]*modelOp
			nextID := 1

			snapshotCounts := func() [5]int {
				s.mu.Lock()
				defer s.mu.Unlock()
				return s.counts
			}

			// reapFIFOAdmitted drains all waiters from each pool's model queue that have
			// received their admission outcome, verifying strict FIFO admission order.
			reapFIFOAdmitted := func(step int) {
				for p := poolHelper; p <= poolInventoryStream; p++ {
					// First collect any newly admitted ops from the FIFO prefix.
					for len(queues[p]) > 0 {
						head := queues[p][0]
						select {
						case err := <-head.admittedCh:
							queues[p] = queues[p][1:]
							if err == nil {
								active = append(active, head)
							}
						default:
							goto checkTail
						}
					}
				checkTail:
					// No non-head waiter in the queue may have been admitted ahead of the head.
					for idx, waiter := range queues[p] {
						select {
						case err := <-waiter.admittedCh:
							if err == nil {
								t.Fatalf("seed %d step %d pool %d FIFO violation: waiter %d (pos %d) admitted ahead of head %d",
									seed, step, p, waiter.id, idx, queues[p][0].id)
							}
							// Non-head could time out on playback wait; remove it.
							if p != poolPlayback || !errors.Is(err, ErrBusy) {
								t.Fatalf("seed %d step %d pool %d unexpected waiter error: %v", seed, step, p, err)
							}
							queues[p] = append(queues[p][:idx], queues[p][idx+1:]...)
							goto checkTail
						default:
						}
					}
				}
			}

			for step := range stepsPerSeed {
				prevCounts := snapshotCounts()
				opChoice := rng.IntN(12)

				switch opChoice {
				case 0, 1, 2, 3, 4:
					// Admit a new operation on any of the 5 pools.
					p := pool(rng.IntN(5))
					waits := true
					if p == poolPlayback && rng.IntN(4) == 0 {
						waits = false
					}
					id := nextID
					nextID++
					key := keyForModelPool(p, id, waits)
					ctx, cancel := context.WithCancel(context.Background())
					op := &modelOp{
						id:         id,
						key:        key,
						pool:       p,
						waits:      waits,
						cancel:     cancel,
						releaseCh:  make(chan struct{}),
						admittedCh: make(chan error, 1),
						releasedCh: make(chan struct{}),
					}
					go func(op *modelOp) {
						gotPool, err := s.admit(ctx, op.key, true)
						if err == nil && gotPool != op.pool {
							t.Errorf("seed %d step %d key %q mapped to pool %d, want %d",
								seed, step, op.key, gotPool, op.pool)
						}
						op.admittedCh <- err
						if err != nil {
							close(op.releasedCh)
							return
						}
						<-op.releaseCh
						s.release(op.key, gotPool)
						close(op.releasedCh)
					}(op)
					synctest.Wait()

					select {
					case err := <-op.admittedCh:
						if err == nil {
							if len(queues[p]) > 0 {
								t.Fatalf("seed %d step %d pool %d newcomer %d bypassed %d queued waiters",
									seed, step, p, op.id, len(queues[p]))
							}
							active = append(active, op)
						} else {
							cancel()
							<-op.releasedCh
							if !errors.Is(err, ErrBusy) {
								t.Fatalf("seed %d step %d unexpected immediate admit err: %v", seed, step, err)
							}
							// Only non-waiting operations may be refused immediately.
							if backgroundPool(p) || (p == poolPlayback && waits) {
								t.Fatalf("seed %d step %d pool %d waiting op refused immediately", seed, step, p)
							}
						}
					default:
						// Parked in FIFO queue.
						if !backgroundPool(p) && !(p == poolPlayback && waits) {
							t.Fatalf("seed %d step %d pool %d non-waiting op unexpectedly queued", seed, step, p)
						}
						queues[p] = append(queues[p], op)
					}

				case 5, 6, 7:
					// Release a random active operation.
					if len(active) == 0 {
						continue
					}
					idx := rng.IntN(len(active))
					op := active[idx]
					active = append(active[:idx], active[idx+1:]...)
					close(op.releaseCh)
					<-op.releasedCh
					op.cancel()
					synctest.Wait()
					reapFIFOAdmitted(step)

				case 8:
					// Cancel a random queued waiter (head, middle, or tail).
					var nonEmpty []pool
					for p := poolHelper; p <= poolInventoryStream; p++ {
						if len(queues[p]) > 0 {
							nonEmpty = append(nonEmpty, p)
						}
					}
					if len(nonEmpty) == 0 {
						continue
					}
					p := nonEmpty[rng.IntN(len(nonEmpty))]
					idx := rng.IntN(len(queues[p]))
					op := queues[p][idx]
					queues[p] = append(queues[p][:idx], queues[p][idx+1:]...)
					op.cancel()
					err := <-op.admittedCh
					<-op.releasedCh
					if !errors.Is(err, context.Canceled) {
						t.Fatalf("seed %d step %d cancelled waiter got %v, want context.Canceled", seed, step, err)
					}
					synctest.Wait()
					reapFIFOAdmitted(step)

				case 9:
					// Toggle dynamic background priority or full-capacity flag.
					switch rng.IntN(4) {
					case 0:
						s.SetBackgroundFullCapacity(true)
					case 1:
						s.SetBackgroundFullCapacity(false)
					case 2:
						if err := s.SetBackgroundTaskPriority("normal"); err != nil {
							t.Fatalf("SetBackgroundTaskPriority(normal): %v", err)
						}
					case 3:
						if err := s.SetBackgroundTaskPriority("lower"); err != nil {
							t.Fatalf("SetBackgroundTaskPriority(lower): %v", err)
						}
					}
					synctest.Wait()
					reapFIFOAdmitted(step)

				case 10:
					// Duplicate active key must always fail immediately with ErrBusy.
					if len(active) == 0 {
						continue
					}
					dup := active[rng.IntN(len(active))]
					before := time.Now()
					_, err := s.admit(context.Background(), dup.key, true)
					if !errors.Is(err, ErrBusy) || time.Since(before) != 0 {
						t.Fatalf("seed %d step %d duplicate key %q err=%v dur=%v",
							seed, step, dup.key, err, time.Since(before))
					}

				case 11:
					// Advance virtual time past PlaybackAdmissionWait to exercise playback timeouts.
					if len(queues[poolPlayback]) == 0 {
						continue
					}
					time.Sleep(PlaybackAdmissionWait + time.Millisecond)
					synctest.Wait()
					// Every previously queued playback waiter must have timed out with ErrBusy.
					for _, w := range queues[poolPlayback] {
						select {
						case err := <-w.admittedCh:
							<-w.releasedCh
							w.cancel()
							if !errors.Is(err, ErrBusy) {
								t.Fatalf("seed %d step %d timed-out playback waiter got %v, want ErrBusy", seed, step, err)
							}
						default:
							t.Fatalf("seed %d step %d playback waiter %d did not time out after %v",
								seed, step, w.id, PlaybackAdmissionWait)
						}
					}
					queues[poolPlayback] = nil
					synctest.Wait()
					reapFIFOAdmitted(step)
				}

				assertSupervisorInvariants(t, seed, step, s, prevCounts, queues)
			}

			// Drain all active operations and assert every queued waiter eventually runs in FIFO order.
			for len(active) > 0 {
				op := active[0]
				active = active[1:]
				close(op.releaseCh)
				<-op.releasedCh
				op.cancel()
				synctest.Wait()
				reapFIFOAdmitted(stepsPerSeed)
			}

			// Every pool queue and active count must now be completely empty.
			if got := s.Active(); got != 0 {
				t.Fatalf("seed %d leaked %d active slots after drain", seed, got)
			}
			for p := poolHelper; p <= poolInventoryStream; p++ {
				if len(queues[p]) != 0 {
					t.Fatalf("seed %d pool %d still had %d queued waiters after full drain", seed, p, len(queues[p]))
				}
			}
			s.mu.Lock()
			for p, q := range s.waitQueues {
				if len(q) != 0 {
					t.Fatalf("seed %d pool %d supervisor waitQueue leaked %d entries", seed, p, len(q))
				}
			}
			if len(s.active) != 0 {
				t.Fatalf("seed %d supervisor active map leaked %d keys", seed, len(s.active))
			}
			s.mu.Unlock()
		})
	}
}

func TestRunFuncMultiPoolConcurrencyProperty(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		prevBg := DefaultBackgroundLimit
		DefaultBackgroundLimit = 2
		defer func() { DefaultBackgroundLimit = prevBg }()

		s := &Supervisor{}
		rng := rand.New(rand.NewPCG(0x123456, 0xabcdef))

		const jobs = 48
		done := make(chan error, jobs)
		for i := range jobs {
			p := []pool{poolBackground, poolScanProbe, poolInventoryStream, poolPlayback}[i%4]
			key := keyForModelPool(p, i, true)
			hold := time.Duration(1+rng.IntN(4)) * time.Millisecond
			go func(key string, p pool, hold time.Duration) {
				err := s.RunFunc(context.Background(), key, func(_ context.Context, _ bool) error {
					stats := s.Stats()
					if stats.InventoryStreamsActive > stats.InventoryStreamsCapacity {
						return fmt.Errorf("inventory active %d > cap %d",
							stats.InventoryStreamsActive, stats.InventoryStreamsCapacity)
					}
					if stats.PlaybackActive > stats.PlaybackCapacity {
						return fmt.Errorf("playback active %d > cap %d",
							stats.PlaybackActive, stats.PlaybackCapacity)
					}
					time.Sleep(hold)
					return nil
				})
				done <- err
			}(key, p, hold)
		}

		for range jobs {
			if err := <-done; err != nil {
				t.Fatalf("RunFunc job failed: %v", err)
			}
		}
		if stats := s.Stats(); stats.Admitted != jobs || stats.InProcess != jobs || s.Active() != 0 {
			t.Fatalf("unexpected final stats: %+v active=%d", stats, s.Active())
		}
	})
}
