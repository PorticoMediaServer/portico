package streaming

import (
	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/mediafacts"
)

func safeFallbackRejections(
	in DeliveryInput,
	cfg DeliveryConfiguration,
	video *SourceVideo,
	audio *SourceAudio,
	audioOnly, hdr, conversionAllowed bool,
	base []RouteRejection,
) []RouteRejection {
	rejections := append([]RouteRejection(nil), base...)
	if in.NoHLS {
		rejections = append(rejections, RouteRejection{RejectServerOutput, "no converter on this server"})
	}
	if !conversionAllowed || !audioOnly && !cfg.VideoConversionAllowed(in.TranscodingEnabled) {
		rejections = append(rejections, RouteRejection{RejectTranscodingDisabled, ""})
	}
	hardware := in.Hardware
	if in.BurnIn {
		hardware.NativeFilters = false
	}
	safeVideoCodec := ""
	if !audioOnly {
		safeVideoCodec = "h264"
		if video != nil && video.DynamicRange == mediafacts.RangeDolbyVision && dolbyVisionFallback(video) == "" &&
			!decoder.CanReshapeDolbyVision(in.Server, hardware, video.DolbyVisionProfile, mediafacts.RangeSDR, hdr && cfg.ToneMapping) {
			rejections = append(rejections, RouteRejection{RejectDolbyVision, "no qualified reshape route"})
		}
	}
	safeAudioCodec := ""
	if audio != nil {
		safeAudioCodec = "aac"
	}
	return append(rejections, serverConversionRejections(in.Server, hardware, video, audio, safeVideoCodec, safeAudioCodec, !audioOnly && hdr && cfg.ToneMapping)...)
}

func applyConversionHardware(p *DeliveryPlan, in DeliveryInput, video *SourceVideo, codec string, bitDepth int) {
	selectedHardware := measuredConversionProbe(in.Server, in.Hardware, codec, bitDepth)
	p.HardwareDevice = selectedHardware.Device
	if selectedHardware.Available {
		p.HardwareBackend, p.HardwareNative = string(selectedHardware.Backend), selectedHardware.NativeFilters
		if p.ToneMap {
			p.HardwareNative = selectedHardware.NativeToneMapping(video != nil && video.MasterDisplay != "")
		}
		if !p.ToneMap {
			p.HardwareNative = p.HardwareNative || selectedHardware.ScaleFilters
		}
		p.ReasonCodes = append(p.ReasonCodes, ReasonHardwareBackend)
	} else {
		p.ReasonCodes = append(p.ReasonCodes, ReasonSoftwareFallback)
	}
}

func applySafeFallbackPlan(
	p DeliveryPlan,
	in DeliveryInput,
	cfg DeliveryConfiguration,
	client ClientProfile,
	video *SourceVideo,
	audio *SourceAudio,
	audioOnly, hdr bool,
	height, ceiling int,
	trace *DecisionTrace,
) DeliveryPlan {
	trace.Notes = append(trace.Notes, NoteSafeFallback)
	p.OutputContainer = "mpegts_hls"
	if audio == nil {
		p.AudioAction, p.OutputAudioCodec = "none", ""
	} else {
		ch := 2
		bitrate := 192_000
		if audio.Channels == 1 {
			ch = 1
			bitrate = 128_000
		}
		if in.Target.MaxAudioBitrateBPS > 0 && in.Target.MaxAudioBitrateBPS < bitrate {
			bitrate = in.Target.MaxAudioBitrateBPS
		}
		p.AudioAction, p.OutputAudioCodec, p.AudioChannels, p.AudioBitrateBPS = "convert", "aac", ch, bitrate
		p.AudioSampleRate, p.AudioLossless = 48000, false
		if audio.Channels > 2 {
			p.Downmix = DownmixITULimited
		}
	}
	if audioOnly {
		p.VideoAction, p.OutputVideoCodec = "none", ""
		return p
	}
	p.VideoAction, p.OutputVideoCodec = "convert", "h264"
	p.OutputBitDepth, p.OutputRange = 8, mediafacts.RangeSDR
	safeH264 := safeFallbackH264Codec(client.videoCodec("h264"))
	p.TargetWidth, p.TargetHeight = conversionBox(&safeH264, 8, video, client.Display, in.Target.MaxVideoHeight, in.Target.MaxVideoWidth)
	p.QualityHeight = in.Target.MaxVideoHeight
	outHeight := height
	if p.TargetHeight > 0 {
		outHeight = min(outHeight, pictureLines(p.TargetWidth, p.TargetHeight))
	}
	if outHeight == 0 || outHeight > 1080 {
		outHeight = 1080
	}
	p.VideoBitrateBPS = decoder.CodecVideoBitrate("h264", outHeight)
	if ceiling > 0 {
		p.VideoBitrateBPS = min(p.VideoBitrateBPS, ceiling)
	}
	if safeH264.MaxBitrateBPS > 0 {
		p.VideoBitrateBPS = min(p.VideoBitrateBPS, safeH264.MaxBitrateBPS)
	}
	if hdr {
		if cfg.ToneMapping {
			p.ToneMap = true
		} else {
			p.ToneMapOff = true
			trace.Notes = append(trace.Notes, NoteToneMapOwnerOff)
		}
	}
	if video != nil {
		p.Deinterlace = video.Interlaced
		if video.FrameRate > safeH264.MaxFrameRate+0.01 {
			p.MaxFrameRate = safeH264.MaxFrameRate
		}
	}
	applyConversionHardware(&p, in, video, "h264", 8)
	return p
}

func finishVideoConversionPlan(
	p DeliveryPlan,
	in DeliveryInput,
	cfg DeliveryConfiguration,
	client ClientProfile,
	picture videoOutput,
	video *SourceVideo,
	hdr, overHeight bool,
	height, ceiling int,
	trace *DecisionTrace,
) DeliveryPlan {
	encoded := client.videoCodec(picture.Codec)
	p.TargetWidth, p.TargetHeight = conversionBox(encoded, picture.BitDepth, video, client.Display, in.Target.MaxVideoHeight, in.Target.MaxVideoWidth)
	p.QualityHeight = in.Target.MaxVideoHeight
	if encoded != nil && video != nil {
		point := encoded.forConversion(picture.BitDepth, video.Width, video.Height, video.FrameRate)
		encoded = &point
	}
	outHeight := height
	if p.TargetHeight > 0 {
		outHeight = min(outHeight, pictureLines(p.TargetWidth, p.TargetHeight))
	}
	p.VideoBitrateBPS = decoder.CodecVideoBitrate("h264", outHeight)
	if ceiling > 0 {
		p.VideoBitrateBPS = min(p.VideoBitrateBPS, ceiling)
	}
	if picture.Codec == "hevc" {
		p.VideoBitrateBPS = p.VideoBitrateBPS * 7 / 10
	}
	if picture.Codec == "av1" {
		p.VideoBitrateBPS = p.VideoBitrateBPS * 6 / 10
	}
	if encoded != nil && encoded.MaxBitrateBPS > 0 {
		p.VideoBitrateBPS = min(p.VideoBitrateBPS, encoded.MaxBitrateBPS)
	}
	dispW, dispH := displayConversionBox(client.Display, video)
	sourceW, sourceH := effectiveSourceDimensions(video)
	displayCapped := video != nil && ((dispH > 0 && sourceH > dispH) || (dispW > 0 && sourceW > dispW))
	if !overHeight && !displayCapped && in.Target.MaxVideoHeight == 0 && (p.QualityID == "original" || p.QualityID == "automatic" || p.QualityID == "") {
		p.VideoBitrateBPS = ceiling
		if encoded != nil {
			p.VideoBitrateBPS = narrowCeiling(p.VideoBitrateBPS, encoded.MaxBitrateBPS)
		}
	}
	// A conversion that keeps the source's HDR needs no tone mapping. One that
	// writes a standard picture from an HDR source does: left unmapped it is
	// simply wrong — grey and washed out — so the owner's switch is the only
	// thing that turns it off, and the trace says so.
	if hdr && picture.Range == mediafacts.RangeSDR {
		if cfg.ToneMapping {
			p.ToneMap = true
		} else {
			p.ToneMapOff = true
			trace.Notes = append(trace.Notes, NoteToneMapOwnerOff)
		}
	}
	if video != nil {
		p.Deinterlace = video.Interlaced
		limit := 60.0
		if encoded != nil && encoded.MaxFrameRate > 0 {
			limit = encoded.MaxFrameRate
		}
		if video.FrameRate > limit+0.01 {
			p.MaxFrameRate = limit
		}
	}
	applyConversionHardware(&p, in, video, picture.Codec, picture.BitDepth)
	return p
}
