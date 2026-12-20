package streaming

import (
	"errors"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func hevc4KHDRSource() *DeliverySource {
	detail := mediafacts.StreamDetail{
		StreamBreadth: mediafacts.StreamBreadth{ChromaSubsampling: "4:2:0"},
		Profile:       "Main 10",
		Level:         150,
		BitDepth:      10,
		Width:         3840,
		Height:        2160,
		FrameRate:     23.976,
		DynamicRange:  mediafacts.RangeHDR10,
		CodecTag:      "hvc1",
	}
	src := videoSource("mp4", "hevc", detail,
		SourceAudio{Index: 1, Ordinal: 0, Codec: "aac", Channels: 2, Default: true, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000}},
		SourceAudio{Index: 2, Ordinal: 1, Codec: "eac3", Channels: 6, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000}},
	)
	src.ID = "hevc-4k"
	src.Duration = 7200
	src.BitRate = 25_000_000
	return src
}

func TestMisadvertisedHEVCEscalatesDeterministicallyToSafeFallbackAndTerminates(t *testing.T) {
	source := hevc4KHDRSource()
	client := appleTVProfile() // advertises HEVC + H.264, fMP4 + TS
	policy := openPolicy()

	planWith := func(failures []FailureRecord) (DeliveryPlan, error) {
		in := DeliveryInput{
			Source:             source,
			Client:             client,
			Server:             matrixToolchain(),
			Policy:             policy,
			Target:             autoTarget(policy, source.Video.Height),
			Config:             DefaultDeliveryConfiguration(),
			TranscodingEnabled: true,
			FMP4Output:         true,
			Failures:           failures,
		}
		return planDelivery(in)
	}

	// Step 0: clean play picks Original (HEVC).
	p0, err := planWith(nil)
	if err != nil || p0.Strategy != DeliveryOriginal {
		t.Fatalf("step 0: got strategy=%s err=%v", p0.Strategy, err)
	}

	// Step 1: HEVC decode_error on Original must skip HEVC copy-remux AND skip HEVC transcode,
	// landing directly on DeliveryVideoConversion with H.264!
	f1 := []FailureRecord{{
		Strategy: DeliveryOriginal, Cause: "decode_error", VideoCodec: "hevc", AudioCodec: "aac", Container: "mp4", AudioStream: 1,
	}}
	p1, err := planWith(f1)
	if err != nil {
		t.Fatalf("step 1 error: %v", err)
	}
	if p1.Strategy != DeliveryVideoConversion || p1.OutputVideoCodec != "h264" {
		t.Fatalf("step 1: want video_conversion/h264, got strategy=%s codec=%s routes=%+v", p1.Strategy, p1.OutputVideoCodec, p1.Trace.Routes)
	}

	// Step 2: if H.264 DeliveryVideoConversion ALSO fails, land on guaranteed DeliverySafeFallback:
	// H.264 High/Main <= L4.1, 8-bit SDR, 4:2:0, MPEG-TS HLS, stereo AAC 48 kHz.
	f2 := append(append([]FailureRecord{}, f1...), FailureRecord{
		Strategy: DeliveryVideoConversion, Cause: "decode_error", VideoCodec: "h264", AudioCodec: "aac", Container: p1.OutputContainer, AudioStream: 1,
	})
	p2, err := planWith(f2)
	if err != nil {
		t.Fatalf("step 2 error: %v", err)
	}
	if p2.Strategy != DeliverySafeFallback {
		t.Fatalf("step 2: want safe_fallback, got %s (routes=%+v)", p2.Strategy, p2.Trace.Routes)
	}
	if p2.OutputVideoCodec != "h264" || p2.OutputBitDepth != 8 || p2.OutputRange != mediafacts.RangeSDR ||
		p2.OutputContainer != "mpegts_hls" || p2.AudioAction != "convert" || p2.OutputAudioCodec != "aac" ||
		p2.AudioChannels != 2 || p2.AudioSampleRate != 48000 || !p2.ToneMap {
		t.Fatalf("step 2 safe_fallback contract mismatch: %+v", p2)
	}
	if p2.ConversionTarget == nil || p2.ConversionTarget.VideoLevel > 41 || p2.ConversionTarget.VideoLevel == 0 {
		t.Fatalf("step 2 safe_fallback video level must be <= 41, got %+v", p2.ConversionTarget)
	}
	if p2.TargetHeight > 1080 || p2.TargetWidth > 1920 {
		t.Fatalf("step 2 safe_fallback must bound 4K to <= 1080p for L4.1, got %dx%d", p2.TargetWidth, p2.TargetHeight)
	}
	info := PlaybackInfoForPlan(p2, nil)
	if info == nil || info.Route != "converted" || info.Strategy != string(DeliverySafeFallback) {
		t.Fatalf("step 2 PlaybackInfo: want route=converted strategy=safe_fallback, got %+v", info)
	}

	// Step 3: if DeliverySafeFallback ALSO fails, terminate with ErrDeliveryRefused (never loop!).
	f3 := append(append([]FailureRecord{}, f2...), FailureRecord{
		Strategy: DeliverySafeFallback, Cause: "decode_error", VideoCodec: "h264", AudioCodec: "aac", Container: "mpegts_hls", AudioStream: 1,
	})
	_, err = planWith(f3)
	var refused ErrDeliveryRefused
	if !errors.As(err, &refused) || refused.Code != ReasonNoAdmissibleRoute {
		t.Fatalf("step 3: want ErrDeliveryRefused(%s), got %v", ReasonNoAdmissibleRoute, err)
	}
}

func TestAudioDecodeErrorSkipsCopyRemuxAndScopesToFailingTrack(t *testing.T) {
	source := videoSource("mp4", "h264", avcDetail,
		SourceAudio{Index: 1, Ordinal: 0, Codec: "aac", Channels: 2, Default: true, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000}},
		SourceAudio{Index: 2, Ordinal: 1, Codec: "eac3", Channels: 6, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000}},
	)
	client := appleTVProfile()
	policy := openPolicy()

	failure := []FailureRecord{{
		Strategy: DeliveryOriginal, Cause: "audio_decode_error", AudioCodec: "eac3", AudioTrackID: "2", AudioStream: 2,
	}}

	// On the failing E-AC-3 track (index 2): skips CopyRemux and lands directly on AudioConversion (not to eac3!).
	inTrack2 := DeliveryInput{
		Source: source, Client: client, Server: matrixToolchain(), Policy: policy,
		Target: autoTarget(policy, 1080), Config: DefaultDeliveryConfiguration(),
		TranscodingEnabled: true, FMP4Output: true, AudioStream: 2, HasAudioChoice: true, Failures: failure,
	}
	p2, err := planDelivery(inTrack2)
	if err != nil {
		t.Fatalf("track 2 plan error: %v", err)
	}
	if p2.Strategy != DeliveryAudioConversion || p2.VideoAction != "copy" || p2.AudioAction != "convert" || p2.OutputAudioCodec == "eac3" {
		t.Fatalf("audio_decode_error on track 2 should skip copy_remux and convert audio off eac3: strategy=%s video=%s audio=%s/%s",
			p2.Strategy, p2.VideoAction, p2.AudioAction, p2.OutputAudioCodec)
	}

	// On AAC track 1 (index 1) of the SAME file: NOT blocked, still plays DeliveryOriginal!
	inTrack1 := inTrack2
	inTrack1.AudioStream = 1
	p1, err := planDelivery(inTrack1)
	if err != nil {
		t.Fatalf("track 1 plan error: %v", err)
	}
	if p1.Strategy != DeliveryOriginal {
		t.Fatalf("track 1 (AAC) must not be blocked by track 2 (E-AC-3) failure, got %s", p1.Strategy)
	}
}

func TestManifestIncompatibleSwitchesHLSPackaging(t *testing.T) {
	source := videoSource("mkv", "h264", avcDetail,
		SourceAudio{Index: 1, Ordinal: 0, Codec: "aac", Channels: 2, Default: true, StreamDetail: mediafacts.StreamDetail{SampleRate: 48000}},
	)
	client := appleTVProfile()
	policy := openPolicy()

	base := DeliveryInput{
		Source: source, Client: client, Server: matrixToolchain(), Policy: policy,
		Target: autoTarget(policy, 1080), Config: DefaultDeliveryConfiguration(),
		TranscodingEnabled: true, FMP4Output: true,
	}
	first, err := planDelivery(base)
	if err != nil || first.Strategy != DeliveryCopyRemux || first.OutputContainer != "mpegts_hls" {
		t.Fatalf("initial plan: got %s/%s err=%v", first.Strategy, first.OutputContainer, err)
	}

	// Reporting manifest_incompatible on mpegts_hls switches to fmp4_hls cleanly!
	base.Failures = []FailureRecord{{
		Strategy: DeliveryCopyRemux, Cause: "manifest_incompatible", Container: "mpegts_hls", AudioStream: -1,
	}}
	second, err := planDelivery(base)
	if err != nil || second.OutputContainer != "fmp4_hls" {
		t.Fatalf("after mpegts_hls manifest_incompatible: want fmp4_hls, got %s/%s err=%v", second.Strategy, second.OutputContainer, err)
	}

	// And reporting manifest_incompatible on fmp4_hls (for HEVC MKV which starts on fmp4_hls) switches to mpegts_hls!
	hevcMKV := hevc4KHDRSource()
	hevcMKV.Container = "mkv"
	hevcIn := DeliveryInput{
		Source: hevcMKV, Client: client, Server: matrixToolchain(), Policy: policy,
		Target: autoTarget(policy, 2160), Config: DefaultDeliveryConfiguration(),
		TranscodingEnabled: true, FMP4Output: true,
	}
	hevcFirst, err := planDelivery(hevcIn)
	if err != nil || hevcFirst.OutputContainer != "fmp4_hls" {
		t.Fatalf("hevc mkv initial: want fmp4_hls, got %s/%s err=%v", hevcFirst.Strategy, hevcFirst.OutputContainer, err)
	}
	hevcIn.Failures = []FailureRecord{{
		Strategy: hevcFirst.Strategy, Cause: "manifest_incompatible", Container: "fmp4_hls", AudioStream: -1,
	}}
	hevcSecond, err := planDelivery(hevcIn)
	if err != nil || hevcSecond.OutputContainer != "mpegts_hls" {
		t.Fatalf("after fmp4_hls manifest_incompatible: want mpegts_hls, got %s/%s err=%v", hevcSecond.Strategy, hevcSecond.OutputContainer, err)
	}
}

func TestMaximumCompatibilityHonorsRoute4ExclusionAndSafeFallback(t *testing.T) {
	source := hevc4KHDRSource()
	client := appleTVProfile()
	policy := openPolicy()
	policy.DirectPlay = "allow"
	cfg := DefaultDeliveryConfiguration()
	cfg.PlanningPolicy = PlanningMaximumCompatible

	in := DeliveryInput{
		Source: source, Client: client, Server: matrixToolchain(), Policy: policy,
		Target: autoTarget(policy, source.Video.Height), Config: cfg,
		TranscodingEnabled: true, FMP4Output: true,
	}
	p0, err := planDelivery(in)
	if err != nil || p0.Strategy != DeliveryVideoConversion {
		t.Fatalf("max-compat initial: want video_conversion, got %s err=%v", p0.Strategy, err)
	}

	// Excluding video_conversion under Maximum Compatibility must step to DeliverySafeFallback (never loop video_conversion!).
	in.Failures = []FailureRecord{{
		Strategy: DeliveryVideoConversion, Cause: "decode_error", VideoCodec: p0.OutputVideoCodec, AudioStream: 1,
	}}
	p1, err := planDelivery(in)
	if err != nil || p1.Strategy != DeliverySafeFallback {
		t.Fatalf("max-compat after video_conversion failure: want safe_fallback, got %s err=%v", p1.Strategy, err)
	}

	// Excluding safe_fallback as well (along with original HEVC demoted) must terminate cleanly.
	in.Failures = append(in.Failures, FailureRecord{
		Strategy: DeliverySafeFallback, Cause: "decode_error", VideoCodec: "h264", AudioStream: 1,
	})
	if p0.OutputVideoCodec != "hevc" {
		in.Failures = append(in.Failures, FailureRecord{
			Strategy: DeliveryOriginal, Cause: "decode_error", VideoCodec: "hevc", AudioStream: 1,
		})
	}
	if _, err := planDelivery(in); err == nil {
		t.Fatal("expected refusal once video_conversion and safe_fallback are both excluded")
	}
}

func TestDeviceWideCodecDemotionAppliesAcrossFiles(t *testing.T) {
	source := hevc4KHDRSource()
	client := appleTVProfile()
	policy := openPolicy()

	in := DeliveryInput{
		Source: source, Client: client, Server: matrixToolchain(), Policy: policy,
		Target: autoTarget(policy, source.Video.Height), Config: DefaultDeliveryConfiguration(),
		TranscodingEnabled: true, FMP4Output: true,
		Failures: []FailureRecord{{
			Cause: "decode_error", VideoCodec: "hevc", AudioStream: -1, DeviceWide: true,
		}},
	}
	p, err := planDelivery(in)
	if err != nil {
		t.Fatalf("device-wide HEVC demotion plan failed: %v", err)
	}
	if p.Strategy != DeliveryVideoConversion || p.OutputVideoCodec != "h264" {
		t.Fatalf("device-wide HEVC demotion should immediately transcode to H.264, got %s/%s", p.Strategy, p.OutputVideoCodec)
	}
	if !containsString(p.Trace.Notes, NoteCodecDemoted) {
		t.Fatalf("expected %s note in trace, got %+v", NoteCodecDemoted, p.Trace.Notes)
	}
}
