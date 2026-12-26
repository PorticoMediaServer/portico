//go:build !windows

package processpool

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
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

// TestSupervisorEscapedWriterChild is the helper process of the test below: it
// starts a writer in a session of its own, out of reach of a kill of this
// process group, as a sandboxed tool is before its parent-death signal is set.
func TestSupervisorEscapedWriterChild(t *testing.T) {
	switch os.Args[len(os.Args)-1] {
	case "supervisor-escaped-parent":
		cmd := exec.Command(os.Args[0], "-test.run=^TestSupervisorEscapedWriterChild$", "--", "supervisor-escaped-writer")
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		_ = cmd.Run()
		os.Exit(0)
	case "supervisor-escaped-writer":
		// More than any pipe holds, so the write only ends when the reader goes away.
		_, _ = os.Stdout.Write(make([]byte, 8<<20))
		os.Exit(0)
	}
}

func TestRefusedOutputRetiresAWriterTheKillMissed(t *testing.T) {
	s := &Supervisor{Limit: 1}
	// The outer limit only keeps a broken run from hanging.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	refused := errors.New("output refused")
	retired := make(chan struct{})
	cmd := exec.Command(os.Args[0], "-test.run=^TestSupervisorEscapedWriterChild$", "--", "supervisor-escaped-parent")
	err := s.RunOwnedCompletion(ctx, "analysis:escaped-writer", cmd, func(r io.Reader) error {
		if _, err := io.ReadFull(r, make([]byte, 16)); err != nil {
			return err
		}
		return refused
	}, nil, func() { close(retired) })
	<-retired
	if !errors.Is(err, refused) {
		t.Fatalf("got %v, want the consumer's own error", err)
	}
	if s.Active() != 0 {
		t.Fatal("the finished run kept its slot")
	}
}
