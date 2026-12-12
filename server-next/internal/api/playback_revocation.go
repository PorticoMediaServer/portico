package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
)

var (
	mediaRevocationCheckBytes    int64 = 2 << 20
	mediaRevocationCheckInterval       = 5 * time.Second
)

// playbackGuard tracks server-wide policy changes and prepared-next media grants so
// session revocation, profile restriction tightening, member limit changes, viewing-hours
// expiry, home-only, and owner-only-away cut off VOD, direct-play, and prepared grants
// without waiting for background sweeps.
type playbackGuard struct {
	policyEpoch atomic.Uint64
	mu          sync.Mutex
	prepared    map[string]preparedGrant
}

type preparedGrant struct {
	Grant     string
	SessionID string
	UserID    int64
	ProfileID int64
	SignInID  int64
	Stamp     db.TokenStamp
	ItemID    int64
	AtHome    bool
	ExpiresAt time.Time
}

type mediaGrantInfo struct {
	Grant     string
	SessionID string
	UserID    int64
	ProfileID int64
	SignInID  int64
	Stamp     db.TokenStamp
	HasStamp  bool
	ItemID    int64
	AtHome    bool
	Prepared  bool
}

func (s *Server) bumpPolicyEpoch() {
	s.playbackGuard.policyEpoch.Add(1)
}

func (s *Server) registerPreparedGrant(pg preparedGrant) {
	if pg.Grant == "" {
		return
	}
	now := s.now()
	s.playbackGuard.mu.Lock()
	if s.playbackGuard.prepared == nil {
		s.playbackGuard.prepared = map[string]preparedGrant{}
	}
	for k, existing := range s.playbackGuard.prepared {
		if !existing.ExpiresAt.IsZero() && now.After(existing.ExpiresAt) {
			delete(s.playbackGuard.prepared, k)
		}
	}
	s.playbackGuard.prepared[pg.Grant] = pg
	s.playbackGuard.mu.Unlock()
}

func (s *Server) clearPreparedSession(sessionID string) {
	if sessionID == "" {
		return
	}
	s.playbackGuard.mu.Lock()
	for k, pg := range s.playbackGuard.prepared {
		if pg.SessionID == sessionID {
			delete(s.playbackGuard.prepared, k)
		}
	}
	s.playbackGuard.mu.Unlock()
}

func (s *Server) lookupMediaGrant(playbackGrant string) (mediaGrantInfo, bool) {
	if playbackGrant == "" {
		return mediaGrantInfo{}, false
	}
	if s.playback != nil {
		for _, sess := range s.playback.All() {
			if sess.State != playback.StateEnded && sess.Stream.Grant == playbackGrant {
				return mediaGrantInfo{
					Grant:     playbackGrant,
					SessionID: sess.ID,
					UserID:    sess.UserID,
					ProfileID: sess.ProfileID,
					SignInID:  sess.SignInID,
					ItemID:    sess.Item.ID,
					AtHome:    sess.Network == playback.NetworkLocal,
				}, true
			}
		}
	}
	now := s.now()
	s.playbackGuard.mu.Lock()
	pg, ok := s.playbackGuard.prepared[playbackGrant]
	if ok && !pg.ExpiresAt.IsZero() && now.After(pg.ExpiresAt) {
		delete(s.playbackGuard.prepared, playbackGrant)
		ok = false
	}
	s.playbackGuard.mu.Unlock()
	if !ok {
		return mediaGrantInfo{}, false
	}
	return mediaGrantInfo{
		Grant:     pg.Grant,
		SessionID: pg.SessionID,
		UserID:    pg.UserID,
		ProfileID: pg.ProfileID,
		SignInID:  pg.SignInID,
		Stamp:     pg.Stamp,
		HasStamp:  pg.Stamp != (db.TokenStamp{}),
		ItemID:    pg.ItemID,
		AtHome:    pg.AtHome,
		Prepared:  true,
	}, true
}

func (s *Server) revokeMediaGrant(ctx context.Context, info mediaGrantInfo) {
	if info.Prepared {
		s.playbackGuard.mu.Lock()
		delete(s.playbackGuard.prepared, info.Grant)
		s.playbackGuard.mu.Unlock()
		if s.playback != nil && info.SessionID != "" {
			s.playback.Streams().Stop(info.SessionID)
		}
		return
	}
	if s.playback != nil && info.SessionID != "" {
		s.playback.Stop(ctx, info.SessionID, info.UserID, 0, nil)
	}
}

// authorizeMediaGrant verifies that a playback or prepared-next media grant is still
// permitted for its account, session, network policy, viewing hours, and item visibility.
// Network and viewing-hour rules refuse the request (403) and abort in-flight transfers
// without deleting the session, whereas session revocation, disabled accounts, and item
// visibility loss terminate the underlying stream immediately (404).
func (s *Server) authorizeMediaGrant(r *http.Request, info mediaGrantInfo) error {
	ctx := r.Context()
	if err := s.playbackAccountOpen(r, info.UserID); err != nil {
		var apiErr *Error
		if errors.Is(err, db.ErrNotFound) || (errors.As(err, &apiErr) && apiErr.Code == "account_unavailable") {
			s.revokeMediaGrant(ctx, info)
		}
		return err
	}
	if err := s.refuseNonOwnerAway(r, info.UserID); err != nil {
		return err
	}
	if info.SignInID != 0 {
		if info.HasStamp && s.db.TokenRefused(info.SignInID, info.Stamp) {
			s.revokeMediaGrant(ctx, info)
			return ErrNotFound()
		}
		if _, err := s.db.SessionState(ctx, info.SignInID, s.now()); errors.Is(err, db.ErrNotFound) {
			s.revokeMediaGrant(ctx, info)
			return ErrNotFound()
		} else if err != nil {
			return err
		}
	}
	if info.ItemID != 0 {
		visible, err := s.db.Visible(ctx, db.Viewer{UserID: info.UserID, ProfileID: info.ProfileID}, info.ItemID)
		if err != nil {
			return err
		}
		if !visible {
			s.revokeMediaGrant(ctx, info)
			return ErrNotFound()
		}
	}
	return nil
}

// playbackStillPermitted checks whether a running or prepared stream still belongs to an
// active, non-disabled session that can see its item. Transient network/time-window rules
// (HomeOnly, ViewingHours, OwnerOnlyAway) are enforced per request and mid-transfer via
// policyEpoch + authorizeMediaGrant so clients receive explicit 403 errors and can resume
// when back at home or inside viewing hours.
func (s *Server) playbackStillPermitted(ctx context.Context, userID, profileID, signInID, itemID int64) bool {
	if signInID != 0 {
		if _, err := s.db.SessionState(ctx, signInID, s.now()); err != nil {
			return false
		}
	}
	if err := s.db.AccountOpen(ctx, userID, true, s.now()); errors.Is(err, db.ErrAccountUnavailable) || errors.Is(err, db.ErrNotFound) {
		return false
	}
	if itemID != 0 {
		if ok, err := s.db.Visible(ctx, db.Viewer{UserID: userID, ProfileID: profileID}, itemID); err != nil || !ok {
			return false
		}
	}
	return true
}

// recheckPlaybackAccess immediately bumps policyEpoch (cutting off in-flight direct-play
// transfers under HomeOnly / ViewingHours / OwnerOnlyAway) and stops active VOD sessions and
// prepared-next grants whose session, account, or item visibility has been revoked.
// Passing userID == 0 rechecks every active session and prepared grant on the server.
func (s *Server) recheckPlaybackAccess(ctx context.Context, userID, profileID int64) {
	s.bumpPolicyEpoch()
	if s.playback != nil {
		var sessions []playback.Session
		if userID == 0 {
			sessions = s.playback.All()
		} else {
			sessions = s.playback.AccountSessions(userID)
		}
		for _, sess := range sessions {
			if sess.State == playback.StateEnded {
				continue
			}
			if profileID != 0 && sess.ProfileID != profileID {
				continue
			}
			if !s.playbackStillPermitted(ctx, sess.UserID, sess.ProfileID, sess.SignInID, sess.Item.ID) {
				s.playback.Stop(ctx, sess.ID, sess.UserID, 0, nil)
			}
		}
	}
	now := s.now()
	var check []preparedGrant
	var expired []preparedGrant
	s.playbackGuard.mu.Lock()
	for k, pg := range s.playbackGuard.prepared {
		if !pg.ExpiresAt.IsZero() && now.After(pg.ExpiresAt) {
			delete(s.playbackGuard.prepared, k)
			expired = append(expired, pg)
			continue
		}
		if userID != 0 && pg.UserID != userID {
			continue
		}
		if profileID != 0 && pg.ProfileID != profileID {
			continue
		}
		check = append(check, pg)
	}
	s.playbackGuard.mu.Unlock()
	for _, pg := range expired {
		if s.playback != nil && pg.SessionID != "" {
			s.playback.Streams().Stop(pg.SessionID)
		}
	}
	for _, pg := range check {
		if !s.playbackStillPermitted(ctx, pg.UserID, pg.ProfileID, pg.SignInID, pg.ItemID) {
			s.playbackGuard.mu.Lock()
			delete(s.playbackGuard.prepared, pg.Grant)
			s.playbackGuard.mu.Unlock()
			if s.playback != nil && pg.SessionID != "" {
				s.playback.Streams().Stop(pg.SessionID)
			}
		}
	}
}

// playbackSessionsChanged is registered with db.WatchSessions so sign-out, session
// revocation, and account-limit commits immediately bump policyEpoch and cut off prepared
// grants and policy-violating VOD streams off the database writer.
func (s *Server) playbackSessionsChanged(ended, changed []int64) {
	s.bumpPolicyEpoch()
	var stopPrepared []preparedGrant
	var checkPrepared []preparedGrant
	s.playbackGuard.mu.Lock()
	for k, pg := range s.playbackGuard.prepared {
		if pg.SignInID == 0 {
			continue
		}
		switch {
		case slices.Contains(ended, pg.SignInID):
			delete(s.playbackGuard.prepared, k)
			stopPrepared = append(stopPrepared, pg)
		case slices.Contains(changed, pg.SignInID):
			checkPrepared = append(checkPrepared, pg)
		}
	}
	s.playbackGuard.mu.Unlock()
	var checkSessions []playback.Session
	if s.playback != nil && len(changed) > 0 {
		for _, sess := range s.playback.All() {
			if sess.State != playback.StateEnded && sess.SignInID != 0 && slices.Contains(changed, sess.SignInID) {
				checkSessions = append(checkSessions, sess)
			}
		}
	}
	if len(stopPrepared) == 0 && len(checkPrepared) == 0 && len(checkSessions) == 0 {
		return
	}
	go func() {
		ctx := context.Background()
		for _, pg := range stopPrepared {
			if s.playback != nil && pg.SessionID != "" {
				s.playback.Streams().Stop(pg.SessionID)
			}
		}
		for _, pg := range checkPrepared {
			if !s.playbackStillPermitted(ctx, pg.UserID, pg.ProfileID, pg.SignInID, pg.ItemID) {
				s.playbackGuard.mu.Lock()
				delete(s.playbackGuard.prepared, pg.Grant)
				s.playbackGuard.mu.Unlock()
				if s.playback != nil && pg.SessionID != "" {
					s.playback.Streams().Stop(pg.SessionID)
				}
			}
		}
		for _, sess := range checkSessions {
			if !s.playbackStillPermitted(ctx, sess.UserID, sess.ProfileID, sess.SignInID, sess.Item.ID) {
				s.playback.Stop(ctx, sess.ID, sess.UserID, 0, nil)
			}
		}
	}()
}

// policyGuardedWriter re-verifies playback authorization during long media transfers (such as
// direct-play original files) whenever policyEpoch advances or the byte/time interval elapses,
// cutting off the transfer before sending further bytes.
type policyGuardedWriter struct {
	*countingWriter
	s          *Server
	r          *http.Request
	info       mediaGrantInfo
	epoch      uint64
	sinceBytes int64
	lastCheck  time.Time
	err        error
}

func (s *Server) newPolicyGuardedWriter(cw *countingWriter, r *http.Request, info mediaGrantInfo) *policyGuardedWriter {
	return &policyGuardedWriter{
		countingWriter: cw,
		s:              s,
		r:              r,
		info:           info,
		epoch:          s.playbackGuard.policyEpoch.Load(),
		lastCheck:      s.now(),
	}
}

func (w *policyGuardedWriter) recheck() error {
	if w.err != nil {
		return w.err
	}
	now := w.s.now()
	curEpoch := w.s.playbackGuard.policyEpoch.Load()
	due := curEpoch != w.epoch ||
		(mediaRevocationCheckBytes > 0 && w.sinceBytes >= mediaRevocationCheckBytes) ||
		(mediaRevocationCheckInterval > 0 && now.Sub(w.lastCheck) >= mediaRevocationCheckInterval)
	if !due {
		return nil
	}
	if err := w.s.authorizeMediaGrant(w.r, w.info); err != nil {
		w.err = err
		return err
	}
	w.epoch = curEpoch
	w.sinceBytes = 0
	w.lastCheck = now
	return nil
}

func (w *policyGuardedWriter) Write(p []byte) (int, error) {
	total := 0
	for len(p) > 0 {
		if err := w.recheck(); err != nil {
			return total, err
		}
		chunk := p
		if mediaRevocationCheckBytes > 0 {
			remain := mediaRevocationCheckBytes - w.sinceBytes
			if remain <= 0 {
				remain = mediaRevocationCheckBytes
			}
			if int64(len(chunk)) > remain {
				chunk = chunk[:remain]
			}
		}
		n, err := w.countingWriter.Write(chunk)
		total += n
		w.sinceBytes += int64(n)
		if err != nil {
			return total, err
		}
		p = p[n:]
	}
	return total, nil
}

// ReadFrom copies in bounded chunks rather than delegating to kernel sendfile so mid-transfer
// revocation, policy tightening, and viewing-hours expiry interrupt long direct-play streams.
func (w *policyGuardedWriter) ReadFrom(src io.Reader) (int64, error) {
	bufSize := int64(64 << 10)
	if mediaRevocationCheckBytes > 0 && mediaRevocationCheckBytes < bufSize {
		bufSize = mediaRevocationCheckBytes
	}
	buf := make([]byte, bufSize)
	var written int64
	for {
		if err := w.recheck(); err != nil {
			return written, err
		}
		n, rerr := src.Read(buf)
		if n > 0 {
			nw, werr := w.Write(buf[:n])
			written += int64(nw)
			if werr != nil {
				return written, werr
			}
			if nw < n {
				return written, io.ErrShortWrite
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				return written, nil
			}
			return written, rerr
		}
	}
}
