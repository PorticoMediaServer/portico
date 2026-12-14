package streaming

import (
	"context"
	"strconv"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/childprocess"
)

// firstSegmentPoll is how often a window is looked at while its first segment is awaited,
// for at most firstSegmentPollFor.
const (
	firstSegmentPoll    = 20 * time.Millisecond
	firstSegmentPollFor = 3 * time.Second
)

// watchWindow enforces the throttle and published progress. When production
// runs far enough ahead of the viewer, the converter process tree is paused
// (SIGSTOP) and resumed (SIGCONT) once consumption drains down to half buffer;
// platforms without pause support fall back to cancelling the producer window.
func (h *HLS) watchWindow(
	ctx context.Context,
	id, dir, staging string,
	from, limit int,
	cancel context.CancelFunc,
	plan *DeliveryPlan,
	timeline *copyTimeline,
	fragmentClock *convertedFragmentClock,
	owned *hlsWindow,
	guards ...func(context.Context) error,
) {
	cfg := h.configuration()
	interval := 500 * time.Millisecond
	if staging != "" {
		// A copy window's segments only become visible when this loop promotes
		// them, so it runs at the pace a player waits at.
		interval = 100 * time.Millisecond
	}
	// Until the window's first segment is out, a player is waiting for exactly that, so
	// the loop looks often. It settles to its usual pace once the segment is published, or
	// after firstSegmentPollFor on a conversion slow to start.
	tick := time.NewTicker(firstSegmentPoll)
	defer tick.Stop()
	starting, started := true, time.Now()
	// progressed is when the converter last finished a segment, or started.
	progressed, seen := time.Now(), from-1
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		keep := func() bool {
			ownedIO, err := childprocess.OwnedIOContext(ctx)
			if err != nil {
				return false
			}
			for _, guard := range guards {
				if guard != nil {
					if err := guard(ownedIO); err != nil {
						h.publicationFailed(id, owned, err)
						cancel()
						return false
					}
				}
			}
			produced := from - 1
			if staging != "" {
				if plan != nil && plan.OutputContainer == "fmp4_hls" {
					var err error
					if timeline != nil {
						produced, err = promoteFMP4Segments(staging, dir, timeline, from, false, &fragmentClock.sound)
					} else {
						produced, err = promoteConvertedFragments(staging, dir, "init-"+strconv.Itoa(from)+".mp4", from, nil, fragmentClock)
					}
					if err != nil {
						h.publicationFailed(id, owned, err)
						cancel()
						return false
					}
				} else {
					until := HLSMaxSegments
					if fragmentClock.until > 0 {
						until = fragmentClock.until
					}
					produced = promoteCopyRange(staging, dir, from, until, false)
				}
			} else {
				produced = highestProducedSegment(dir, from)
			}
			if timeline == nil && plan != nil {
				if err := carryTail(dir, gridSlotName(plan), plan.Duration, false); err != nil {
					h.publicationFailed(id, owned, err)
					cancel()
					return false
				}
				produced = min(produced, hlsSegmentCount(plan.Duration)-1)
			}
			if starting && (produced >= from || time.Since(started) > firstSegmentPollFor) {
				starting = false
				tick.Reset(interval)
			}
			h.mu.Lock()
			window := h.windows[id]
			if window != owned {
				h.mu.Unlock()
				return false
			}
			if produced > window.produced {
				window.produced = produced
				// Everybody waiting for a segment looks again now, not on their next tick.
				h.signalLocked(h.streams[id])
			}
			if window.paused {
				// A paused converter is intentionally idle; keep stall clock fresh
				// and resume smoothly once the viewer consumes down to half buffer.
				progressed = time.Now()
				ahead := (window.produced - max(window.served, window.start-1)) * HLSSegmentSeconds
				if cfg.ThrottleBufferSeconds <= 0 || ahead <= cfg.ThrottleBufferSeconds/2 {
					cmd := window.cmd
					window.paused = false
					h.mu.Unlock()
					resumeProcess(cmd)
					return true
				}
				h.mu.Unlock()
				return true
			}
			if window.produced > seen {
				progressed, seen = time.Now(), window.produced
			} else if s := h.streams[id]; time.Since(progressed) > allowance(s, seen < from) && (s == nil || s.speed <= 0 || time.Since(s.speedAt) > 10*time.Second) {
				// No segment for a long while, and the converter does not report
				// that it is getting anywhere either (a slow conversion does): it is
				// stuck. It is stopped, and counted as a death.
				window.stalled = true
				h.mu.Unlock()
				cancel()
				return false
			}
			ahead := (window.produced - max(window.served, window.start-1)) * HLSSegmentSeconds
			// A copy window that has used up its cut list stops the same way a
			// throttled one does: the next request continues from there.
			exhausted := limit >= 0 && window.produced >= limit-1 && limit < h.timelines[id].count()-1
			if exhausted {
				window.throttled = true
				h.cancelRenditionsLocked(id)
				h.mu.Unlock()
				cancel()
				return false
			}
			if cfg.ThrottleBufferSeconds > 0 && window.produced >= from && ahead >= cfg.ThrottleBufferSeconds {
				if ctx.Err() != nil || window.retired || window.relocating {
					h.mu.Unlock()
					return false
				}
				if window.cmd != nil && pauseProcess(window.cmd) {
					window.paused = true
					progressed = time.Now()
					h.mu.Unlock()
					return true
				}
				window.throttled = true
				h.cancelRenditionsLocked(id)
				h.mu.Unlock()
				cancel()
				return false
			}
			h.mu.Unlock()
			return true
		}()
		if !keep {
			return
		}
	}
}

// allowance is how long a converter may be silent: converterSilence, and longer
// for the first segment of a run that reads a remote source, which has to be
// opened first.
func allowance(s *stream, first bool) time.Duration {
	if s != nil && first {
		if _, remote := s.source.(windowSource); remote {
			return converterSilence * converterOpening
		}
	}
	return converterSilence
}
