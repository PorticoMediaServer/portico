//go:build linux

package childprocess

import "golang.org/x/sys/unix"

// waitUntilExit blocks until pid has exited without reaping it, keeping its
// PID and PGID reserved in the kernel until Wait marks the gate reaped and
// calls cmd.Wait.
func waitUntilExit(pid int) bool {
	var info unix.Siginfo
	for {
		err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOWAIT, nil)
		if err == unix.EINTR {
			continue
		}
		return err == nil || err == unix.ECHILD
	}
}
