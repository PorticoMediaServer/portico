package streaming

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// restart discards every converted segment and moves the producer to the grid
// slot covering position. A rung change is exactly this: the output that exists
// was cut for a different target, so it is not this session's output any more.
// A plain seek does not come through here — it keeps its converted segments and
// only moves the producer, which is what makes seeking back instant.
func (h *HLS) restart(ctx context.Context, id string, positionSeconds float64) {
	// The plan may have changed between copying and converting the picture, and
	// with it the timeline. The cut list in memory belongs to the old plan; the
	// published playlist is rewritten by the next producer.
	h.mu.Lock()
	delete(h.timelines, id)
	h.mu.Unlock()
	index := 0
	if positionSeconds > 0 {
		index = int(positionSeconds) / HLSSegmentSeconds
	}
	if timeline := h.sessionTimeline(ctx, id); timeline != nil {
		index = timeline.indexAt(positionSeconds)
	}
	if index < 0 || index >= HLSMaxSegments {
		return
	}
	var waits []<-chan struct{}
	var cancels []context.CancelFunc
	for {
		if err := h.waitOutputMove(ctx, id); err != nil {
			return
		}
		h.mu.Lock()
		if h.moving[id] != nil {
			h.mu.Unlock()
			continue
		}
		if h.cleaning[id] {
			h.mu.Unlock()
			return
		}
		// Reserve cleaning before releasing h.mu so no new producer, reader, or spill
		// can enter while active producers and readers drain.
		if h.cleaning == nil {
			h.cleaning = map[string]bool{}
		}
		h.cleaning[id] = true
		if s := h.streams[id]; s != nil && s.bookAhead != nil {
			cancels = append(cancels, s.bookAhead.cancel)
		}
		for key, cancel := range h.active {
			if producerSession(key) == id {
				if w := h.windows[key]; w != nil {
					w.retired = true
					waits = append(waits, w.done)
				}
				cancels = append(cancels, cancel)
			}
		}
		h.mu.Unlock()
		break
	}
	cleared := false
	clear := func() {
		if cleared {
			return
		}
		cleared = true
		h.mu.Lock()
		delete(h.cleaning, id)
		h.mu.Unlock()
	}
	defer clear()
	for _, cancel := range cancels {
		cancel()
	}
	for _, done := range waits {
		select {
		case <-done:
		case <-ctx.Done():
			return
		}
	}
	drainCtx, stopDrain := context.WithTimeout(ctx, 10*time.Second)
	defer stopDrain()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	var dir string
	for {
		h.mu.Lock()
		busy := h.sessionActiveLocked(id) || h.outputBusy[id] > 0 || h.moving[id] != nil
		if !busy {
			dir = h.outputDirLocked(id)
			h.mu.Unlock()
			break
		}
		h.mu.Unlock()
		select {
		case <-drainCtx.Done():
			return
		case <-tick.C:
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil && !os.IsNotExist(err) {
		return
	}
	for _, entry := range entries {
		if _, ok := hlsSegmentIndex(entry.Name()); ok || entry.Name() == "generation" || strings.HasPrefix(entry.Name(), "audio-") || strings.HasPrefix(entry.Name(), "init") ||
			strings.HasSuffix(entry.Name(), ".m3u8") {
			_ = os.Remove(filepath.Join(dir, entry.Name()))
		}
	}
	h.mu.Lock()
	delete(h.freed, id)
	if s := h.streams[id]; s != nil {
		s.served = -1
	}
	h.mu.Unlock()
	clear()
	_ = h.start(ctx, id, index)
}
