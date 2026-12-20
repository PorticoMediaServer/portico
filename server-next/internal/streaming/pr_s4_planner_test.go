package streaming

import (
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
)

func boolPtr(v bool) *bool { return &v }

func media3NativeProfile() ClientProfile {
	doc, err := ParseCapabilityDocument([]byte(`{
		"version": 2,
		"client": {"family": "android", "platform": "android"},
		"display": {"dynamicRanges": ["sdr"]},
		"audioOutput": {"route": "speaker", "maxChannels": 2},
		"engines": {
			"native": {
				"name": "exoplayer",
				"evidence": "probed",
				"video": [{"codec": "h264", "bitDepths": [8], "maxWidth": 1920, "maxHeight": 1080, "maxFrameRate": 60, "dynamicRanges": ["sdr"]}],
				"audio": [{"codec": "aac", "maxChannels": 6}],
				"transports": [
					{"transport": "direct", "containers": ["mkv", "mp4", "ts", "m2ts", "vob"], "video": ["h264"], "audio": ["aac"]},
					{"transport": "hls_ts", "containers": ["mpegts"], "video": ["h264"], "audio": ["aac"]},
					{"transport": "hls_fmp4", "containers": ["fmp4"], "video": ["h264"], "audio": ["aac"]}
				],
				"subtitleRendering": ["text", "ass", "pgs", "vobsub", "dvb"],
				"embeddedAudioSwitching": true
			}
		}
	}`))
	if err != nil {
		panic(err)
	}
	return doc.Profile(EngineNative)
}

func TestSubtitleNeedsBurnInContainerAndModeGating(t *testing.T) {
	media3 := media3NativeProfile()
	if !media3.EmbeddedSubtitles {
		t.Fatal("expected native non-web engine to default EmbeddedSubtitles=true")
	}
	web := chromeProfile()
	if web.EmbeddedSubtitles {
		t.Fatal("expected web engine to default EmbeddedSubtitles=false")
	}
	mpv := mpvProfile(appleTVProfile())

	cases := []struct {
		name         string
		engine       ClientProfile
		kind         string
		mode         string
		container    string
		besideStream bool
		wantBurnIn   bool
	}{
		// Media3 / EngineNative bitmap gating
		{"media3 mkv pgs direct", media3, SubtitlePGS, "direct", "mkv", true, false},
		{"media3 matroska pgs direct", media3, SubtitlePGS, "direct", "matroska", true, false},
		{"media3 mkv vobsub direct", media3, SubtitleVobSub, "direct", "mkv", true, false},
		{"media3 mkv pgs hls copy_remux/audio/video", media3, SubtitlePGS, "hls", "mkv", true, true},
		{"media3 mkv vobsub hls", media3, SubtitleVobSub, "hls", "mkv", true, true},
		{"media3 m2ts pgs direct", media3, SubtitlePGS, "direct", "m2ts", true, true},
		{"media3 vob vobsub direct", media3, SubtitleVobSub, "direct", "vob", true, true},
		{"media3 mp4 pgs direct", media3, SubtitlePGS, "direct", "mp4", true, true},
		{"media3 ts dvb direct", media3, SubtitleDVB, "direct", "ts", true, false},
		{"media3 mpegts dvb_subtitle direct", media3, "dvb_subtitle", "direct", "mpegts", true, false},
		{"media3 ts dvb hls", media3, SubtitleDVB, "hls", "ts", true, true},
		{"media3 m2ts dvb direct", media3, SubtitleDVB, "direct", "m2ts", true, true},
		{"media3 mkv dvb direct", media3, SubtitleDVB, "direct", "mkv", true, true},
		// Styled text ASS/SSA on native engine
		{"media3 mkv ass direct", media3, SubtitleASS, "direct", "mkv", true, false},
		{"media3 mkv ssa hls sidecar", media3, "ssa", "hls", "mkv", true, false},
		{"media3 mkv ass hls no sidecar", media3, SubtitleASS, "hls", "mkv", false, true},
		// EmbeddedSubtitles=false disables in-band bitmap rendering even on MKV direct
		{"media3 embeddedSubtitles false mkv pgs direct", func() ClientProfile {
			p := media3
			p.EmbeddedSubtitles = false
			return p
		}(), SubtitlePGS, "direct", "mkv", true, true},
		// Web claiming pgs/ass
		{"web claiming pgs on mkv direct still burns", func() ClientProfile {
			p := web
			p.SubtitleRendering = []string{SubtitleText, SubtitlePGS}
			return p
		}(), SubtitlePGS, "direct", "mkv", true, true},
		{"web claiming ass on mp4 direct uses sidecar", func() ClientProfile {
			p := web
			p.SubtitleRendering = []string{SubtitleText, SubtitleASS}
			return p
		}(), SubtitleASS, "direct", "mp4", true, false},
		// EngineMPV preserves sidecar/beside-stream picture rendering over HLS
		{"mpv mkv pgs hls beside stream", mpv, SubtitlePGS, "hls", "mkv", true, false},
		{"mpv ts dvb hls beside stream", mpv, SubtitleDVB, "hls", "ts", true, false},
		{"mpv m2ts pgs direct", mpv, SubtitlePGS, "direct", "m2ts", false, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := SubtitleNeedsBurnIn(tc.engine, tc.kind, tc.mode, tc.container, tc.besideStream); got != tc.wantBurnIn {
				t.Fatalf("SubtitleNeedsBurnIn(%s, %s, %s, %v) = %v, want %v", tc.kind, tc.mode, tc.container, tc.besideStream, got, tc.wantBurnIn)
			}
		})
	}
}

func TestEmbeddedSubtitlesDefaultAndExplicitOverride(t *testing.T) {
	webDoc, err := ParseCapabilityDocument([]byte(`{
		"version": 2,
		"client": {"family": "web"},
		"engines": {"native": {"evidence": "probed", "video": [{"codec": "h264"}]}}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if webDoc.Profile(EngineNative).EmbeddedSubtitles {
		t.Fatal("web profile must default EmbeddedSubtitles to false")
	}

	webExplicitTrue, err := ParseCapabilityDocument([]byte(`{
		"version": 2,
		"client": {"family": "web"},
		"engines": {"native": {"evidence": "probed", "embeddedSubtitles": true, "video": [{"codec": "h264"}]}}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if !webExplicitTrue.Profile(EngineNative).EmbeddedSubtitles {
		t.Fatal("explicit embeddedSubtitles: true must be honored")
	}

	nativeExplicitFalse, err := ParseCapabilityDocument([]byte(`{
		"version": 2,
		"client": {"family": "android"},
		"engines": {"native": {"evidence": "probed", "embeddedSubtitles": false, "video": [{"codec": "h264"}]}}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if nativeExplicitFalse.Profile(EngineNative).EmbeddedSubtitles {
		t.Fatal("explicit embeddedSubtitles: false must be honored")
	}
}

func TestDeclaredEvidenceConservativeDefaultsAndClamping(t *testing.T) {
	// 1080p declared profile with omitted profiles, maxLevel, chromaSubsampling, bitDepths
	// and an implausible 10-bit H.264 claim.
	raw := []byte(`{
		"version": 2,
		"client": {"family": "android"},
		"engines": {
			"native": {
				"name": "exoplayer",
				"evidence": "declared",
				"video": [
					{"codec": "h264", "maxWidth": 1920, "maxHeight": 1080, "bitDepths": [8, 10]},
					{"codec": "hevc", "maxWidth": 3840, "maxHeight": 2160}
				]
			},
			"mpv": {
				"name": "mpv",
				"evidence": "declared",
				"video": [
					{"codec": "h264", "maxWidth": 1920, "maxHeight": 1080, "bitDepths": [8, 10]}
				]
			}
		}
	}`)
	doc, err := ParseCapabilityDocument(raw)
	if err != nil {
		t.Fatal(err)
	}
	native := doc.Profile(EngineNative)
	h264 := native.videoCodec("h264")
	if h264 == nil {
		t.Fatal("missing h264")
	}
	if h264.MaxLevel != 42 {
		t.Fatalf("1080p declared h264 maxLevel = %d, want 42", h264.MaxLevel)
	}
	if len(h264.BitDepths) != 1 || h264.BitDepths[0] != 8 {
		t.Fatalf("declared native h264 must strip 10-bit: %v", h264.BitDepths)
	}
	if len(h264.ChromaSubsampling) != 1 || h264.ChromaSubsampling[0] != "4:2:0" {
		t.Fatalf("declared h264 chromaSubsampling = %v, want [4:2:0]", h264.ChromaSubsampling)
	}
	for _, wantProf := range []string{"baseline", "constrained_baseline", "main", "high"} {
		if !containsString(h264.Profiles, wantProf) {
			t.Fatalf("declared h264 profiles missing %q: %v", wantProf, h264.Profiles)
		}
	}

	hevc := native.videoCodec("hevc")
	if hevc == nil {
		t.Fatal("missing hevc")
	}
	if hevc.MaxLevel != 153 {
		t.Fatalf("declared hevc maxLevel = %d, want 153", hevc.MaxLevel)
	}
	if len(hevc.ChromaSubsampling) != 1 || hevc.ChromaSubsampling[0] != "4:2:0" {
		t.Fatalf("declared hevc chromaSubsampling = %v, want [4:2:0]", hevc.ChromaSubsampling)
	}
	if !containsString(hevc.Profiles, "main") || !containsString(hevc.Profiles, "main_10") {
		t.Fatalf("declared hevc profiles = %v, want main & main_10", hevc.Profiles)
	}

	// MPV keeps 10-bit H.264 and is not clamped by hardware-only defaults.
	mpvH264 := doc.Profile(EngineMPV).videoCodec("h264")
	if mpvH264 == nil || !containsInt(mpvH264.BitDepths, 10) || mpvH264.MaxLevel != 0 {
		t.Fatalf("mpv h264 must not be clamped: %+v", mpvH264)
	}

	// 4K declared H.264 gets maxLevel 51.
	doc4k, err := ParseCapabilityDocument([]byte(`{
		"version": 2,
		"client": {"family": "tizen"},
		"engines": {"native": {"evidence": "declared", "video": [{"codec": "h264", "maxWidth": 3840, "maxHeight": 2160}]}}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if got := doc4k.Profile(EngineNative).videoCodec("h264").MaxLevel; got != 51 {
		t.Fatalf("4K declared h264 maxLevel = %d, want 51", got)
	}
}

func TestTolerantEnumNormalizationDropsUnknownValuesWithTraceNotes(t *testing.T) {
	raw := []byte(`{
		"version": 2,
		"client": {"family": "android"},
		"display": {"dynamicRanges": ["sdr", "hdr10", "hdr_future_2030"]},
		"engines": {
			"native": {
				"name": "exoplayer",
				"evidence": "probed",
				"video": [{
					"codec": "h264",
					"bitDepths": [8],
					"maxWidth": 1920,
					"maxHeight": 1080,
					"dynamicRanges": ["sdr", "dv_nextgen"],
					"chromaSubsampling": ["4:2:0", "4:1:1"]
				}],
				"audio": [{
					"codec": "dts",
					"maxChannels": 6,
					"variants": ["dts_core", "dts_future_3d"]
				}],
				"audioPassthrough": [{
					"codec": "eac3",
					"maxChannels": 8,
					"variants": ["eac3", "eac3_future"]
				}],
				"transports": [
					{"transport": "direct", "containers": ["mp4"], "video": ["h264"], "audio": ["aac"]},
					{"transport": "dash_future", "containers": ["fmp4"], "video": ["h264"], "audio": ["aac"]}
				],
				"subtitleRendering": ["text", "ttml_future"]
			}
		}
	}`)
	doc, err := ParseCapabilityDocument(raw)
	if err != nil {
		t.Fatalf("unknown enum values should be dropped gracefully, got err: %v", err)
	}
	for _, field := range []string{"dynamicRanges", "transports", "subtitleRendering", "chromaSubsampling", "audioVariants"} {
		wantNote := NoteCapabilityEnumDropped + ":" + field
		if !containsString(doc.NormalizationNotes, wantNote) {
			t.Fatalf("missing normalization note %q in %v", wantNote, doc.NormalizationNotes)
		}
	}
	native := doc.Profile(EngineNative)
	if len(native.Transports) != 1 || native.Transports[0].Transport != TransportDirect {
		t.Fatalf("unknown transport was not dropped: %+v", native.Transports)
	}
	if len(native.SubtitleRendering) != 1 || native.SubtitleRendering[0] != SubtitleText {
		t.Fatalf("unknown subtitleRendering was not dropped: %v", native.SubtitleRendering)
	}
	if len(native.Video[0].ChromaSubsampling) != 1 || native.Video[0].ChromaSubsampling[0] != "4:2:0" {
		t.Fatalf("unknown chromaSubsampling was not dropped: %v", native.Video[0].ChromaSubsampling)
	}
	if len(native.Audio[0].Variants) != 1 || native.Audio[0].Variants[0] != "dts_core" {
		t.Fatalf("unknown audioVariants was not dropped: %v", native.Audio[0].Variants)
	}
	// Normalization notes surface in DecisionTrace.Notes when planning.
	native.Audio = append(native.Audio, ClientAudioCodec{Codec: "aac", MaxChannels: 2})
	p := decide(t, videoSource("mp4", "h264", avcDetail, SourceAudio{Codec: "aac", Channels: 2}), native, nil)
	if !containsString(p.Trace.Notes, NoteCapabilityEnumDropped+":transports") {
		t.Fatalf("normalization note missing from plan trace: %v", p.Trace.Notes)
	}
}

func TestAudioSampleRatesEnforcedAndResampled(t *testing.T) {
	client := chromeProfile()
	for i := range client.Audio {
		if client.Audio[i].Codec == "aac" || client.Audio[i].Codec == "flac" {
			client.Audio[i].MaxSampleRate = 0
			client.Audio[i].SampleRates = []int{44100, 48000}
		}
	}
	source := videoSource("mp4", "h264", avcDetail, SourceAudio{
		Codec:        "aac",
		Channels:     2,
		StreamDetail: mediafacts.StreamDetail{SampleRate: 96000},
	})
	p := decide(t, source, client, nil)
	if p.Strategy != DeliveryAudioConversion || p.AudioAction != "convert" || p.AudioSampleRate != 48000 {
		t.Fatalf("expected 96kHz AAC on 48kHz-only SampleRates sink to convert to 48kHz: strategy=%s action=%s rate=%d routes=%+v",
			p.Strategy, p.AudioAction, p.AudioSampleRate, p.Trace.Routes)
	}
	if !rejected(p, DeliveryOriginal, RejectAudioSampleRate) {
		t.Fatalf("expected RejectAudioSampleRate on original route: %+v", p.Trace.Routes)
	}

	// Supported 48kHz track still direct-plays.
	okSource := videoSource("mp4", "h264", avcDetail, SourceAudio{
		Codec:        "aac",
		Channels:     2,
		StreamDetail: mediafacts.StreamDetail{SampleRate: 48000},
	})
	if p := decide(t, okSource, client, nil); p.Strategy != DeliveryOriginal {
		t.Fatalf("expected 48kHz AAC to direct-play, got %s", p.Strategy)
	}
}

func TestPortraitDimensionsAcceptedByLandscapeCeiling(t *testing.T) {
	client := media3NativeProfile()
	portrait := avcDetail
	portrait.Width, portrait.Height = 1080, 1920
	source := videoSource("mp4", "h264", portrait, SourceAudio{Codec: "aac", Channels: 2})
	p := decide(t, source, client, nil)
	if p.Strategy != DeliveryOriginal {
		t.Fatalf("portrait 1080x1920 was falsely rejected by 1920x1080 ceiling: %s routes=%+v", p.Strategy, p.Trace.Routes)
	}

	// Portrait 4K (2160x3840) still rejected by 1920x1080 ceiling.
	portrait4K := avcDetail
	portrait4K.Width, portrait4K.Height = 2160, 3840
	p4k := decide(t, videoSource("mp4", "h264", portrait4K, SourceAudio{Codec: "aac", Channels: 2}), client, nil)
	if p4k.Strategy != DeliveryVideoConversion || !rejected(p4k, DeliveryOriginal, RejectResolution) {
		t.Fatalf("portrait 2160x3840 should exceed 1920x1080 ceiling: %s routes=%+v", p4k.Strategy, p4k.Trace.Routes)
	}
}

func TestMKVVideoBitrateFallsBackToContainerBitrate(t *testing.T) {
	client := media3NativeProfile()
	client.Video[0].MaxBitrateBPS = 20_000_000
	detail := avcDetail
	detail.BitRate = 0
	detail.MaxBitRate = 0
	source := videoSource("mkv", "h264", detail, SourceAudio{Codec: "aac", Channels: 2})
	source.BitRate = 30_000_000
	p := decide(t, source, client, nil)
	if p.Strategy != DeliveryVideoConversion || !rejected(p, DeliveryOriginal, RejectVideoBitrate) {
		t.Fatalf("MKV with zero per-stream bitrate and 30Mbps container bitrate must reject against 20Mbps ceiling: %s routes=%+v",
			p.Strategy, p.Trace.Routes)
	}
}

func TestNonSwitchableAudioNonDefaultTrackRemuxes(t *testing.T) {
	client := chromeProfile()
	client.EmbeddedAudioSwitching = false
	source := videoSource("mp4", "h264", avcDetail,
		SourceAudio{Codec: "aac", Channels: 2, Language: "eng", Default: true},
		SourceAudio{Codec: "aac", Channels: 2, Language: "jpn", Default: false},
	)
	// Selecting a non-default audio track when !EmbeddedAudioSwitching must remux.
	p := decide(t, source, client, func(in *DeliveryInput) { in.HasAudioChoice, in.AudioStream = true, 2 })
	if p.Strategy != DeliveryCopyRemux || p.AudioStream != 2 {
		t.Fatalf("expected copy_remux for non-default audio track when !EmbeddedAudioSwitching: strategy=%s stream=%d routes=%+v",
			p.Strategy, p.AudioStream, p.Trace.Routes)
	}
	if !rejected(p, DeliveryOriginal, RejectAudioTrack) {
		t.Fatalf("expected RejectAudioTrack on original route: %+v", p.Trace.Routes)
	}
}

func TestExplicitAudioUnavailableRecordedInTraceNotes(t *testing.T) {
	source := videoSource("mp4", "h264", avcDetail, SourceAudio{Codec: "aac", Channels: 2, Language: "eng"})
	p := decide(t, source, chromeProfile(), func(in *DeliveryInput) {
		in.HasAudioChoice = true
		in.AudioStream = 99
	})
	if !containsString(p.Trace.Notes, NoteExplicitAudioUnavailable) {
		t.Fatalf("expected %q in trace notes, got %v", NoteExplicitAudioUnavailable, p.Trace.Notes)
	}
}
