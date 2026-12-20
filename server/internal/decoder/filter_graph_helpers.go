package decoder

import "strconv"

// isBitmapBurnIn reports whether format is an image-based subtitle stream that
// must composite onto the source coded canvas before SAR-aware scaling.
func isBitmapBurnIn(format string) bool {
	switch format {
	case "pgs", "vobsub", "mks", "dvb":
		return true
	}
	return false
}

// sourceVideoPad names the video input pad for -filter_complex graphs: the
// planned absolute stream index when known, or 0:V:0 (non-attached video) so
// cover art streams are never selected.
func sourceVideoPad(streamIndex *int) string {
	if streamIndex != nil && *streamIndex >= 0 {
		return "[0:" + strconv.Itoa(*streamIndex) + "]"
	}
	return "[0:V:0]"
}

// zscaleBoundedScaleFilter downscales in 10-bit YUV with bicubic filtering and
// square-pixel SAR normalization before CPU HDR-to-SDR linear/float32 tone map.
func zscaleBoundedScaleFilter(width, height int) string {
	display := "min(iw*sar,ih*dar)"
	ratio := "1"
	if width > 0 {
		ratio = "min(" + ratio + "," + strconv.Itoa(width) + "/(iw*sar))"
	}
	if height > 0 {
		ratio = "min(" + ratio + "," + strconv.Itoa(height) + "/ih)"
	}
	return "zscale=w='max(2,trunc(" + display + "*" + ratio + "/2)*2)':h='max(2,trunc(ih*" + ratio + "/2)*2)':f=bicubic,setsar=1"
}

// libplaceboScaleArgs formats inline w/h scaling options for a single-pass
// Vulkan libplacebo reshape + tone-map + downscale filter.
func libplaceboScaleArgs(width, height int, sar string) string {
	if width <= 0 && height <= 0 {
		return ""
	}
	if sarNum, sarDen, anamorphic := parseSAR(sar); anamorphic {
		sarScale := strconv.Itoa(sarNum) + "/" + strconv.Itoa(sarDen)
		ratio := "1"
		if width > 0 {
			ratio = "min(" + ratio + "," + strconv.Itoa(width) + "/(iw*" + sarScale + "))"
		}
		if height > 0 {
			ratio = "min(" + ratio + "," + strconv.Itoa(height) + "/ih)"
		}
		return "w='max(2,trunc(iw*" + sarScale + "*" + ratio + "/2)*2)':h='max(2,trunc(ih*" + ratio + "/2)*2)':reset_sar=1:"
	}
	ratio := "1"
	if width > 0 {
		ratio = "min(" + ratio + "," + strconv.Itoa(width) + "/iw)"
	}
	if height > 0 {
		ratio = "min(" + ratio + "," + strconv.Itoa(height) + "/ih)"
	}
	return "w='max(2,trunc(iw*" + ratio + "/2)*2)':h='max(2,trunc(ih*" + ratio + "/2)*2)':"
}
