package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
	"github.com/PorticoMediaServer/portico/server/internal/playback"
)

// liveFailure handles PATCH /v1/playback/sessions/{id} failure reports on a live viewing,
// bounded by generation: stale reports for an older generation are ignored cleanly, while a
// current failure re-plans excluding the failed route (direct MPEG-TS -> HLS copy-remux ->
// HLS H.264/AAC safe conversion) and bumps Viewing.Generation.
func (s *Server) liveFailure(r *http.Request, failure *playback.Failure) (PlaybackSession, error) {
	ctx := r.Context()
	c := CallerFrom(ctx)
	v, ok := s.viewings.Get(r.PathValue("id"), c.UserID)
	if !ok || v.ProfileID != c.ProfileID || v.SignInID != c.SessionID {
		if message, stopped := s.viewings.StoppedForViewer(r.PathValue("id"), c.UserID, c.ProfileID, c.SessionID); stopped {
			return PlaybackSession{ID: r.PathValue("id"), Kind: "live", State: playback.StateEnded,
				End: &SessionEnd{Reason: playback.EndTerminated, Message: message}}, nil
		}
		return PlaybackSession{}, ErrNotFound()
	}
	lv, err := s.liveViewer(r)
	if err != nil {
		return PlaybackSession{}, err
	}
	ch, err := s.db.LiveChannelByID(ctx, viewer(r), v.ChannelID)
	if err != nil {
		return PlaybackSession{}, err
	}
	if !mayWatch(lv, ch) {
		s.viewings.Stop(v.ID, c.UserID)
		return PlaybackSession{}, ErrNotFound()
	}
	if allowed, err := s.sourceProgrammeAllowed(ctx, viewer(r), lv, ch); err != nil {
		return PlaybackSession{}, err
	} else if !allowed {
		s.viewings.Stop(v.ID, c.UserID)
		return PlaybackSession{}, ErrNotFound()
	}
	currentGen := v.Generation
	if currentGen <= 0 {
		currentGen = 1
	}
	if failure.Generation > 0 && failure.Generation != currentGen {
		return s.liveSessionOut(ctx, v), nil
	}
	hls := s.liveHLSEngine()
	if hls == nil {
		return PlaybackSession{}, playbackError(playback.ErrUnsupported)
	}
	failedRoute := playback.StrategyOriginal
	if v.Play != nil {
		if v.Play.Strategy != "" {
			failedRoute = v.Play.Strategy
		} else if v.Play.Route != "" {
			failedRoute = v.Play.Route
		}
	}
	excluded := append([]string(nil), v.ExcludedRoutes...)
	if !slices.Contains(excluded, failedRoute) {
		excluded = append(excluded, failedRoute)
	}
	network := v.Network
	if network == "" {
		network = liveNetwork("", s.fromHome(r))
	}
	conversion := live.Conversion{
		SessionID:      v.ID,
		Input:          live.ViewingInput{Input: v.Input},
		Network:        network,
		ExcludedRoutes: excluded,
		FailureCode:    failure.Code,
	}
	device, devErr := s.db.SessionDevice(ctx, c.SessionID)
	if devErr == nil && device.PublicID != "" {
		if doc, _, err := s.db.DeviceCapabilities(ctx, c.UserID, device.PublicID); err == nil {
			conversion.Capabilities = json.RawMessage(doc)
		} else if !errors.Is(err, db.ErrNotFound) {
			return PlaybackSession{}, err
		}
		if prefs, err := s.db.Preferences(ctx, c.ProfileID, device.ID); err == nil {
			conversion.Preferences = prefs
		}
	}
	if v.Input != nil {
		oldest, now := v.Input.Window()
		bounds, err := s.liveRewindBounds(ctx, viewer(r), lv, ch, oldest, now)
		if err != nil {
			return PlaybackSession{}, err
		}
		if !bounds.Allowed || readBeforeFloor(v, bounds) {
			s.viewings.Stop(v.ID, c.UserID)
			return PlaybackSession{}, ErrNotFound()
		}
		conversion.Input.Floor = bounds.DisallowedEnded
		if bounds.Floor.After(oldest) {
			conversion.Capabilities = clampRokuChannelWindow(conversion.Capabilities)
		}
	}
	play, err := hls.StartLive(ctx, conversion)
	if err != nil {
		if !isTransientLiveFallbackError(err) {
			s.viewings.Stop(v.ID, c.UserID)
		}
		return PlaybackSession{}, playbackError(err)
	}
	updated, applied := s.viewings.ApplyFallback(v.ID, c.UserID, currentGen, excluded, play)
	if !applied {
		if latest, exists := s.viewings.Get(v.ID, c.UserID); exists {
			return s.liveSessionOut(ctx, latest), nil
		}
		return PlaybackSession{}, ErrNotFound()
	}
	return s.liveSessionOut(ctx, updated), nil
}

func isTransientLiveFallbackError(err error) bool {
	if errors.Is(err, playback.ErrBusy) || errors.Is(err, playback.ErrConversionStorageFull) || errors.Is(err, playback.ErrSourceUnavailable) {
		return true
	}
	if prob, ok := playback.ProblemOf(err); ok {
		return prob.Retryable
	}
	return false
}
