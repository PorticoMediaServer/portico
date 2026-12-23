package streaming

import (
	"strconv"

	"github.com/PorticoMediaServer/portico/server/internal/decoder"
)

// planVideoMap returns the FFmpeg -map selector for the planned video stream:
// the absolute source stream index when known, or 0:V:0 (non-attached video)
// so cover-art streams are never selected in place of programme video.
func planVideoMap(plan *DeliveryPlan) string {
	if plan != nil && plan.VideoStream != nil && *plan.VideoStream >= 0 {
		return "0:" + strconv.Itoa(*plan.VideoStream)
	}
	return "0:V:0"
}

// applyFragmentedCopyOptions adds +delay_moov to the segment muxer's MP4
// options so movenc waits for the first packet's parameter sets before writing
// the moov/hvcC box.
func applyFragmentedCopyOptions(pack []string, fragmented bool) {
	if !fragmented {
		return
	}
	for i := 0; i+1 < len(pack); i++ {
		if pack[i] == "-segment_format_options" {
			pack[i+1] = decoder.FragmentedCopyMovflags(pack[i+1])
			return
		}
	}
}

// truncatePublishedManifest rewrites the published VOD playlist to the actual
// number of segments produced when a clean converter run reaches EOF short of
// the container header's declared duration.
func truncatePublishedManifest(dir string, plan *DeliveryPlan, timeline *copyTimeline, produced int, start float64) (*copyTimeline, float64, error) {
	if produced < 0 {
		return timeline, 0, nil
	}
	count := produced + 1
	var truncated *copyTimeline
	var truncDuration float64
	var manifest []byte
	if timeline != nil {
		if count >= timeline.count() {
			return timeline, timeline.Boundaries[len(timeline.Boundaries)-1], nil
		}
		boundaries := append([]float64(nil), timeline.Boundaries[:count+1]...)
		truncated = &copyTimeline{Boundaries: boundaries}
		truncDuration = boundaries[len(boundaries)-1]
		manifest = copyTimelineManifest(truncated)
	} else {
		truncDuration = float64(count) * HLSSegmentSeconds
		manifest = hlsTimelineManifest(truncDuration)
	}
	if plan != nil && plan.OutputContainer == "fmp4_hls" {
		manifest = fragmentedManifest(manifest)
	}
	var updatedPlan *DeliveryPlan
	if plan != nil {
		copied := *plan
		copied.Duration = truncDuration
		updatedPlan = &copied
	}
	if err := publishRenditionManifests(dir, updatedPlan, manifest, start, truncDuration); err != nil {
		return timeline, 0, err
	}
	return truncated, truncDuration, nil
}
