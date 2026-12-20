package decoder

import (
	_ "embed"
	"errors"
	"math"
	"runtime"
	"strconv"
	"strings"
)

// ConversionRequest describes one video output rung. It is deliberately free of
// session identity: the same request always produces the same argument graph.
type ConversionRequest struct {
	// Source facts are never inferred from the requested output codec/depth.
	SourceVideoCodec          string
	SourceBitDepth            int
	SourceChromaSubsampling   string
	SourceWidth               int
	SourceHeight              int
	SourceVideoStream         *int
	SourceHasMasteringDisplay bool
	// HDR10+ carry is explicit intent over measured source facts. Empty intent
	// keeps the encoder's default-off behavior, regardless of bundle capability.
	HDR10PlusIntent HDR10PlusEncoding
	HDR10PlusSource HDR10PlusEncodeSource
	// SoftwareDecode disables only hardware decoding. Qualified hardware
	// filters/encoding may still upload the software-decoded frames.
	SoftwareDecode bool
	// DisableHardwareDecode also forces system-frame filters for rotated source
	// geometry corrections. Keep that meaning.
	DisableHardwareDecode bool
	// SourceSAR carries the source video's sample aspect ratio (e.g. "4:3", "32:27")
	// so hardware scalers can normalize anamorphic pixels on the GPU without a CPU bounce.
	SourceSAR string
	Target                *ConversionTarget
	BurnIn                *BurnIn
	Toolchain             *ToolchainFacts
	AudioCodec            string
	Probe                 HardwareProbe
	ConvertVideo          bool
	CopyVideo             bool
	ToneMap               bool
	ToneMapAlgorithm      string
	MaxHeight             int
	MaxWidth              int
	VideoBitrateBPS       int
	AudioBitrateBPS       int
	AudioChannels         int
	ConvertAudio          bool
	CopyAudio             bool
	SoftwarePreset        string
	// SoftwareThreads is how many threads a software video encode is given (see
	// ReservePlaybackEncode); 0 gives the two that background work keeps.
	SoftwareThreads int
	KeyframeSeconds int
	// Deinterlace inserts a deinterlacer ahead of every other picture filter.
	Deinterlace bool
	// MaxFrameRate caps the output rate; zero leaves the source rate alone.
	MaxFrameRate float64
	// Downmix replaces ffmpeg's implicit channel reduction with a fixed matrix,
	// make-up gain and a limiter, so the result does not depend on which sample
	// format the source decoder happened to produce.
	Downmix bool
	// AudioSampleRate is explicit when known; zero selects 48 kHz. Lossless
	// targets may select higher rates through ConversionTarget.
	AudioSampleRate int
}

// ConversionGraph is the argument contribution of one conversion. Input arguments
// precede -i; Video and Audio follow it. Stages document what actually ran where.
type ConversionGraph struct {
	ExtraInput []string        `json:"-"`
	VideoMap   string          `json:"-"`
	Input      []string        `json:"-"`
	Video      []string        `json:"-"`
	Audio      []string        `json:"-"`
	Stages     []HardwareStage `json:"stages"`
	Backend    HardwareBackend `json:"backend"`
}

// HardwareStagesRequireDevice carries the graph's device requirement to a
// bridge executor, including GPU filters paired with a software encoder.
func HardwareStagesRequireDevice(stages []HardwareStage) bool {
	for _, stage := range stages {
		if stage.Execution == ExecutionHardware {
			return true
		}
	}
	return false
}

// SoftwarePresets are the x264 presets an owner may choose.
var SoftwarePresets = []string{"ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower"}

const DefaultSoftwarePreset = "veryfast"

func ValidSoftwarePreset(p string) bool {
	for _, v := range SoftwarePresets {
		if v == p {
			return true
		}
	}
	return false
}

// hostOS is runtime.GOOS; tests may override it to check platform-specific graphs.
var hostOS = runtime.GOOS

// CanReshapeDolbyVision reports whether this server can reshape a Dolby Vision
// profile without a compatible base layer (such as profile 5) into targetRange.
func CanReshapeDolbyVision(facts *ToolchainFacts, probe HardwareProbe, profile int, targetRange string, toneMap bool) bool {
	if facts == nil {
		return false
	}
	if hostOS == "darwin" && profile == 5 && (toneMap || targetRange == "hdr10") {
		if facts.Filters["tonemapx"] {
			return true
		}
		if facts.Filters["tonemap_videotoolbox"] && probe.Available && probe.Backend == BackendVideoToolbox && probe.DolbyVisionFilters {
			return true
		}
	}
	if !facts.VulkanAvailable {
		return false
	}
	if !toneMap {
		return facts.Filters["libplacebo"]
	}
	return len(facts.Filters) == 0 || facts.Filters["libplacebo"]
}

// BuildConversion turns a rung into ffmpeg arguments. A hardware backend that
// probed without its own filters keeps its encoder and tone maps in software,
// downloading frames only where the graph actually needs it.
func BuildConversion(r ConversionRequest) (ConversionGraph, error) {
	out := ConversionGraph{Backend: BackendSoftware, Stages: []HardwareStage{}}
	target := ConversionTarget{
		VideoCodec:      "h264",
		BitDepth:        8,
		DynamicRange:    "sdr",
		ToneMap:         r.ToneMap,
		Width:           r.MaxWidth,
		Height:          r.MaxHeight,
		FrameRate:       r.MaxFrameRate,
		VideoBitrateBPS: r.VideoBitrateBPS,
		AudioCodec:      r.AudioCodec,
		AudioChannels:   r.AudioChannels,
		AudioBitrateBPS: r.AudioBitrateBPS,
		AudioSampleRate: r.AudioSampleRate,
	}
	var err error
	if r.Target != nil {
		target = *r.Target
	}
	target, err = target.Normalized()
	if err != nil {
		return out, err
	}
	if r.Target != nil {
		r.ToneMap, r.MaxWidth, r.MaxHeight, r.MaxFrameRate, r.VideoBitrateBPS = target.ToneMap, target.Width, target.Height, target.FrameRate, target.VideoBitrateBPS
		r.AudioCodec, r.AudioChannels, r.AudioBitrateBPS, r.AudioSampleRate = target.AudioCodec, target.AudioChannels, target.AudioBitrateBPS, target.AudioSampleRate
	}
	pixel, surface := "yuv420p", "nv12"
	if target.BitDepth == 10 {
		pixel, surface = "yuv420p10le", "p010le"
	}
	reshapeDV := r.ConvertVideo && target.DolbyVisionProfile > 0 && DolbyVisionBaseRange(target.DolbyVisionProfile, target.DolbyVisionCompatibility) == ""
	macDV5 := hostOS == "darwin" && reshapeDV && target.DolbyVisionProfile == 5 && (r.ToneMap || target.DynamicRange == "hdr10")
	softwareDV5 := macDV5 && r.Toolchain != nil && r.Toolchain.Filters["tonemapx"]
	videoToolboxDV5 := macDV5 && !r.DisableHardwareDecode && r.Toolchain != nil && r.Toolchain.Filters["tonemap_videotoolbox"] &&
		r.Probe.Available && r.Probe.Backend == BackendVideoToolbox && r.Probe.DolbyVisionFilters

	if r.CopyVideo && r.ConvertVideo || r.CopyAudio && r.ConvertAudio || target.CopyDolbyVision && !r.CopyVideo {
		return out, ErrInvalidConfiguration
	}
	if r.HDR10PlusIntent != "" && (!r.ConvertVideo || r.SourceVideoCodec != r.HDR10PlusSource.Codec || r.SourceBitDepth != r.HDR10PlusSource.BitDepth) {
		return out, ErrInvalidConfiguration
	}
	if r.ConvertVideo && (target.BitDepth != 8 && target.BitDepth != 10 || target.VideoCodec == "h264" && (target.BitDepth != 8 || target.DynamicRange != "sdr")) {
		return out, ErrInvalidConfiguration
	}
	if math.IsNaN(r.MaxFrameRate) || math.IsInf(r.MaxFrameRate, 0) || r.MaxFrameRate < 0 || r.MaxFrameRate > 240 {
		return out, ErrInvalidConfiguration
	}
	if r.MaxWidth < 0 || r.MaxWidth > 32768 || r.MaxHeight < 0 || r.MaxHeight > 4320 || r.VideoBitrateBPS < 0 || r.VideoBitrateBPS > 200_000_000 || r.AudioBitrateBPS < 0 ||
		r.AudioBitrateBPS > 4_096_000 ||
		r.AudioChannels < 0 ||
		r.AudioChannels > 64 {
		return out, ErrInvalidConfiguration
	}
	if (r.ToneMap || r.BurnIn != nil) && !r.ConvertVideo {
		return out, ErrInvalidConfiguration
	}
	algorithm := r.ToneMapAlgorithm
	if algorithm == "" {
		algorithm = DefaultToneMapAlgorithm
	}
	if !ValidToneMapAlgorithm(algorithm) {
		return out, ErrInvalidConfiguration
	}
	preset := r.SoftwarePreset
	if preset == "" {
		preset = DefaultSoftwarePreset
	}
	if !ValidSoftwarePreset(preset) {
		return out, ErrInvalidConfiguration
	}
	keyframes := r.KeyframeSeconds
	if keyframes <= 0 {
		keyframes = 6
	}
	backend := BackendSoftware
	spec := backendSpec{}
	// Persisted hardware results from another selected runtime cannot execute
	// its graph. Legacy argument-only callers may omit toolchain facts.
	mismatchedRuntime := r.Toolchain != nil && r.Toolchain.Identity != "" && r.Probe.Identity != "" && r.Toolchain.Identity != r.Probe.Identity
	if !mismatchedRuntime && r.Probe.Available && r.Probe.Backend != BackendSoftware {
		if s, ok := backendSpecs[r.Probe.Backend]; ok && s.supported() {
			backend, spec = r.Probe.Backend, s
		}
	}
	// The pinned VideoToolbox encoder/upload path writes colour tags but has no
	// AVFrame mastering-display/content-light metadata writer. Preserve known
	// static HDR10 metadata with the software encoder instead of silently losing
	// it on a hardware route. Copied video, SDR and HLG keep their existing path.
	if r.ConvertVideo && backend == BackendVideoToolbox && target.DynamicRange == "hdr10" && (target.MasterDisplay != "" || target.MaxCLL != "") {
		backend, spec = BackendSoftware, backendSpec{}
	}
	encoder := ""
	if r.ConvertVideo {
		encoder = encoderFor(backend, spec)
		if target.VideoCodec != "h264" {
			hardwareEncoder := target.VideoCodec + "_" + string(backend)
			if backend != BackendSoftware && r.Probe.OutputEncoders[target.VideoCodec+":"+strconv.Itoa(target.BitDepth)] {
				encoder = hardwareEncoder
			} else {
				backend, spec = BackendSoftware, backendSpec{}
			}
		}
		if backend == BackendSoftware {
			encoderFacts := r.Toolchain
			if r.Target == nil {
				encoderFacts = nil
			}
			encoder, err = softwareVideoEncoder(target.VideoCodec, encoderFacts)
			if err != nil {
				return out, err
			}
		}
		// Every uncapped hardware quality mode must pass its own encode probe.
		// Capped quality stays on hardware using constrained VBR/VBV (or NVENC
		// constrained CQ) instead of dropping to CPU software encoding.
		if target.RateControl == "quality" && backend != BackendSoftware && target.VideoBitrateBPS == 0 && !r.Probe.OutputQuality[target.VideoCodec+":"+strconv.Itoa(target.BitDepth)] {
			backend, spec = BackendSoftware, backendSpec{}
			encoder, err = softwareVideoEncoder(target.VideoCodec, r.Toolchain)
			if err != nil {
				return out, err
			}
		}
	}
	out.Backend = backend
	videoToolboxDV5 = videoToolboxDV5 && backend == BackendVideoToolbox
	macReshape := softwareDV5 || videoToolboxDV5
	if r.CopyVideo {
		if target.DolbyVisionProfile > 0 && r.Target != nil && !target.CopyDolbyVision {
			base := DolbyVisionBaseRange(target.DolbyVisionProfile, target.DolbyVisionCompatibility)
			if base == "" || base != target.DynamicRange {
				return out, errors.New("dolby_vision_base_layer_unavailable")
			}
			if r.Toolchain == nil || !r.Toolchain.BitstreamFilters["dovi_rpu"] || target.DolbyVisionProfile == 7 && !r.Toolchain.BitstreamFilters["filter_units"] {
				return out, errors.New("dolby_vision_strip_filter_unavailable")
			}
			filter := "dovi_rpu=strip=1"
			if target.DolbyVisionProfile == 7 {
				filter += ",filter_units=remove_types=63"
			}
			out.Video = append(out.Video, "-bsf:v", filter)
		}
		copyFilter, err := DolbyVisionCopyBitstreamFilter(target, r.Toolchain)
		if err != nil {
			return out, err
		}
		if copyFilter != "" {
			out.Video = append(out.Video, "-bsf:v", copyFilter)
		}
		out.Video = append(out.Video, "-c:v", "copy")
		out.Stages = append(out.Stages, HardwareStage{StageDecode, ExecutionSoftware}, HardwareStage{StageEncode, ExecutionSoftware})
	}
	if r.ConvertVideo {
		hdr10PlusOptions, err := HDR10PlusLibX265Options(HDR10PlusEncodeRequest{
			Intent: r.HDR10PlusIntent, Target: target, Source: r.HDR10PlusSource,
			Encoder: encoder, Deinterlace: r.Deinterlace, BurnIn: r.BurnIn != nil,
		}, r.Toolchain)
		if err != nil {
			return out, err
		}
		nativeFilters := r.Probe.ScaleFilters || r.Probe.NativeFilters
		if r.ToneMap {
			nativeFilters = r.Probe.NativeToneMapping(r.SourceHasMasteringDisplay || target.MasterDisplay != "") && spec.toneMap != nil
		}
		native := backend != BackendSoftware && spec.scale != nil && nativeFilters
		// A subtitle burn-in used to download the picture on purpose. When the
		// device's own composite passed its probe, the frames stay where they
		// are and the device blends the subtitle surface in instead.
		deviceBurnIn := r.BurnIn != nil && native && r.Probe.BurnInFilters && hardwareBurnInSupported(backend, *r.BurnIn, target)
		if r.BurnIn != nil && !deviceBurnIn {
			native = false
		}
		if r.DisableHardwareDecode {
			native = false
		}
		if r.ToneMap && target.SourceRange == "hlg" && backend == BackendVAAPI && !r.SourceHasMasteringDisplay && target.MasterDisplay == "" {
			native = false
		}
		if r.Toolchain != nil && r.ToneMap {
			filter := map[HardwareBackend]string{BackendNVENC: "tonemap_cuda", BackendVAAPI: "tonemap_vaapi", BackendQSV: "vpp_qsv"}[backend]
			native = native && r.Toolchain.Filters[filter]
		}
		if r.ToneMap && !native && !macReshape && !reshapeDV && r.Toolchain != nil && (!r.Toolchain.Filters["zscale"] || !r.Toolchain.Filters["tonemap"]) &&
			!r.Toolchain.VulkanAvailable && (!r.Toolchain.OpenCLAvailable || spec.upload != "") {
			return out, errors.New("hdr_tone_mapping_filter_unavailable")
		}
		if reshapeDV && !macReshape {
			// A profile without a base layer needs libplacebo's reshaping for HDR,
			// tone-mapped SDR, or unmapped SDR when tone mapping is off.
			if r.Toolchain == nil || !r.Toolchain.VulkanAvailable || (!r.ToneMap && !r.Toolchain.Filters["libplacebo"]) ||
				(len(r.Toolchain.Filters) > 0 && !r.Toolchain.Filters["libplacebo"]) {
				return out, errors.New("dolby_vision_reshaping_unavailable")
			}
			native = false
		}
		useNativeDeinterlace := native && r.Deinterlace && r.Probe.DeinterlaceFilters && nativeDeinterlace(backend) != "" && r.MaxFrameRate == 0
		if useNativeDeinterlace && backend == BackendVideoToolbox && r.Toolchain != nil && len(r.Toolchain.Filters) > 0 && !r.Toolchain.Filters["bwdif_videotoolbox"] {
			useNativeDeinterlace = false
		}
		decode := ExecutionSoftware
		qualifiedDecode := !r.SoftwareDecode && !r.DisableHardwareDecode &&
			hardwareDecodeQualified(r.Probe.DecodeCodecs, r.SourceVideoCodec, r.SourceBitDepth, r.SourceChromaSubsampling, r.SourceWidth, r.SourceHeight)
		if backend != BackendSoftware && spec.device != nil {
			out.Input = append(out.Input, spec.device(r.Probe.Device)...)
			// Device initialization alone is software decode.
		} else if backend == BackendAMF && (qualifiedDecode || native) {
			out.Input = append(out.Input, amfDevice(r.Probe.Device)...)
		} else if backend == BackendVideoToolbox && native && !qualifiedDecode {
			out.Input = append(out.Input, videoToolboxDevice(r.Probe.Device)...)
		}
		if qualifiedDecode && backend != BackendSoftware {
			if args := hardwareDecodeArgs(backend); len(args) != 0 {
				out.Input = append(out.Input, args...)
				decode = ExecutionHardware
			}
		}
		filters := []string{}
		composite := ""
		hardwareFrames := decode == ExecutionHardware
		if hardwareFrames && (!native && !videoToolboxDV5 || r.Deinterlace && !useNativeDeinterlace || r.MaxFrameRate > 0) {
			filters = append(filters, "hwdownload", "format="+hardwareDownloadFormat(r.SourceBitDepth))
			hardwareFrames = false
		}
		// Deinterlacing and the frame-rate ceiling run on system frames, ahead of
		// any upload, so they are the same graph on every backend. Only frames the
		// decoder flags as interlaced are touched: mixed content stays sharp.
		if r.Deinterlace && !useNativeDeinterlace {
			filter := "yadif"
			if r.Toolchain != nil {
				if r.Toolchain.Filters["bwdif"] {
					filter = "bwdif"
				} else if !r.Toolchain.Filters["yadif"] {
					return out, errors.New("deinterlace_filter_unavailable")
				}
			}
			filters = append(filters, filter+"=mode=send_frame:parity=auto:deint=interlaced")
		}
		if r.MaxFrameRate > 0 {
			filters = append(filters, "fps=fps='min(source_fps,"+strconv.FormatFloat(r.MaxFrameRate, 'f', -1, 64)+")'")
		}
		pre := len(filters)
		toneExecution, scaleExecution := ExecutionSoftware, ExecutionSoftware
		if native {
			if useNativeDeinterlace {
				filters = append(filters, nativeDeinterlace(backend))
			}
			if r.ToneMap {
				filters = append(filters, spec.toneMap(algorithm))
				toneExecution = ExecutionHardware
			}
			nativeUpload := spec.upload
			if nativeUpload == "" && !hardwareFrames && (backend == BackendVideoToolbox || backend == BackendAMF) {
				nativeUpload = "format=nv12,hwupload"
				if backend == BackendVideoToolbox && len(out.Input) == 0 {
					out.Input = append(out.Input, videoToolboxDevice(r.Probe.Device)...)
				}
			}
			if nativeUpload != "" && !hardwareFrames {
				// The upload sits between the system-frame filters and the
				// backend's own, wherever either list happens to be empty.
				upload := nativeUpload
				if backend == BackendNVENC {
					upload = cudaUploadForDevice(upload, r.Probe.Device)
				}
				if r.ToneMap || target.BitDepth == 10 {
					upload = strings.NewReplacer("format=nv12", "format=p010", "format=yuv420p", "format=p010le").Replace(upload)
				}
				hardware := append([]string{upload}, filters[pre:]...)
				filters = append(filters[:pre:pre], hardware...)
				hardwareFrames = true
			}
			scale := boundedScaleFilter(backend, r.MaxWidth, r.MaxHeight, r.SourceSAR)
			encoderSurface := map[HardwareBackend]string{BackendNVENC: "scale_cuda=format=", BackendVAAPI: "scale_vaapi=format=", BackendQSV: "vpp_qsv=format="}[backend]
			if deviceBurnIn && encoderSurface != "" {
				// Blend on the source canvas, exactly where the processor burn
				// does, then scale: a subtitle fitted to the source would land
				// in the wrong place on an already-scaled picture.
				burnInput := *r.BurnIn
				burnInput.DynamicRange = target.DynamicRange
				graph, extra, err := hardwareBurnInGraphForDevice(backend, r.Probe.Device, burnInput, strings.Join(filters, ","), scale+","+encoderSurface+surface)
				if err != nil {
					return out, err
				}
				composite, out.ExtraInput = graph, extra
				out.VideoMap = "[burn_output]"
				out.Stages = append(out.Stages, HardwareStage{"subtitle_burn_in", ExecutionHardware})
				scaleExecution = ExecutionHardware
				filters = nil
			} else {
				filters = append(filters, scale)
				scaleExecution = ExecutionHardware
				if encoderSurface != "" {
					filters = append(filters, encoderSurface+surface)
				}
			}
		} else {
			scaled := false
			hasDownscale := r.MaxWidth > 0 || r.MaxHeight > 0
			bitmapBurn := r.BurnIn != nil && isBitmapBurnIn(r.BurnIn.Format)
			textBurn := r.BurnIn != nil && !bitmapBurn
			if macReshape {
				colour := dolbyVisionSDR
				if target.DynamicRange == "hdr10" {
					colour = "p=bt2020:t=smpte2084:m=bt2020:r=tv"
				}
				if videoToolboxDV5 {
					if !hardwareFrames {
						out.Input = append(out.Input, "-init_hw_device", "videotoolbox=tone", "-filter_hw_device", "tone")
						filters = append(filters, "format=p010le", "hwupload")
					}
					filters = append(filters, videoToolboxToneMap(algorithm, colour, surface))
					toneExecution = ExecutionHardware
				} else {
					filters = append(filters, softwareDolbyVision(algorithm, colour, pixel))
				}
			} else if r.ToneMap {
				if r.Toolchain != nil && r.Toolchain.VulkanAvailable && (reshapeDV || !r.Toolchain.Filters["zscale"] || !r.Toolchain.Filters["tonemap"]) {
					lpScale := ""
					if hasDownscale && !bitmapBurn && len(hdr10PlusOptions) == 0 {
						lpScale = libplaceboScaleArgs(r.MaxWidth, r.MaxHeight, r.SourceSAR)
						scaled = true
						scaleExecution = ExecutionHardware
					}
					if spec.upload == "" {
						out.Input = append(out.Input, "-init_hw_device", "vulkan=tone", "-filter_hw_device", "tone")
						filters = append(filters, "format=yuv420p10le,hwupload,libplacebo="+lpScale+"tonemapping=bt.2390:colorspace=bt709:color_primaries=bt709:color_trc=bt709:format=yuv420p,hwdownload,format=yuv420p")
					} else {
						// Keep -filter_hw_device on the encoder device so spec.upload
						// re-uploads libplacebo's system frames to the GPU encoder.
						out.Input = append(out.Input, "-init_hw_device", "vulkan=tone")
						filters = append(filters, "format=yuv420p10le,libplacebo="+lpScale+"tonemapping=bt.2390:colorspace=bt709:color_primaries=bt709:color_trc=bt709:format=yuv420p")
					}
					toneExecution = ExecutionHardware
				} else if r.Toolchain != nil && r.Toolchain.OpenCLAvailable && spec.upload == "" && (!r.Toolchain.Filters["zscale"] || !r.Toolchain.Filters["tonemap"]) {
					out.Input = append(out.Input, "-init_hw_device", "opencl=tone", "-filter_hw_device", "tone")
					filters = append(filters, "format=p010,hwupload,tonemap_opencl=tonemap="+algorithm+":desat=0:format=nv12,hwdownload,format=nv12")
					toneExecution = ExecutionHardware
				} else {
					if hasDownscale && !reshapeDV && !bitmapBurn && len(hdr10PlusOptions) == 0 {
						filters = append(filters, zscaleBoundedScaleFilter(r.MaxWidth, r.MaxHeight))
						scaled = true
					}
					filters = append(filters, SoftwareToneMapFor(algorithm, target.SourceRange))
				}
			}
			// A Dolby Vision profile without a base layer reshapes through
			// libplacebo when keeping HDR (HDR10/HLG) or when tone mapping is
			// disabled for an SDR target (unmapped SDR with reshaping).
			if !macReshape && !r.ToneMap && reshapeDV &&
				r.Toolchain != nil && r.Toolchain.VulkanAvailable && r.Toolchain.Filters["libplacebo"] {
				lpScale := ""
				if hasDownscale && !bitmapBurn && len(hdr10PlusOptions) == 0 {
					lpScale = libplaceboScaleArgs(r.MaxWidth, r.MaxHeight, r.SourceSAR)
					scaled = true
					scaleExecution = ExecutionHardware
				}
				lpParams := ""
				lpFormat := "yuv420p10le"
				if target.DynamicRange == "sdr" {
					lpParams = "tonemapping=clip:colorspace=bt709:color_primaries=bt709:color_trc=bt709:format=yuv420p"
					lpFormat = "yuv420p"
				} else {
					transfer := "smpte2084"
					if target.DynamicRange == "hlg" {
						transfer = "arib-std-b67"
					}
					lpParams = "colorspace=bt2020nc:color_primaries=bt2020:color_trc=" + transfer + ":format=yuv420p10le"
				}
				if spec.upload == "" {
					out.Input = append(out.Input, "-init_hw_device", "vulkan=tone", "-filter_hw_device", "tone")
					filters = append(filters, "format=yuv420p10le,hwupload,libplacebo="+lpScale+lpParams+",hwdownload,format="+lpFormat)
				} else {
					out.Input = append(out.Input, "-init_hw_device", "vulkan=tone")
					filters = append(filters, "format=yuv420p10le,libplacebo="+lpScale+lpParams)
				}
				toneExecution = ExecutionHardware
			}
			if textBurn && !scaled && len(hdr10PlusOptions) == 0 {
				// Burn text/ASS subtitles after square-pixel scaling so authored
				// ASS layouts scale cleanly via original_size without stretching.
				filters = append(filters, boundedScaleFilter(BackendSoftware, r.MaxWidth, r.MaxHeight, r.SourceSAR))
				scaled = true
			}
			if r.BurnIn != nil {
				burnInput := *r.BurnIn
				burnInput.DynamicRange = target.DynamicRange
				burn, extra, err := burnFilter(burnInput, r.Toolchain)
				if err != nil {
					return out, err
				}
				filters = append(filters, burn)
				out.ExtraInput = extra
				if len(extra) > 0 || target.DynamicRange != "sdr" {
					out.VideoMap = "[burn_output]"
				}
				out.Stages = append(out.Stages, HardwareStage{"subtitle_burn_in", ExecutionSoftware})
			}
			if len(hdr10PlusOptions) == 0 {
				if !scaled {
					filters = append(filters, boundedScaleFilter(BackendSoftware, r.MaxWidth, r.MaxHeight, r.SourceSAR))
				}
				if target.DynamicRange != "sdr" {
					filters = append(filters, "format="+pixel)
				}
			}
			if spec.upload != "" {
				upload := spec.upload
				if backend == BackendNVENC {
					upload = cudaUploadForDevice(upload, r.Probe.Device)
				}
				filters = append(filters, "format="+surface, strings.NewReplacer("format=nv12", "format="+surface, "format=yuv420p", "format="+pixel).Replace(upload))
			}
		}
		if len(hdr10PlusOptions) > 0 && (backend != BackendSoftware || decode != ExecutionSoftware || native || len(filters) > 0 || out.VideoMap != "" || len(out.ExtraInput) > 0) {
			return out, ErrInvalidConfiguration
		}
		if composite != "" {
			out.Video = append(out.Video, "-filter_complex", composite)
		} else if len(filters) > 0 {
			if out.VideoMap != "" {
				out.Video = append(out.Video, "-filter_complex", sourceVideoPad(r.SourceVideoStream)+strings.Join(filters, ",")+"[burn_output]")
			} else {
				out.Video = append(out.Video, "-vf", strings.Join(filters, ","))
			}
		}
		out.Video = append(out.Video, "-c:v", encoder)
		out.Video = append(out.Video, hdr10PlusOptions...)
		threads := max(r.SoftwareThreads, minEncodeThreads)
		if encoder == "libx264" {
			// x264 threads frames, and from eight on it encodes grainy film measurably worse at
			// the same bitrate (0.06 to 0.08 dB PSNR lower on two Blu-ray films); at four it is
			// within noise of two. A larger share is never traded against the picture.
			threads = min(threads, maxX264Threads)
		}
		if backend == BackendSoftware {
			out.Video = append(out.Video, "-threads", strconv.Itoa(threads))
		}
		if backend == BackendSoftware || !native && (backend == BackendAMF || backend == BackendVideoToolbox) {
			out.Video = append(out.Video, "-pix_fmt", pixel)
		}
		rateTarget := target
		if rateTarget.RateControl == "quality" && backend != BackendSoftware && rateTarget.VideoBitrateBPS > 0 &&
			!r.Probe.OutputQuality[target.VideoCodec+":"+strconv.Itoa(target.BitDepth)] {
			rateTarget.RateControl = "bitrate"
		}
		cqpOnly := backend != BackendSoftware && r.Probe.CQPOnly(target.VideoCodec, target.BitDepth)
		out.Video = append(out.Video, videoRateArgs(rateTarget, encoder, preset, threads, cqpOnly)...)
		colour := videoColorArgs(target)
		if native && r.ToneMap && backend == BackendVAAPI {
			// VA-API's tone mapper writes BT.709 itself (matrix=bt709). Asking the
			// encoder for that matrix as well makes ffmpeg 8 put a processor scaler
			// after the chip's frames, which fails, so the whole conversion fell back
			// to the processor (a 4K film at half real time). Quick Sync's and
			// NVENC's tone maps do not state a matrix, so they keep -colorspace: a
			// fall back there is slow but right, a missing tag could be wrong colours.
			colour = withoutMatrix(colour)
		}
		out.Video = append(out.Video, colour...)
		if target.VideoCodec == "h264" {
			level := target.VideoLevel
			if level == 0 {
				level = H264OutputLevel(target.Width, target.Height, target.FrameRate)
			}
			if encoder == "libx264" {
				out.Video = append(out.Video, "-x264-params", func() string {
					if target.VideoProfile == "baseline" {
						return "cabac=0:8x8dct=0:open-gop=0"
					}
					if target.VideoProfile == "main" {
						return "cabac=1:8x8dct=0:open-gop=0"
					}
					return "cabac=1:8x8dct=1:open-gop=0"
				}())
			}
			profile := target.VideoProfile
			if profile == "" {
				profile = "high"
			}
			out.Video = append(out.Video, "-profile:v", profile, "-level:v", levelArg(backend, level, 10))
		}
		if target.VideoCodec == "hevc" {
			profile := "main"
			if target.BitDepth == 10 {
				profile = "main10"
			}
			level := target.VideoLevel
			if level == 0 {
				level = HEVCOutputLevel(target.Width, target.Height, target.FrameRate)
			}
			out.Video = append(out.Video, "-profile:v", profile, "-tag:v", "hvc1", "-level:v", levelArg(backend, level, 30))
			if encoder == "libx265" {
				// The share grows only the worker pool. Frame threads stay at two whatever the
				// share: FFmpeg would hand x265 -threads as its frame threads otherwise, and the
				// number of frames encoded at once is the one thread setting that can change the
				// picture (each also holds a whole frame's working memory). So the encode is the
				// encode it has always been, only with more workers on it.
				params := "pools=" + strconv.Itoa(threads) + ":frame-threads=2:open-gop=0:repeat-headers=1"
				if target.DynamicRange == "hdr10" {
					params += ":hdr10=1"
					if target.MasterDisplay != "" {
						params += ":master-display=" + target.MasterDisplay
					}
					if target.MaxCLL != "" {
						params += ":max-cll=" + target.MaxCLL
					}
				}
				out.Video = append(out.Video, "-x265-params", params)
			}
		}
		if target.VideoCodec == "hevc" && target.DolbyVisionProfile > 0 {
			out.Video = append(out.Video, "-bsf:v", "filter_units=remove_types=62|63")
		}
		out.Video = append(out.Video, "-force_key_frames", "expr:gte(t,n_forced*"+strconv.Itoa(keyframes)+")")
		switch backend {
		case BackendNVENC:
			out.Video = append(out.Video, "-forced-idr", "1")
			if idx, ok := cudaDeviceIndex(r.Probe.Device); ok && idx > 0 {
				out.Video = append(out.Video, "-gpu", strconv.Itoa(idx))
			}
		case BackendQSV, BackendAMF:
			out.Video = append(out.Video, "-forced_idr", "1")
		}
		encode := ExecutionSoftware
		if backend != BackendSoftware {
			encode = ExecutionHardware
		}
		out.Stages = append(out.Stages, HardwareStage{StageDecode, decode})
		if r.Deinterlace {
			execution := ExecutionSoftware
			if useNativeDeinterlace {
				execution = ExecutionHardware
			}
			out.Stages = append(out.Stages, HardwareStage{StageDeinterlace, execution})
		}
		if r.ToneMap || macReshape || toneExecution == ExecutionHardware {
			// Report reshaping even when the picture's dynamic range is kept.
			out.Stages = append(out.Stages, HardwareStage{StageToneMap, toneExecution})
		}
		if (r.MaxHeight > 0 || r.MaxWidth > 0) && len(hdr10PlusOptions) == 0 {
			out.Stages = append(out.Stages, HardwareStage{StageScale, scaleExecution})
		}
		out.Stages = append(out.Stages, HardwareStage{StageEncode, encode})
	}
	if r.CopyAudio {
		out.Audio = append(out.Audio, "-c:a", "copy")
	}
	if r.ConvertAudio {
		audio, err := buildAudioTarget(target, r.Downmix, r.Toolchain)
		if err != nil {
			return out, err
		}
		out.Audio = append(out.Audio, audio...)
	}

	return out, nil
}

// DownmixFilter is the one channel reduction this server performs. The matrix is
// ffmpeg's ITU-R BS.775 default with the LFE left out, forced to normalise so it
// cannot clip whether the decoder produced floats or integers; a stereo result
// gets three decibels of make-up gain, because a normalised fold-down of a film
// mix is otherwise markedly quieter than the same film's own stereo track, and a
// limiter takes the rare full-scale passage that gain would push over.
func DownmixFilter(channels int) string {
	if channels >= 6 {
		return "aresample=rematrix_maxval=1.0,aformat=channel_layouts=5.1"
	}
	return "aresample=rematrix_maxval=1.0,aformat=channel_layouts=stereo,volume=3dB,alimiter=limit=0.95:level=false"
}

func encoderFor(backend HardwareBackend, spec backendSpec) string {
	if backend == BackendSoftware || spec.encoder == "" {
		return "libx264"
	}
	return spec.encoder
}

// HDRTransfers are the probe transfer characteristics that mean HDR: PQ and HLG.
// bt2020-10 and bt2020-12 are the BT.2020 *SDR* transfer (the BT.709 curve at a
// higher precision) and smpte428 is the DCI cinema curve; tone mapping any of
// them as PQ crushes a picture that was never HDR.
var HDRTransfers = []string{"smpte2084", "arib-std-b67"}

// IsHDR reports whether probe facts describe an HDR source.
func IsHDR(transfer, primaries string) bool {
	transfer, primaries = strings.ToLower(strings.TrimSpace(transfer)), strings.ToLower(strings.TrimSpace(primaries))
	for _, v := range HDRTransfers {
		if transfer == v {
			return true
		}
	}
	_ = primaries
	// BT.2020 primaries with no stated transfer are wide-gamut SDR far more often
	// than they are untagged PQ, and the two mistakes are not equal: an SDR
	// picture tone mapped as PQ is ruined, an untagged PQ picture left alone is
	// merely flat. Primaries alone therefore never mean HDR.
	return false
}

func cudaDeviceIndex(device string) (int, bool) {
	if device == "" {
		return 0, false
	}
	idx, err := strconv.Atoi(strings.TrimSpace(device))
	if err != nil || idx < 0 || idx >= 64 {
		return 0, false
	}
	return idx, true
}

func cudaUploadForDevice(upload, device string) string {
	if idx, ok := cudaDeviceIndex(device); ok && idx > 0 {
		return strings.ReplaceAll(upload, "hwupload_cuda", "hwupload_cuda=device="+strconv.Itoa(idx))
	}
	return upload
}

func parseSAR(sar string) (int, int, bool) {
	if sar == "" || sar == "1:1" || sar == "0:1" {
		return 0, 0, false
	}
	a, b, ok := strings.Cut(sar, ":")
	if !ok {
		return 0, 0, false
	}
	num, e1 := strconv.Atoi(a)
	den, e2 := strconv.Atoi(b)
	if e1 != nil || e2 != nil || num <= 0 || den <= 0 || num == den {
		return 0, 0, false
	}
	return num, den, true
}

// All backends use the same fit expression; rounding down keeps codec-aligned
// dimensions within both client bounds and never enlarges the source.
func boundedScaleFilter(backend HardwareBackend, width, height int, sar string) string {
	ratio := "1"
	if width > 0 {
		ratio = "min(" + ratio + "," + strconv.Itoa(width) + "/iw)"
	}
	if height > 0 {
		ratio = "min(" + ratio + "," + strconv.Itoa(height) + "/ih)"
	}
	filter := "scale"
	switch backend {
	case BackendNVENC:
		filter = "scale_cuda"
	case BackendVAAPI:
		filter = "scale_vaapi"
	case BackendQSV:
		filter = "vpp_qsv"
	case BackendVideoToolbox:
		filter = "scale_vt"
	case BackendAMF:
		filter = "vpp_amf"
	}
	if backend == BackendSoftware {
		display := "min(iw*sar,ih*dar)"
		ratio = "1"
		if width > 0 {
			ratio = "min(" + ratio + "," + strconv.Itoa(width) + "/(iw*sar))"
		}
		if height > 0 {
			ratio = "min(" + ratio + "," + strconv.Itoa(height) + "/ih)"
		}
		return "scale=w='max(2,trunc(" + display + "*" + ratio + "/2)*2)':h='max(2,trunc(ih*" + ratio + "/2)*2)',setsar=1"
	}
	if sarNum, sarDen, anamorphic := parseSAR(sar); anamorphic {
		sarScale := strconv.Itoa(sarNum) + "/" + strconv.Itoa(sarDen)
		ratio = "1"
		if width > 0 {
			ratio = "min(" + ratio + "," + strconv.Itoa(width) + "/(iw*" + sarScale + "))"
		}
		if height > 0 {
			ratio = "min(" + ratio + "," + strconv.Itoa(height) + "/ih)"
		}
		return filter + "=w='max(2,trunc(iw*" + sarScale + "*" + ratio + "/2)*2)':h='max(2,trunc(ih*" + ratio + "/2)*2)',setsar=1"
	}
	return filter + "=w='max(2,trunc(iw*" + ratio + "/2)*2)':h='max(2,trunc(ih*" + ratio + "/2)*2)'"
}

// levelArg is the -level value for an encoder. The software encoders take the
// level as written ("4.0"); the device encoders take it as a number with names
// for some levels only, and "4.0" is not one of VA-API's or Quick Sync's names,
// so it was read as level 4 and the encoder failed on the first picture. The
// plain level_idc (40 for H.264 4.0, 120 for HEVC 4.0) means the same to all of them.
func levelArg(backend HardwareBackend, idc, per int) string {
	if backend == BackendSoftware {
		return strconv.FormatFloat(float64(idc)/float64(per), 'f', 1, 64)
	}
	return strconv.Itoa(idc)
}
