package api

import (
	"context"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/backup"
	"github.com/PorticoMediaServer/portico/server/internal/console"
	"github.com/PorticoMediaServer/portico/server/internal/dialguard"
	"github.com/PorticoMediaServer/portico/server/internal/serverlog"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
	"github.com/PorticoMediaServer/portico/server/internal/updates"
)

// consoleArea is what the owner console (area 12) keeps on the server: the owner's settings
// documents, Now playing, backups, logs and statistics. Its fields are here and its start-up
// is startConsole, so that building the area never edits server.go.
type consoleArea struct {
	// settings are the owner's settings documents, held in memory. See settings.go.
	settings *settings.Settings
	// totals counts the server's lifetime statistics. See statistics.go.
	totals *console.Totals
	// updates looks for a newer version. See updates.go.
	updates *updates.Checker
	// backups makes and keeps the owner's backups. See backups.go.
	backups *backup.Service
	// restart is closed when the owner asks for a restart or an in-place update requests exec restart.
	restart     chan struct{}
	restartOnce sync.Once
	// shutdown is closed when an external installer (e.g. Windows Setup.exe) takes over restarting.
	shutdown     chan struct{}
	shutdownOnce sync.Once
	// updateCtx lives as long as the server so asynchronous update installs outlive the 202 request.
	updateCtx context.Context
	// serverLog is the server's log, for Messages. See logs.go.
	serverLog *serverlog.Log
	// folderLook is the last look at the folders the server writes to. See
	// server_capabilities.go.
	folderLook folderLook
}

// Totals are the server's lifetime statistics: the server runs them, and flushes them as it stops.
func (s *Server) Totals() *console.Totals { return s.totals }

// Settings are the owner's settings documents, for the services the server starts beside this one.
func (s *Server) Settings() *settings.Settings { return s.settings }

// Updates is the update checker service, for recording Portico's own listen port on its dial guard.
func (s *Server) Updates() *updates.Checker { return s.updates }

// ShutdownRequested is closed when an update hands off restart to an external installer.
func (s *Server) ShutdownRequested() <-chan struct{} { return s.shutdown }

func (s *Server) requestRestart()  { s.restartOnce.Do(func() { close(s.restart) }) }
func (s *Server) requestShutdown() { s.shutdownOnce.Do(func() { close(s.shutdown) }) }

func (s *Server) updateIdle() bool {
	if len(s.playback.All()) > 0 {
		return false
	}
	if s.viewings != nil && len(s.viewings.All()) > 0 {
		return false
	}
	if s.recorder != nil && s.recorder.ActiveCount() > 0 {
		return false
	}
	return true
}

// startConsole builds this area's services and registers its routes. New calls it first of
// the newer areas: the settings documents it opens are what the others read.
func (s *Server) startConsole(ctx context.Context) error {
	var damaged []error
	var err error
	if s.settings, damaged, err = settings.Open(ctx, s.db); err != nil {
		return err
	}
	for _, err := range damaged {
		s.log.Warn("a settings document could not be read and is at its defaults until the owner saves it", "error", err)
	}
	// The Dashboard's load charts, sampled in memory. See load.go.
	s.loadRoutes(ctx)
	// Playback reads the owner's limits on plays away from home from them.
	s.playback.UseSettings(s.settings)
	s.settingsRoutes()
	s.backgroundWorkRoutes()
	s.upgradeCopyRoutes()
	s.activityRoutes()
	s.totals = &console.Totals{DB: s.db, Log: s.log, Now: func() time.Time { return s.now() }}
	s.playback.CountInto(s.totals)
	s.statisticsRoutes()
	s.restart = make(chan struct{})
	s.shutdown = make(chan struct{})
	s.updateCtx = ctx
	s.updates = &updates.Checker{
		Settings:   s.settings,
		Version:    s.version,
		DataDir:    s.dataDir,
		Guard:      &dialguard.Guard{},
		Now:        func() time.Time { return s.now() },
		IsIdle:     s.updateIdle,
		OnRestart:  s.requestRestart,
		OnShutdown: s.requestShutdown,
		Log:        s.log,
	}
	// Once a day, check the configured channel and apply idle-gated auto-updates when enabled.
	s.goBackground(func() { s.updates.Run(ctx) })
	s.updateRoutes()
	s.storageRoutes(s.dataDir)
	s.dataFolderRoutes()
	s.backups = &backup.Service{DB: s.db, Settings: s.settings, DataDir: s.dataDir, Version: s.version, Log: s.log,
		Now: func() time.Time { return s.now() }, Stopping: ctx}
	// Scheduled backups, at the owner's hour. A backup being made when the server stops is
	// cut off and waited for, so it is not still copying the database as that closes.
	s.goBackground(func() { s.backups.Run(ctx) })
	s.goBackground(func() { <-ctx.Done(); s.backups.Wait() })
	s.backupRoutes()
	s.restoreRoutes()
	s.logRoutes()
	s.playHistoryRoutes()
	s.notificationRoutes()
	s.reportRoutes()
	s.dashboardRoutes()
	s.capabilityRoutes()
	s.streamingHardwareRoutes()
	// A notice when an alert's cause starts. See server_notices.go.
	s.goBackground(func() { s.runServerNotices(ctx) })
	// The console's part of the daily tidy-up: notices past the owner's keeping time, crash
	// reports after 30 days and app logs no report names, the activity record after a year.
	s.jobs.Tidy("notices", 24*time.Hour, s.notices().Tidy)
	s.jobs.Tidy("reports", 24*time.Hour, s.TidyReports)
	s.jobs.Tidy("activity record", 24*time.Hour, func(ctx context.Context) error {
		return s.db.RemoveOldActivity(ctx, s.now().AddDate(-1, 0, 0))
	})
	// The planner's statistics follow the library as it grows. See db/planner_stats.go.
	s.jobs.Tidy("planner statistics", time.Hour, s.db.RefreshPlannerStats)
	return nil
}
