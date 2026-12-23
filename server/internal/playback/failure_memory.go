package playback

import (
	"context"
	"errors"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// How long a failed way of playing a file is avoided on a device: a week when the failure
// names a fault of the stream itself, 15 minutes for stalls, six hours for other uncertain
// failures. legacyFailureGuardWindow protects newly escalated generations from duplicate
// failure bursts sent by older clients that omit Failure.Generation.
const (
	certainFailureKept       = 7 * 24 * time.Hour
	uncertainFailureKept     = 6 * time.Hour
	stallFailureKept         = 15 * time.Minute
	legacyFailureGuardWindow = 1500 * time.Millisecond
)

var certainFailures = map[string]bool{
	"decode_error":          true,
	"source_not_supported":  true,
	"audio_decode_error":    true,
	"manifest_incompatible": true,
}

// isTransientDecoderTimeout reports whether a client failure reflects a transient hardware
// decoder startup timeout or resource-starvation fault rather than an unsupported codec/profile.
func isTransientDecoderTimeout(f Failure) bool {
	if f.Code != "" && f.Code != "decode_error" && f.Code != "engine_error" && f.Code != "timeout" {
		return false
	}
	return db.IsTransientDecoderDetail(f.Detail)
}

func isNonRouteStartError(err error) bool {
	return IsNonDeviceFailure(err)
}

// worthRerouting says a start failed for a reason that is not the device's and that another
// way of playing may avoid.
func worthRerouting(err error) bool {
	var problem *ProblemError
	return errors.As(err, &problem) && problem.Reroute
}

func endCodeMessage(err error) (code, msg string) {
	if prob, ok := ProblemOf(err); ok {
		return prob.APICode, prob.Message
	}
	if errors.Is(err, ErrConversionBroken) {
		return CodeConversionUnavailable, ConversionBroken
	}
	return "", ""
}

func endedSessionErrorLocked(sess *session) error {
	if sess.startErr != nil {
		return sess.startErr
	}
	if sess.End != nil && sess.End.Code != "" {
		prob := NewProblem(sess.End.Code, nil)
		if sess.End.Message != "" {
			prob.Message = sess.End.Message
		}
		return prob
	}
	return ErrEnded
}

func failureDuration(code string) time.Duration {
	if certainFailures[code] {
		return certainFailureKept
	}
	if code == "stalled_without_data" {
		return stallFailureKept
	}
	return uncertainFailureKept
}

func failureRecordFor(before Session, version db.PlaybackVersion, docRevision string, f Failure, now time.Time) (db.RouteFailure, time.Duration) {
	kept := failureDuration(f.Code)
	strategy := before.Plan.Strategy
	if strategy == "" {
		strategy = before.Plan.Route
	}
	videoCodec := before.Plan.VideoCodec
	if videoCodec == "" && before.Plan.Video != nil && before.Plan.Video.To != "" {
		videoCodec = before.Plan.Video.To
	}
	if videoCodec == "" && before.Video() {
		for _, t := range version.Tracks {
			if t.Kind == db.StreamVideo && t.Codec != "" {
				videoCodec = t.Codec
				break
			}
		}
	}
	audioCodec := before.Plan.AudioCodec
	if audioCodec == "" && before.Plan.Audio != nil && before.Plan.Audio.To != "" {
		audioCodec = before.Plan.Audio.To
	}
	if audioCodec == "" && before.Plan.AudioTrackID != "" {
		if t, ok := findTrack(version, db.StreamAudio, before.Plan.AudioTrackID); ok {
			audioCodec = t.Codec
		}
	}
	if audioCodec == "" {
		for _, t := range version.Tracks {
			if t.Kind == db.StreamAudio && t.Codec != "" {
				audioCodec = t.Codec
				if t.Default {
					break
				}
			}
		}
	}
	container := before.Plan.Container
	if container == "" {
		container = version.Container
	}
	return db.RouteFailure{
		Player:       before.Plan.Player,
		Route:        before.Plan.Route,
		Strategy:     strategy,
		VideoCodec:   videoCodec,
		AudioCodec:   audioCodec,
		Container:    container,
		AudioTrackID: before.Plan.AudioTrackID,
		DocRevision:  docRevision,
		Cause:        f.Code,
		Code:         f.Code,
		Detail:       f.Detail,
		FailedAt:     now,
		ExpiresAt:    now.Add(kept),
	}, kept
}

// currentDocRevision returns the device's current capability document revision so a newly
// recorded failure always matches the revision that the immediate replan queries.
func (s *Service) currentDocRevision(ctx context.Context, userID int64, devicePublicID, fallback string) string {
	if doc, _, err := s.db.DeviceCapabilities(ctx, userID, devicePublicID); err == nil {
		return CapabilityRevision([]byte(doc))
	} else if errors.Is(err, db.ErrNotFound) {
		return CapabilityRevision(nil)
	}
	return fallback
}

// awaitReady waits a moment for a new session's stream. On a pre-first-segment media/route
// failure it records the failed strategy and attempts one bounded in-start replan before
// ending the session and dropping its start idempotency record.
func (s *Service) awaitReady(ctx context.Context, sess *session) (Session, bool, error) {
	s.mu.Lock()
	if sess.State == StateEnded {
		err := endedSessionErrorLocked(sess)
		s.mu.Unlock()
		s.dropStartKey(sess)
		return Session{}, false, err
	}
	if sess.ready {
		snap := sess.Session
		s.mu.Unlock()
		return snap, true, nil
	}
	// Renew the session lease on every preparing poll so slow startup (such as embedded
	// subtitle extraction) never expires while the client is actively polling 202.
	sess.LeaseUntil = s.now().Add(lease)
	beforeGen := sess.Generation
	s.mu.Unlock()

	wait, cancel := context.WithTimeout(ctx, readyWait)
	defer cancel()
	err := s.Streams().Ready(wait, sess.ID)
	switch {
	case err == nil:
		s.syncSessionPlan(sess)
		s.mu.Lock()
		if sess.State == StateEnded {
			endErr := endedSessionErrorLocked(sess)
			s.mu.Unlock()
			s.dropStartKey(sess)
			return Session{}, false, endErr
		}
		sess.ready = true
		sess.LeaseUntil = s.now().Add(lease)
		snap := sess.Session
		s.mu.Unlock()
		return snap, true, nil
	case errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil:
		s.syncSessionPlan(sess)
		s.mu.Lock()
		if sess.State == StateEnded {
			endErr := endedSessionErrorLocked(sess)
			s.mu.Unlock()
			s.dropStartKey(sess)
			return Session{}, false, endErr
		}
		sess.LeaseUntil = s.now().Add(lease)
		snap := sess.Session
		s.mu.Unlock()
		return snap, false, nil
	case ctx.Err() != nil:
		return Session{}, false, ctx.Err()
	}
	if !isNonRouteStartError(err) || worthRerouting(err) {
		out, okReady, replanErr := s.replanPreReady(ctx, sess, beforeGen, err)
		if replanErr == nil {
			return out, okReady, nil
		}
		err = replanErr
	}
	code, msg := endCodeMessage(err)
	s.mu.Lock()
	sess.startErr = err
	s.mu.Unlock()
	s.endWithCode(ctx, sess.ID, EndFailed, code, msg)
	s.dropStartKey(sess)
	return Session{}, false, err
}

// replanPreReady performs at most one bounded in-start escalation when a newly started
// stream fails before producing its first segment.
func (s *Service) replanPreReady(ctx context.Context, sess *session, beforeGen int, readyErr error) (Session, bool, error) {
	sess.op.Lock()
	s.mu.Lock()
	if sess.State == StateEnded || sess.ready || sess.startReplanned {
		alreadyReady := sess.ready
		alreadyEnded := sess.State == StateEnded
		movedGeneration := sess.Generation != beforeGen
		snap := sess.Session
		startErr := sess.startErr
		version := sess.version
		docRevision := sess.docRevision
		caller := sess.startCaller
		s.mu.Unlock()
		if alreadyEnded {
			sess.op.Unlock()
			if startErr != nil {
				return Session{}, false, startErr
			}
			return Session{}, false, ErrEnded
		}
		if alreadyReady {
			sess.op.Unlock()
			return snap, true, nil
		}
		// Another concurrent start poll already replanned onto a newer generation that is still
		// warming up: return 202 instead of killing the freshly replanned session.
		if movedGeneration && !alreadyEnded && startErr == nil {
			sess.op.Unlock()
			return snap, false, nil
		}
		// If the replanned stream itself failed pre-ready, record its strategy so the next start skips it.
		if !movedGeneration && !alreadyEnded && startErr == nil && !worthRerouting(readyErr) {
			rev := s.currentDocRevision(ctx, caller.Viewer.UserID, snap.Device.PublicID, docRevision)
			rec, _ := failureRecordFor(snap, version, rev, Failure{Code: FailureConversion}, s.now())
			_ = s.db.RecordRouteFailure(ctx, snap.Device.ID, snap.fileID, rec)
		}
		sess.op.Unlock()
		if startErr != nil {
			return Session{}, false, startErr
		}
		return Session{}, false, readyErr
	}
	sess.startReplanned = true
	before := sess.Session
	version := sess.version
	docRevision := sess.docRevision
	caller := sess.startCaller
	position := sess.PositionMs
	sessionTransient := append([]db.RouteFailure(nil), sess.transientFailures...)
	s.mu.Unlock()

	now := s.now()
	activeRevision := s.currentDocRevision(ctx, caller.Viewer.UserID, before.Device.PublicID, docRevision)
	rec, _ := failureRecordFor(before, version, activeRevision, Failure{Code: FailureConversion}, now)
	serverFault := worthRerouting(readyErr)
	if serverFault {
		// The server's own trouble: this session goes another way, the device is not blamed.
		sessionTransient = append(sessionTransient, rec)
	} else if err := s.db.RecordRouteFailure(ctx, before.Device.ID, before.fileID, rec); err != nil {
		sess.op.Unlock()
		return Session{}, false, readyErr
	}
	a := Ask{VersionID: before.VersionID, Network: before.Network, ephemeralFailures: sessionTransient}
	if before.Channel != nil {
		a.MaxKbps = before.Channel.MaxKbps
	}
	if before.relayMaxKbps > 0 && (caller.RelayMaxKbps == 0 || before.relayMaxKbps < caller.RelayMaxKbps) {
		caller.RelayMaxKbps = before.relayMaxKbps
	}
	caller.AtHome = before.Network == NetworkLocal
	r, err := s.resolve(ctx, caller, before.Device, before.Item.PublicID, a, &before.Choice, sess.ID, false)
	if (err != nil && errors.Is(err, ErrUnsupported)) || (err == nil && r.plan.Key == before.Plan.Key && r.version.PublicID == version.PublicID) {
		altAsk := a
		altAsk.VersionID = ""
		if alt, altErr := s.resolve(ctx, caller, before.Device, before.Item.PublicID, altAsk, &before.Choice, sess.ID, false); altErr == nil &&
			(alt.plan.Key != before.Plan.Key || alt.version.PublicID != version.PublicID) {
			r, err = alt, nil
		}
	}
	if err != nil {
		sess.op.Unlock()
		if serverFault {
			// With no other way to play it, what went wrong is still the server's trouble.
			err = readyErr
		}
		return Session{}, false, err
	}
	if r.plan.Key == before.Plan.Key && r.version.PublicID == version.PublicID {
		sess.op.Unlock()
		return Session{}, false, readyErr
	}
	s.retryRememberedFailure(ctx, before.Device, r)
	stream, err := s.Streams().Start(ctx, StartRequest{SessionID: sess.ID, Item: r.item, Version: r.version, Plan: r.plan, PositionMs: position,
		Generation: before.Generation + 1, Replaced: s.replaced(sess), Failed: s.failed(sess)})
	if err != nil {
		sess.op.Unlock()
		return Session{}, false, err
	}
	s.mu.Lock()
	ended := sess.State == StateEnded
	if !ended {
		sess.version, sess.VersionID, sess.fileID = r.version, r.version.PublicID, r.version.FileID
		sess.Choice, sess.Plan, sess.awayKbps = r.choice, r.plan, r.awayKbps
		s.setStreamLocked(sess, stream)
		sess.Generation++
		sess.StartPositionMs = position
		sess.generationAt = now
		sess.generationBytes = 0
		sess.docRevision = r.docRevision
		sess.transientFailures = sessionTransient
	}
	early := sess.takeEarlyFailureLocked()
	s.mu.Unlock()
	sess.op.Unlock()
	if ended {
		s.Streams().Stop(sess.ID)
		return Session{}, false, ErrEnded
	}
	s.replayEarlyFailure(sess, early)
	wait, cancel := context.WithTimeout(ctx, readyWait)
	defer cancel()
	err = s.Streams().Ready(wait, sess.ID)
	switch {
	case err == nil:
		s.syncSessionPlan(sess)
		s.mu.Lock()
		if sess.State == StateEnded {
			endErr := endedSessionErrorLocked(sess)
			s.mu.Unlock()
			return Session{}, false, endErr
		}
		sess.ready = true
		sess.LeaseUntil = s.now().Add(lease)
		snap := sess.Session
		s.mu.Unlock()
		return snap, true, nil
	case errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil:
		s.syncSessionPlan(sess)
		s.mu.Lock()
		if sess.State == StateEnded {
			endErr := endedSessionErrorLocked(sess)
			s.mu.Unlock()
			return Session{}, false, endErr
		}
		sess.LeaseUntil = s.now().Add(lease)
		snap := sess.Session
		s.mu.Unlock()
		return snap, false, nil
	case ctx.Err() != nil:
		return Session{}, false, ctx.Err()
	}
	return Session{}, false, err
}

// planSyncer is implemented by stream engines whose producer can revise a stream's
// delivery plan at startup or runtime (for example copy-timeline downgrade or software fallback).
type planSyncer interface {
	SyncPlan(sessionID string, current Plan) (Plan, bool)
}

func (s *Service) syncSessionPlan(sess *session) {
	syncer, ok := s.Streams().(planSyncer)
	if !ok || sess == nil {
		return
	}
	s.mu.Lock()
	if sess.State == StateEnded {
		s.mu.Unlock()
		return
	}
	id, gen, current := sess.ID, sess.Generation, sess.Plan
	s.mu.Unlock()
	updated, changed := syncer.SyncPlan(id, current)
	if !changed {
		return
	}
	s.mu.Lock()
	if sess.State != StateEnded && sess.Generation == gen {
		sess.Plan = updated
	}
	s.mu.Unlock()
}
