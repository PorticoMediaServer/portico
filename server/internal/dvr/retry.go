package dvr

import (
	"context"
	"os"
	"path/filepath"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
)

// A source that fails in the middle of a programme often comes back within it. The recording
// keeps its place and is started again, adding to the same file, until its time is over: only
// then is it said to be partly recorded, or to have failed.

const (
	retryFirst = 5 * time.Second
	retryMost  = time.Minute
)

type retry struct {
	at      time.Time     // not before
	wait    time.Duration // how long the last wait was
	why     string        // what went wrong
	stopped bool          // someone stopped the recording by hand
}

// retryLater leaves a recording to a later tick, waiting longer each time nothing came. run
// is the attempt that failed, or nil when there was none.
func (s *Service) retryLater(ctx context.Context, r db.Recording, run *running, why string, delivered bool) {
	now := s.now()
	s.mu.Lock()
	if run != nil && run.byHand.Load() {
		s.mu.Unlock()
		r.State = db.RecordingRecording
		s.settle(ctx, r, "Stopped by hand")
		return
	}
	again := s.again[r.ID]
	if delivered || again.wait == 0 {
		again.wait = retryFirst
	} else {
		again.wait = min(2*again.wait, retryMost)
	}
	again.at, again.why = now.Add(again.wait), why
	s.again[r.ID] = again
	s.mu.Unlock()
	if !now.Before(r.StartsAt) { // before that only padding is lost
		s.db.RecordingNote(ctx, r.ID, why, now)
	}
}

// failedBefore is why the recording was last interrupted, or "".
func (s *Service) failedBefore(id int64) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.again[id].why
}

// cannotStart ends a booking which cannot be recorded. A recording already begun is tried
// again instead: its channel or its folder may be back before its time is over.
func (s *Service) cannotStart(ctx context.Context, r db.Recording, why string) {
	if r.State == db.RecordingRecording {
		s.retryLater(ctx, r, nil, why, false)
		return
	}
	s.finishRecording(ctx, r, db.RecordingFailed, why, s.now())
}

// settle ends a booking or a recording which is not being written now.
func (s *Service) settle(ctx context.Context, r db.Recording, why string) {
	switch {
	case r.State != db.RecordingRecording:
		s.finishRecording(ctx, r, db.RecordingFailed, why, s.now())
	case s.nothingCaptured(r):
		if why == "" {
			why = r.Reason
		}
		s.discardEmpty(context.WithoutCancel(ctx), r, why)
	default:
		s.finishRecording(ctx, r, db.RecordingPartial, why, s.now())
	}
}

// nothingCaptured says that a recording's file is there and empty. A file which cannot be
// found is not known to be: its folder may be on a drive that is away.
func (s *Service) nothingCaptured(r db.Recording) bool {
	files, err := s.files(r)
	if err != nil {
		return false
	}
	found := false
	for _, path := range files {
		if filepath.Ext(path) != ".ts" {
			continue
		}
		if info, err := os.Stat(path); err == nil {
			if info.Size() > 0 {
				return false
			}
			found = true
		}
	}
	return found
}

// freeable are the watched inputs whose tuner comes free when their viewers are stopped: not
// one a recording holds too, unless that is only recording its padding, which gives way next.
// A viewer already warned about such an input is told that it goes on. s.mu is held.
func (s *Service) freeable(inputs []live.SourceInput, now time.Time) []live.SourceInput {
	recorded := map[int64]bool{}
	for _, run := range s.running {
		if !run.tunerFreed.Load() && now.Before(run.endsAt) {
			recorded[run.channelID] = true
		}
	}
	var out []live.SourceInput
	for _, in := range inputs {
		if !recorded[in.ChannelID] {
			out = append(out, in)
			continue
		}
		for key := range s.warned {
			if key.channelID == in.ChannelID {
				for _, id := range in.Viewings {
					s.viewers.Warn(id, time.Time{}, "")
				}
			}
		}
	}
	return out
}
