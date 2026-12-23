package streaming

import (
	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/mediafacts"
)

func classifyLiveConverterError(err error, diagnostic string) string {
	return runFailureCode(err, diagnostic, nil)
}

func canDowngradeLiveCopy(err error, diagnostic string, cfg DeliveryConfiguration) bool {
	if err == nil || !cfg.VideoConversionAllowed(true) {
		return false
	}
	// Only the converter refusing what it was asked to repackage says that converting it
	// may work: a full disk or a converter that cannot start would fail the same way again.
	return classifyLiveConverterError(err, diagnostic) == FailureConverter
}

// safeLiveConversionPlan downgrades a failed live copy-remux plan to safe software
// H.264/AAC MPEG-TS HLS conversion so a problematic broadcast can continue playing.
func safeLiveConversionPlan(plan DeliveryPlan, cfg DeliveryConfiguration) DeliveryPlan {
	safe := plan
	if safe.Profile == "" {
		safe.Profile = DeliveryProfileLegacy
	}
	safe.Strategy = DeliverySafeFallback
	safe.OutputContainer = "mpegts_hls"
	safe.VideoAction = "convert"
	safe.OutputVideoCodec = "h264"
	safe.OutputBitDepth = 8
	safe.OutputRange = mediafacts.RangeSDR
	safe.HardwareBackend = string(decoder.BackendSoftware)
	safe.HardwareNative = false
	safe.HardwareDevice = ""
	safe.ConversionTarget = nil

	outHeight := safe.TargetHeight
	if outHeight <= 0 || outHeight > 1080 {
		outHeight = 1080
	}
	if safe.TargetHeight > 1080 {
		safe.TargetHeight = 1080
		safe.TargetWidth = 1920
	}
	defaultRate := decoder.CodecVideoBitrate("h264", outHeight)
	if safe.VideoBitrateBPS <= 0 || safe.VideoBitrateBPS > defaultRate {
		safe.VideoBitrateBPS = defaultRate
	}
	if safe.AudioAction != "none" {
		safe.AudioAction = "convert"
		safe.OutputAudioCodec = "aac"
		safe.AudioChannels = 2
		safe.AudioBitrateBPS = 192_000
		safe.AudioSampleRate = 48000
		safe.AudioLossless = false
	}
	if plan.Trace != nil && plan.Trace.Video != nil {
		v := plan.Trace.Video
		if v.Interlaced != nil && *v.Interlaced {
			safe.Deinterlace = true
		}
		if v.DynamicRange != "" && v.DynamicRange != mediafacts.RangeSDR {
			safe.ToneMap = cfg.ToneMapping
			safe.ToneMapOff = !cfg.ToneMapping
		}
	}
	if !containsReason(safe.ReasonCodes, ReasonSafeFallback) {
		safe.ReasonCodes = append(append([]string{}, plan.ReasonCodes...), ReasonSafeFallback)
	}
	return safe
}
