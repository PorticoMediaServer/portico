//go:build linux

package scan

import (
	"context"
	"encoding/binary"
	"errors"
	"sync"

	"golang.org/x/sys/unix"
)

// watcher hears of changes in folders through the kernel (inotify), which costs nothing
// while nothing changes. It says which folder changed, not what: the scan finds that out.
type watcher struct {
	fdMu   sync.RWMutex
	fd     int
	wakeR  int
	wakeW  int
	closed bool

	mu      sync.Mutex
	folders map[int32]watchedFolder // by watch
}

// What counts as a change: a file or folder made, removed, moved in or out, or written and
// closed. Writing alone does not count, so a download in progress is not a scan a second.
const watchMask = unix.IN_ONLYDIR | unix.IN_CREATE | unix.IN_DELETE | unix.IN_MOVED_FROM | unix.IN_MOVED_TO | unix.IN_CLOSE_WRITE |
	unix.IN_DELETE_SELF | unix.IN_MOVE_SELF

// newWatcher returns nil where folders cannot be watched.
func newWatcher() *watcher {
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		return nil
	}
	var wake [2]int
	if err := unix.Pipe2(wake[:], unix.O_NONBLOCK|unix.O_CLOEXEC); err != nil {
		unix.Close(fd)
		return nil
	}
	return &watcher{fd: fd, wakeR: wake[0], wakeW: wake[1], folders: map[int32]watchedFolder{}}
}

func (w *watcher) wake() {
	w.fdMu.RLock()
	defer w.fdMu.RUnlock()
	if w.closed || w.wakeW < 0 {
		return
	}
	_, _ = unix.Write(w.wakeW, []byte{1})
}

func (w *watcher) close() {
	w.fdMu.Lock()
	defer w.fdMu.Unlock()
	if w.closed {
		return
	}
	w.closed = true
	if w.fd >= 0 {
		unix.Close(w.fd)
		w.fd = -1
	}
	if w.wakeR >= 0 {
		unix.Close(w.wakeR)
		w.wakeR = -1
	}
	if w.wakeW >= 0 {
		unix.Close(w.wakeW)
		w.wakeW = -1
	}
}

// remove drops every watch belonging to a library, e.g. when a mountpoint becomes a network
// share or a new drive mounts over it.
func (w *watcher) remove(library string) {
	w.fdMu.RLock()
	defer w.fdMu.RUnlock()
	if w.closed || w.fd < 0 {
		return
	}
	w.mu.Lock()
	var wds []int32
	for wd, f := range w.folders {
		if f.library == library {
			wds = append(wds, wd)
			delete(w.folders, wd)
		}
	}
	w.mu.Unlock()
	for _, wd := range wds {
		_, _ = unix.InotifyRmWatch(w.fd, uint32(wd))
	}
}

// add watches one folder for a library. ok is false when the folder cannot be watched: most
// often the kernel's limit on watches is reached. A folder that is gone is not a failure.
// fresh says the folder was not watched before, so changes in it until now went unheard.
func (w *watcher) add(library, folder string) (ok, fresh bool) {
	w.fdMu.RLock()
	defer w.fdMu.RUnlock()
	if w.closed || w.fd < 0 {
		return false, false
	}
	wd, err := unix.InotifyAddWatch(w.fd, folder, watchMask)
	if err != nil {
		return errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR), false
	}
	w.mu.Lock()
	_, had := w.folders[int32(wd)]
	w.folders[int32(wd)] = watchedFolder{library, folder}
	w.mu.Unlock()
	return true, !had
}

// run calls changed with the folder of every change until ctx ends. When the kernel says it
// lost changes, every watched library is reported, with no folder.
func (w *watcher) run(ctx context.Context, changed func(watchedFolder)) {
	stopWake := context.AfterFunc(ctx, w.wake)
	defer stopWake()
	w.fdMu.RLock()
	if w.closed || w.fd < 0 {
		w.fdMu.RUnlock()
		return
	}
	fd, wakeR := w.fd, w.wakeR
	w.fdMu.RUnlock()
	poll := []unix.PollFd{
		{Fd: int32(fd), Events: unix.POLLIN},
		{Fd: int32(wakeR), Events: unix.POLLIN},
	}
	buf := make([]byte, 64<<10)
	for ctx.Err() == nil {
		poll[0].Revents, poll[1].Revents = 0, 0
		if n, err := unix.Poll(poll, 500); err != nil && !errors.Is(err, unix.EINTR) {
			return
		} else if n <= 0 || poll[0].Revents == 0 {
			continue
		}
		if ctx.Err() != nil {
			return
		}
		w.fdMu.RLock()
		if w.closed || w.fd < 0 {
			w.fdMu.RUnlock()
			return
		}
		n, err := unix.Read(w.fd, buf)
		w.fdMu.RUnlock()
		if err != nil {
			if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EINTR) {
				continue
			}
			return
		}
		told := map[watchedFolder]bool{}
		for at := 0; at+unix.SizeofInotifyEvent <= n; {
			wd := int32(binary.NativeEndian.Uint32(buf[at:]))
			mask := binary.NativeEndian.Uint32(buf[at+4:])
			at += unix.SizeofInotifyEvent + int(binary.NativeEndian.Uint32(buf[at+12:]))
			w.mu.Lock()
			folder, known := w.folders[wd]
			if mask&unix.IN_IGNORED != 0 {
				delete(w.folders, wd) // the folder is gone, and its watch with it
			}
			if mask&unix.IN_Q_OVERFLOW != 0 {
				for _, each := range w.folders {
					told[watchedFolder{library: each.library}] = true
				}
			}
			w.mu.Unlock()
			if known && mask&unix.IN_IGNORED == 0 {
				told[folder] = true
			}
		}
		for folder := range told {
			if ctx.Err() != nil {
				return
			}
			changed(folder)
		}
	}
}

// networkShare reports whether a folder is on a file system that does not tell of changes
// made from other machines: a network share, or a mount another program provides.
func networkShare(folder string) bool {
	var fs unix.Statfs_t
	if unix.Statfs(folder, &fs) != nil {
		return false
	}
	switch int64(fs.Type) {
	case unix.NFS_SUPER_MAGIC, unix.SMB_SUPER_MAGIC, unix.SMB2_SUPER_MAGIC, unix.CIFS_SUPER_MAGIC, unix.FUSE_SUPER_MAGIC, unix.AFS_SUPER_MAGIC,
		unix.CODA_SUPER_MAGIC, unix.NCP_SUPER_MAGIC, unix.V9FS_MAGIC, unix.CEPH_SUPER_MAGIC:
		return true
	}
	return false
}

// watchesSubfolders: inotify watches one folder at a time.
const watchesSubfolders = false
