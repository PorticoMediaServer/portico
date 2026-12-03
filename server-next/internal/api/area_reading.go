package api

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/reading"
)

// readingArea is what reading (area 10) keeps on the server. Add this area's fields here and its start-up
// to startReading, in this file, so that building the area never edits server.go.
type readingArea struct {
	// reading opens books. See reading.go.
	reading *reading.Service
}

// startReading builds this area's services and registers its routes and job kinds. New calls it
// once, after the job runner exists and before the jobs left from the last run are taken up.
func (s *Server) startReading(ctx context.Context) error {
	// Book addresses are signed with a key the server keeps, so they work across a restart.
	bookKey, err := s.db.SettingOrCreate(ctx, "reading.address_key", auth.NewKey)
	if err != nil {
		return err
	}
	// A book on remote storage is read through its source, as playback reads a film there.
	s.reading = reading.New(s.db, bookKey, func() time.Time { return s.now() }, s.remote.Open)
	s.reading.FromHome = s.fromHome
	s.reading.OwnerOnlyAway = s.ownerOnlyAway
	s.reading.Copies = filepath.Join(s.dataDir, "download-copies")
	s.readingRoutes()
	s.removeLegacyBookText()
	s.jobs.Tidy("deleted annotations", 24*time.Hour, func(ctx context.Context) error {
		return s.db.RemoveOldAnnotationMarkers(ctx, s.now())
	})
	return nil
}

// removeLegacyBookText removes leftover booktext.db files from earlier versions on startup so
// upgrading servers free disk space without blocking start-up.
func (s *Server) removeLegacyBookText() {
	if s.dataDir == "" {
		return
	}
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		path := filepath.Join(s.dataDir, "booktext.db"+suffix)
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			s.log.Warn("legacy booktext file could not be removed", "path", path, "err", err)
		}
	}
}
