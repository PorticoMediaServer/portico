package librarychannels

import (
	"context"
	"errors"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// Tuned is what a viewer joins: the title on now and how far into it, or the slate.
type Tuned struct {
	ItemID           string // "" for the slate
	Offset           time.Duration
	StartsAt, EndsAt time.Time
	Quality          LibraryChannelQuality
	// Logo is the on-screen logo the app draws over the picture, when the owner turned it on
	// and uploaded one: its picture's hash, corner and size.
	Logo     *LibraryChannelLogo
	LogoHash string
}

// ErrSlate: the channel shows its slate now: nothing is scheduled, the title has gone, or the
// viewer may not see it. Next is when the next programme begins.
type ErrSlate struct{ Next time.Time }

func (e *ErrSlate) Error() string { return "the channel shows its slate" }

// Tune finds what a viewer joins on a channel now. A channel the viewer may not see, or one
// that is off, is not found, exactly like one that does not exist.
func (s *Service) Tune(ctx context.Context, v db.Viewer, channelID string) (Tuned, error) {
	viewer, err := s.db.ViewerLive(ctx, v)
	if err != nil {
		return Tuned{}, err
	}
	ch, err := s.db.LibraryChannel(ctx, channelID, true)
	if err != nil {
		return Tuned{}, err
	}
	if !ch.On || !Visible(viewer, ch.Libraries) {
		return Tuned{}, db.ErrNotFound
	}
	b, err := Parse(ch.Builder)
	if err != nil {
		return Tuned{}, err
	}
	now := s.now()
	rows, err := s.db.ChannelProgrammes(ctx, ch.ID, now, now.Add(12*time.Hour))
	if err != nil {
		return Tuned{}, err
	}
	slate := &ErrSlate{}
	// Pre-fetch visibility for upcoming rows so a slate's Next points to the first
	// actually playable programme rather than an immediately following deleted/hidden slot.
	var itemIDs []int64
	for _, r := range rows {
		if r.ItemID != 0 {
			itemIDs = append(itemIDs, r.ItemID)
		}
	}
	seen, err := s.db.VisibleItems(ctx, v, itemIDs)
	if err != nil {
		return Tuned{}, err
	}
	nextPlayable := func(after int, fallback time.Time) time.Time {
		for i := after; i < len(rows); i++ {
			if rows[i].ItemID != 0 && seen[rows[i].ItemID] != "" {
				return rows[i].StartsAt
			}
		}
		return fallback
	}
	for n, r := range rows {
		if r.StartsAt.After(now) {
			slate.Next = nextPlayable(n, r.StartsAt)
			break
		}
		fallbackNext := r.EndsAt
		if n+1 < len(rows) {
			fallbackNext = rows[n+1].StartsAt
		}
		slate.Next = nextPlayable(n+1, fallbackNext)
		if r.ItemID == 0 {
			// A deleted item left a dead slate; have any pending rebuild run promptly. Nothing was
			// saved, so a channel that cannot be built is not tried again each time someone tunes in.
			s.look()
			break
		}
		public, ok := seen[r.ItemID]
		if !ok {
			break // unavailable or above the profile's limits: the slate plays
		}
		out := Tuned{ItemID: public, Offset: now.Sub(r.StartsAt), StartsAt: r.StartsAt, EndsAt: r.EndsAt, Quality: b.Quality}
		if b.LogoOnScreen.On && ch.LogoHash != "" {
			logo := b.LogoOnScreen
			out.Logo, out.LogoHash = &logo, ch.LogoHash
		}
		return out, nil
	}
	return Tuned{}, slate
}

// IsSlate reports whether err says the channel shows its slate.
func IsSlate(err error) (*ErrSlate, bool) {
	var slate *ErrSlate
	ok := errors.As(err, &slate)
	return slate, ok
}
