package api

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/dvr"
	"github.com/PorticoMediaServer/portico/server-next/internal/librarychannels"
	"github.com/PorticoMediaServer/portico/server-next/internal/live"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
)

// liveTVArea is what Live TV and DVR (area 11) keeps on the server. Add this area's fields here and its start-up
// to startLiveTV, in this file, so that building the area never edits server.go.
type liveTVArea struct {
	// channels builds Library Channel schedules and says what is on. See library_channels.go.
	channels *librarychannels.Service
	// sources refreshes Live TV sources. See live_sources.go.
	sources *live.Service
	// liveContext lives as long as the server, for work a request starts and does not wait for.
	liveContext context.Context
	// tuners runs each channel's shared input, and viewings the live sessions on them.
	tuners   *live.Tuners
	viewings *live.Viewings
	// liveHLS makes HLS of a channel for a device that cannot play its MPEG-TS as it is (the
	// media engine); nil plays every channel as the source sends it.
	liveHLS atomic.Pointer[liveHLSHolder]
	// liveFloors tracks the earliest buffer timestamp each HLS viewing was started with so a
	// restriction tightening that raises the rating floor invalidates pre-floor HLS playlists.
	liveFloorsMu sync.Mutex
	liveFloors   map[string]time.Time
	// recorder records Live TV; dvrOptions are the owner's current settings. See dvr.go.
	recorder *dvr.Service
	dvrNow   atomic.Pointer[dvr.Options]
}

// startLiveTV builds this area's services and registers its routes and job kinds. New calls it
// once, after the job runner exists and before the jobs left from the last run are taken up.
func (s *Server) startLiveTV(ctx context.Context) error {
	s.channels = librarychannels.New(s.db, s.log, func() time.Time { return s.now() })
	s.goBackground(func() { s.channels.Run(ctx) })
	s.libraryChannelRoutes()
	s.liveRoutes()
	var err error
	if s.sources, err = live.New(s.db, s.log, func() time.Time { return s.now() }, s.dataDir); err != nil {
		return err
	}
	s.sources.Settings = s.settings
	s.liveContext = ctx
	s.goBackground(func() { s.sources.Run(ctx) })
	s.liveSourceRoutes()
	s.tuners = live.NewTuners(filepath.Join(s.dataDir, "transcodes", "live"), s.sources.StreamClient(), s.log, func() time.Time { return s.now() },
		func() live.Tuning { return live.Document.Get(s.settings).Tuning() })
	s.viewings = live.NewViewings(func() time.Time { return s.now() })
	s.viewings.Check = s.liveViewingAllowed
	s.db.WatchSessions(s.viewings.SignInsChanged)
	// However a viewing ends, the HLS made for its device stops with it.
	s.viewings.Ended = func(id string) {
		s.clearLiveFloor(id)
		if hls := s.liveHLSEngine(); hls != nil {
			hls.StopLive(id)
		}
	}
	s.goBackground(func() { s.tuners.Run(ctx) })
	// A live channel being watched counts against the server stream limits just like a VOD title.
	s.playback.OtherStreams = s.viewings.Others
	s.goBackground(func() { s.viewings.Run(ctx) })
	s.liveStreamRoute()
	home, err := os.UserHomeDir()
	if err != nil {
		home = filepath.Dir(s.dataDir)
	}
	s.setDVROptions(dvr.Document.Get(s.settings).Options(home))
	dvr.Document.Watch(s.settings, func(v dvr.RecordingSettings) { s.setDVROptions(v.Options(home)) })
	s.recorder = dvr.New(s.db, s.tuners, s.sources, s.viewings, s.log, func() time.Time { return s.now() }, s.dvrOptions)
	s.recorder.Deleted = s.stopPlaying
	s.recorder.OnFinished = s.emitRecordingOutcome
	s.recorder.ScanLibrary = s.scanRecordedTV
	s.recorder.OnLibraryCreated = func(_ context.Context, lib db.Library) {
		if s.scans != nil {
			_, _ = s.scans.Scan(s.liveContext, lib.PublicID, 0, false)
		}
	}
	s.goBackground(func() { s.recorder.Run(ctx) })
	s.dvrRoutes()
	s.liveProgrammeRoutes()
	return nil
}

// scanRecordedTV runs Recorded TV scans through the server's real scan.Manager (with Prober,
// artwork extraction, AfterScan hooks, and filesystem watcher registration) and waits for
// the scan job to complete.
func (s *Server) scanRecordedTV(ctx context.Context, lib db.Library) error {
	if s.scans == nil {
		return nil
	}
	if s.liveContext != nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithCancel(ctx)
		defer cancel()
		stop := context.AfterFunc(s.liveContext, cancel)
		defer stop()
	}
	var job db.Job
	for {
		var err error
		job, err = s.scans.Scan(ctx, lib.PublicID, 0, false)
		if errors.Is(err, scan.ErrScanBusy) {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(50 * time.Millisecond):
				continue
			}
		}
		if err != nil {
			return err
		}
		break
	}
	tick := time.NewTicker(25 * time.Millisecond)
	defer tick.Stop()
	for {
		j, err := s.db.Job(ctx, job.PublicID)
		if err != nil {
			return err
		}
		switch j.State {
		case db.JobDone:
			return nil
		case db.JobFailed:
			return errors.New(j.Error)
		case db.JobCancelled:
			return context.Canceled
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		}
	}
}

// LiveSources returns the live TV source service, for wiring its listen port or test hooks.
func (s *Server) LiveSources() *live.Service { return s.sources }

// dvrOptions are the recording settings in force. A save replaces them; the recorder
// reads them as it goes.
func (s *Server) dvrOptions() dvr.Options { return *s.dvrNow.Load() }

func (s *Server) setDVROptions(o dvr.Options) { s.dvrNow.Store(&o) }
