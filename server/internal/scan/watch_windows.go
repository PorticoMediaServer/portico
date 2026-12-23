//go:build windows

package scan

import (
	"context"
	"encoding/binary"
	"errors"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/sys/windows"
)

// watcher hears of changes in folders through Windows (ReadDirectoryChangesW), which watches
// a folder with everything under it: one watch for each top folder, however many folders are
// inside. It says which folder changed, not what: the scan finds that out.
type watchedTop struct {
	library string
	handle  windows.Handle
}

type watcher struct {
	mu      sync.Mutex
	closed  bool
	tops    map[string]watchedTop // the folders watched, each with everything under it
	changes chan watchedFolder
	stopped chan struct{} // closed with the watcher
}

// What counts as a change: a file or folder made, removed or renamed, or a file's last-written
// time moving, which it does when writing to it ends.
const watchMask = windows.FILE_NOTIFY_CHANGE_FILE_NAME | windows.FILE_NOTIFY_CHANGE_DIR_NAME | windows.FILE_NOTIFY_CHANGE_LAST_WRITE

func newWatcher() *watcher {
	return &watcher{tops: map[string]watchedTop{}, changes: make(chan watchedFolder, 256), stopped: make(chan struct{})}
}

func (w *watcher) close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	w.closed = true
	close(w.stopped)
	for _, entry := range w.tops {
		windows.CancelIoEx(entry.handle, nil)
		windows.CloseHandle(entry.handle)
	}
	w.tops = map[string]watchedTop{}
}

func (w *watcher) remove(library string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	for folder, entry := range w.tops {
		if entry.library == library {
			windows.CancelIoEx(entry.handle, nil)
			windows.CloseHandle(entry.handle)
			delete(w.tops, folder)
		}
	}
}

// add watches one folder for a library. A folder inside one already watched needs nothing,
// which is why a library's folders are given top first. ok is false when the folder cannot
// be watched; a folder that is gone is not a failure. fresh says a watch was started.
func (w *watcher) add(library, folder string) (ok, fresh bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return false, false
	}
	for top := range w.tops {
		if insideOrSame(folder, top) {
			return true, false
		}
	}
	name, err := windows.UTF16PtrFromString(folder)
	if err != nil {
		return false, false
	}
	handle, err := windows.CreateFile(name, windows.FILE_LIST_DIRECTORY, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND), false
	}
	w.tops[folder] = watchedTop{library: library, handle: handle}
	go w.follow(library, folder, handle)
	return true, true
}

// follow reports the library each time Windows says something under the folder changed, until
// the watch is closed or the folder goes away.
func (w *watcher) follow(library, folder string, handle windows.Handle) {
	buf := make([]byte, 64<<10)
	for {
		var n uint32
		// Each call waits for the next changes. One that comes back with nothing (more changed
		// than the buffer holds) is a change somewhere under the folder.
		if err := windows.ReadDirectoryChanges(handle, &buf[0], uint32(len(buf)), true, watchMask, &n, nil, 0); err != nil {
			w.mu.Lock()
			if w.tops[folder].handle == handle {
				windows.CloseHandle(handle)
				delete(w.tops, folder)
			}
			w.mu.Unlock()
			return
		}
		for path := range changedFolders(folder, buf[:n]) {
			select {
			case w.changes <- watchedFolder{library, path}:
			case <-w.stopped:
				return
			}
		}
	}
}

// changedFolders are the folders that hold the entries one report names, or "" for a report
// with no entries.
func changedFolders(top string, report []byte) map[string]bool {
	out := map[string]bool{}
	for at := 0; at+12 <= len(report); {
		next := binary.LittleEndian.Uint32(report[at:])
		size := int(binary.LittleEndian.Uint32(report[at+8:]))
		if at+12+size > len(report) {
			break
		}
		name := make([]uint16, size/2)
		for i := range name {
			name[i] = binary.LittleEndian.Uint16(report[at+12+2*i:])
		}
		out[filepath.Dir(filepath.Join(top, windows.UTF16ToString(name)))] = true
		if next == 0 {
			break
		}
		at += int(next)
	}
	if len(out) == 0 {
		out[""] = true
	}
	return out
}

// run calls changed with the folder of every change until ctx ends.
func (w *watcher) run(ctx context.Context, changed func(watchedFolder)) {
	for {
		select {
		case <-ctx.Done():
			return
		case folder := <-w.changes:
			changed(folder)
		}
	}
}

// insideOrSame reports whether a folder is another folder or inside it. Windows paths are
// compared without regard to case.
func insideOrSame(folder, top string) bool {
	rel, err := filepath.Rel(strings.ToLower(top), strings.ToLower(folder))
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// networkShare reports whether a folder is on a network share, where Windows does not tell
// of every change made from other machines.
func networkShare(folder string) bool {
	if strings.HasPrefix(folder, `\\`) {
		return true
	}
	root, err := windows.UTF16PtrFromString(filepath.VolumeName(folder) + `\`)
	return err == nil && windows.GetDriveType(root) == windows.DRIVE_REMOTE
}

// watchesSubfolders: ReadDirectoryChangesW watches a folder with everything under it.
const watchesSubfolders = true
