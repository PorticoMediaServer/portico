package streaming

import (
	"math"
	"strconv"
	"strings"

	"github.com/PorticoMediaServer/portico/server/internal/qualityladder"
)

func convertedDimensions(p DeliveryPlan) (int, int) {
	if p.Trace == nil || p.Trace.Video == nil {
		return p.TargetWidth, p.TargetHeight
	}
	v := p.Trace.Video
	if v.Width <= 0 || v.Height <= 0 {
		return p.TargetWidth, p.TargetHeight
	}
	w, h := float64(v.Width), float64(v.Height)
	if v.Rotation%180 != 0 {
		w, h = h, w
	}
	// Pixel aspect applies along the original picture's horizontal axis.
	parts := strings.Split(v.SampleAspectRatio, ":")
	if len(parts) == 2 {
		n, ne := strconv.ParseFloat(parts[0], 64)
		d, de := strconv.ParseFloat(parts[1], 64)
		if ne == nil && de == nil && n > 0 && d > 0 {
			if v.Rotation%180 != 0 {
				h *= n / d
			} else {
				w *= n / d
			}
		}
	}
	ratio := 1.0
	if p.TargetWidth > 0 && w > 0 {
		ratio = math.Min(ratio, float64(p.TargetWidth)/w)
	}
	if p.TargetHeight > 0 && h > 0 {
		ratio = math.Min(ratio, float64(p.TargetHeight)/h)
	}
	return max(2, int(w*ratio)/2*2), max(2, int(h*ratio)/2*2)
}

// effectiveSourceDimensions returns the display-oriented square-pixel dimensions of a
// source video after applying rotation and sample aspect ratio.
func effectiveSourceDimensions(video *SourceVideo) (w, h int) {
	if video == nil || video.Width <= 0 || video.Height <= 0 {
		return 0, 0
	}
	w, h = video.Width, video.Height
	if video.Rotation%180 != 0 {
		w, h = h, w
	}
	if parts := strings.Split(video.SampleAspectRatio, ":"); len(parts) == 2 {
		n, ne := strconv.ParseFloat(parts[0], 64)
		d, de := strconv.ParseFloat(parts[1], 64)
		if ne == nil && de == nil && n > 0 && d > 0 {
			if video.Rotation%180 != 0 {
				h = max(2, int(math.Round(float64(h)*n/d)))
			} else {
				w = max(2, int(math.Round(float64(w)*n/d)))
			}
		}
	}
	return w, h
}

// displayConversionBox returns the orientation-matched display ceiling for a video
// conversion, or (0, 0) when the device did not report display geometry. Portrait and
// landscape displays are matched to the source video's effective orientation (after
// rotation and pixel aspect ratio) so a portrait phone reporting 1179x2556 caps a
// 16:9 landscape film by 2556x1179 rather than shrinking it to 1179x662.
func displayConversionBox(display ClientDisplay, video *SourceVideo) (maxWidth, maxHeight int) {
	if display.Width <= 0 || display.Height <= 0 {
		return 0, 0
	}
	longSide := max(display.Width, display.Height)
	shortSide := min(display.Width, display.Height)
	if w, h := effectiveSourceDimensions(video); w > 0 && h > 0 && h > w {
		return shortSide, longSide
	}
	return longSide, shortSide
}

// conversionBox is the most a conversion to one of a device's codecs may be: the codec's own
// limits at this bit depth, the attached display's orientation-matched dimensions when
// reported, and the quality target's box (its height and the width that height names). A
// conversion makes the source fitted into it (convertedDimensions). The
// quality's box is written for a picture on its side: an upright one gets it turned upright.
func conversionBox(codec *ClientVideoCodec, depth int, video *SourceVideo, display ClientDisplay, maxHeight, maxWidth int) (width, height int) {
	dispW, dispH := displayConversionBox(display, video)
	sourceW, sourceH := effectiveSourceDimensions(video)
	if sourceH > sourceW && maxHeight > 0 {
		if maxWidth <= 0 {
			maxWidth = qualityladder.BoxWidth(maxHeight)
		}
		maxWidth, maxHeight = min(maxWidth, maxHeight), max(maxWidth, maxHeight)
	}
	width = narrowCeiling(maxWidth, dispW)
	height = maxHeight
	if dispH > 0 && (height == 0 || dispH < height) && sourceH > dispH {
		height = dispH
	}
	if codec == nil {
		return width, height
	}
	if video != nil {
		point := codec.forConversion(depth, sourceW, sourceH, video.FrameRate)
		codec = &point
	}
	width = narrowCeiling(codec.MaxWidth, width)
	if codec.MaxHeight > 0 && (height == 0 || codec.MaxHeight < height) && sourceH > codec.MaxHeight {
		height = codec.MaxHeight
	}
	return width, height
}

// producedSize is the picture a conversion to this codec and bit depth makes of a source.
func producedSize(codec *ClientVideoCodec, depth int, video *SourceVideo, display ClientDisplay, maxHeight, maxWidth int) (int, int) {
	if video == nil {
		return 0, 0
	}
	width, height := conversionBox(codec, depth, video, display, maxHeight, maxWidth)
	return convertedDimensions(DeliveryPlan{TargetWidth: width, TargetHeight: height, Trace: &DecisionTrace{Video: traceVideoSource(video)}})
}
