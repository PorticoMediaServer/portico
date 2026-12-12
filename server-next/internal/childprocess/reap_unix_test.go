//go:build linux

package childprocess

import (
	"context"
	"os/exec"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

func TestKillAfterWaitNeverSignalsProcessGroup(t *testing.T) {
	var kills atomic.Int32
	hook := func(pid int) error {
		kills.Add(1)
		return syscall.Kill(-pid, syscall.SIGKILL)
	}
	killGroupHook.Store(&hook)
	t.Cleanup(func() { killGroupHook.Store(nil) })

	cmd := exec.Command("/bin/sh", "-c", "exit 0")
	Configure(cmd)
	if err := Start(context.Background(), cmd); err != nil {
		t.Fatal(err)
	}
	if err := Wait(cmd); err != nil {
		t.Fatal(err)
	}

	Kill(cmd)
	Kill(cmd)

	if got := kills.Load(); got != 0 {
		t.Fatalf("Kill issued %d kill(-pid) calls after Wait returned", got)
	}
}

func TestConcurrentKillAndWaitNeverSignalsPostReap(t *testing.T) {
	var postReap atomic.Int32
	hook := func(pid int) error {
		var info unix.Siginfo
		if err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil); err == unix.ECHILD {
			postReap.Add(1)
		}
		return syscall.Kill(-pid, syscall.SIGKILL)
	}
	killGroupHook.Store(&hook)
	t.Cleanup(func() { killGroupHook.Store(nil) })

	for range 80 {
		cmd := exec.Command("/bin/sh", "-c", "exit 0")
		Configure(cmd)
		if err := Start(context.Background(), cmd); err != nil {
			t.Fatal(err)
		}
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			_ = Wait(cmd)
		}()
		go func() {
			defer wg.Done()
			Kill(cmd)
		}()
		go func() {
			defer wg.Done()
			Kill(cmd)
		}()
		wg.Wait()
	}

	if got := postReap.Load(); got != 0 {
		t.Fatalf("detected %d post-reap kill(-pid) calls during concurrent Kill+Wait", got)
	}
}
