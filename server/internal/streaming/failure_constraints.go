package streaming

// FailureRecord is one remembered playback failure for a player engine, translated
// from persistence into cause-aware planning constraints.
type FailureRecord struct {
	Strategy     DeliveryStrategy
	Cause        string
	VideoCodec   string
	AudioCodec   string
	Container    string
	AudioTrackID string
	// AudioStream is the resolved absolute source audio stream index for a per-file
	// track-scoped failure, or -1 when unspecified or device-wide.
	AudioStream int
	DeviceWide  bool
	Detail      string
}

// FailureConstraints are the typed planning restrictions derived from remembered
// failures for one player engine and one source.
type FailureConstraints struct {
	ExcludedStrategies  map[DeliveryStrategy]RouteRejection
	ExcludedVideoCodecs map[string]RouteRejection
	ExcludedAudioCodecs map[string]RouteRejection
	ExcludedAudioTracks map[int]RouteRejection
	ExcludedTransports  map[string]RouteRejection
	DeviceWideDemoted   bool
}

func buildFailureConstraints(records []FailureRecord, legacy map[DeliveryStrategy]RouteRejection, video *SourceVideo, audio *SourceAudio) FailureConstraints {
	c := FailureConstraints{}
	addStrategy := func(s DeliveryStrategy, r RouteRejection) {
		if s == "" {
			return
		}
		if c.ExcludedStrategies == nil {
			c.ExcludedStrategies = map[DeliveryStrategy]RouteRejection{}
		}
		if _, exists := c.ExcludedStrategies[s]; !exists {
			c.ExcludedStrategies[s] = r
		}
	}
	addVideoCodec := func(codec string, r RouteRejection) {
		if codec == "" {
			return
		}
		if c.ExcludedVideoCodecs == nil {
			c.ExcludedVideoCodecs = map[string]RouteRejection{}
		}
		if _, exists := c.ExcludedVideoCodecs[codec]; !exists {
			c.ExcludedVideoCodecs[codec] = r
		}
	}
	addAudioCodec := func(codec string, r RouteRejection) {
		if codec == "" {
			return
		}
		if c.ExcludedAudioCodecs == nil {
			c.ExcludedAudioCodecs = map[string]RouteRejection{}
		}
		if _, exists := c.ExcludedAudioCodecs[codec]; !exists {
			c.ExcludedAudioCodecs[codec] = r
		}
	}
	addAudioTrack := func(stream int, r RouteRejection) {
		if stream < 0 {
			return
		}
		if c.ExcludedAudioTracks == nil {
			c.ExcludedAudioTracks = map[int]RouteRejection{}
		}
		if _, exists := c.ExcludedAudioTracks[stream]; !exists {
			c.ExcludedAudioTracks[stream] = r
		}
	}
	addTransport := func(transport string, r RouteRejection) {
		if transport == "" {
			return
		}
		if c.ExcludedTransports == nil {
			c.ExcludedTransports = map[string]RouteRejection{}
		}
		if _, exists := c.ExcludedTransports[transport]; !exists {
			c.ExcludedTransports[transport] = r
		}
	}

	// Preserve legacy route-only exclusions passed directly by callers/tests.
	for strat, rej := range legacy {
		addStrategy(strat, rej)
	}

	for _, rec := range records {
		cause := rec.Cause
		if cause == "" {
			cause = "client_failure"
		}
		rej := RouteRejection{Code: cause, Detail: rec.Detail}
		if rec.DeviceWide {
			c.DeviceWideDemoted = true
		}
		switch cause {
		case "audio_decode_error":
			if rec.AudioStream >= 0 {
				// Per-file track-scoped audio failure: do not block other audio tracks
				// on the same file. When this failing track is chosen, skip copy-remux
				// and jump straight to audio conversion (or safe fallback if conversion failed).
				if audio == nil || audio.Index != rec.AudioStream {
					continue
				}
				addAudioTrack(rec.AudioStream, rej)
				addStrategy(DeliveryOriginal, rej)
				addStrategy(DeliveryCopyRemux, rej)
				if rec.AudioCodec != "" && (rec.AudioCodec != "aac" || rec.Strategy == DeliveryAudioConversion || rec.Strategy == DeliveryVideoConversion) {
					addAudioCodec(rec.AudioCodec, rej)
				}
				if rec.Strategy == DeliveryAudioConversion || rec.Strategy == DeliveryVideoConversion || rec.Strategy == DeliverySafeFallback {
					addStrategy(rec.Strategy, rej)
				}
				continue
			}
			if rec.AudioCodec != "" {
				addAudioCodec(rec.AudioCodec, rej)
				if audio != nil && audio.Codec == rec.AudioCodec {
					addStrategy(DeliveryOriginal, rej)
					addStrategy(DeliveryCopyRemux, rej)
				}
				if !rec.DeviceWide && (rec.Strategy == DeliveryAudioConversion || rec.Strategy == DeliveryVideoConversion || rec.Strategy == DeliverySafeFallback) {
					addStrategy(rec.Strategy, rej)
				}
			} else if !rec.DeviceWide && rec.Strategy != "" {
				addStrategy(rec.Strategy, rej)
				if rec.Strategy == DeliveryOriginal {
					addStrategy(DeliveryCopyRemux, rej)
				}
			}

		case "decode_error":
			if rec.VideoCodec != "" && rec.VideoCodec != "h264" {
				// Confirmed broken/unsupported non-baseline video codec (e.g. HEVC/AV1/VP9):
				// exclude every route that copies it AND exclude it as a transcode target so
				// chooseVideoOutput drops to H.264 instead of re-encoding the same broken codec.
				addVideoCodec(rec.VideoCodec, rej)
				if video != nil && video.Codec == rec.VideoCodec {
					addStrategy(DeliveryOriginal, rej)
					addStrategy(DeliveryCopyRemux, rej)
					addStrategy(DeliveryAudioConversion, rej)
				}
				if !rec.DeviceWide && (rec.Strategy == DeliveryVideoConversion || rec.Strategy == DeliverySafeFallback) {
					addStrategy(rec.Strategy, rej)
				}
			} else if rec.VideoCodec == "h264" {
				// H.264 is the universal fallback codec; exclude the specific failing strategy
				// rather than banning H.264 output altogether.
				if !rec.DeviceWide && rec.Strategy != "" {
					addStrategy(rec.Strategy, rej)
				}
			} else {
				if !rec.DeviceWide && rec.Strategy != "" {
					addStrategy(rec.Strategy, rej)
				}
				if video == nil && rec.AudioCodec != "" {
					addAudioCodec(rec.AudioCodec, rej)
				}
			}

		case "source_not_supported":
			// source_not_supported covers container, parser, and unindexed-seek refusals where
			// a copy-remux or audio conversion can still preserve the video bitstream cleanly.
			// Exclude only the failing strategy (and original) rather than banning the video codec.
			if !rec.DeviceWide {
				if rec.Strategy != "" {
					addStrategy(rec.Strategy, rej)
				} else {
					addStrategy(DeliveryOriginal, rej)
				}
			}

		case "manifest_incompatible":
			switch rec.Container {
			case "fmp4_hls":
				addTransport(TransportHLSFMP4, rej)
			case "mpegts_hls":
				addTransport(TransportHLSTS, rej)
			}
			if rec.Strategy == DeliveryOriginal || rec.Strategy == DeliverySafeFallback || rec.Container == "" {
				addStrategy(rec.Strategy, rej)
			}

		default:
			if !rec.DeviceWide && rec.Strategy != "" {
				addStrategy(rec.Strategy, rej)
			}
		}
	}
	return c
}

func (c FailureConstraints) hasAny() bool {
	return len(c.ExcludedStrategies) > 0 ||
		len(c.ExcludedVideoCodecs) > 0 ||
		len(c.ExcludedAudioCodecs) > 0 ||
		len(c.ExcludedAudioTracks) > 0 ||
		len(c.ExcludedTransports) > 0
}

func (c FailureConstraints) audioCopyForbidden(audio *SourceAudio) bool {
	if audio == nil {
		return false
	}
	if _, blocked := c.ExcludedAudioTracks[audio.Index]; blocked {
		return true
	}
	if _, blocked := c.ExcludedAudioCodecs[audio.Codec]; blocked {
		return true
	}
	return false
}

func (c FailureConstraints) filterOutputs(outputs ConversionOutputs) ConversionOutputs {
	if len(c.ExcludedVideoCodecs) == 0 && len(c.ExcludedAudioCodecs) == 0 {
		return outputs
	}
	out := outputs
	if len(c.ExcludedVideoCodecs) > 0 {
		filtered := make([]ConversionVideoOutput, 0, len(outputs.Video))
		for _, v := range outputs.Video {
			if _, blocked := c.ExcludedVideoCodecs[v.Codec]; !blocked {
				filtered = append(filtered, v)
			}
		}
		out.Video = filtered
	}
	if len(c.ExcludedAudioCodecs) > 0 {
		filtered := make([]ConversionAudioOutput, 0, len(outputs.Audio))
		for _, a := range outputs.Audio {
			if _, blocked := c.ExcludedAudioCodecs[a.Codec]; !blocked {
				filtered = append(filtered, a)
			}
		}
		out.Audio = filtered
	}
	return out
}

// safeFallbackH264Codec returns the universal safe-harbor H.264 decoder envelope:
// High/Main <= Level 4.1, 8-bit SDR, 4:2:0, <= 1080p30, <= 10 Mbps.
func safeFallbackH264Codec(declared *ClientVideoCodec) ClientVideoCodec {
	profiles := []string{"high", "main", "baseline"}
	if declared != nil && len(declared.Profiles) > 0 {
		narrowed := make([]string, 0, 3)
		for _, p := range profiles {
			if convertedProfileAllowed(p, declared.Profiles) || (p == "baseline" && convertedProfileAllowed("constrained baseline", declared.Profiles)) {
				narrowed = append(narrowed, p)
			}
		}
		if len(narrowed) > 0 {
			profiles = narrowed
		}
	}
	out := ClientVideoCodec{
		Codec:         "h264",
		Profiles:      profiles,
		MaxLevel:      41,
		BitDepths:     []int{8},
		MaxWidth:      1920,
		MaxHeight:     1080,
		MaxFrameRate:  30,
		MaxBitrateBPS: 10_000_000,
	}
	if declared != nil {
		if declared.MaxLevel > 0 && declared.MaxLevel < out.MaxLevel {
			out.MaxLevel = declared.MaxLevel
		}
		if declared.MaxWidth > 0 && declared.MaxWidth < out.MaxWidth {
			out.MaxWidth = declared.MaxWidth
		}
		if declared.MaxHeight > 0 && declared.MaxHeight < out.MaxHeight {
			out.MaxHeight = declared.MaxHeight
		}
		if declared.MaxFrameRate > 0 && declared.MaxFrameRate < out.MaxFrameRate {
			out.MaxFrameRate = declared.MaxFrameRate
		}
		if declared.MaxBitrateBPS > 0 && declared.MaxBitrateBPS < out.MaxBitrateBPS {
			out.MaxBitrateBPS = declared.MaxBitrateBPS
		}
	}
	return out
}
