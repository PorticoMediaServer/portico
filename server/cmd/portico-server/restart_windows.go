//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

const (
	restartHelperFlag = "--internal-relaunch-wait"
	restartWaitLimit  = 30 * time.Second
)

// restartSelf spawns a detached copy of portico-server.exe in helper mode that waits for
// this process to exit (releasing the data lock and listen socket) and then launches
// portico-server.exe again with the original arguments and environment.
func restartSelf() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	args := make([]string, 0, 3+len(os.Args)-1)
	args = append(args, restartHelperFlag, strconv.Itoa(os.Getpid()), "--")
	args = append(args, os.Args[1:]...)

	cmd := exec.Command(self, args...)
	cmd.Env = os.Environ()
	flags := uint32(windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: flags | windows.CREATE_BREAKAWAY_FROM_JOB,
	}
	if err := cmd.Start(); err == nil {
		return nil
	}
	// If an outer host job forbids breakaway, disarm KILL_ON_JOB_CLOSE on our own
	// job (all streams and tools have already shut down) and start without breakaway.
	releaseJobKillOnClose()
	fallback := exec.Command(self, args...)
	fallback.Env = os.Environ()
	fallback.SysProcAttr = &syscall.SysProcAttr{CreationFlags: flags}
	return fallback.Start()
}

// runRestartHelper handles the detached Windows relaunch helper mode before flag parsing.
func runRestartHelper(args []string) (bool, error) {
	if len(args) < 3 || args[0] != restartHelperFlag || args[2] != "--" {
		return false, nil
	}
	pid, err := strconv.Atoi(args[1])
	if err != nil || pid <= 0 {
		return true, fmt.Errorf("invalid parent pid for restart helper: %q", args[1])
	}
	waitForParentExit(uint32(pid), restartWaitLimit)

	self, err := os.Executable()
	if err != nil {
		return true, err
	}
	cmd := exec.Command(self, args[3:]...)
	cmd.Env = os.Environ()
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW,
	}
	return true, cmd.Start()
}

// waitForParentExit waits until the parent process terminates or timeout elapses. If the
// parent has already exited before OpenProcess runs, it returns immediately.
func waitForParentExit(pid uint32, timeout time.Duration) {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return
	}
	defer windows.CloseHandle(h)
	_, _ = windows.WaitForSingleObject(h, uint32(timeout.Milliseconds()))
}
