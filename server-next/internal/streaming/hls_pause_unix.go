//go:build unix

package streaming

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// processTreePIDs returns descendant PIDs (children first, then root) on Linux
// via /proc/<pid>/task/*/children so pausing/resuming crosses bubblewrap's
// --unshare-pid --new-session boundary. On Unix without /proc (macOS), it
// returns just the root PID and signals fall back to the process group.
func processTreePIDs(root int) []int {
	if root <= 0 {
		return nil
	}
	seen := map[int]bool{root: true}
	var order []int
	var walk func(pid, depth int)
	walk = func(pid, depth int) {
		if depth > 8 || len(seen) >= 64 {
			return
		}
		matches, _ := filepath.Glob(filepath.Join("/proc", strconv.Itoa(pid), "task", "*", "children"))
		for _, match := range matches {
			raw, err := os.ReadFile(match)
			if err != nil {
				continue
			}
			for _, field := range strings.Fields(string(raw)) {
				child, err := strconv.Atoi(field)
				if err != nil || child <= 0 || seen[child] {
					continue
				}
				seen[child] = true
				walk(child, depth+1)
				order = append(order, child)
			}
		}
	}
	walk(root, 0)
	return append(order, root)
}

func pauseProcess(cmd *exec.Cmd) bool {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return false
	}
	pid := cmd.Process.Pid
	paused := false
	for _, p := range processTreePIDs(pid) {
		if syscall.Kill(p, syscall.SIGSTOP) == nil {
			paused = true
		}
	}
	if syscall.Kill(-pid, syscall.SIGSTOP) == nil {
		paused = true
	}
	return paused
}

func resumeProcess(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return
	}
	pid := cmd.Process.Pid
	_ = syscall.Kill(-pid, syscall.SIGCONT)
	for _, p := range processTreePIDs(pid) {
		_ = syscall.Kill(p, syscall.SIGCONT)
	}
}
