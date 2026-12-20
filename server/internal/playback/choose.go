package playback

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/preferences"
	"github.com/PorticoMediaServer/portico/server/internal/qualityladder"
	"github.com/PorticoMediaServer/portico/server/internal/streaming"
	"github.com/PorticoMediaServer/portico/server/internal/subtitles"
)

// The settings that decide what a start plays, as the settings list (package preferences)
// names them: the saved quality for each kind of connection, for video and for music, and
// "Rewind on resume" for video and for audiobooks. The qualities are saved for one device and stay on
// it: a device with none saved has the list's default, whatever the profile's other devices chose.
var (
	qualitySettings = map[string][2]string{
		NetworkLocal:    {"quality.home", "music.qualityHome"},
		NetworkRemote:   {"quality.remote", "music.qualityAway"},
		NetworkCellular: {"quality.mobile", "music.qualityMobile"},
	}
	rewindSetting      = "audiobooks.resumeRewindMs"
	videoRewindSetting = "playback.resumeRewindMs"
)

// prefReader adapts the profile preference map for streaming's preference helpers.
type prefReader map[string]string

func (p prefReader) Bool(key string) bool   { v, _ := setting(p, key).(bool); return v }
func (p prefReader) Int(key string) int     { v, _ := setting(p, key).(int64); return int(v) }
func (p prefReader) Text(key string) string { v, _ := setting(p, key).(string); return v }
func (p prefReader) List(key string) []string {
	v, _ := setting(p, key).([]string)
	return v
}

// autoSubtitleTrack selects a subtitle track from version according to the
// viewer's subtitle preferences and the audio track playing beside it.
func autoSubtitleTrack(version db.PlaybackVersion, prefs map[string]string, appLanguage, audioTrackID string) string {
	var candidates []subtitles.AutoCandidate
	for _, t := range version.Tracks {
		if t.Kind != db.StreamSubtitle {
			continue
		}
		candidates = append(candidates, subtitles.AutoCandidate{
			ID:              TrackID(t),
			Language:        t.Language,
			Title:           t.Title,
			HearingImpaired: t.HearingImpaired,
			Forced:          t.Forced,
			Default:         t.Default,
		})
	}
	if len(candidates) == 0 {
		return ""
	}
	audioLang := ""
	if audioTrackID != "" {
		if t, ok := findTrack(version, db.StreamAudio, audioTrackID); ok {
			audioLang = t.Language
		}
	}
	if audioLang == "" {
		// Fall back to the version's default (or first) audio track when the
		// planner did not report an audio track id.
		for _, t := range version.Tracks {
			if t.Kind != db.StreamAudio {
				continue
			}
			if audioLang == "" || t.Default {
				audioLang = t.Language
				if t.Default {
					break
				}
			}
		}
	}
	choice := streaming.AutomaticSubtitles(prefReader(prefs), audioLang, appLanguage)
	if chosen := subtitles.ChooseAutomatic(choice, candidates); chosen != nil {
		return chosen.ID
	}
	return ""
}

// setting is a saved setting, or the settings list's default for it.
func setting(prefs map[string]string, key string) any {
	field, _ := preferences.Find(key)
	var raw any
	if stored, ok := prefs[key]; ok && json.Unmarshal([]byte(stored), &raw) == nil {
		if value, err := field.Check(raw); err == nil {
			return value
		}
	}
	value, _ := field.Check(field.Default)
	return value
}

// Invalid is a request this package refuses as malformed. Field names the part at fault.
type Invalid struct{ Field, Message string }

func (e *Invalid) Error() string { return e.Field + ": " + e.Message }

// Unplayable is a refusal to play one version, with the versions of the title that would
// play on this device instead.
type Unplayable struct {
	// Err is ErrUnsupported, ErrConversionOff, ErrTooSlow, ErrUpdateRequired, ErrSourceUnavailable, ErrDisc or ErrUploadFull.
	Err          error
	Alternatives []Alternative
}

func (e *Unplayable) Error() string { return e.Err.Error() }
func (e *Unplayable) Unwrap() error { return e.Err }

// Alternative is another version of the title.
type Alternative struct {
	VersionID string `json:"versionId"`
	Label     string `json:"label"`
}

// TrackID is the id a track has on the wire. A track inside the version's own file is its place
// among that file's video, audio and subtitle streams, in file order, from 0
// (`media_streams.stream_index`; other streams, such as fonts attached to the file, are not
// counted). A player that opens the file itself (the desktop app's mpv) picks the same track by
// that place. Apps parse nothing else in it: a subtitle file beside the video is "f<file>-<n>",
// a downloaded subtitle "d<id>".
func TrackID(t db.Track) string {
	if t.Downloaded != "" {
		return "d" + t.Downloaded
	}
	if t.Sidecar {
		return "f" + strconv.FormatInt(t.FileID, 10) + "-" + strconv.Itoa(t.Index)
	}
	return strconv.Itoa(t.Index)
}

func findTrack(v db.PlaybackVersion, kind db.StreamKind, id string) (db.Track, bool) {
	for _, t := range v.Tracks {
		if t.Kind == kind && TrackID(t) == id {
			return t, true
		}
	}
	return db.Track{}, false
}

// Commentary uses the observed flag, with the existing title fallback for older scans.
func Commentary(t db.Track) bool {
	return t.Commentary || strings.Contains(strings.ToLower(t.Title), "commentary")
}

// pickOf is how a chosen track is remembered: its language and what sets it apart from the
// other tracks in that language. See db.RememberTracks.
func pickOf(t db.Track) string {
	pick := t.Language
	if pick == "" {
		pick = "und"
	}
	switch {
	case t.Kind == db.StreamAudio && Commentary(t):
		pick += " commentary"
	case t.Kind == db.StreamSubtitle && t.Forced:
		pick += " forced"
	case t.Kind == db.StreamSubtitle && t.HearingImpaired:
		pick += " sdh"
	}
	return pick
}

// trackForPick finds the track of a version that a remembered pick means: the same language,
// and the closest in kind. A version with nothing in that language has none.
func trackForPick(v db.PlaybackVersion, kind db.StreamKind, pick string) (db.Track, bool) {
	language, _, _ := strings.Cut(pick, " ")
	var best db.Track
	bestScore := -1
	for _, t := range v.Tracks {
		lang := t.Language
		if lang == "" {
			lang = "und"
		}
		if t.Kind != kind || lang != language {
			continue
		}
		score := 0
		if pickOf(t) == pick {
			score += 4
		}
		if t.Default {
			score++
		}
		if score > bestScore {
			best, bestScore = t, score
		}
	}
	return best, bestScore >= 0
}

// Ask is what a request says about the choices. Nil leaves a choice to what is remembered
// and then to the viewer's settings.
type Ask struct {
	prepareAudio bool
	preview      bool
	engine       string
	VersionID    string
	Audio        *string
	// Subtitle is a track id, or "" for off.
	Subtitle         *string
	SubtitleDelivery string
	SubtitleOffsetMs *int64
	Quality          *Quality
	Network          string
	// MaxKbps, when above 0, is a ceiling no quality goes above: a Library Channel's Limited
	// bitrate. It applies to the quality in force however it was chosen.
	MaxKbps int
	// ephemeralFailures are session-scoped route exclusions (e.g. transient decoder timeout)
	// applied during replan without persisting strikes in playback_route_failures.
	ephemeralFailures []db.RouteFailure
}

// ceiling holds a quality at or below maxKbps, a Limited Library Channel's bitrate: no viewer of
// that channel is sent more than its configured ceiling. A higher limit comes down to it;
// Automatic, the original or a fixed entry is planned as a limit at the cap. maxKbps is set only
// by a Library Channel set to Limited bitrate, so no other play's quality is ever lowered here.
func ceiling(q Quality, maxKbps int) Quality {
	if maxKbps <= 0 {
		return q
	}
	switch q.Mode {
	case QualityLimit:
		if q.MaxVideoBitrateKbps == 0 || q.MaxVideoBitrateKbps > maxKbps {
			q.MaxVideoBitrateKbps = maxKbps
		}
	default:
		q = Quality{Mode: QualityLimit, MaxVideoBitrateKbps: maxKbps}
	}
	return q
}

// Who is asking, and from where.
type Caller struct {
	Viewer   db.Viewer
	SignInID int64
	// AtHome says the request came from the home network.
	AtHome bool
	// Language is the language the app is shown in, as the request named it, or "". It is
	// what "the app's language" means in the viewer's preferred audio and subtitle languages.
	Language string
	// RelayMaxKbps, when above 0, caps effective remote bitrate inside a blind-TLS relay's
	// bandwidth ceiling (leaving headroom for audio and container/HLS overhead).
	RelayMaxKbps int
}

// network decides which kind of connection a request is on. The server tells home from away;
// only the app knows it is on mobile data, and an app away from home cannot claim to be home.
func network(asked string, atHome bool) string {
	switch {
	case asked == NetworkCellular:
		return NetworkCellular
	case atHome:
		return NetworkLocal
	}
	return NetworkRemote
}

func audioKind(kind db.ItemKind) bool { return kind == db.KindTrack || kind == db.KindAudiobook }

func playable(kind db.ItemKind) bool {
	return kind == db.KindMovie || kind == db.KindEpisode || audioKind(kind)
}

// savedQuality is the quality a start gets when it names none. A saved entry this title
// does not offer (it is wider than the title itself) is the original.
func savedQuality(prefs map[string]string, kind db.ItemKind, net string, menu []QualityOption) Quality {
	music := 0
	if audioKind(kind) {
		music = 1
	}
	switch saved, _ := setting(prefs, qualitySettings[net][music]).(string); saved {
	case QualityAutomatic, QualityCD:
		return Quality{Mode: saved}
	default:
		for _, option := range menu {
			if option.ID == saved && saved != "" {
				return optionQuality(option)
			}
		}
	}
	return Quality{Mode: QualityOriginal}
}

func optionQuality(o QualityOption) Quality {
	return Quality{Mode: o.Mode, ID: o.ID, MaxVideoBitrateKbps: o.MaxVideoBitrateKbps, MaxHeight: o.MaxHeight,
		MaxAudioBitrateKbps: o.MaxAudioBitrateKbps}
}

// askedQuality checks a quality a request names against the menu and fills in what the named
// entry allows. current is the quality in force, for a step.
func askedQuality(q Quality, current Quality, menu []QualityOption) (Quality, error) {
	bad := &Invalid{Field: "quality", Message: "This is not a quality this title offers."}
	entry := func(id string) (Quality, bool) {
		for _, option := range menu {
			if option.ID == id && id != "" {
				return optionQuality(option), true
			}
		}
		return Quality{}, false
	}
	switch q.Mode {
	case QualityOriginal, QualityCD:
		return Quality{Mode: q.Mode}, nil
	case QualityLimit:
		if q.MaxVideoBitrateKbps < 0 || q.MaxHeight < 0 || q.MaxAudioBitrateKbps < 0 {
			return Quality{}, bad
		}
		return Quality{Mode: QualityLimit, MaxVideoBitrateKbps: q.MaxVideoBitrateKbps, MaxHeight: q.MaxHeight,
			MaxAudioBitrateKbps: q.MaxAudioBitrateKbps}, nil
	case QualityFixed:
		out, ok := entry(q.ID)
		if !ok {
			return Quality{}, bad
		}
		out.Mode = QualityFixed
		return out, nil
	case QualityAutomatic:
		id := q.ID
		if q.Step != "" {
			// One step from where the session is. Above the widest entry is the original.
			var steps []QualityOption
			for _, option := range menu {
				if option.Mode == QualityFixed && !option.SameAsOriginal {
					steps = append(steps, option)
				}
			}
			at := -1
			for n, step := range steps {
				if current.ID != "" && current.ID == step.ID {
					at = n
					break
				}
			}
			curBitrate := current.MaxVideoBitrateKbps
			if at < 0 && curBitrate == 0 && current.ID != "" {
				if preset, ok := qualityladder.Find(current.ID); ok {
					curBitrate = preset.VideoBitrateBPS / 1000
				}
			}
			switch q.Step {
			case "down":
				if at >= 0 {
					at = min(at+1, len(steps)-1)
				} else if len(steps) > 0 {
					switch {
					case curBitrate > 0:
						at = len(steps) - 1
						for n, step := range steps {
							if step.MaxVideoBitrateKbps < curBitrate {
								at = n
								break
							}
						}
					case current.MaxHeight > 0:
						at = len(steps) - 1
						for n, step := range steps {
							if step.MaxHeight > 0 && step.MaxHeight < current.MaxHeight {
								at = n
								break
							}
						}
					default:
						at = 0
					}
				}
			case "up":
				if at >= 0 {
					at--
				} else if len(steps) > 0 && curBitrate > 0 {
					at = -1
					for n := len(steps) - 1; n >= 0; n-- {
						if steps[n].MaxVideoBitrateKbps > curBitrate {
							at = n
							break
						}
					}
				}
			default:
				return Quality{}, bad
			}
			id = ""
			if at >= 0 {
				id = steps[at].ID
			}
		}
		if id == "" || id == QualityOriginal {
			return Quality{Mode: QualityAutomatic}, nil
		}
		out, ok := entry(id)
		if !ok {
			return Quality{}, bad
		}
		out.Mode = QualityAutomatic
		return out, nil
	}
	return Quality{}, bad
}

// CapabilityRevision returns the canonical revision digest of a capability document,
// or "" when absent or unparseable.
func CapabilityRevision(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	doc, err := streaming.ParseCapabilityDocument(raw)
	if err != nil {
		return ""
	}
	return doc.Revision
}

// resolved is one title planned for one device.
type resolved struct {
	item        db.PlaybackItem
	version     db.PlaybackVersion
	choice      Choice
	plan        Plan
	network     string
	menu        []QualityOption
	device      db.SessionDevice
	prefs       map[string]string
	docRevision string
	// others are the title's other versions that would play on this device.
	others []Alternative
	// audioPicked and subtitlePicked say the request's own track differs from what the server
	// would have chosen: a pick to remember.
	audioPicked, subtitlePicked bool
	// awayKbps is what the play takes of the upload speed, 0 at home. held says the upload
	// speed lowered the quality it asked for.
	awayKbps          int
	held              bool
	hasExpiredFailure bool
}

func versionLabel(v db.PlaybackVersion) string {
	switch {
	case v.Name != "":
		return v.Name
	case v.Edition != "":
		return v.Edition
	case v.Height > 0:
		return strconv.Itoa(v.Height) + "p"
	}
	return strings.ToUpper(v.Container)
}

// better orders versions: the taller picture, then the higher bitrate.
func better(a, b db.PlaybackVersion) bool {
	if a.Height != b.Height {
		return a.Height > b.Height
	}
	return a.Bitrate > b.Bitrate
}

// resolve reads a title for a viewer and plans it for the device asking. With no version
// named it picks the best version the device plays as it is, otherwise the best one.
// current is the quality in force on the session being changed, if there is one. self is that
// session, and admitting says the play is starting or its quality is changing, the only times
// the away limits apply (see away.go).
func (s *Service) resolve(ctx context.Context, c Caller, device db.SessionDevice, itemID string, ask Ask, current *Choice,
	self string, admitting bool) (resolved, error) {
	var out resolved
	item, err := s.db.PlaybackItem(ctx, c.Viewer, itemID)
	if err != nil {
		return out, err
	}
	if !playable(item.Kind) || len(item.Versions) == 0 {
		return out, &Unplayable{Err: ErrUnsupported}
	}
	var capabilities []byte
	if doc, _, err := s.db.DeviceCapabilities(ctx, c.Viewer.UserID, device.PublicID); err == nil {
		capabilities = []byte(doc)
	} else if !errors.Is(err, db.ErrNotFound) {
		return out, err
	}
	prefs, err := s.db.Preferences(ctx, c.Viewer.ProfileID, device.ID)
	if err != nil {
		return out, err
	}
	docRevision := CapabilityRevision(capabilities)
	out.item, out.device, out.network, out.prefs, out.docRevision = item, device, network(ask.Network, c.AtHome), prefs, docRevision
	roomKbps, limited, upload := s.room(item.Kind, out.network, self, device.ID, admitting, c.RelayMaxKbps)

	type attempt struct {
		version db.PlaybackVersion
		choice  Choice
		plan    Plan
		menu    []QualityOption
		err     error
		// What planning chose with the request's own tracks left out.
		autoAudio, autoSubtitle string
		awayKbps                int
		// held says the upload speed lowered the quality this play asked for.
		held              bool
		hasExpiredFailure bool
	}
	plan := func(version db.PlaybackVersion) attempt {
		a := attempt{version: version, menu: s.Engine().Qualities(version, item.Kind, out.network)}
		if current != nil {
			// A session keeps its choices; a track the new version does not have is left open.
			a.choice = *current
			if _, ok := findTrack(version, db.StreamAudio, a.choice.AudioTrackID); !ok {
				a.choice.AudioTrackID = ""
			}
			if _, ok := findTrack(version, db.StreamSubtitle, a.choice.SubtitleTrackID); !ok {
				a.choice.SubtitleTrackID = ""
			}
		}
		// What is remembered for the title, unless this session already has its own choice.
		if current == nil {
			if t, ok := trackForPick(version, db.StreamAudio, item.AudioPick); ok && item.AudioPick != "" {
				a.choice.AudioTrackID = TrackID(t)
			}
			if item.SubtitlePick == db.SubtitlesOff {
				a.choice.SubtitlesOff = true
			} else if t, ok := trackForPick(version, db.StreamSubtitle, item.SubtitlePick); ok && item.SubtitlePick != "" {
				a.choice.SubtitleTrackID = TrackID(t)
			}
			a.choice.Quality = savedQuality(prefs, item.Kind, out.network, a.menu)
			a.choice.SubtitleOffsetMs = item.SubtitleOffsetMS
		}
		remembered := a.choice
		if ask.Audio != nil {
			if _, ok := findTrack(version, db.StreamAudio, *ask.Audio); !ok {
				a.err = &Invalid{Field: "audio.trackId", Message: "This version has no such audio track."}
				return a
			}
			a.choice.AudioTrackID = *ask.Audio
		}
		if ask.Subtitle != nil {
			a.choice.SubtitleTrackID, a.choice.SubtitlesOff = *ask.Subtitle, *ask.Subtitle == ""
			if _, ok := findTrack(version, db.StreamSubtitle, *ask.Subtitle); !ok && *ask.Subtitle != "" {
				a.err = &Invalid{Field: "subtitles.trackId", Message: "This version has no such subtitle track."}
				return a
			}
		}
		if ask.SubtitleDelivery != "" {
			a.choice.SubtitleDelivery = ask.SubtitleDelivery
		}
		if ask.SubtitleOffsetMs != nil {
			a.choice.SubtitleOffsetMs = *ask.SubtitleOffsetMs
		}
		if ask.Quality != nil {
			if a.choice.Quality, a.err = askedQuality(*ask.Quality, a.choice.Quality, a.menu); a.err != nil {
				return a
			}
		}
		if limited {
			asked := a.choice.Quality
			if a.menu, a.choice.Quality, a.err = fit(version, item.Kind, a.menu, a.choice.Quality, roomKbps, upload); a.err != nil {
				return a
			}
			a.held = upload && a.choice.Quality != asked
		}
		failures, hasExpired, err := s.db.RouteFailureLookupForRevision(ctx, device.ID, version.FileID, docRevision, s.now())
		if err != nil {
			a.err = err
			return a
		}
		if len(ask.ephemeralFailures) > 0 {
			failures = append(failures, ask.ephemeralFailures...)
		}
		a.hasExpiredFailure = hasExpired
		a.choice.Quality = ceiling(a.choice.Quality, ask.MaxKbps)
		if c.RelayMaxKbps > 0 && !audioKind(item.Kind) {
			if m := measure(version, item.Kind, a.menu, a.choice.Quality); m == 0 || m > c.RelayMaxKbps {
				a.choice.Quality = ceiling(a.choice.Quality, c.RelayMaxKbps)
			}
		}
		request := PlanRequest{PrepareAudio: ask.prepareAudio, Preview: ask.preview, Item: item, Version: version, Capabilities: capabilities,
			Choice: a.choice, Network: out.network, Engine: ask.engine,
			Failures: failures, Preferences: prefs}
		request.AppLanguage = c.Language
		a.plan, a.err = s.Engine().Plan(request)
		if a.err != nil && ask.Audio == nil && a.choice.AudioTrackID != "" {
			var inv *Invalid
			if errors.As(a.err, &inv) && inv.Field == "audio.trackId" {
				// Remembered track is no longer present in the probed file: fall back to automatic selection.
				a.choice.AudioTrackID = ""
				request.Choice.AudioTrackID = ""
				a.plan, a.err = s.Engine().Plan(request)
			}
		}
		if a.err == nil && current == nil && ask.Subtitle == nil && a.choice.SubtitleTrackID == "" && !a.choice.SubtitlesOff {
			audioID := a.choice.AudioTrackID
			if audioID == "" {
				audioID = a.plan.AudioTrackID
			}
			if subID := autoSubtitleTrack(version, prefs, c.Language, audioID); subID != "" {
				a.choice.SubtitleTrackID = subID
				request.Choice.SubtitleTrackID = subID
				a.plan, a.err = s.Engine().Plan(request)
			}
		}
		if out.network != NetworkLocal {
			if a.awayKbps = measure(version, item.Kind, a.menu, a.choice.Quality); a.awayKbps == 0 {
				a.awayKbps = a.plan.BitrateKbps
			}
		}
		if a.err == nil && current == nil && (ask.Audio != nil || ask.Subtitle != nil) {
			// Was the request's track a pick, or just what the server would have played anyway?
			request.Choice = remembered
			request.Choice.Quality = a.choice.Quality
			if auto, err := s.Engine().Plan(request); err == nil {
				a.autoAudio = auto.AudioTrackID
				if auto.Subtitle != nil {
					a.autoSubtitle = auto.Subtitle.TrackID
				} else if remembered.SubtitleTrackID == "" && !remembered.SubtitlesOff {
					a.autoSubtitle = autoSubtitleTrack(version, prefs, c.Language, auto.AudioTrackID)
				}
			}
		}
		return a
	}

	var chosen *attempt
	var attempts []attempt
	for _, version := range item.Versions {
		if ask.VersionID != "" && version.PublicID != ask.VersionID {
			continue
		}
		attempts = append(attempts, plan(version))
	}
	if len(attempts) == 0 {
		return out, &Invalid{Field: "versionId", Message: "This title has no such version."}
	}
	for n := range attempts {
		a := &attempts[n]
		switch {
		case a.err != nil:
		case chosen == nil:
			chosen = a
		case (a.plan.Route == RouteOriginal) != (chosen.plan.Route == RouteOriginal):
			if a.plan.Route == RouteOriginal {
				chosen = a
			}
		case better(a.version, chosen.version):
			chosen = a
		}
	}
	if chosen == nil {
		err := attempts[0].err
		for _, sentinel := range []error{ErrUnsupported, ErrConversionOff, ErrTooSlow, ErrUpdateRequired, ErrSourceUnavailable, ErrDisc, ErrUploadFull} {
			if !errors.Is(err, sentinel) {
				continue
			}
			refusal := &Unplayable{Err: sentinel}
			// Where another version would play here, it is offered.
			if ask.VersionID != "" {
				for _, version := range item.Versions {
					if version.PublicID == ask.VersionID {
						continue
					}
					if a := plan(version); a.err == nil {
						refusal.Alternatives = append(refusal.Alternatives, Alternative{version.PublicID, versionLabel(version)})
					}
				}
			}
			return out, refusal
		}
		return out, err
	}
	out.version, out.choice, out.plan, out.menu, out.awayKbps = chosen.version, chosen.choice, chosen.plan, chosen.menu, chosen.awayKbps
	out.held, out.hasExpiredFailure = chosen.held, chosen.hasExpiredFailure
	out.audioPicked = ask.Audio != nil && current == nil && *ask.Audio != chosen.autoAudio
	out.subtitlePicked = ask.Subtitle != nil && current == nil && *ask.Subtitle != chosen.autoSubtitle
	for n := range attempts {
		if a := &attempts[n]; a != chosen && a.err == nil {
			out.others = append(out.others, Alternative{a.version.PublicID, versionLabel(a.version)})
		}
	}
	out.item.Versions = item.Versions
	return out, nil
}

// remember keeps the tracks a person picked, for the title and, for an episode, its show.
func (s *Service) remember(ctx context.Context, v db.Viewer, r resolved, audio, subtitle bool) {
	var audioPick, subtitlePick *string
	if audio {
		if t, ok := findTrack(r.version, db.StreamAudio, r.choice.AudioTrackID); ok {
			pick := pickOf(t)
			audioPick = &pick
		}
	}
	if subtitle {
		pick := db.SubtitlesOff
		if t, ok := findTrack(r.version, db.StreamSubtitle, r.choice.SubtitleTrackID); ok && !r.choice.SubtitlesOff {
			pick = pickOf(t)
		}
		subtitlePick = &pick
	}
	if err := s.db.RememberTracks(ctx, v, r.item.ID, audioPick, subtitlePick, s.now()); err != nil {
		s.logger().Error("remembering a track choice failed", "error", err)
	}
}

// Options is what a title can be played as on the device asking, and what a start that
// names nothing would play.
type Options struct {
	Item      db.PlaybackItem
	Version   db.PlaybackVersion
	Choice    Choice
	Plan      Plan
	Qualities []QualityOption
	Others    []Alternative
	// ResumeMs is where a start would resume, after "Rewind when resuming".
	ResumeMs int64
}

// Options previews a start: nothing is created.
func (s *Service) Options(ctx context.Context, c Caller, itemID string, ask Ask) (Options, error) {
	var device db.SessionDevice
	if c.SignInID != 0 {
		var err error
		if device, err = s.db.SessionDevice(ctx, c.SignInID); err != nil {
			return Options{}, err
		}
	}
	ask.preview = true
	r, err := s.resolve(ctx, c, device, itemID, ask, nil, "", true)
	if err != nil {
		return Options{}, err
	}
	return Options{Item: r.item, Version: r.version, Choice: r.choice, Plan: r.plan, Qualities: r.menu, Others: r.others,
		ResumeMs: resumeAt(r.item, r.prefs)}, nil
}

// resumeAt is where a title resumes: where the viewer stopped, less the profile's "Rewind on
// resume" (the audiobook setting for an audiobook, the playback one for anything else). A
// title that has not been started starts at the beginning.
func resumeAt(item db.PlaybackItem, prefs map[string]string) int64 {
	key := videoRewindSetting
	if item.Kind == db.KindAudiobook {
		key = rewindSetting
	}
	rewind, _ := setting(prefs, key).(int64)
	if item.PositionMS <= 0 {
		return 0
	}
	return max(item.PositionMS-rewind, 0)
}
