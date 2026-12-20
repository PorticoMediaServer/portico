//go:build linux

package mediaexec

import (
	"bytes"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func newTestProbeWorker(t *testing.T, cmd *exec.Cmd) *probeWorker {
	t.Helper()
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	control := os.NewFile(uintptr(fds[0]), "test-probe-control")
	child := os.NewFile(uintptr(fds[1]), "test-probe-worker")
	defer child.Close()

	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		control.Close()
		t.Fatal(err)
	}
	w := &probeWorker{
		cmd:     cmd,
		control: control,
		exited:  make(chan struct{}),
		stderr:  &bytes.Buffer{},
	}
	w.startWait()
	return w
}

func TestProbeWorkerDoubleCloseNeverSignalsPostReap(t *testing.T) {
	var kills atomic.Int32
	var postReap atomic.Int32
	hook := func(pid int) error {
		kills.Add(1)
		var info unix.Siginfo
		if err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil); err == unix.ECHILD {
			postReap.Add(1)
		}
		return unix.Kill(-pid, unix.SIGKILL)
	}
	killProbeGroupHook.Store(&hook)
	t.Cleanup(func() { killProbeGroupHook.Store(nil) })

	w := newTestProbeWorker(t, exec.Command("/bin/sh", "-c", "sleep 30"))
	w.close()

	// Reproduce RunPooledProbe calling w.close() after w.run() already closed and reaped.
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.close()
		}()
	}
	wg.Wait()

	if got := kills.Load(); got != 1 {
		t.Fatalf("expected exactly 1 kill(-pid) across repeated close(), got %d", got)
	}
	if got := postReap.Load(); got != 0 {
		t.Fatalf("detected %d post-reap kill(-pid) calls", got)
	}
}

func TestProbeWorkerCloseOnAlreadyExitedWorkerNeverSignals(t *testing.T) {
	var kills atomic.Int32
	hook := func(pid int) error {
		kills.Add(1)
		return unix.Kill(-pid, unix.SIGKILL)
	}
	killProbeGroupHook.Store(&hook)
	t.Cleanup(func() { killProbeGroupHook.Store(nil) })

	w := newTestProbeWorker(t, exec.Command("/bin/sh", "-c", "exit 0"))
	select {
	case <-w.exited:
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not exit")
	}

	// Reproduce takeProbeWorker closing an already-exited idle worker.
	w.close()
	w.close()

	if got := kills.Load(); got != 0 {
		t.Fatalf("expected 0 kill(-pid) calls on already-exited worker, got %d", got)
	}
	var buf [1]byte
	if _, err := w.control.Read(buf[:]); err == nil {
		t.Fatal("control socket was not closed")
	}
}

func TestProbeWorkerConcurrentExitAndCloseNeverSignalsPostReap(t *testing.T) {
	var postReap atomic.Int32
	var iterKills atomic.Int32
	hook := func(pid int) error {
		var info unix.Siginfo
		if err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil); err == unix.ECHILD {
			postReap.Add(1)
		}
		iterKills.Add(1)
		return unix.Kill(-pid, unix.SIGKILL)
	}
	killProbeGroupHook.Store(&hook)
	t.Cleanup(func() { killProbeGroupHook.Store(nil) })

	for i := range 60 {
		iterKills.Store(0)
		w := newTestProbeWorker(t, exec.Command("/bin/sh", "-c", "exit 0"))
		var wg sync.WaitGroup
		for range 3 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				w.close()
			}()
		}
		wg.Wait()
		if got := iterKills.Load(); got > 1 {
			t.Fatalf("iter %d signalled worker %d times, want at most 1", i, got)
		}
	}

	if got := postReap.Load(); got != 0 {
		t.Fatalf("detected %d post-reap kill(-pid) calls under concurrent exit+close", got)
	}
}
