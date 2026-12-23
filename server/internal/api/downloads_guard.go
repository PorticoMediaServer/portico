package api

import (
	"io"
	"net/http"
	"time"
)

// downloadRevocationCheckInterval is mediaRevocationCheckInterval for a download.
var downloadRevocationCheckInterval = 5 * time.Second

// guardedDownloadReader re-verifies download authorization periodically during long transfers
// so an in-flight download stops promptly if the session, account, permission, or visibility ends.
type guardedDownloadReader struct {
	io.ReadSeeker
	every     time.Duration
	epoch     func() uint64
	seen      uint64
	lastCheck time.Time
	now       func() time.Time
	check     func() error
	err       error
}

func (s *Server) newGuardedDownloadReader(r *http.Request, rs io.ReadSeeker, userID int64, grant string, atHome bool) *guardedDownloadReader {
	return &guardedDownloadReader{
		ReadSeeker: rs,
		every:      downloadRevocationCheckInterval,
		epoch:      s.playbackGuard.policyEpoch.Load,
		seen:       s.playbackGuard.policyEpoch.Load(),
		lastCheck:  s.now(),
		now:        s.now,
		check: func() error {
			if userID != 0 {
				if err := s.refuseNonOwnerAway(r, userID); err != nil {
					return err
				}
			}
			return s.downloads.StillAllowed(r.Context(), grant, atHome)
		},
	}
}

func (g *guardedDownloadReader) Read(p []byte) (int, error) {
	if g.err != nil {
		return 0, g.err
	}
	now, epoch := g.now(), g.epoch()
	if epoch != g.seen || g.every > 0 && now.Sub(g.lastCheck) >= g.every {
		if err := g.check(); err != nil {
			g.err = err
			return 0, err
		}
		g.seen, g.lastCheck = epoch, now
	}
	return g.ReadSeeker.Read(p)
}
