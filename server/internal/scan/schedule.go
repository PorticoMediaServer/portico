package scan

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/jobs"
	"github.com/PorticoMediaServer/portico/server/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server/internal/remote"
)

// isNetworkShare wraps networkShare so tests can simulate a NAS mounting after boot.
var isNetworkShare = networkShare

// How scans start by themselves.
const (
	// settle is how often changes seen in watched folders are turned into scans: a change is
	// picked up within about ten seconds, and a burst of changes is one scan.
	settle = 5 * time.Second
	// unwatchedEvery is how often a local folder is scanned that the owner wants watched and
	// that cannot be, and networkEvery the same for a folder on a network share, unless the
	// owner set an interval.
	unwatchedEvery = time.Hour
	networkEvery   = 6 * time.Hour
	// maxWatched is the most folders of one library that are watched. A larger library is
	// scanned on the interval instead.
	maxWatched = 100_000
)

// Run starts scans by themselves until ctx ends, as the owner chose for each library: when
// one of its watched folders changes, when its rescan interval has passed, both or neither;
// and a remote folder when its source is due. Starting the server scans nothing by itself,
// except a library whose interval passed while the server was off.
func (m *Manager) Run(ctx context.Context) {
	w := newWatcher()
	changed := make(chan string, 256)
	var watchDone chan struct{}
	if w != nil {
		watchDone = make(chan struct{})
		go func() {
			defer close(watchDone)
			w.run(ctx, func(folder watchedFolder) {
				m.hear(folder)
				select {
				case changed <- folder.library:
				case <-ctx.Done():
				}
			})
		}()
	}
	m.mu.Lock()
	m.watcher, m.changed = w, changed
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.running = false
		m.watcher = nil
		m.changed = nil
		m.mu.Unlock()
		if watchDone != nil {
			<-watchDone
			w.close()
		}
	}()

	libraries, _ := m.scanner.DB.AllLibraries(ctx)
	for _, lib := range libraries {
		m.rewatch(ctx, lib, true)
	}
	m.mu.Lock()
	m.running = true
	m.mu.Unlock()
	m.startDue(ctx, time.Now())
	dirty := map[string]bool{}
	tick := time.NewTicker(settle)
	defer tick.Stop()
	for n := 1; ; n++ {
		select {
		case <-ctx.Done():
			return
		case library := <-changed:
			dirty[library] = true
			continue
		case <-tick.C:
		}
		m.startPending(ctx)
		if len(dirty) > 0 {
			// A library whose watching was turned off since its folders were watched is left alone.
			libraries, _ := m.scanner.DB.AllLibraries(ctx)
			still := map[string]bool{}
			for _, lib := range libraries {
				// A change heard while a scan of the library is running may be in a folder
				// that scan has already passed: it stays pending until a new scan is queued.
				if dirty[lib.PublicID] && !lib.Options.NoWatch && !m.scheduled(ctx, lib.PublicID) {
					still[lib.PublicID] = true
				}
			}
			dirty = still
		}
		if n%int(time.Minute/settle) == 0 {
			m.startDue(ctx, time.Now())
		}
	}
}

// scheduled asks for a scan nobody asked for. It joins a scan of the library already waiting
// or running, and reports whether a scan that has yet to start is now waiting.
func (m *Manager) scheduled(ctx context.Context, library string) bool {
	// A scan that was cut short twice by the server dying is not started again by itself:
	// it may be what brings the server down. The owner's Scan now starts it afresh.
	if last, err := m.scanner.DB.JobFor(ctx, db.JobScan, library); err == nil && last.State == db.JobFailed && last.Error == jobs.Interrupted {
		return true
	}
	job, err := m.startScan(ctx, library, 0, ScanParams{Scheduled: true})
	if errors.Is(err, ErrScanBusy) {
		return false
	}
	if err != nil && ctx.Err() == nil {
		m.scanner.log().Warn("a scan could not be started by itself", "library", library, "error", err)
	}
	return err != nil || job.State == db.JobWaiting
}

// startDue starts a scan of every library that has a folder due, first re-evaluating
// mountpoint and network-share state so a NAS or drive mounted after boot never leaves
// auto-scans stuck on a dead watch.
func (m *Manager) startDue(ctx context.Context, now time.Time) {
	libraries, err := m.scanner.DB.AllLibraries(ctx)
	if err != nil {
		return
	}
	for _, lib := range libraries {
		m.refreshMountWatch(ctx, lib)
		for _, p := range lib.Paths {
			if m.due(ctx, lib, p, now) {
				if !m.scheduled(ctx, lib.PublicID) {
					m.pend(lib.PublicID, true)
				}
				break
			}
		}
	}
}

// refreshMountWatch re-checks each local root's filesystem type and device/inode so a NAS
// mounted after boot drops its dead inotify watch and switches to interval polling, and a
// local drive mounted after boot gets fresh watches on the mounted filesystem.
func (m *Manager) refreshMountWatch(ctx context.Context, lib db.Library) {
	m.mu.Lock()
	w := m.watcher
	wasWatched, known := m.watched[lib.PublicID]
	prevRoots := m.watchRoots[lib.PublicID]
	m.mu.Unlock()
	if w == nil || !known {
		return
	}
	if lib.Options.NoWatch {
		if wasWatched {
			m.rewatch(ctx, lib, false)
		}
		return
	}
	shouldWatch := len(lib.Paths) > 0
	rootsChanged := false
	for _, p := range lib.Paths {
		if p.RemoteID != 0 || isNetworkShare(p.Path) {
			shouldWatch = false
			break
		}
		realPath, err := libraryfile.ResolveReadPathWith(p.Path, true, m.scanner.DataDir)
		if err != nil {
			shouldWatch = false
			break
		}
		info, err := os.Stat(realPath)
		if err != nil || !info.IsDir() {
			shouldWatch = false
			break
		}
		if id := folderID(info); id != "" && prevRoots[p.Path] != "" && prevRoots[p.Path] != id {
			rootsChanged = true
		}
	}
	if shouldWatch != wasWatched || (wasWatched && rootsChanged) {
		m.rewatch(ctx, lib, false)
	}
}

// FolderSchedule says how a folder of a library on this machine's disks is kept up to date
// by itself: whether it is watched, and how often it is scanned (0 for never). Where the
// owner wants the library watched and it cannot be, the scan every hour, or every six on a
// network share, that stands in is the interval reported. ok is false until the schedule is
// running and the library has been looked at, and for a folder on remote storage, which
// follows its source.
func (m *Manager) FolderSchedule(lib db.Library, p db.LibraryPath) (watched bool, every time.Duration, ok bool) {
	m.mu.Lock()
	watched, known := m.watched[lib.PublicID]
	running := m.running
	m.mu.Unlock()
	netShare := p.RemoteID == 0 && isNetworkShare(p.Path)
	// Nothing is said about a library whose folders have not been looked at for watching
	// yet: "not watched" would be a guess, and a wrong one a moment later.
	watched, ok = watched && !lib.Options.NoWatch && !netShare, running && known && p.RemoteID == 0
	every = time.Duration(lib.Options.RescanMinutes) * time.Minute
	if every == 0 && !watched && !lib.Options.NoWatch {
		if every = unwatchedEvery; netShare {
			every = networkEvery
		}
	}
	return watched, every, ok
}

// due reports whether a folder is due a scan by itself. A local folder follows the library's
// rescan interval. With none set it is never due, with one exception: where the owner wants
// the library watched and its folders cannot be, a scan every hour, or every six on a network
// share, stands in for the watching. A remote folder follows its source.
func (m *Manager) due(ctx context.Context, lib db.Library, p db.LibraryPath, now time.Time) bool {
	if p.LastScanAt == 0 {
		return true // a saved folder addition still needs its first scan, even on Never
	}
	var last time.Time
	if p.LastScanAt != 0 {
		last = time.UnixMilli(p.LastScanAt)
	}
	if p.RemoteID != 0 {
		if m.scanner.Remote == nil {
			return false
		}
		_, every, err := m.scanner.Remote(ctx, p.RemoteID)
		return err == nil && remote.Due(last, every, now)
	}
	m.mu.Lock()
	watched := m.watched[lib.PublicID]
	m.mu.Unlock()
	netShare := isNetworkShare(p.Path)
	if netShare {
		watched = false
	}
	every := time.Duration(lib.Options.RescanMinutes) * time.Minute
	if every == 0 && !watched && !lib.Options.NoWatch {
		if every = unwatchedEvery; netShare {
			every = networkEvery
		}
	}
	return remote.Due(last, every, now)
}

// rewatch watches every folder of a library the last scan stored. A library that is not to
// be watched, has a folder on a network share or on remote storage, has a missing root
// mountpoint, or has more folders than can be watched, is left to its interval.
func (m *Manager) rewatch(ctx context.Context, lib db.Library, first bool) {
	m.mu.Lock()
	w, changed := m.watcher, m.changed
	prevRoots := m.watchRoots[lib.PublicID]
	m.mu.Unlock()
	if w == nil {
		return
	}
	heardLate := false
	watched := !lib.Options.NoWatch && len(lib.Paths) > 0
	roots := map[string]string{}
	rootsChanged := false
	for _, p := range lib.Paths {
		if p.RemoteID != 0 || isNetworkShare(p.Path) {
			watched = false
			break
		}
		realPath, err := libraryfile.ResolveReadPathWith(p.Path, true, m.scanner.DataDir)
		if err != nil {
			watched = false
			break
		}
		info, err := os.Stat(realPath)
		if err != nil || !info.IsDir() {
			watched = false
			break
		}
		if id := folderID(info); id != "" {
			roots[p.Path] = id
			if prevRoots[p.Path] != "" && prevRoots[p.Path] != id {
				rootsChanged = true
			}
		}
	}
	if !watched || rootsChanged {
		w.remove(lib.PublicID)
	}
	if watched {
		// Where one watch covers a folder and everything under it, the library's own folders
		// are all that is watched; elsewhere every folder the last scan stored is.
		var folders []string
		if watchesSubfolders {
			for _, p := range lib.Paths {
				folders = append(folders, p.Path)
			}
		} else {
			stored, err := m.scanner.DB.LibraryDirectories(ctx, lib.ID, maxWatched+1)
			watched = err == nil && len(stored) <= maxWatched
			// The library's own folders are watched from the start, before any scan has
			// stored them, so a new library is watched as soon as it is made.
			for _, p := range lib.Paths {
				folders = append(folders, p.Path)
			}
			folders = append(folders, stored...)
		}
		for _, folder := range folders {
			if !watched {
				break
			}
			var fresh bool
			watched, fresh = w.add(lib.PublicID, folder)
			heardLate = heardLate || fresh
		}
		if !watched {
			w.remove(lib.PublicID)
		}
	}
	if heardLate && watched && !first {
		// A folder watched only from now may have changed since the scan listed it: files
		// still arriving in a folder that is new. One more scan sees them.
		select {
		case changed <- lib.PublicID:
		default:
		}
	}
	m.mu.Lock()
	m.watched[lib.PublicID] = watched
	if watched {
		m.watchRoots[lib.PublicID] = roots
	} else {
		delete(m.watchRoots, lib.PublicID)
	}
	m.mu.Unlock()
}

// emptyTrash removes, from every library that removes missing titles after a number of days,
// the ones whose days are up. It is hourly housekeeping, so that "after 30 days" does not wait
// for the next scan.
func (m *Manager) emptyTrash(ctx context.Context, now time.Time) {
	libraries, err := m.scanner.DB.AllLibraries(ctx)
	if err != nil {
		return
	}
	for _, lib := range libraries {
		if mode := lib.Options.Trash.Mode; mode != "" && mode != db.TrashAfterDays {
			continue
		}
		if cutoff, ok := lib.Options.Trash.Cutoff(now); ok {
			if bad, err := m.scanner.DB.UnavailablePathIDs(ctx, lib.ID); err != nil || len(bad) > 0 {
				continue
			}
			removed, err := m.scanner.DB.EmptyTrashItems(ctx, lib.ID, cutoff)
			if err != nil && ctx.Err() == nil {
				m.scanner.log().Warn("the trash was not emptied", "library", lib.Name, "error", err)
			} else if len(removed) > 0 && m.OnItemsRemoved != nil {
				m.OnItemsRemoved(lib, removed)
			}
		}
	}
}

// NetworkShare reports whether a folder is on a network share or a mount another program
// provides, where this machine is not the only one that can reach the files. The server
// asks it of its data folder at start.
func NetworkShare(folder string) bool { return networkShare(folder) }
