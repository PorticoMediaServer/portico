// Package dvr records Live TV: bookings and series rules, the recorder that takes a tuner for
// each airing and writes it into the one Recorded TV library, and tuner clashes. Only
// internal/db runs SQL; the stream comes from internal/live's shared inputs.
package dvr

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/diskspace"
	"github.com/PorticoMediaServer/portico/server/internal/live"
	"github.com/PorticoMediaServer/portico/server/internal/scan"
)

// Options are the recording settings in force, read from the owner's dvr document.
type Options struct {
	// Folder is where recordings are written: never inside Portico's data folder.
	Folder              string
	PadBefore, PadAfter time.Duration
	// Floor is the free space recording stops before.
	Floor int64
	// StopViewers is the owner's tuner clash choice: false keeps the viewer watching (the
	// default), true stops their stream after a countdown and records.
	StopViewers bool
	Countdown   time.Duration
	// CountdownFloor is the least a viewer is warned for: 10 seconds.
	CountdownFloor time.Duration
	// KeepDays and KeepNewest are the owner's default keep rule for recordings a series rule's
	// own choice does not cover: 0 and 0 keep every recording until it is deleted.
	KeepDays, KeepNewest int
	// Cap, when above 0, is the most the recordings may take together.
	Cap int64
}

// Defaults are the owner's recording settings until changed.
func Defaults(home string) Options {
	return Options{Folder: filepath.Join(home, "Recorded TV"), PadBefore: time.Minute, PadAfter: 3 * time.Minute, Floor: 10 << 30,
		Countdown: 60 * time.Second, CountdownFloor: 10 * time.Second}
}

// Viewers is what the recorder needs of the live sessions: to warn one before its tuner is
// taken, and to end it.
type Viewers interface {
	OnSource(sourceID, exceptChannel int64) []string
	InputsOnSource(sourceID, exceptChannel int64) []live.SourceInput
	Warn(id string, until time.Time, reason string)
	End(id string)
}

type sourceChannel struct {
	sourceID, channelID int64
}

// Service books, records and keeps the recordings.
type Service struct {
	db      *db.DB
	tuners  *live.Tuners
	sources *live.Service
	viewers Viewers
	log     *slog.Logger
	now     func() time.Time
	options func() Options
	scanner *scan.Scanner

	// ScanLibrary, when set, scans the Recorded TV library through the server's real
	// scan.Manager (with Prober, artwork, AfterScan hooks, and filesystem watcher).
	ScanLibrary func(ctx context.Context, lib db.Library) error
	// OnLibraryCreated, when set, is called when Recorded TV is created or gains a folder
	// so the scan manager registers it with the filesystem watcher immediately.
	OnLibraryCreated func(ctx context.Context, lib db.Library)

	// scanMu coalesces concurrent DVR scan requests into at most one active scan plus one
	// queued follow-up scan, preventing scan storms on simultaneous finishes or Keep() prunes.
	scanMu      sync.Mutex
	scanBusy    bool
	scanWaiting []chan error

	// ticking makes one Tick at a time, so one booking is never started twice.
	ticking    sync.Mutex
	mu         sync.Mutex
	stopping   atomic.Bool
	stopCtx    context.Context
	stopCancel context.CancelFunc
	running    map[int64]*running
	warned     map[sourceChannel]time.Time // a source channel input told it will be stopped, and when
	// Deleted is told the title of each recording deleted, so anyone playing it is stopped,
	// whether the owner deleted it or a keep rule did.
	Deleted func(ctx context.Context, itemID int64)
	// OnFinished, when set, is called whenever a recording finishes (recorded, partial, or failed).
	OnFinished func(r db.Recording, state, reason string)
	// busy holds the bookings this run of the server tried and found every tuner taken: one
	// whose time passed without being tried was missed because the server was off.
	busy map[int64]bool
	// again holds the recordings whose source failed before their time was over.
	again map[int64]retry
}

type running struct {
	folder        string
	sourceID      int64
	channelID     int64
	input         *live.Input
	use           *live.Use
	endsAt        time.Time
	stop          context.CancelFunc
	cancelPost    context.CancelFunc
	tunerReleased chan struct{}
	done          chan struct{}
	tunerFreed    atomic.Bool
	byHand        atomic.Bool
	yielded       atomic.Bool
	deleted       atomic.Bool
	serverStop    atomic.Bool
	written       atomic.Int64 // total bytes on disk for this active recording file
	scannedBytes  atomic.Int64 // bytes already accounted for in DB files table
}

// New makes the service; Run starts the recorder.
func New(d *db.DB, tuners *live.Tuners, sources *live.Service, viewers Viewers, log *slog.Logger, now func() time.Time,
	options func() Options) *Service {
	stopCtx, stopCancel := context.WithCancel(context.Background())
	return &Service{db: d, tuners: tuners, sources: sources, viewers: viewers, log: log, now: now, options: options,
		scanner: &scan.Scanner{DB: d}, stopCtx: stopCtx, stopCancel: stopCancel,
		running: map[int64]*running{}, warned: map[sourceChannel]time.Time{}, busy: map[int64]bool{}, again: map[int64]retry{}}
}

// Library is the one Recorded TV library, made with the first booking.
func (s *Service) Library(ctx context.Context) (db.Library, error) {
	folder := s.options().Folder
	id, err := s.db.SettingOrCreate(ctx, "dvr.library", func() string { return "" })
	if err != nil {
		return db.Library{}, err
	}
	if id != "" {
		libraries, err := s.db.AllLibraries(ctx)
		if err != nil {
			return db.Library{}, err
		}
		for _, l := range libraries {
			if l.PublicID == id {
				folders := make([]string, 0, len(l.Paths)+1)
				for _, p := range l.Paths {
					folders = append(folders, p.Path)
					if p.Path == folder {
						return l, nil
					}
				}
				// Keep old recording folders in the one library; the next recording's new
				// folder is added without removing any existing title or personal state.
				folders = append(folders, folder)
				added, _, err := s.db.EditLibrary(ctx, id, db.LibraryEdit{Folders: &folders})
				if err != nil {
					return db.Library{}, err
				}
				if !added {
					return db.Library{}, fmt.Errorf("the recordings folder already belongs to another library")
				}
				updated, err := s.db.AllLibraries(ctx)
				if err != nil {
					return db.Library{}, err
				}
				for _, got := range updated {
					if got.PublicID == id {
						if s.OnLibraryCreated != nil {
							s.OnLibraryCreated(ctx, got)
						}
						return got, nil
					}
				}
				return db.Library{}, db.ErrNotFound
			}
		}
	}
	if err := os.MkdirAll(folder, 0o755); err != nil {
		return db.Library{}, fmt.Errorf("the recordings folder can't be made: %w", err)
	}
	lib, err := s.db.CreateLibrary(ctx, "Recorded TV", db.LibraryShows, "", []string{folder})
	if err != nil {
		return db.Library{}, err
	}
	if err := s.db.SaveSetting(ctx, "dvr.library", lib.PublicID, s.now()); err != nil {
		return lib, err
	}
	if s.OnLibraryCreated != nil {
		s.OnLibraryCreated(ctx, lib)
	}
	return lib, nil
}

// Run records until ctx ends. At start, a recording the server stopped in the middle of
// carries on as Partly recorded, and a booking whose whole time passed while the server was
// off goes to History.
func (s *Service) Run(ctx context.Context) {
	s.Resume(ctx)
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	rulesAt := time.Time{}
	for {
		if s.now().Sub(rulesAt) >= 10*time.Minute {
			rulesAt = s.now()
			if err := s.FollowRules(ctx); err != nil && ctx.Err() == nil {
				s.log.Error("following series rules failed", "error", err)
			}
			s.db.ForgetOldHistory(ctx, s.now())
			s.db.ForgetEndedReminders(ctx, s.now())
			if err := s.Keep(ctx); err != nil && ctx.Err() == nil {
				s.log.Error("applying keep rules failed", "error", err)
			}
		}
		s.Tick(ctx)
		select {
		case <-ctx.Done():
			s.stopAll()
			return
		case <-tick.C:
		}
	}
}

// stopAll stops every active recording and waits for its worker (including any post-recording
// scan) to exit before Run returns, so server shutdown never races with database close or
// background job runner teardown.
func (s *Service) stopAll() {
	if s.stopCancel != nil {
		s.stopCancel()
	}
	for {
		s.mu.Lock()
		s.stopping.Store(true)
		var done []chan struct{}
		for _, run := range s.running {
			run.serverStop.Store(true)
			run.stop()
			if run.cancelPost != nil {
				run.cancelPost()
			}
			done = append(done, run.done)
		}
		s.mu.Unlock()
		if len(done) == 0 {
			return
		}
		for _, ch := range done {
			<-ch
		}
	}
}

// finishRecording records a recording's final state and notifies OnFinished.
func (s *Service) finishRecording(ctx context.Context, r db.Recording, state, reason string, at time.Time) {
	if err := s.db.RecordingFinished(ctx, r.ID, state, reason, at); err != nil {
		return
	}
	s.mu.Lock()
	delete(s.again, r.ID)
	s.mu.Unlock()
	if s.OnFinished != nil && (state == db.RecordingRecorded || state == db.RecordingPartial || state == db.RecordingFailed) {
		s.OnFinished(r, state, reason)
	}
}

// Resume settles what a stop of the server left: see Run.
func (s *Service) Resume(ctx context.Context) {
	upcoming, err := s.db.Upcoming(ctx, s.now().Add(time.Minute))
	if err != nil {
		return
	}
	for _, r := range upcoming {
		end := r.EndsAt.Add(r.PadAfter)
		switch {
		case r.State == db.RecordingScheduled && end.Before(s.now()):
			s.finishRecording(ctx, r, db.RecordingFailed, "The server was off", s.now())
		case r.State == db.RecordingRecording && end.Before(s.now()):
			s.finishRecording(ctx, r, db.RecordingPartial, "The server was restarted", s.now())
		case r.State == db.RecordingRecording:
			s.db.RecordingNote(ctx, r.ID, "The server was restarted", s.now())
		}
	}
}

// Tick starts what is due and ends what has passed. It is safe to call at any time.
func (s *Service) Tick(ctx context.Context) {
	s.ticking.Lock()
	defer s.ticking.Unlock()
	now := s.now()
	upcoming, err := s.db.Upcoming(ctx, now.Add(12*time.Hour))
	if err != nil {
		return
	}
	losers, err := s.Clashes(ctx, upcoming)
	if err != nil {
		return
	}
	for _, r := range upcoming {
		start, end := r.StartsAt.Add(-r.PadBefore), r.EndsAt.Add(r.PadAfter)
		s.mu.Lock()
		_, busy := s.running[r.ID]
		again := s.again[r.ID]
		s.mu.Unlock()
		switch {
		case busy:
		case again.stopped:
			s.settle(ctx, r, "Stopped by hand")
		case start.After(now):
		case r.Choice == "skip":
			s.finishRecording(ctx, r, db.RecordingSkipped, "Skipped", now)
		case !r.InGuide && r.State == db.RecordingScheduled && !end.After(now):
			s.finishRecording(ctx, r, db.RecordingFailed, "No longer in the guide", now)
		case !r.InGuide && r.State == db.RecordingScheduled:
			// The guide no longer lists it: nothing is recorded in its place.
		case !end.After(now):
			s.mu.Lock()
			reason := "The server was off"
			if s.busy[r.ID] {
				reason = "Every tuner was busy"
			}
			delete(s.busy, r.ID)
			s.mu.Unlock()
			if r.State == db.RecordingRecording {
				reason = again.why
			}
			s.settle(ctx, r, reason)
		case again.at.After(now):
			// Its source failed a moment ago.
		case losers[r.ID] && r.State == db.RecordingScheduled:
			// Lost a clash: it waits for a tuner and is partly recorded if one comes free.
			s.mu.Lock()
			s.busy[r.ID] = true
			s.mu.Unlock()
		default:
			s.start(ctx, r, end)
		}
	}
}

// start takes a tuner for a recording and writes the stream until end.
func (s *Service) start(ctx context.Context, r db.Recording, end time.Time) {
	// A worker can finish after Tick reads Upcoming but before it checks the running map.
	// Do not restart that finished row from the tick's older snapshot.
	current, err := s.db.Recording(ctx, r.PublicID)
	if err != nil || current.State != db.RecordingScheduled && current.State != db.RecordingRecording {
		return
	}
	opts := s.options()
	if s.full(ctx, opts.Folder) {
		s.settle(ctx, r, "Space ran out")
		return
	}
	locator, sourceID, tuners, err := s.db.ChannelLocator(ctx, r.ChannelID)
	if err != nil {
		s.cannotStart(ctx, r, "The channel is no longer available")
		return
	}
	address, headers, err := s.address(ctx, sourceID, locator)
	if err != nil {
		s.cannotStart(ctx, r, "The source needs its sign-in again")
		return
	}
	now := s.now()
	inPadBefore := now.Before(r.StartsAt)
	use := &live.Use{Record: true, Name: r.Title}
	in, err := s.tuners.TuneWithHeaders(r.ChannelID, sourceID, tuners, address, headers, use)
	var busy *live.NoTuner
	if errors.As(err, &busy) {
		// PadBefore yields before any active programme's airing: wait for a tuner without
		// preempting viewers or marking the booking busy yet.
		if inPadBefore {
			return
		}
		// During our own actual air time, an active recording in its PadAfter window on
		// the same source yields its tuner cleanly (finishing as recorded, not failed).
		if s.yieldPadAfter(sourceID, r.ChannelID, now) {
			in, err = s.tuners.TuneWithHeaders(r.ChannelID, sourceID, tuners, address, headers, use)
		}
		if errors.As(err, &busy) {
			s.mu.Lock()
			s.busy[r.ID] = true
			s.mu.Unlock()
			s.clash(sourceID, r)
			return
		}
	}
	if err != nil {
		return
	}
	lib, err := s.Library(ctx)
	if err != nil {
		in.Leave(use)
		s.cannotStart(ctx, r, "The recordings folder can't be written")
		return
	}
	dir, name := Layout(r)
	file, err := s.openFile(opts.Folder, dir, name, r)
	if err != nil {
		in.Leave(use)
		s.cannotStart(ctx, r, "The recordings folder can't be written")
		return
	}
	var initialSize int64
	if info, err := file.Stat(); err == nil {
		initialSize = info.Size()
	}
	reason := ""
	if s.now().After(r.StartsAt.Add(time.Minute)) {
		if r.State == db.RecordingScheduled {
			reason = "Started late"
		} else {
			reason = s.failedBefore(r.ID)
		}
	}
	s.db.RecordingStarted(ctx, r.ID, reason, s.now())
	work, cancel := context.WithDeadline(context.WithoutCancel(ctx), end)
	postCtx, cancelPost := context.WithCancel(context.WithoutCancel(ctx))
	run := &running{
		stop:          cancel,
		cancelPost:    cancelPost,
		folder:        opts.Folder,
		sourceID:      sourceID,
		channelID:     r.ChannelID,
		input:         in,
		use:           use,
		endsAt:        r.EndsAt,
		tunerReleased: make(chan struct{}),
		done:          make(chan struct{}),
	}
	run.written.Store(initialSize)
	run.scannedBytes.Store(initialSize)
	s.mu.Lock()
	if s.stopping.Load() {
		s.mu.Unlock()
		cancel()
		cancelPost()
		in.Leave(use)
		file.Close()
		return
	}
	s.running[r.ID] = run
	s.mu.Unlock()
	go func() {
		var releaseOnce sync.Once
		releaseTuner := func() {
			releaseOnce.Do(func() {
				cancel()
				in.Leave(use)
				file.Close()
				run.tunerFreed.Store(true)
				close(run.tunerReleased)
			})
		}
		defer func() {
			releaseTuner()
			cancelPost()
			s.mu.Lock()
			delete(s.running, r.ID)
			s.mu.Unlock()
			close(run.done)
		}()
		title := func(tctx context.Context) {
			if run.deleted.Load() || run.serverStop.Load() || tctx.Err() != nil {
				return
			}
			writtenAtScan := run.written.Load()
			if err := s.scanLibrary(tctx, lib); err != nil {
				if !run.deleted.Load() && tctx.Err() == nil {
					s.log.Warn("scanning Recorded TV failed", "error", err)
				}
				return
			}
			if run.deleted.Load() {
				return
			}
			run.scannedBytes.Store(writtenAtScan)
			item, err := s.db.ItemForFile(tctx, lib.ID, dir, name)
			if err != nil {
				if !run.deleted.Load() && tctx.Err() == nil {
					s.log.Warn("the scan made no title of a recording", "file", name, "error", err)
				}
				return
			}
			if run.deleted.Load() {
				return
			}
			s.db.RecordingTitle(context.WithoutCancel(tctx), r.ID, item)
		}
		// The title appears a moment after recording begins, so it can be watched from its start.
		initialTitleDone := make(chan struct{})
		go func() {
			defer close(initialTitleDone)
			timer := time.NewTimer(3 * time.Second)
			defer timer.Stop()
			select {
			case <-work.Done():
			case <-timer.C:
				title(work)
			}
		}()
		var sessionBytes atomic.Int64
		rc := &roomCheck{
			w:       file,
			full:    func() bool { return s.full(context.WithoutCancel(ctx), run.folder) },
			onWrite: func(n int64) { sessionBytes.Add(n); run.written.Add(n) },
		}
		err := in.Read(work, time.Time{}, rc)
		inStopped := in.Stopped()
		state, why := db.RecordingRecorded, ""
		current, _ := s.db.Recording(context.WithoutCancel(ctx), r.PublicID)
		serverStopping, sourceFailed := false, false
		switch {
		case errors.Is(err, errNoRoom):
			state, why = db.RecordingPartial, "Space ran out"
		case run.byHand.Load():
			state, why = db.RecordingPartial, "Stopped by hand"
		case run.yielded.Load():
			// Own programme finished; PadAfter yielded cleanly to the next scheduled programme.
			if current.Reason != "" {
				state = db.RecordingPartial
			}
		case errors.Is(err, context.DeadlineExceeded) || work.Err() == context.DeadlineExceeded:
			if current.Reason != "" {
				state = db.RecordingPartial
			}
		case ctx.Err() != nil || run.serverStop.Load():
			serverStopping = true
		case errors.Is(err, live.ErrNoTuner) || errors.Is(inStopped, live.ErrNoTuner):
			state, why, sourceFailed = db.RecordingPartial, "Every tuner was busy", true
		default:
			state, why, sourceFailed = db.RecordingPartial, "The source stopped", true
		}
		file.Sync()
		info, statErr := file.Stat()
		// Release the tuner and close the file before running the serialized library scan
		// so back-to-back recordings (yieldPadAfter) acquire the tuner immediately.
		releaseTuner()
		<-initialTitleDone
		if serverStopping || run.serverStop.Load() || run.deleted.Load() {
			return // server stopping (restart marks partial) or deleted by user
		}
		if sourceFailed && s.now().Before(end) {
			if sessionBytes.Load() > 0 {
				title(postCtx) // what there is can be watched meanwhile
			}
			s.retryLater(postCtx, r, run, why, sessionBytes.Load() > 0)
			return
		}
		if statErr == nil && info.Size() == 0 {
			// Nothing came: there is nothing to play, so it fails and leaves no title behind.
			s.discardEmpty(postCtx, r, why)
			return
		}
		if sessionBytes.Load() == 0 {
			// Stream stalled and delivered zero bytes across this entire recording window.
			if state == db.RecordingRecorded {
				state = db.RecordingPartial
			}
			if why == "" {
				why = "Nothing came from the source"
			}
		}
		title(postCtx)
		if run.deleted.Load() {
			return
		}
		s.finishRecording(postCtx, r, state, why, s.now())
	}()
}

// yieldPadAfter stops one active recording on sourceID (different channel) that has already
// passed its own EndsAt and is only recording PadAfter padding, waiting briefly for its
// tuner to be released so the next scheduled programme can start on time. One whose channel
// someone else is on too would lose its padding without freeing the tuner.
func (s *Service) yieldPadAfter(sourceID, exceptChannel int64, now time.Time) bool {
	s.mu.Lock()
	var candidate *running
	for _, run := range s.running {
		if run.tunerFreed.Load() {
			continue
		}
		if run.sourceID == sourceID && run.channelID != exceptChannel && !now.Before(run.endsAt) && run.input.OnlyFor(run.use) {
			if candidate == nil || run.endsAt.Before(candidate.endsAt) {
				candidate = run
			}
		}
	}
	s.mu.Unlock()
	if candidate == nil {
		return false
	}
	candidate.yielded.Store(true)
	candidate.stop()
	select {
	case <-candidate.tunerReleased:
	case <-time.After(2 * time.Second):
	}
	return true
}

// ActiveUnscannedBytes returns bytes written by currently active recordings that have not
// yet been accounted for in the Recorded TV library's scanned file sizes.
func (s *Service) ActiveUnscannedBytes() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	var total int64
	for _, run := range s.running {
		if delta := run.written.Load() - run.scannedBytes.Load(); delta > 0 {
			total += delta
		}
	}
	return total
}

// full says recording must stop: the recordings folder's disk is below the owner's free-space
// floor, or the recordings (including live active recording growth) have reached the cap.
func (s *Service) full(ctx context.Context, folder string) bool {
	opts := s.options()
	if !diskspace.Room(folder, opts.Floor) {
		return true
	}
	if opts.Cap > 0 {
		lib, err := s.Library(ctx)
		if err != nil {
			return true
		}
		used, err := s.db.RecordedBytes(ctx, lib.ID)
		return err != nil || used+s.ActiveUnscannedBytes() >= opts.Cap
	}
	return false
}

var errNoRoom = errors.New("space ran out")

// roomCheck writes a recording and checks for room every 64 MB and every two seconds, so a
// recording stops before the disk falls below the floor rather than filling it.
type roomCheck struct {
	w       io.Writer
	full    func() bool
	onWrite func(int64)
	written int64
	checked time.Time
}

func (c *roomCheck) Write(p []byte) (int, error) {
	if c.written >= 64<<20 || time.Since(c.checked) >= 2*time.Second {
		c.written, c.checked = 0, time.Now()
		if c.full() {
			return 0, errNoRoom
		}
	}
	n, err := c.w.Write(p)
	if n > 0 {
		c.written += int64(n)
		if c.onWrite != nil {
			c.onWrite(int64(n))
		}
	}
	return n, err
}

func (s *Service) address(ctx context.Context, sourceID int64, locator string) (string, live.StreamHeaders, error) {
	src, err := s.db.LiveSourceByID(ctx, sourceID)
	if err != nil {
		return "", live.StreamHeaders{}, err
	}
	var cfg live.LiveSourceConfig
	json.Unmarshal([]byte(src.Config), &cfg)
	var signIn live.LiveSignIn
	if src.Kind == "xtream" {
		if signIn, err = s.sources.SignIn(src.PublicID, src.Secret); err != nil {
			return "", live.StreamHeaders{}, err
		}
	}
	return live.StreamAddressWithHeaders(src.Kind, cfg, signIn, locator)
}

// openFile opens the recording's file to add to (after a restart it carries on in the same
// file) and writes the guide's details beside it, where the scanner reads them.
func (s *Service) openFile(folder, dir, name string, r db.Recording) (*os.File, error) {
	path := filepath.Join(folder, filepath.FromSlash(dir))
	if err := os.MkdirAll(path, 0o755); err != nil {
		return nil, err
	}
	// The show's own details beside its folder, so the show carries the guide's rating too and
	// a profile that hides unrated titles is treated as for any rated show.
	show := filepath.Join(folder, filepath.FromSlash(strings.Split(dir, "/")[0]), "tvshow.nfo")
	if _, err := os.Stat(show); errors.Is(err, os.ErrNotExist) {
		os.WriteFile(show, []byte(ShowNFO(r)), 0o644)
	}
	nfo := filepath.Join(path, strings.TrimSuffix(name, ".ts")+".nfo")
	if _, err := os.Stat(nfo); errors.Is(err, os.ErrNotExist) {
		os.WriteFile(nfo, []byte(NFO(r)), 0o644)
	}
	return os.OpenFile(filepath.Join(path, name), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
}

// clash is a recording that found every tuner busy: with the owner's choice to stop a viewer,
// only the viewers of the single oldest input on the source are warned together and stopped
// when the countdown ends, freeing the exact 1 tuner needed while other channels stay live.
func (s *Service) clash(sourceID int64, r db.Recording) {
	opts := s.options()
	if !opts.StopViewers || s.viewers == nil {
		return // the viewer keeps watching; the recording starts as soon as a tuner is free
	}
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	inputs := s.freeable(s.viewers.InputsOnSource(sourceID, r.ChannelID), now)
	activeChannels := make(map[int64]bool, len(inputs))
	for _, in := range inputs {
		activeChannels[in.ChannelID] = true
	}
	for key := range s.warned {
		if key.sourceID == sourceID && !activeChannels[key.channelID] {
			delete(s.warned, key) // stopped or gone meanwhile
		}
	}
	if len(inputs) == 0 {
		return
	}
	// Stick to an already-warned input on this source so a newly joining viewer or
	// another channel never resets the countdown; otherwise target the single oldest input.
	target := inputs[0]
	for _, in := range inputs {
		if _, ok := s.warned[sourceChannel{sourceID: sourceID, channelID: in.ChannelID}]; ok {
			target = in
			break
		}
	}
	key := sourceChannel{sourceID: sourceID, channelID: target.ChannelID}
	reason := "This stream will stop so that " + r.Title + " can be recorded."
	if at, ok := s.warned[key]; ok {
		if !now.Before(at) {
			delete(s.warned, key)
			for _, id := range target.Viewings {
				s.viewers.End(id)
			}
			return
		}
		// Inform any viewer that joined this input after the warning started without resetting at.
		for _, id := range target.Viewings {
			s.viewers.Warn(id, at, reason)
		}
		return
	}
	wait := max(min(opts.Countdown, r.EndsAt.Sub(now)), opts.CountdownFloor)
	deadline := now.Add(wait)
	s.warned[key] = deadline
	for _, id := range target.Viewings {
		s.viewers.Warn(id, deadline, reason)
	}
}

// Stop ends a recording by hand; what was captured is kept. One waiting for its source ends
// at the next tick.
func (s *Service) Stop(id int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.running[id]
	if run != nil {
		run.byHand.Store(true)
		run.stop()
	}
	if again, waiting := s.again[id]; waiting || run == nil {
		again.stopped = true
		s.again[id] = again
	}
}

// Recording says whether a recording is being written now.
func (s *Service) Recording(id int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.running[id] != nil
}

// ActiveCount returns the number of recordings currently being written.
func (s *Service) ActiveCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.running)
}

// Layout is where a recording is written, so another tool reads it too: a folder per show
// with season folders, and the date in the name where the guide gives no episode number. Each
// airing has its own file: the name ends with when and on which channel it aired, worked out
// from the booking alone so a restart finds the same file. Each part of a name is cut to fit
// what a disk accepts.
func Layout(r db.Recording) (dir, name string) {
	show := clean(r.Title)
	channel := clean(r.ChannelName)
	if r.ChannelName == "" {
		channel = fmt.Sprintf("channel %d", r.ChannelID)
	}
	aired := r.StartsAt.Format("2006-01-02 15.04") + " " + cut(channel, 40) + fmt.Sprintf(" %d", r.ChannelID)
	if r.Season != nil && r.Episode != nil {
		name = fmt.Sprintf("%s - S%02dE%02d", cut(show, 100), *r.Season, *r.Episode)
		if r.EpisodeTitle != "" {
			name += " - " + cut(clean(r.EpisodeTitle), 60)
		}
		return fmt.Sprintf("%s/Season %02d", cut(show, 200), *r.Season), name + " - " + aired + ".ts"
	}
	return cut(show, 200), cut(show, 160) + " - " + aired + ".ts"
}

// cut shortens text to at most n bytes, on a character boundary.
func cut(text string, n int) string {
	if len(text) <= n {
		return text
	}
	for n > 0 && !utf8.RuneStart(text[n]) {
		n--
	}
	return strings.TrimRight(text[:n], " .")
}

func clean(s string) string {
	s = strings.Map(func(r rune) rune {
		if strings.ContainsRune(`/\:*?"<>|`, r) || r < 32 {
			return '-'
		}
		return r
	}, s)
	s = strings.Trim(s, " .")
	if s == "" {
		return "Recording"
	}
	// Names Windows keeps for devices, as a whole name or before a dot, cannot be files there.
	stem, _, _ := strings.Cut(strings.ToUpper(s), ".")
	switch stem {
	case "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		s = "_" + s
	}
	return s
}

// ShowNFO is a show's own details, written once in its folder: its title and the guide's rating.
func ShowNFO(r db.Recording) string {
	esc := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace
	return "<tvshow><title>" + esc(r.Title) + "</title><mpaa>" + esc(r.Rating) + "</mpaa></tvshow>\n"
}

// NFO is the guide's details in the form the scanner reads beside a file.
func NFO(r db.Recording) string {
	esc := func(s string) string {
		return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
	}
	if r.Season != nil && r.Episode != nil {
		title := r.EpisodeTitle
		if title == "" {
			title = fmt.Sprintf("Episode %d", *r.Episode)
		}
		return fmt.Sprintf("<episodedetails><title>%s</title><showtitle>%s</showtitle><season>%d</season><episode>%d</episode>"+
			"<plot>%s</plot><aired>%s</aired><mpaa>%s</mpaa></episodedetails>\n",
			esc(title), esc(r.Title), *r.Season, *r.Episode, esc(r.Details), r.StartsAt.Format("2006-01-02"), esc(r.Rating))
	}
	return fmt.Sprintf("<episodedetails><title>%s</title><showtitle>%s</showtitle>"+
		"<plot>%s</plot><aired>%s</aired><mpaa>%s</mpaa></episodedetails>\n",
		esc(r.Title+" "+r.StartsAt.Format("2006-01-02 15.04")), esc(r.Title), esc(r.Details), r.StartsAt.Format("2006-01-02"), esc(r.Rating))
}

// Clashes works out which upcoming recordings lose a tuner: on each source, wherever more
// airings overlap than it has tuners, the winners are a person's "Record this instead",
// then single bookings before series rules, the higher priority, the earlier start and the
// booking made first. Start early and finish late give way before any programme's own time.
func (s *Service) Clashes(ctx context.Context, upcoming []db.Recording) (map[int64]bool, error) {
	clashes, err := s.ClashDetails(ctx, upcoming)
	losers := make(map[int64]bool, len(clashes))
	for id := range clashes {
		losers[id] = true
	}
	return losers, err
}

// Clash is why a recording loses a tuner: how many tuners its source has, and the recordings
// that hold them during its time.
type Clash struct {
	Tuners int
	Using  []db.Recording
}

// ClashDetails is Clashes with, for each recording that loses, what it loses to.
func (s *Service) ClashDetails(ctx context.Context, upcoming []db.Recording) (map[int64]Clash, error) {
	type airing struct {
		r      db.Recording
		source int64
		tuners int
	}
	bySource := map[int64][]airing{}
	for _, r := range upcoming {
		if r.Choice == "skip" {
			continue
		}
		_, source, tuners, err := s.db.ChannelLocator(ctx, r.ChannelID)
		if err != nil {
			continue
		}
		bySource[source] = append(bySource[source], airing{r, source, tuners})
	}
	losers := map[int64]Clash{}
	for _, list := range bySource {
		sort.SliceStable(list, func(i, j int) bool {
			a, b := list[i].r, list[j].r
			switch {
			case (a.Choice == "record") != (b.Choice == "record"):
				return a.Choice == "record"
			case (a.RuleID == 0) != (b.RuleID == 0):
				return a.RuleID == 0
			case a.Priority != b.Priority:
				return a.Priority > b.Priority
			case !a.StartsAt.Equal(b.StartsAt):
				return a.StartsAt.Before(b.StartsAt)
			}
			return a.CreatedAt.Before(b.CreatedAt)
		})
		var winners []db.Recording
		for _, a := range list {
			if inUse(winners, a.r) >= max(a.tuners, 1) {
				var using []db.Recording
				for _, w := range winners {
					if w.StartsAt.Before(a.r.EndsAt) && a.r.StartsAt.Before(w.EndsAt) && w.ChannelID != a.r.ChannelID {
						using = append(using, w)
					}
				}
				losers[a.r.ID] = Clash{Tuners: max(a.tuners, 1), Using: using}
				continue
			}
			winners = append(winners, a.r)
		}
	}
	return losers, nil
}

// inUse is the most tuners the winners use at once during a booking's own time, not counting
// its channel: one channel is one tuner however many of its programmes are booked. The most
// is reached at the booking's start or at a winner's start within it. Padding gives way.
func inUse(winners []db.Recording, a db.Recording) int {
	moments := []time.Time{a.StartsAt}
	for _, w := range winners {
		if w.StartsAt.After(a.StartsAt) && w.StartsAt.Before(a.EndsAt) {
			moments = append(moments, w.StartsAt)
		}
	}
	most := 0
	for _, at := range moments {
		channels := map[int64]bool{}
		for _, w := range winners {
			if !w.StartsAt.After(at) && at.Before(w.EndsAt) && w.ChannelID != a.ChannelID {
				channels[w.ChannelID] = true
			}
		}
		most = max(most, len(channels))
	}
	return most
}

// FollowRules books, for every rule that is not paused, each airing in the next two weeks of
// the guide that it asks for and has not been recorded.
func (s *Service) FollowRules(ctx context.Context) error {
	rules, err := s.db.Rules(ctx, 0)
	if err != nil {
		return err
	}
	now := s.now()
	if err := s.follow(ctx, now); err != nil {
		return err
	}
	for _, rule := range rules {
		if rule.Paused {
			continue
		}
		if err := s.followRule(ctx, rule, now); err != nil {
			return err
		}
	}
	return nil
}
