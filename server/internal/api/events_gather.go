package api

import (
	"context"
	"time"
)

// eventsGather is the least time between two looks of one feed at what changed. The first
// change after a quiet moment is told at once; those that follow it closely, as in an
// import that commits many times a second, are told together.
var eventsGather = 150 * time.Millisecond

// gatherEvents waits until eventsGather has passed since a feed last looked. A change to an
// account or to who may connect does not wait. It is false when the feed has to end.
func (s *Server) gatherEvents(ctx context.Context, looked time.Time, accountWake, policyWake <-chan struct{}) bool {
	rest := eventsGather - time.Since(looked)
	if rest <= 0 {
		return true
	}
	select {
	case <-ctx.Done():
		return false
	case <-s.stopping:
		return false
	case <-accountWake:
	case <-policyWake:
	case <-time.After(rest):
	}
	return true
}
