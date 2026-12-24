package api

import (
	"context"
	"errors"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
)

// programmeAllowed is the permission shared by live actions and saved reminders.
// Guide slots remain visible as unavailable, as the product definition requires.
func (s *Server) programmeAllowed(ctx context.Context, v db.Viewer, lv db.LiveViewer, p db.GuideProgramme) (bool, error) {
	if !rated(lv, p.RatingAge) {
		return false, nil
	}
	if p.ItemID != 0 {
		return s.db.Visible(ctx, v, p.ItemID)
	}
	return true, nil
}

func (s *Server) sourceProgrammeAllowed(ctx context.Context, v db.Viewer, lv db.LiveViewer, ch db.LiveChannel) (bool, error) {
	return s.sourceProgrammeAllowedAt(ctx, v, lv, ch, s.now())
}

func (s *Server) sourceProgrammeAllowedAt(ctx context.Context, v db.Viewer, lv db.LiveViewer, ch db.LiveChannel, at time.Time) (bool, error) {
	if !mayWatch(lv, ch) {
		return false, nil
	}
	if ch.GuideSource == 0 || ch.GuideKey == "" {
		return true, nil
	}
	rows, err := s.db.GuideProgrammes(ctx, ch.GuideSource, ch.GuideKey, at, at.Add(time.Millisecond), 10)
	if err != nil {
		return false, err
	}
	for _, p := range rows {
		if ok, err := s.programmeAllowed(ctx, v, lv, p); err != nil || !ok {
			return ok, err
		}
	}
	return true, nil
}

// liveRewindBounds describes the contiguous rating-allowed rewind window ending at now for
// one viewer on a source channel, plus the next scheduled transition into a disallowed airing.
type liveRewindBounds struct {
	Floor           time.Time
	DisallowedEnded time.Time
	NextDisallowed  time.Time
	Allowed         bool
	Restricted      bool
}

const liveTransitionLookahead = 6 * time.Hour

func (s *Server) liveRewindBounds(ctx context.Context, v db.Viewer, lv db.LiveViewer, ch db.LiveChannel, oldest, now time.Time) (liveRewindBounds, error) {
	if !mayWatch(lv, ch) {
		return liveRewindBounds{}, nil
	}
	if oldest.IsZero() || oldest.After(now) {
		oldest = now
	}
	bounds := liveRewindBounds{Floor: oldest, Allowed: true, Restricted: lv.MaxAge != nil}
	if ch.GuideSource == 0 || ch.GuideKey == "" {
		return bounds, nil
	}
	rows, err := s.db.GuideProgrammes(ctx, ch.GuideSource, ch.GuideKey, oldest, now.Add(liveTransitionLookahead), 500)
	if err != nil {
		return liveRewindBounds{}, err
	}
	for _, p := range rows {
		ok, err := s.programmeAllowed(ctx, v, lv, p)
		if err != nil {
			return liveRewindBounds{}, err
		}
		if ok {
			continue
		}
		bounds.Restricted = true
		switch {
		case !p.StartsAt.After(now) && p.EndsAt.After(now):
			bounds.Allowed = false
			return bounds, nil
		case !p.EndsAt.After(now):
			if p.EndsAt.After(bounds.DisallowedEnded) {
				bounds.DisallowedEnded = p.EndsAt
			}
			if p.EndsAt.After(bounds.Floor) {
				bounds.Floor = p.EndsAt
			}
		case p.StartsAt.After(now):
			if bounds.NextDisallowed.IsZero() || p.StartsAt.Before(bounds.NextDisallowed) {
				bounds.NextDisallowed = p.StartsAt
			}
		}
	}
	if bounds.Floor.After(now) {
		bounds.Floor = now
	}
	return bounds, nil
}

// accountRefused says whether an answer of AccountOpen refuses the account, rather than
// failing to find out.
func accountRefused(err error) bool {
	return errors.Is(err, db.ErrAwayFromHome) || errors.Is(err, db.ErrOutsideHours) ||
		errors.Is(err, db.ErrAccountUnavailable) || errors.Is(err, db.ErrNotFound)
}

// liveViewingAllowed also runs between programmes and after limits or account access change.
func (s *Server) liveViewingAllowed(ctx context.Context, view live.Viewing) (bool, error) {
	if view.SignInID != 0 && s.db.TokenRefused(view.SignInID, view.Stamp) {
		return false, nil
	}
	if view.KeyID != 0 {
		ok, err := s.db.KeyActive(ctx, view.KeyID, s.now())
		if err != nil || !ok {
			return false, err
		}
	}
	if view.Away {
		if cfg, _ := s.access.current(); cfg.SignInFromOutside == "owner" {
			account, err := s.db.Account(ctx, view.UserID)
			if errors.Is(err, db.ErrNotFound) || err == nil && account.Role != "owner" {
				return false, nil
			}
			if err != nil {
				return false, err
			}
		}
	}
	if err := s.db.AccountOpen(ctx, view.UserID, !view.Away, s.now()); err != nil {
		if accountRefused(err) {
			return false, nil
		}
		return false, err
	}
	v := db.Viewer{UserID: view.UserID, ProfileID: view.ProfileID}
	lv, err := s.db.ViewerLive(ctx, v)
	if err != nil {
		return false, err
	}
	ch, err := s.db.LiveChannelByID(ctx, v, view.ChannelID)
	if errors.Is(err, db.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if allowed, err := s.sourceProgrammeAllowed(ctx, v, lv, ch); err != nil || !allowed || view.Input == nil {
		return allowed, err
	}
	// The programme on now may be allowed while the viewing is rewound into one that is not.
	oldest, now := view.Input.Window()
	bounds, err := s.liveRewindBounds(ctx, v, lv, ch, oldest, now)
	if err != nil {
		return false, err
	}
	return !readBeforeFloor(view, bounds), nil
}
