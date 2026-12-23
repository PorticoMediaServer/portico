package librarychannels

import (
	"testing"
	"time"
)

// Tuning to a slot whose title is gone looks for work without forgetting which channels just
// failed; saving a channel has them all tried again.
func TestLookingForWorkKeepsTheWaitAfterAFailure(t *testing.T) {
	s := New(nil, nil, time.Now)
	s.failed.Store("chn_1", time.Now())
	s.look()
	if _, waits := s.failed.Load("chn_1"); !waits {
		t.Error("a failed channel lost its wait")
	}
	if len(s.wake) != 1 {
		t.Error("the job was not asked to look")
	}
	s.Wake()
	if _, waits := s.failed.Load("chn_1"); waits {
		t.Error("a failed channel still waits after a save")
	}
}
