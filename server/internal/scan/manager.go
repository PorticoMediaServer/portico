package scan

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/jobs"
)

// Manager is the library work that runs as jobs: scans and library removals, one at a time
// in the order they were asked for. What a scan has counted so far is kept here, in memory.
type Manager struct {
	scanner *Scanner
	jobs    *jobs.Runner

	mu         sync.Mutex
	stats      map[string]Stats             // by library, for the scan running or last run since the server started
	watcher    *watcher                     // set while Run is going, where folders can be watched
	changed    chan string                  // libraries with a change to look at, while Run is going
	watched    map[string]bool              // the libraries whose every folder is watched
	watchRoots map[string]map[string]string // library -> root path -> folderID (dev:ino) at watch time
	running    bool                         // Run is going: what is watched is known
	heard      map[string]map[string]bool   // library -> folders a change was heard in that no scan has listed since
	pending    map[string]bool              // library scans not covered by the active job; true follows schedules

	// AfterScan, when set, is called with a library's public id after a scan of it ends
	// without error: what the scan found is then looked up.
	// startedAt is when the scan started: what it added was added since.
	AfterScan func(ctx context.Context, library string, startedAt time.Time)
	// OnScanStart, when set, is called as a library scan begins.
	OnScanStart func(lib db.Library, params ScanParams)
	// OnScanFinish, when set, is called after a library scan finishes without error.
	OnScanFinish func(ctx context.Context, lib db.Library, stats Stats, took time.Duration)
	// OnItemsRemoved, when set, is called when scheduled trash cleanup removes missing titles.
	OnItemsRemoved func(lib db.Library, items []db.RemovedItem)
}

// library is the lane scans and library removals share, so that a library is never removed
// under a scan of it.
const library = "library"

// NewManager registers the scan kinds with the job runner. A scan is the owner's to start
// (Scan now, Scan all files); removing a library is started only by its own route, which
// asks for the library's name first.
func NewManager(runner *jobs.Runner, scanner *Scanner) *Manager {
	m := &Manager{scanner: scanner, jobs: runner, stats: map[string]Stats{}, watched: map[string]bool{}, watchRoots: map[string]map[string]string{}, pending: map[string]bool{}}
	exists := func(ctx context.Context, req jobs.Request) error {
		_, err := m.library(ctx, req.Target.Library)
		return err
	}
	runner.Register(jobs.Kind{Name: db.JobScan, Access: jobs.Owner, Lane: library, Check: exists, Run: m.scan})
	runner.Register(jobs.Kind{Name: db.JobDeleteLibrary, Access: jobs.Internal, Lane: library, Check: exists,
		Run: func(ctx context.Context, work jobs.Work) error {
			lib, err := m.library(ctx, work.Target.Library)
			if errors.Is(err, db.ErrNotFound) {
				return nil // already removed
			}
			if err != nil {
				return err
			}
			return scanner.DB.DeleteLibrary(ctx, lib.ID)
		}})
	runner.Tidy("library trash", time.Hour, func(ctx context.Context) error {
		m.emptyTrash(ctx, time.Now())
		return nil
	})
	return m
}

// ScanParams are the parameters of a scan job.
type ScanParams struct {
	// Folder restricts this scan to one current library membership (SourceID 0 is local).
	Folder *db.RemoteFolder `json:"folder,omitempty"`
	// AllFiles reads every file again, changed or not.
	AllFiles bool `json:"allFiles,omitempty"`
	// Scheduled says the scan started by itself: a remote folder is listed only when its
	// source is due.
	Scheduled bool `json:"scheduled,omitempty"`
}

// ErrScanBusy means the active scan does not cover the folder just requested.
var ErrScanBusy = errors.New("another folder is being scanned")

// Scan asks for a scan of a library. An active whole-library scan is joined; a folder-only
// scan returns ErrScanBusy because it cannot cover the whole request.
// With all set, the scan reads every file again, changed or not.
func (m *Manager) Scan(ctx context.Context, libraryID string, ownerID int64, all bool) (db.Job, error) {
	return m.startScan(ctx, libraryID, ownerID, ScanParams{AllFiles: all})
}

// ScanFolder scans only this membership, retaining its path/source rather than a reusable row id.
func (m *Manager) ScanFolder(ctx context.Context, libraryID string, ownerID int64, all bool, folder db.LibraryPath) (db.Job, error) {
	return m.startScan(ctx, libraryID, ownerID, ScanParams{AllFiles: all, Folder: &db.RemoteFolder{SourceID: folder.RemoteID, Path: folder.Path}})
}

func (m *Manager) startScan(ctx context.Context, libraryID string, ownerID int64, ask ScanParams) (db.Job, error) {
	// A library asked about for the first time (it was just made) is watched before its
	// first scan starts, so what its settings say about watching is true from the first answer
	// and nothing that lands during that scan goes unheard.
	m.mu.Lock()
	_, known := m.watched[libraryID]
	running := m.running
	m.mu.Unlock()
	if running && !known {
		if lib, err := m.library(ctx, libraryID); err == nil {
			m.rewatch(ctx, lib, true)
		}
	}
	params, _ := json.Marshal(ask)
	job, err := m.jobs.Start(ctx, db.JobScan, jobs.Request{Target: jobs.Target{Library: libraryID}, Params: params, UserID: ownerID})
	if err != nil {
		return job, err
	}
	// Start atomically joins any active library scan. Check the returned job, rather than
	// checking before Start and racing another request for a different folder.
	var active jobs.Request
	var scope ScanParams
	if err := json.Unmarshal([]byte(job.Payload), &active); err != nil {
		return job, err
	}
	if len(active.Params) > 0 {
		if err := json.Unmarshal(active.Params, &scope); err != nil {
			return job, err
		}
	}
	if scope.Folder != nil && (ask.Folder == nil || *scope.Folder != *ask.Folder) {
		return db.Job{}, ErrScanBusy
	}
	if ask.AllFiles && !scope.AllFiles {
		return db.Job{}, ErrScanBusy
	}
	return job, nil
}

// DeleteLibrary asks for a library to be removed, after stopping its scan.
func (m *Manager) DeleteLibrary(ctx context.Context, libraryID string, ownerID int64) (db.Job, error) {
	if scan, err := m.scanner.DB.JobFor(ctx, db.JobScan, libraryID); err == nil {
		if err := m.jobs.Cancel(ctx, scan); err != nil {
			return db.Job{}, err
		}
	}
	return m.jobs.Start(ctx, db.JobDeleteLibrary, jobs.Request{Target: jobs.Target{Library: libraryID}, UserID: ownerID})
}

// Cancel stops a job. Everything a scan stored so far is kept.
func (m *Manager) Cancel(ctx context.Context, job db.Job) error { return m.jobs.Cancel(ctx, job) }

// Stats is what the scan of a library has counted: the one running, or the last one since
// the server started.
func (m *Manager) Stats(libraryID string) (Stats, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	stats, ok := m.stats[libraryID]
	return stats, ok
}

func (m *Manager) library(ctx context.Context, publicID string) (db.Library, error) {
	libraries, err := m.scanner.DB.AllLibraries(ctx)
	if err != nil {
		return db.Library{}, err
	}
	for _, lib := range libraries {
		if lib.PublicID == publicID && publicID != "" {
			return lib, nil
		}
	}
	return db.Library{}, db.ErrNotFound
}

// maxHeard is the most changed folders of one library remembered one by one. Past it every
// folder is listed.
const maxHeard = 10_000

// hear remembers the folder a change was heard in until a scan has listed it.
func (m *Manager) hear(f watchedFolder) {
	m.mu.Lock()
	defer m.mu.Unlock()
	folders := m.heard[f.library]
	if folders == nil || len(folders) >= maxHeard {
		if m.heard == nil {
			m.heard = map[string]map[string]bool{}
		}
		if len(folders) >= maxHeard {
			f.path = ""
		}
		folders = map[string]bool{}
		m.heard[f.library] = folders
	}
	if !folders[""] {
		folders[f.path] = true
	}
}

// takeHeard hands a scan the folders changes were heard in. One heard from now on is for the
// scan after it.
func (m *Manager) takeHeard(library string) map[string]bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	heard := m.heard[library]
	delete(m.heard, library)
	return heard
}

func (m *Manager) scan(ctx context.Context, work jobs.Work) error {
	lib, err := m.library(ctx, work.Target.Library)
	if errors.Is(err, db.ErrNotFound) {
		return nil // removed since the scan was asked for
	}
	if err != nil {
		return err
	}
	var params ScanParams
	if len(work.Params) > 0 {
		if err := json.Unmarshal(work.Params, &params); err != nil {
			return err
		}
	}
	scanner := *m.scanner
	scanner.Scheduled, scanner.AllFiles = params.Scheduled, params.AllFiles
	if params.Folder != nil {
		for _, path := range lib.Paths {
			if path.Path == params.Folder.Path && path.RemoteID == params.Folder.SourceID {
				scanner.OnlyPathID = path.ID
				break
			}
		}
		if scanner.OnlyPathID == 0 {
			return db.ErrNotFound
		}
	}
	if params.AllFiles {
		if err := m.scanner.DB.ForgetFolderProbes(ctx, lib.ID, scanner.OnlyPathID); err != nil {
			return err
		}
	}
	// A new scan starts from nothing: the last one's counts and file are not this one's.
	m.mu.Lock()
	m.stats[lib.PublicID] = Stats{}
	m.mu.Unlock()
	scanner.Progress = func(stats Stats) {
		m.mu.Lock()
		m.stats[lib.PublicID] = stats
		m.mu.Unlock()
		work.Progress(int64(stats.Files), 0)
	}
	if params.Folder == nil {
		scanner.Heard = m.takeHeard(lib.PublicID)
	}
	started := time.Now()
	if m.OnScanStart != nil {
		m.OnScanStart(lib, params)
	}
	stats, err := scanner.Scan(ctx, lib)
	m.mu.Lock()
	m.stats[lib.PublicID] = stats
	m.mu.Unlock()
	if err != nil {
		// Not every folder was reached: the next scan looks in them all again.
		for folder := range scanner.Heard {
			m.hear(watchedFolder{lib.PublicID, folder})
		}
	}
	if errors.Is(err, context.Canceled) {
		return nil
	}
	if err == nil {
		// Folders the scan found are watched from now on.
		m.rewatch(ctx, lib, false)
		if m.OnScanFinish != nil {
			m.OnScanFinish(ctx, lib, stats, time.Since(started))
		}
		if m.AfterScan != nil {
			m.AfterScan(ctx, lib.PublicID, started)
		}
	}
	return err
}
