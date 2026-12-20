//go:build !windows

package processpool

import (
	"context"
	"fmt"
	"io"
	"os/exec"
	"sync"
	"testing"
	"time"
)

func TestSupervisorConcurrentCancelAndExitReapsCleanly(t *testing.T) {
	s := &Supervisor{Limit: 4}
	const iterations = 40

	var wg sync.WaitGroup
	for i := range iterations {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()

			retired := make(chan struct{})
			cancelNow := make(chan struct{})
			triggerCancel := sync.OnceFunc(func() { close(cancelNow) })
			defer triggerCancel()
			go func() {
				<-cancelNow
				cancel()
			}()

			cmd := exec.Command("/bin/sh", "-c", "echo ok")
			_ = s.RunOwnedCompletion(ctx, fmt.Sprintf("reap-race-%d", idx), cmd, func(r io.Reader) error {
				if idx%2 == 0 {
					triggerCancel()
				}
				_, err := io.Copy(io.Discard, r)
				if idx%2 == 1 {
					triggerCancel()
				}
				return err
			}, nil, func() {
				close(retired)
			})

			select {
			case <-retired:
			case <-time.After(10 * time.Second):
				t.Errorf("iter %d helper never retired", idx)
			}
		}(i)
	}
	wg.Wait()

	if active := s.Active(); active != 0 {
		t.Fatalf("expected 0 active slots after concurrent cancel+exit, got %d", active)
	}
}
