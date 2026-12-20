package api

import (
	"io"
	"net/http"
	"time"
)

var (
	downloadRevocationCheckBytes    int64 = 2 << 20
	downloadRevocationCheckInterval       = 5 * time.Second
)

// guardedDownloadReader re-verifies download authorization periodically during long transfers
// so an in-flight download stops promptly if the session, account, permission, or visibility ends.
type guardedDownloadReader struct {
	io.ReadSeeker
	everyBytes int64
	everyTime  time.Duration
	sinceBytes int64
	lastCheck  time.Time
	now        func() time.Time
	check      func() error
	err        error
}

func (s *Server) newGuardedDownloadReader(r *http.Request, rs io.ReadSeeker, userID int64, grant string, atHome bool) *guardedDownloadReader {
	return &guardedDownloadReader{
		ReadSeeker: rs,
		everyBytes: downloadRevocationCheckBytes,
		everyTime:  downloadRevocationCheckInterval,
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
	now := g.now()
	if g.sinceBytes >= g.everyBytes || (g.everyTime > 0 && now.Sub(g.lastCheck) >= g.everyTime) {
		if err := g.check(); err != nil {
			g.err = err
			return 0, err
		}
		g.sinceBytes = 0
		g.lastCheck = now
	}
	if g.everyBytes > 0 && int64(len(p)) > g.everyBytes-g.sinceBytes {
		p = p[:g.everyBytes-g.sinceBytes]
	}
	n, err := g.ReadSeeker.Read(p)
	g.sinceBytes += int64(n)
	return n, err
}
