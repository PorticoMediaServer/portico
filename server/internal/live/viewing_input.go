package live

import (
	"context"
	"io"
	"time"
)

// ViewingInput applies the owner's initial live buffer to a viewer, whether playing
// the source or converting it. Recording and measurement keep reading Input directly.
type ViewingInput struct {
	*Input
	// Floor, when set, is the end of the latest programme this viewer may not see. Every
	// reading starts with a segment begun at or after it, whatever moment it asks for: a
	// segment is read whole, so one begun earlier holds the end of that programme.
	Floor time.Time
}

func (in ViewingInput) ReadFrom(ctx context.Context, at time.Time, w io.Writer, began func(time.Time)) error {
	if at.IsZero() && in.t.tuning().Buffer > 0 {
		stop := context.AfterFunc(ctx, func() { in.mu.Lock(); in.changed.Broadcast(); in.mu.Unlock() })
		in.mu.Lock()
		var first time.Time
		for ctx.Err() == nil && in.stopped == nil {
			buffer := in.t.tuning().Buffer
			if len(in.segments) > 0 {
				oldest := in.segments[0].start
				if first.IsZero() {
					first = oldest
				}
				// A full byte-bounded window cannot grow to the requested span. Play what fits.
				if oldest.After(first) || in.t.now().Sub(oldest) >= buffer {
					break
				}
			}
			in.changed.Wait()
		}
		at = in.t.now().Add(-in.t.tuning().Buffer)
		in.mu.Unlock()
		stop()
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	if !in.Floor.IsZero() {
		first, err := in.awaitFloor(ctx)
		if err != nil {
			return err
		}
		// The reading takes the newest segment begun by at, so this one or a later one.
		if at.Before(first) {
			at = first
		}
	}
	return in.Input.ReadFrom(ctx, at, w, began)
}

// awaitFloor answers the start of the oldest kept segment begun at or after the floor. Just
// after the floor there may be none yet, and it waits for the source to begin one.
func (in ViewingInput) awaitFloor(ctx context.Context) (time.Time, error) {
	stop := context.AfterFunc(ctx, func() { in.mu.Lock(); in.changed.Broadcast(); in.mu.Unlock() })
	defer stop()
	in.mu.Lock()
	defer in.mu.Unlock()
	for {
		if first, ok := in.firstAfterFloorLocked(); ok {
			return first, nil
		}
		if in.stopped != nil {
			return time.Time{}, in.stopped
		}
		if err := ctx.Err(); err != nil {
			return time.Time{}, err
		}
		in.changed.Wait()
	}
}

// Earliest is the oldest moment this viewer can start from, or false when nothing kept yet
// begins at or after the floor.
func (in ViewingInput) Earliest() (time.Time, bool) {
	in.mu.Lock()
	defer in.mu.Unlock()
	return in.firstAfterFloorLocked()
}

func (in ViewingInput) firstAfterFloorLocked() (time.Time, bool) {
	for _, s := range in.segments {
		if !s.start.Before(in.Floor) {
			return s.start, true
		}
	}
	return time.Time{}, false
}
