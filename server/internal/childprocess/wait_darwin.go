//go:build darwin

package childprocess

import "golang.org/x/sys/unix"

// waitUntilExit blocks until pid has exited without reaping it so a concurrent
// Kill cannot signal a recycled PID or PGID.
func waitUntilExit(pid int) bool {
	kq, err := unix.Kqueue()
	if err != nil {
		return false
	}
	defer unix.Close(kq)
	changes := []unix.Kevent_t{{
		Ident:  uint64(pid),
		Filter: unix.EVFILT_PROC,
		Flags:  unix.EV_ADD | unix.EV_ONESHOT,
		Fflags: unix.NOTE_EXIT,
	}}
	var events [1]unix.Kevent_t
	for {
		n, err := unix.Kevent(kq, changes, events[:], nil)
		if err == unix.EINTR {
			continue
		}
		if err == unix.ESRCH {
			return true
		}
		if err != nil {
			return false
		}
		if n > 0 {
			if events[0].Flags&unix.EV_ERROR != 0 {
				return unix.Errno(events[0].Data) == unix.ESRCH
			}
			return true
		}
	}
}
