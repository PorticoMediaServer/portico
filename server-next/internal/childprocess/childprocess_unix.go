//go:build !windows

package childprocess

import (
	"os/exec"
	"sync/atomic"
	"syscall"
)

// killGroupHook is a test seam wrapping syscall.Kill(-pid, SIGKILL); nil in production.
var killGroupHook atomic.Pointer[func(pid int) error]

// A new process group is what makes `kill(-pid)` reach the whole tree, which is
// the only way to end a sandbox wrapper together with what it wrapped.
func configure(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
	configureParentDeath(cmd)
}

func killProcessGroup(pid int) error {
	if hook := killGroupHook.Load(); hook != nil {
		return (*hook)(pid)
	}
	return syscall.Kill(-pid, syscall.SIGKILL)
}

func kill(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	g := gateFor(cmd)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.reaped {
		return
	}
	// Negative pid is the group. If the group was never created — a caller that
	// forgot Configure — fall back to the process itself rather than signalling
	// nothing.
	if err := killProcessGroup(cmd.Process.Pid); err != nil {
		_ = cmd.Process.Kill()
	}
}

func wait(cmd *exec.Cmd) error {
	if cmd == nil {
		return nil
	}
	if cmd.Process == nil {
		return cmd.Wait()
	}
	g := gateFor(cmd)
	if waitUntilExit(cmd.Process.Pid) {
		g.mu.Lock()
		g.reaped = true
		g.mu.Unlock()
		return cmd.Wait()
	}
	err := cmd.Wait()
	g.mu.Lock()
	g.reaped = true
	g.mu.Unlock()
	return err
}

// Unix already gives the server a way to reach its own descendants, and a
// process group per child is the finer-grained version of it.
func adoptTree() error { return nil }
