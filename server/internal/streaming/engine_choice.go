package streaming

import "strings"

// planDevice plans one source for a whole capability document: it decides which
// of the device's player engines plays the title, and returns that engine's
// plan.
//
// A device always has its platform's own player ("native"); some also carry
// mpv. The viewer's setting on the device is native, mpv or automatic. With
// automatic the native player is used whenever it can play the file as it is
// or with a plain repackaging. mpv is used only when the alternative on the
// native player is a converted picture, a lossy audio conversion or subtitles
// burned into the picture, and mpv can keep the streams as they are, directly
// or with a plain repackaging. In every other case the title is converted for the native player.
//
// A pinned engine (the re-plan of a presentation that is already playing) is
// never changed here. An engine the viewer chose is used even when the other
// would do better; only when it cannot play the title at all is the other one
// tried, and the trace says so.
//
// The plan returned never has the chosen subtitle burned in: the subtitle
// selection that follows a start does that, for the engine chosen here.
// Burn-in only weighs in the choice.
func planDevice(in DeliveryInput) (DeliveryPlan, error) {
	doc := *in.Device
	in.Device = nil
	run := func(engine, note string) (DeliveryPlan, error) {
		one := in
		one.Client = doc.Profile(engine)
		one.Excluded = in.ExcludedByEngine[one.Client.Engine]
		one.Failures = in.FailuresByEngine[one.Client.Engine]
		p, err := planDelivery(one)
		if err == nil && note != "" && p.Trace != nil {
			p.Trace.Notes = append(p.Trace.Notes, note)
		}
		return p, err
	}
	hasMPV := doc.HasEngine(EngineMPV)
	audioOnly := in.Source != nil && in.Source.Video == nil || in.Source == nil && in.VideoCodec == ""
	other := func(engine string) string {
		if engine == EngineMPV {
			return EngineNative
		}
		return EngineMPV
	}
	if in.Engine != "" {
		return run(doc.Profile(in.Engine).Engine, "")
	}
	engine := ""
	switch {
	case !hasMPV || audioOnly:
		// Music is rendered by the client's own audio engine. A STRM is served
		// by this server like any other file, so either engine can take it.
		engine = EngineNative
	case doc.EngineSetting == EngineSettingNative:
		engine = EngineNative
	case doc.EngineSetting == EngineSettingMPV:
		engine = EngineMPV
	}
	if engine != "" {
		p, err := run(engine, "")
		if err != nil && hasMPV && !audioOnly {
			if fallback, fallbackErr := run(other(engine), NoteEngineFallback); fallbackErr == nil {
				return fallback, nil
			}
		}
		return p, err
	}
	container := in.Container
	if in.Source != nil && in.Source.Container != "" {
		container = in.Source.Container
	}
	native, nativeErr := run(EngineNative, NoteEngineAutomatic)
	if nativeErr == nil && !engineCompromises(native) && !SubtitleNeedsBurnIn(doc.Profile(EngineNative), in.SubtitleKind, native.Mode, container, in.SubtitleBesideStream) {
		return native, nil
	}
	mpv, mpvErr := run(EngineMPV, NoteEngineAutomatic)
	if mpvErr == nil && (mpv.Strategy == DeliveryOriginal || mpv.Strategy == DeliveryCopyRemux) && !engineCompromises(mpv) &&
		!SubtitleNeedsBurnIn(doc.Profile(EngineMPV), in.SubtitleKind, mpv.Mode, container, in.SubtitleBesideStream) {
		return mpv, nil
	}
	if nativeErr != nil {
		// The native player cannot be given this title at all; mpv may still
		// take a repackaged or converted stream.
		if mpvErr == nil {
			return mpv, nil
		}
		return native, nativeErr
	}
	if native.Strategy == DeliverySafeFallback && mpvErr == nil && mpv.Strategy != DeliverySafeFallback {
		return mpv, nil
	}
	return native, nil
}

// engineCompromises reports whether a plan gives something up that another
// engine might keep: a converted picture, audio converted to a lossy codec, or
// an original that can only be played with its first audio track.
func engineCompromises(p DeliveryPlan) bool {
	if p.VideoAction == "convert" || p.AudioAction == "convert" && !p.AudioLossless {
		return true
	}
	if p.Trace != nil && containsString(p.Trace.Notes, NoteFirstAudioTrackPlayed) {
		return true
	}
	return false
}

// SubtitleBurnAlways is the subtitle kind of a track the viewer asked to have
// burned into the picture whatever the engine could draw.
const SubtitleBurnAlways = "burn"

func normalizeSubtitleKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "dvb_subtitle", "dvbsub":
		return SubtitleDVB
	case "ssa":
		return SubtitleASS
	case "sup", "hdmv_pgs_subtitle":
		return SubtitlePGS
	case "idx", "dvd_subtitle", "dvdsub":
		return SubtitleVobSub
	default:
		return strings.ToLower(strings.TrimSpace(kind))
	}
}

func isBitmapSubtitleKind(kind string) bool {
	switch kind {
	case SubtitlePGS, SubtitleVobSub, SubtitleDVB:
		return true
	}
	return false
}

// NativeDirectSubtitleSupported reports whether a native engine can render an
// embedded subtitle of kind in-band from a direct-play container.
//
// Bitmap tracks on native players (e.g. Media3) are container- and delivery-
// mode-gated: PGS and VobSub only render natively on direct play from Matroska
// (mkv/matroska), and DVB only on direct play from MPEG-TS (mpegts/ts).
func NativeDirectSubtitleSupported(engine ClientProfile, kind, mode, container string) bool {
	kind = normalizeSubtitleKind(kind)
	if kind == "" {
		return false
	}
	if mode != "direct" && mode != "remote" {
		return false
	}
	if !engine.EmbeddedSubtitles || !engine.RendersSubtitle(kind) {
		return false
	}
	c := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(container)), ".")
	switch kind {
	case SubtitlePGS, SubtitleVobSub:
		return c == "mkv" || c == "matroska"
	case SubtitleDVB:
		return c == "mpegts" || c == "ts"
	default:
		return true
	}
}

// bitmapBesideStreamSupported reports whether an engine fetches and renders
// original bitmap subtitle files (.sup/.idx/.sub/DVB) beside an HLS stream
// (ENGINE-CONTRACT.md §7), rather than only decoding in-band bitmap tracks from
// a direct-play container (as Android Media3 does).
func bitmapBesideStreamSupported(engine ClientProfile) bool {
	if engine.Engine == EngineMPV {
		return true
	}
	return strings.EqualFold(engine.EngineName, "avplayer") || strings.EqualFold(engine.Client.Family, "apple")
}

// SubtitleNeedsBurnIn reports whether a styled or image subtitle of this kind
// has to be burned into the picture for one engine, delivery mode, and source
// container.
//
// For EngineMPV and Apple AVPlayer (PorticoSubtitleOverlay), any declared
// subtitle kind avoids burn-in on direct play or when original files are served
// beside the stream (besideStream).
// For other EngineNative players (such as Android Media3), bitmap kinds
// (pgs, vobsub, dvb) avoid burn-in ONLY on direct play in a container that
// delivers them in-band (mkv/matroska for pgs/vobsub; mpegts/ts for dvb) with
// EmbeddedSubtitles enabled; on any HLS/remux/transcode route or other container
// (m2ts, vob, mp4) they require burn-in. Styled text (ass/ssa) avoids burn-in
// both embedded on direct play and delivered beside HLS/remux streams.
func SubtitleNeedsBurnIn(engine ClientProfile, kind, mode, container string, besideStream bool) bool {
	kind = normalizeSubtitleKind(kind)
	if kind == "" {
		return false
	}
	if kind == SubtitleBurnAlways || !engine.RendersSubtitle(kind) {
		return true
	}
	if engine.Engine == EngineMPV {
		return mode != "direct" && mode != "remote" && !besideStream
	}
	if isBitmapSubtitleKind(kind) {
		if besideStream && bitmapBesideStreamSupported(engine) {
			return false
		}
		return !NativeDirectSubtitleSupported(engine, kind, mode, container)
	}
	if mode == "direct" || mode == "remote" {
		return !engine.EmbeddedSubtitles && !besideStream
	}
	return !besideStream
}
