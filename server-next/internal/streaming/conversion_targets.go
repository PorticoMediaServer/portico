package streaming

import (
	"sort"
	"strings"
	"sync/atomic"

	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

// Planner and producer share one output inventory.
type ConversionVideoOutput = decoder.ConversionVideoOutput
type ConversionAudioOutput = decoder.ConversionAudioOutput
type ConversionOutputs = decoder.ConversionOutputs

func DefaultConversionOutputs() ConversionOutputs {
	return decoder.AvailableConversionOutputs(decoder.CurrentToolchain())
}

var conversionOutputs atomic.Pointer[ConversionOutputs]

// SetConversionOutputs replaces what the planner may ask the converter for.
// The composition root calls it once the converter's own abilities are known
// (HEVC and HDR-preserving pictures, lossless and wider audio).
func SetConversionOutputs(o ConversionOutputs) {
	conversionOutputs.Store(&o)
}

func currentConversionOutputs() ConversionOutputs {
	if o := conversionOutputs.Load(); o != nil {
		return *o
	}
	return DefaultConversionOutputs()
}

// videoOutput is the picture a conversion is planned to produce.
type videoOutput struct {
	Codec     string
	BitDepth  int
	Range     string
	Transport string
}

// keptRange is the HDR range a conversion could keep for this source on this
// device: the range the device would be shown from the original, when it is
// HDR10 or HLG. Dolby Vision is kept through its base layer.
func keptRange(v *SourceVideo, client ClientProfile, codec *ClientVideoCodec) string {
	if v == nil || v.DynamicRange == "" || v.DynamicRange == mediafacts.RangeSDR {
		return ""
	}
	r := v.DynamicRange
	if r == "hdr10plus" || r == "hdr10_plus" {
		r = mediafacts.RangeHDR10
	}
	if r == mediafacts.RangeDolbyVision {
		r = dolbyVisionFallback(v)
		if r == "" && v.DolbyVisionProfile == 5 {
			// Profile 5 has no base layer, so a conversion is the only route.
			// A display that shows HDR10 gets a reshaped HDR10 picture, not SDR
			// (VIDEO §3 VS-1e).
			r = mediafacts.RangeHDR10
		}
	}
	if r != mediafacts.RangeHDR10 && r != mediafacts.RangeHLG {
		return ""
	}
	if codec == nil || !containsString(codec.DynamicRanges, r) || !client.presents(r) {
		return ""
	}
	return r
}

// chooseVideoOutput picks the picture a conversion produces for this device. ok is false
// when no output of this server reaches the device.
//
// Live transcoding follows a Plex/Jellyfin hardware-first and display-capped policy:
//   - Tier 0 (Hardware): any qualified hardware video encoder reaching the client always
//     outranks software encoders so live transcoding never falls into multi-core software
//     libx265/libsvtav1 when real-time hardware encoding is available.
//   - Tier 1 (Non-AV1 software): when no hardware encoder reaches the client, software
//     H.264/HEVC (libx264/libx265) is always tried before software AV1.
//   - Tier 2 (Software AV1): libsvtav1/libaom-av1 is a last resort only when neither
//     hardware nor software H.264/HEVC can reach the client.
//
// Within a tier, HDR is kept when allowHDR is true and the tier has a 10-bit output that
// carries the display's HDR range; otherwise SDR outputs in that tier are tried (8-bit when
// tone-mapped, preferring the source's bit depth, then larger display-capped produced
// picture, then HEVC, H.264, AV1). When tone mapping is off (allowHDR && !toneMapped), an
// HDR-preserving pass runs across all three tiers before any SDR pass so an HDR display
// never receives unmapped, washed-out PQ/HLG video when a software HDR output is available.
func chooseVideoOutput(v *SourceVideo, client ClientProfile, transports []ClientTransport, allowHDR, toneMapped, allowAudioCopy bool,
	outputs ConversionOutputs, audio *SourceAudio, target QualityTarget) (videoOutput, bool) {
	preferredDepth := 8
	if v != nil && v.BitDepth >= 10 {
		preferredDepth = 10
	}
	area := func(o ConversionVideoOutput) int {
		w, h := producedSize(client.videoCodec(o.Codec), o.BitDepth, v, client.Display, target.MaxVideoHeight, target.MaxVideoWidth)
		return w * h
	}
	var hwOutputs, swFastOutputs, swAV1Outputs []ConversionVideoOutput
	for _, o := range outputs.Video {
		switch {
		case o.Hardware:
			hwOutputs = append(hwOutputs, o)
		case o.Codec != "av1":
			swFastOutputs = append(swFastOutputs, o)
		default:
			swAV1Outputs = append(swAV1Outputs, o)
		}
	}
	sortPool := func(pool []ConversionVideoOutput) []ConversionVideoOutput {
		if len(pool) == 0 {
			return nil
		}
		ordered := append([]ConversionVideoOutput{}, pool...)
		sort.SliceStable(ordered, func(i, j int) bool {
			a, b := ordered[i], ordered[j]
			if (a.BitDepth == preferredDepth) != (b.BitDepth == preferredDepth) {
				return a.BitDepth == preferredDepth
			}
			if x, y := area(a), area(b); x != y {
				return x > y
			}
			return codecOrder(a.Codec) < codecOrder(b.Codec)
		})
		return ordered
	}
	pickHDR := func(ordered []ConversionVideoOutput) (videoOutput, bool) {
		for _, o := range ordered {
			if o.BitDepth < 10 {
				continue
			}
			if kept := keptRange(v, client, client.videoCodec(o.Codec)); kept != "" && containsString(o.Ranges, kept) {
				if chosen, ok := tryVideoOutput(o, kept, client, transports, outputs, audio, target, allowAudioCopy); ok {
					return chosen, true
				}
			}
		}
		return videoOutput{}, false
	}
	pickSDR := func(ordered []ConversionVideoOutput) (videoOutput, bool) {
		for _, o := range ordered {
			if toneMapped && o.BitDepth != 8 {
				continue
			}
			if chosen, ok := tryVideoOutput(o, mediafacts.RangeSDR, client, transports, outputs, audio, target, allowAudioCopy); ok {
				return chosen, true
			}
		}
		return videoOutput{}, false
	}
	tiers := [][]ConversionVideoOutput{
		sortPool(hwOutputs),
		sortPool(swFastOutputs),
		sortPool(swAV1Outputs),
	}
	if allowHDR && !toneMapped {
		for _, ordered := range tiers {
			if chosen, ok := pickHDR(ordered); ok {
				return chosen, true
			}
		}
		for _, ordered := range tiers {
			if chosen, ok := pickSDR(ordered); ok {
				return chosen, true
			}
		}
		return videoOutput{}, false
	}
	for _, ordered := range tiers {
		if allowHDR {
			if chosen, ok := pickHDR(ordered); ok {
				return chosen, true
			}
		}
		if chosen, ok := pickSDR(ordered); ok {
			return chosen, true
		}
	}
	return videoOutput{}, false
}

// chooseVideoOutputForServer runs chooseVideoOutput and, when an HDR conversion lands on
// an SDR output that requires tone mapping on a server lacking a tone-mapping filter,
// retries with keep-HDR priority so HDR displays fall back to software HDR instead of
// failing the conversion route.
func chooseVideoOutputForServer(
	server *decoder.ToolchainFacts, hardware decoder.HardwareProbe, v *SourceVideo, client ClientProfile,
	transports []ClientTransport, allowHDR, toneMapped, allowAudioCopy bool,
	outputs ConversionOutputs, audio *SourceAudio, target QualityTarget,
) (videoOutput, bool) {
	chosen, ok := chooseVideoOutput(v, client, transports, allowHDR, toneMapped, allowAudioCopy, outputs, audio, target)
	if !ok || !allowHDR || !toneMapped || chosen.Range != mediafacts.RangeSDR {
		return chosen, ok
	}
	if containsString(rejectionCodes(serverConversionRejections(server, hardware, v, nil, chosen.Codec, "", true)), "hdr_tone_mapping_filter_unavailable") {
		if hdrChoice, hdrOK := chooseVideoOutput(v, client, transports, true, false, allowAudioCopy, outputs, audio, target); hdrOK && hdrChoice.Range != mediafacts.RangeSDR {
			return hdrChoice, true
		}
	}
	return chosen, true
}

// tryVideoOutput is one output in one range, if the device decodes it and one of its HLS
// transports takes it, with the transport whose sound suits the device best.
func tryVideoOutput(
	o ConversionVideoOutput,
	r string,
	client ClientProfile,
	transports []ClientTransport,
	outputs ConversionOutputs,
	audio *SourceAudio,
	target QualityTarget,
	allowAudioCopy bool,
) (videoOutput, bool) {
	codec := client.videoCodec(o.Codec)
	if codec == nil || !codec.decodesDepth(o.BitDepth) || !containsString(o.Ranges, r) {
		return videoOutput{}, false
	}
	if r == mediafacts.RangeSDR && len(codec.DynamicRanges) > 0 && !containsString(codec.DynamicRanges, mediafacts.RangeSDR) {
		return videoOutput{}, false
	}
	profile := "high"
	if o.Codec == "hevc" {
		profile = "main"
		if o.BitDepth == 10 {
			profile = "main 10"
		}
	}
	if o.Codec == "av1" {
		profile = "main"
	}
	if o.Codec == "h264" {
		profile = convertedH264Profile(codec)
	}
	if profile == "" || len(codec.Profiles) > 0 && !convertedProfileAllowed(profile, codec.Profiles) {
		return videoOutput{}, false
	}
	var best videoOutput
	score := -1
	for _, name := range o.Transports {
		for _, t := range transports {
			if t.Transport != name || !containsString(t.Video, o.Codec) {
				continue
			}
			audioScore := 0
			if audio != nil {
				converted := audioOutputFor(audio, client, target, &t, outputs)
				if !converted.NoRate {
					audioScore = converted.Channels * 10
					if converted.LosslessCodec {
						audioScore++
					}
				}
				if allowAudioCopy && len(audioRejections(audio, client, t)) == 0 && serverCopyAudio(name, audio.Codec) && !bitrateOver(max(audio.BitRate, audio.MaxBitRate), target.MaxAudioBitrateBPS) {
					audioScore = 1000
				}
				if audioScore == 0 {
					continue
				}
			}
			if audioScore > score {
				best, score = videoOutput{Codec: o.Codec, BitDepth: o.BitDepth, Range: r, Transport: name}, audioScore
			}
		}
	}
	return best, score >= 0
}

// codecOrder is the order outputs of one bit depth are tried in.
func codecOrder(codec string) int {
	switch codec {
	case "hevc":
		return 0
	case "h264":
		return 1
	case "av1":
		return 2
	}
	return 3
}

// losslessAudio reports whether a source track is losslessly coded, so that
// converting it to a lossy codec gives something up.
func losslessAudio(a *SourceAudio) bool {
	if a == nil {
		return false
	}
	switch a.Codec {
	case "flac", "alac", "truehd", "pcm", "mlp", "wavpack", "ape", "tta":
		return true
	case "dts":
		profile := strings.ToLower(a.Profile)
		return strings.Contains(profile, "ma") && strings.Contains(profile, "hd")
	}
	return false
}

func convertedProfileAllowed(profile string, profiles []string) bool {
	for _, p := range profiles {
		if profileName(p) == profileName(profile) || profile == "baseline" && profileName(p) == "constrained_baseline" {
			return true
		}
	}
	return false
}

func convertedH264Profile(c *ClientVideoCodec) string {
	if c == nil || len(c.Profiles) == 0 {
		return "high"
	}
	for _, p := range []string{"high", "main", "baseline"} {
		if convertedProfileAllowed(p, c.Profiles) || p == "baseline" && convertedProfileAllowed("constrained baseline", c.Profiles) {
			return p
		}
	}
	return ""
}
