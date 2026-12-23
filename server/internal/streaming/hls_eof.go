package streaming

import "log"

// nearEOFTailSeconds is the trailing window where seeking into the last slot of a
// multi-segment title can land past the last keyframe or decodable frame and cause
// FFmpeg to exit with zero segments.
const nearEOFTailSeconds = 2.0

// isNearEOFSlot reports whether starting a producer window at from lands in the
// terminal near-EOF slot of a multi-segment stream. Short clips (<3 segments) and
// segment 0 are never treated as near-EOF so real failures are never hidden.
func isNearEOFSlot(duration float64, from int, timeline *copyTimeline) bool {
	if from <= 0 || duration <= 0 {
		return false
	}
	if timeline != nil {
		count := timeline.count()
		if count < 3 {
			return false
		}
		if from >= count-1 {
			return true
		}
		return duration-timeline.Boundaries[from] <= HLSSegmentSeconds+nearEOFTailSeconds
	}
	count := hlsSegmentCount(duration)
	if count < 3 {
		return false
	}
	if from >= count-1 {
		return true
	}
	return duration-float64(from)*HLSSegmentSeconds <= HLSSegmentSeconds+nearEOFTailSeconds
}

// clampStartIndex keeps a stream's initial producer slot inside the known segment
// grid and steps back from a tiny (<2s) trailing EOF sliver on multi-segment titles
// so startup seeks near EOF do not launch FFmpeg past the final frame.
func clampStartIndex(index int, duration float64, timeline *copyTimeline) int {
	if index < 0 || index >= HLSMaxSegments {
		return 0
	}
	if timeline != nil {
		count := timeline.count()
		if count <= 0 {
			return 0
		}
		if index >= count {
			index = count - 1
		}
		if index > 0 && duration > 0 && duration-timeline.Boundaries[index] < nearEOFTailSeconds {
			index--
		}
		return index
	}
	count := hlsSegmentCount(duration)
	if count <= 0 {
		return index
	}
	if index >= count {
		index = count - 1
	}
	if index > 0 && duration-float64(index)*HLSSegmentSeconds < nearEOFTailSeconds {
		index--
	}
	return index
}

// startOnTimeline moves a stream's first run to the segment its start position is really in.
// The run was numbered on the six-second grid before the source's own keyframes were known,
// and the two part ways as soon as keyframes are further apart than that: on ten-second ones
// an hour in is slot 600 of the grid and segment 360 of the title. Nobody has been given a
// playlist yet, so nothing has asked for a segment by its old number.
func (h *HLS) startOnTimeline(id string, owned *hlsWindow, from int, timeline *copyTimeline) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.streams[id]
	if s == nil || h.windows[id] != owned {
		return from
	}
	position := float64(from) * HLSSegmentSeconds
	if from == clampStartIndex(hlsGridIndex(s.initialPosition, s.duration), s.duration, nil) {
		position = s.initialPosition
	}
	from = clampStartIndex(timeline.indexAt(position), s.duration, timeline)
	owned.start, owned.produced = from, from-1
	return from
}

// finishNearEOFEmptyRun cleanly terminates a near-EOF producer run that produced no
// segments at or after from (for example, seeking past the final keyframe). Instead of
// failing the stream with converter_failed (500/410) and poisoning route failure memory
// for 6 hours, it truncates the published playlist to from-1 and wakes waiters.
func (h *HLS) finishNearEOFEmptyRun(id, dir string, owned *hlsWindow, delivery *DeliveryPlan, timeline *copyTimeline, from int) bool {
	if from <= 0 || !h.isCurrentWindow(id, owned) {
		return false
	}
	nextTimeline, truncDur, err := truncatePublishedManifest(dir, delivery, timeline, from-1, h.initialPosition(id))
	if err != nil {
		return false
	}
	h.mu.Lock()
	if h.windows[id] == owned {
		if timeline != nil {
			h.timelines[id] = nextTimeline
		}
		if s := h.streams[id]; s != nil && s.state == streamLive {
			s.duration = truncDur
			s.output = "complete"
			h.signalLocked(s)
		}
	}
	h.mu.Unlock()
	log.Printf("Conversion %s: near-EOF seek at slot %d produced no frames; truncated playlist to %d slots (%.2fs)", id, from, from, truncDur)
	return true
}
