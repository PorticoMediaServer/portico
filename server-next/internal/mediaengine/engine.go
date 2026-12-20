// Package mediaengine joins the session layer to the media engine: it turns a session's
// choices into a streaming plan and runs the plan as a stream. The decisions themselves are
// streaming.Plan's; nothing here second-guesses them.
package mediaengine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/audiofacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/inputbridge"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediatools"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/preferences"
	"github.com/PorticoMediaServer/portico/server-next/internal/processpool"
	"github.com/PorticoMediaServer/portico/server-next/internal/qualityladder"
	"github.com/PorticoMediaServer/portico/server-next/internal/remote"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
	"github.com/PorticoMediaServer/portico/server-next/internal/settings"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
	"github.com/PorticoMediaServer/portico/server-next/internal/strm"
	"github.com/PorticoMediaServer/portico/server-next/internal/subtitleoffer"
	"github.com/PorticoMediaServer/portico/server-next/internal/subtitles"
)

// Options says where the engine works.
type Options struct {
	STRM *strm.Client
	// Folder is where conversions are written. It is emptied at start, so it must be a
	// folder of the server's own.
	Folder string
	// SubtitleDir holds the server's downloaded subtitle files, named by their text hash.
	SubtitleDir string
	// FFmpeg and FFprobe are the tools to run; empty finds the bundled or installed ones.
	FFmpeg, FFprobe string
	// Kept is a file in which what ffmpeg can do is kept between starts, so only the first
	// start with a program asks it; empty keeps nothing.
	Kept string
	// Log is told when ffmpeg cannot be asked what it can do; nil uses the default logger.
	Log *slog.Logger
	// Remote opens a remote source by its id, behind its throttle (remote.Registry.Open).
	// With none, a file on remote storage does not play.
	Remote func(ctx context.Context, sourceID int64) (remote.Storage, time.Duration, error)
	// Settings are the owner's settings; Settings › Streaming is read at every plan and every
	// conversion, so a change applies to the next one. Nil uses the defaults.
	Settings *settings.Settings
}

// Engine is the session layer's Planner and Streams, backed by the real media engine.
type Engine struct {
	db    *db.DB
	probe mediafacts.Probe
	// ctx ends with the server. log is told what goes wrong beside a request.
	ctx context.Context
	log *slog.Logger
	// The conversion folder and ffmpeg in force, the streams started under earlier ones that
	// are still playing, and which of them each session's stream is in: see places.go.
	// All guarded by mu.
	current *place
	retired []*place
	by      map[string]*place
	folder  string
	opened  int
	running bool
	// kept is the file what an ffmpeg can do is kept in between starts.
	kept string
	// settings are the owner's settings documents; nil is the defaults.
	settings    *settings.Settings
	subtitleDir string
	// switching is held for the whole of one change of folder or program.
	switching sync.Mutex
	// program is the ffmpeg the server was started with ("" finds it), and the others the
	// tools found at start: what an owner's own FFmpeg is switched back to.
	program, startFFmpeg, startFFprobe string
	asking                             *toolset
	// remote opens remote sources; processes supervises the probes of remote files, which
	// run on the decoder's isolated bridge, and the streams' converters.
	strm      *strm.Client
	remote    func(ctx context.Context, sourceID int64) (remote.Storage, time.Duration, error)
	processes *processpool.Supervisor

	mu       sync.Mutex
	facts    lruCache[mediafacts.Facts]  // by path, size and modified time
	inflight map[string]*sourceProbeCall // deduplicates concurrent cold ffprobe calls
	discs    lruCache[*measuredDisc]     // a disc's main feature, by its index file's path, size and modified time
	music    lruCache[*measuredMusic]    // the same, for the exact measurement of a music file
	loudness lruCache[*measuredLoudness] // background full-resolution loudness + Sweet Fade envelope
	live     []measuredInput             // what was measured of each live channel's input
}

// New starts the media engine. Asking ffmpeg what it can do takes several seconds, so it
// happens beside the start and not in it: the server serves at once, and only a play that
// arrives in those first seconds waits for the answer. Run must be called for the engine to
// do its housekeeping.
func New(ctx context.Context, d *db.DB, o Options) (*Engine, error) {
	e := &Engine{db: d, ctx: ctx, log: o.Log, probe: mediafacts.Probe{Binary: o.FFprobe, CodecSetup: true, Waiting: true},
		facts: lruCache[mediafacts.Facts]{cap: defaultFactsCacheCap}, inflight: map[string]*sourceProbeCall{},
		remote: o.Remote, strm: o.STRM, discs: lruCache[*measuredDisc]{cap: defaultDiscCacheCap},
		music: lruCache[*measuredMusic]{cap: defaultFactsCacheCap}, loudness: lruCache[*measuredLoudness]{cap: defaultFactsCacheCap},
		by: map[string]*place{}, folder: o.Folder, program: o.FFmpeg, kept: o.Kept, settings: o.Settings, subtitleDir: o.SubtitleDir,
		// No limit of its own: a limit here would refuse the fifth remote film being converted
		// at once, since a converter is not made to wait for a slot.
		processes: &processpool.Supervisor{}}
	if e.log == nil {
		e.log = slog.Default()
	}
	e.shareDeviceSetting()
	background := func(g settings.GeneralSettings) {
		_ = e.processes.SetBackgroundTaskPriority("lower")
		e.processes.SetBackgroundFullCapacity(g.BackgroundSpeed == "fast")
	}
	background(settings.General.Get(e.settings))
	if e.settings != nil {
		settings.General.Watch(e.settings, background)
	}

	if err := empty(o.Folder); err != nil {
		return nil, err
	}
	e.startFFmpeg, e.startFFprobe = mediatools.ResolvePair()
	e.ask(o.FFmpeg)
	current, err := e.open(o.Folder, o.FFmpeg)
	e.current = current
	if err == nil && e.settings != nil {
		// The owner's own conversion folder and FFmpeg program. A change is put in force when
		// it is saved, beside the save, because a new program is tried out first and that
		// takes seconds; what was saved before this start is put in force the same way now.
		settings.Streaming.Watch(e.settings, func(settings.StreamingSettings) {
			go e.applyConversion()
		})
		if owner := e.owner(); owner.ConversionFolder != "" || owner.FFmpegProgram != "" {
			go e.applyConversion()
		}
	}
	return e, err
}

// Run does the engine's housekeeping until ctx ends. Shutdown stops every stream.
func (e *Engine) Run(ctx context.Context) {
	e.mu.Lock()
	e.running = true
	go e.current.streams.Run(e.current.ctx)
	e.mu.Unlock()
	<-ctx.Done()
}

func (e *Engine) Shutdown(ctx context.Context) error {
	e.mu.Lock()
	places := append([]*place{e.current}, e.retired...)
	e.retired = nil
	e.mu.Unlock()
	var first error
	for _, p := range places {
		if err := p.streams.Shutdown(ctx); err != nil && first == nil {
			first = err
		}
		p.stop()
	}
	return first
}

// ServeMedia answers one request for a file of a stream, named by the stream's grant.
func (e *Engine) ServeMedia(w http.ResponseWriter, r *http.Request, grant, file string) {
	e.serving(grant, file).ServeMedia(w, r, grant, file)
}

func (e *Engine) folders() []string {
	folders, err := e.db.LibraryFolders(context.Background())
	if err != nil {
		return nil
	}
	return folders
}

func (e *Engine) CheckCapabilities(document json.RawMessage) error {
	_, err := streaming.ParseCapabilityDocument(document)
	return err
}

// Qualities is the menu for one version: the original, automatic, and the fixed choices no
// taller than its picture; for music the original, CD quality and the lower bitrates.
func (e *Engine) Qualities(version db.PlaybackVersion, kind db.ItemKind, network string) []playback.QualityOption {
	if kind == db.KindTrack || kind == db.KindAudiobook {
		out := []playback.QualityOption{{Mode: playback.QualityOriginal}, {Mode: playback.QualityCD}}
		for _, preset := range qualityladder.Music() {
			if preset.AudioKbps > 0 {
				out = append(out, playback.QualityOption{Mode: playback.QualityLimit, ID: preset.ID, MaxAudioBitrateKbps: preset.AudioKbps,
					DataGBPerHour: preset.DataMBPerHour / 1000})
			}
		}
		return out
	}
	out := []playback.QualityOption{{Mode: playback.QualityOriginal}, {Mode: playback.QualityAutomatic}}
	for _, preset := range qualityladder.Fixed() {
		if version.Height > 0 && preset.Height > version.Height {
			continue
		}
		out = append(out, playback.QualityOption{Mode: playback.QualityFixed, ID: preset.ID, MaxHeight: preset.Height,
			MaxVideoBitrateKbps: preset.VideoBitrateBPS / 1000, MaxAudioBitrateKbps: preset.MaxAudioBitrateBPS / 1000,
			SameAsOriginal: preset.SameAsSource(version.Height, version.Bitrate), DataGBPerHour: preset.DataGBPerHour})
	}
	return out
}

// planned is what a plan carries back to Start.
type planned struct {
	plan    streaming.DeliveryPlan
	request streaming.PlanRequest
	path    string
	place   db.FileOnDisk
	// remoteID is the remote source the file is on, with path its path within the source, or
	// 0 for a file on a disk here.
	remoteID   int64
	strmFileID int64
	// parts are an audiobook's files in order when it is in several, played as one book.
	parts []streaming.JoinedPart
	// disc is the main feature of a film disc, which path is the index file of.
	disc *measuredDisc
	// subtitles are served as WebVTT or original packets beside the stream.
	subtitles []subtitleTrack
	// nudgeMs is the viewer's subtitle timing nudge. sent says the server moves it into the
	// subtitles it sends; otherwise the app is told it and applies it.
	nudgeMs int64
	sent    bool
	// burn is the subtitle that is drawn into the picture, when one is.
	burn *burnTrack
	// audio is a planned music stream, which replaces plan and request, and index the
	// file's seek index for it, when it has one.
	audio *streaming.AudioPlan
	index *audiofacts.SeekIndex
}

// subtitleTrack is one subtitle: in a file beside the video, or track number index of
// the video file itself.
type subtitleTrack struct {
	track    db.Track
	format   string
	index    int
	selected bool
}

// subtitleFormat is the format a subtitle track is written in, or "" when it is not one
// the server knows. The scanner records a file beside the video by its format and a track
// inside the video by ffprobe's name for it.
func subtitleFormat(track db.Track) string {
	if subtitleoffer.ValidFormat(track.Codec) {
		return track.Codec
	}
	return subtitles.CodecFormat(track.Codec)
}

// source finds a version's file, on a disk here or on remote storage, and what is in it. The
// file is measured once and remembered until it changes. A file on remote storage is measured
// through its source, by range, and its remote source id is returned with its path there.
func (e *Engine) source(ctx context.Context, version db.PlaybackVersion) (string, db.FileOnDisk, int64, mediafacts.Facts, error) {
	path, place, remoteID, facts, _, err := e.sourceWithSummary(ctx, version)
	return path, place, remoteID, facts, err
}

func (e *Engine) sourceWithSummary(ctx context.Context, version db.PlaybackVersion) (string, db.FileOnDisk, int64, mediafacts.Facts, bool, error) {
	place, err := e.db.FileOnDisk(ctx, version.FileID)
	var path string
	var remoteID int64
	switch {
	case errors.Is(err, db.ErrNotFound) && e.remote != nil:
		if remoteID, place, err = e.db.RemoteFileOf(ctx, version.FileID); errors.Is(err, db.ErrNotFound) {
			return "", place, 0, mediafacts.Facts{}, false, playback.ErrSourceUnavailable
		}
		path = place.Path
	case errors.Is(err, db.ErrNotFound):
		return "", place, 0, mediafacts.Facts{}, false, playback.ErrSourceUnavailable
	case err == nil:
		if path, err = libraryfile.Resolve(place.Path, e.folders()); err != nil {
			return "", place, 0, mediafacts.Facts{}, false, playback.ErrSourceUnavailable
		}
	}
	if err != nil {
		return "", place, 0, mediafacts.Facts{}, false, err
	}
	if strings.EqualFold(filepath.Ext(place.Path), ".strm") {
		facts, err := e.inspectSTRM(ctx, version.FileID, place, remoteID)
		if err != nil {
			return "", place, 0, mediafacts.Facts{}, false, playback.ErrSourceUnavailable
		}
		return path, place, remoteID, facts, false, nil
	}
	if scan.DiscTitle(place.Path) {
		// A film disc: an image, or a folder whose index file the scanner lists. ffprobe reads
		// neither: Plan measures the disc's main feature (disc.go). A server
		// without the disc reader, and for now a disc on remote storage, says so plainly.
		if remoteID != 0 || !discPlayable() {
			return "", place, 0, mediafacts.Facts{}, false, playback.ErrDisc
		}
		return path, place, 0, mediafacts.Facts{}, false, nil
	}
	key := sourceKey(remoteID, path, place)
	e.mu.Lock()
	facts, ok := e.facts.Get(key)
	e.mu.Unlock()
	if ok {
		return path, place, remoteID, facts, false, nil
	}
	if hydrated, summaryOnly, ok := e.hydrateDBFacts(ctx, version, path, place, remoteID); ok {
		if !summaryOnly {
			e.mu.Lock()
			e.facts.Put(key, hydrated)
			e.mu.Unlock()
		}
		return path, place, remoteID, hydrated, summaryOnly, nil
	}
	facts, err = e.liveProbeSource(ctx, version, path, place, remoteID)
	if err != nil {
		return "", place, 0, facts, false, err
	}
	return path, place, remoteID, facts, false, nil
}

// inspectRemote reads a remote file's facts through its source, so a file on Just list the
// files is read when someone first plays it.
func (e *Engine) inspectRemote(ctx context.Context, sourceID int64, path string, size int64) (mediafacts.Facts, error) {
	storage, _, err := e.remote(ctx, sourceID)
	if err != nil {
		return mediafacts.Facts{}, err
	}
	file, err := storage.Open(ctx, path)
	if err != nil {
		return mediafacts.Facts{}, err
	}
	defer file.Close()
	if file.Size() != size {
		return mediafacts.Facts{}, streaming.ErrSourceChanged
	}
	return inputbridge.Inspect(ctx, e.processes, e.probe.Binary, file, size)
}

var routes = map[streaming.DeliveryStrategy]string{
	streaming.DeliveryOriginal:        playback.RouteOriginal,
	streaming.DeliveryCopyRemux:       playback.RouteRepackaged,
	streaming.DeliveryAudioConversion: playback.RouteConverted,
	streaming.DeliveryVideoConversion: playback.RouteConverted,
	streaming.DeliverySafeFallback:    playback.RouteConverted,
}

var strategies = map[streaming.DeliveryStrategy]string{
	streaming.DeliveryOriginal:        playback.StrategyOriginal,
	streaming.DeliveryCopyRemux:       playback.StrategyRepackaged,
	streaming.DeliveryAudioConversion: playback.StrategyAudioConverted,
	streaming.DeliveryVideoConversion: playback.StrategyVideoConverted,
	streaming.DeliverySafeFallback:    playback.StrategySafeFallback,
}

var strategyFromDB = map[string]streaming.DeliveryStrategy{
	playback.StrategyOriginal:                 streaming.DeliveryOriginal,
	playback.StrategyRepackaged:               streaming.DeliveryCopyRemux,
	string(streaming.DeliveryCopyRemux):       streaming.DeliveryCopyRemux,
	playback.StrategyAudioConverted:           streaming.DeliveryAudioConversion,
	string(streaming.DeliveryAudioConversion): streaming.DeliveryAudioConversion,
	playback.StrategyVideoConverted:           streaming.DeliveryVideoConversion,
	string(streaming.DeliveryVideoConversion): streaming.DeliveryVideoConversion,
	playback.StrategySafeFallback:             streaming.DeliverySafeFallback,
	playback.RouteConverted:                   streaming.DeliveryAudioConversion,
}

func action(a string) string {
	switch a {
	case "convert":
		return "transcode"
	case "copy", "":
		return "copy"
	}
	return a
}

// The scanner stores a file's audio tracks in the file's order, and so does a fresh reading
// of the file, but the two number them differently when the file also holds a cover picture
// or a data track. An audio track is therefore matched by its place among the audio tracks.

// fileStream is the file's own number for the audio track a session names.
func fileStream(version db.PlaybackVersion, facts mediafacts.Facts, id string) (int, bool) {
	return fileTrack(version, facts, db.StreamAudio, "audio", id)
}

// fileTrack is the file's own number for a track of one kind that a session names.
func fileTrack(version db.PlaybackVersion, facts mediafacts.Facts, kind db.StreamKind, kindInFile, id string) (int, bool) {
	place := 0
	for _, track := range version.Tracks {
		if track.Kind != kind || track.Sidecar {
			continue
		}
		if playback.TrackID(track) == id {
			for _, s := range facts.Streams {
				if s.Type != kindInFile {
					continue
				}
				if place == 0 {
					return s.Index, true
				}
				place--
			}
			return 0, false
		}
		place++
	}
	return 0, false
}

// trackID is the session's name for the audio track the file numbers index, or "".
func trackID(version db.PlaybackVersion, facts mediafacts.Facts, index int) string {
	place := 0
	for _, s := range facts.Streams {
		if s.Type != "audio" {
			continue
		}
		if s.Index == index {
			for _, track := range version.Tracks {
				if track.Kind != db.StreamAudio || track.Sidecar {
					continue
				}
				if place == 0 {
					return playback.TrackID(track)
				}
				place--
			}
			return ""
		}
		place++
	}
	return ""
}

// saved answers the planner's questions about the viewer's settings: what the profile saved,
// or the settings list's default.
type saved map[string]string

func (s saved) value(key string) (any, bool) {
	field, known := preferences.Find(key)
	if !known {
		return nil, false
	}
	var raw any
	if stored, ok := s[key]; ok && json.Unmarshal([]byte(stored), &raw) == nil {
		if value, err := field.Check(raw); err == nil {
			return value, true
		}
	}
	value, _ := field.Check(field.Default)
	return value, false
}

func (s saved) Bool(key string) bool   { v, _ := s.value(key); b, _ := v.(bool); return b }
func (s saved) Int(key string) int     { v, _ := s.value(key); n, _ := v.(int64); return int(n) }
func (s saved) Text(key string) string { v, _ := s.value(key); t, _ := v.(string); return t }
func (s saved) List(key string) []string {
	v, _ := s.value(key)
	list, _ := v.([]string)
	return list
}

// PreferenceSource tells the planner a default from a choice somebody made.
func (s saved) PreferenceSource(key string) string {
	if _, stored := s.value(key); stored {
		return preferences.ScopeProfile
	}
	return "default"
}

// Plan asks the media engine how the version reaches the device.
func (e *Engine) Plan(r playback.PlanRequest) (playback.Plan, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	path, place, remoteID, facts, summaryOnly, err := e.sourceWithSummary(ctx, r.Version)
	if err != nil {
		return playback.Plan{}, err
	}
	var disc *measuredDisc
	if scan.DiscTitle(place.Path) {
		if disc, err = e.measureDisc(ctx, path, place); err != nil {
			return playback.Plan{}, err
		}
		facts = disc.facts
	}
	// A version's files are joined into one stream on one clock. A position is
	// a place in the whole film, episode or book (playback rule 60 for books).
	isSTRM := strings.EqualFold(filepath.Ext(path), ".strm")
	var parts []streaming.JoinedPart
	var notice string
	if !isSTRM && disc == nil {
		parts, err = e.bookParts(ctx, r, remoteID, facts)
	}
	if err == nil && parts == nil && !isSTRM && disc == nil {
		parts, notice, err = e.videoParts(ctx, r, remoteID)
	}
	if err != nil {
		return playback.Plan{}, err
	}
	tools := e.tools()
	converter, fragmented, err := tools.wait(ctx)
	if err != nil {
		return playback.Plan{}, err
	}
	owner := e.Delivery()
	request := streaming.PlanRequest{
		File: streaming.FileFacts{ID: r.Version.PublicID, Container: facts.Container, VideoCodec: facts.VideoCodec, AudioCodec: facts.AudioCodec,
			Duration: facts.Duration, Size: place.Size, Width: facts.Width, Height: facts.Height,
			DetailVersion: mediafacts.StreamDetailVersion, StreamsCurrent: true, Streams: facts.Streams},
		Settings: owner, TranscodingEnabled: owner.ConversionMode != "never", FragmentedOutput: fragmented, NoConverter: !converter,
		Connection:  streaming.DeliveryContext{NetworkClass: streaming.NetworkRemote},
		Preferences: saved(r.Preferences),
		// What the default audio preference "@original" plays.
		OriginalLanguage: r.Item.OriginalLanguage,
	}
	if isSTRM {
		request.File.Size = facts.ObservedSize
		measured := streaming.SourceFromFacts(request.File)
		measured.Remote = true
		request.Measured = &measured
	}
	if disc != nil {
		// Never the original, and the picture is converted unless the disc reader listed the
		// title's keyframes (DeliveryInput.Disc). The index file's size says nothing of the
		// title's bitrate.
		request.File.Size = 0
		measured := streaming.SourceFromFacts(request.File)
		request.Measured, request.Disc, request.DiscKeyframes = &measured, true, disc.keyframes != nil
	}
	connection(&request.Connection, r)
	if len(r.Capabilities) > 0 {
		// A document this server cannot read (a newer or an older version, or damaged) is not a
		// reason to refuse: the device is planned for as one that has said nothing, which plays
		// the most widely supported formats.
		if device, err := streaming.ParseCapabilityDocument(r.Capabilities); err == nil {
			request.Device = &device
		}
	}
	choice := &request.Choice
	choice.AssetID, choice.SubtitleOff = r.Version.PublicID, r.Choice.SubtitlesOff
	if index, ok := fileStream(r.Version, facts, r.Choice.AudioTrackID); ok {
		choice.AudioStream = &index
	}
	q := r.Choice.Quality
	choice.QualityID = playback.QualityOriginal
	switch q.Mode {
	case playback.QualityCD:
		choice.QualityID, choice.AudioCDQuality = playback.QualityCD, true
	case playback.QualityFixed, playback.QualityAutomatic, playback.QualityLimit:
		choice.QualityID = q.Mode
		if q.Mode == playback.QualityFixed {
			choice.QualityID = q.ID
		} else if q.Mode == playback.QualityAutomatic && q.ID != "" {
			choice.QualityID = q.Mode + ":" + q.ID
		}
		if q.MaxVideoBitrateKbps > 0 || q.MaxHeight > 0 || q.MaxAudioBitrateKbps > 0 {
			choice.Limit = true
			choice.MaxVideoBitrateBPS, choice.MaxAudioBitrateBPS, choice.MaxVideoHeight = q.MaxVideoBitrateKbps*1000, q.MaxAudioBitrateKbps*1000, q.MaxHeight
		}
	}
	if parts != nil {
		request.Joined, request.JoinedPartsDiffer = true, streaming.PartsDiffer(parts)
		request.File.Duration = 0
		for _, part := range parts {
			request.File.Duration += float64(part.DurationUS) / 1e6
		}
	} else if !isSTRM && disc == nil {
		if music := e.musicPlan(ctx, r, request, path, place, remoteID, facts, converter); music != nil {
			return *music, nil
		}
	}
	for _, failure := range r.Failures {
		stratKey := failure.Strategy
		if stratKey == "" {
			stratKey = failure.Route
		}
		strategy := strategyFromDB[stratKey]
		if !failure.DeviceWide && strategy == "" {
			continue
		}
		audioStream := -1
		if !failure.DeviceWide && failure.AudioTrackID != "" {
			if idx, ok := fileStream(r.Version, facts, failure.AudioTrackID); ok {
				audioStream = idx
			}
		}
		cause := failure.Cause
		if cause == "" {
			cause = failure.Code
		}
		if request.Failures == nil {
			request.Failures = map[string][]streaming.FailureRecord{}
		}
		request.Failures[failure.Player] = append(request.Failures[failure.Player], streaming.FailureRecord{
			Strategy:     strategy,
			Cause:        cause,
			VideoCodec:   failure.VideoCodec,
			AudioCodec:   failure.AudioCodec,
			Container:    failure.Container,
			AudioTrackID: failure.AudioTrackID,
			AudioStream:  audioStream,
			DeviceWide:   failure.DeviceWide,
			Detail:       failure.Detail,
		})
	}
	// The chosen subtitle is drawn into the picture when the app asks for that by name (a
	// screen that shows the video alone: Cast, AirPlay, picture in picture), and by itself
	// when it is made of pictures and nothing on the device would draw it: see burning.
	burn, err := burning(r, facts)
	if err != nil {
		return playback.Plan{}, err
	}
	if burn != nil {
		// The planner is told what the chosen subtitle is, so that it prefers a player that
		// draws it. Original packets can reach that player beside a stream; plain
		// text remains available as WebVTT for players without a styled renderer.
		if burn.kind != "text" {
			choice.SubtitleKind = burn.kind
		}
		choice.SubtitleBesideStream = true
		if r.Choice.SubtitleDelivery == "burn" {
			request.BurnIn = &streaming.BurnInSpec{ResourceID: r.Choice.SubtitleTrackID, Revision: 1, Format: burn.format}
		}
	}
	plan, err := e.planWithHardware(ctx, tools, request)
	if err == nil && summaryOnly && plan.Strategy != streaming.DeliveryOriginal && !r.Preview && !isSTRM && disc == nil {
		// Upgrade scanned audio summary facts to a full probe before starting HLS/ffmpeg
		// so raw stream indices match even if the file carries an attached cover stream first.
		if full, probeErr := e.liveProbeSource(ctx, r.Version, path, place, remoteID); probeErr == nil {
			facts = full
			request.File.Container, request.File.VideoCodec, request.File.AudioCodec = facts.Container, facts.VideoCodec, facts.AudioCodec
			request.File.Duration, request.File.Width, request.File.Height, request.File.Streams = facts.Duration, facts.Width, facts.Height, facts.Streams
			if index, ok := fileStream(r.Version, facts, r.Choice.AudioTrackID); ok {
				request.Choice.AudioStream = &index
			}
			plan, err = e.planWithHardware(ctx, tools, request)
		}
	}
	if !isSTRM && disc == nil {
		facts, plan, err = e.refineVideoPlan(ctx, tools, r, &request, path, place, remoteID, facts, plan, err)
	}
	if err != nil && !errors.Is(err, streaming.ErrTranscodingDisabled) && owner.ConversionMode != "all" {
		// Nothing plays under the owner's "Convert when needed". If it would with converting
		// allowed, that setting is the reason, and the viewer is told so, not that the device
		// cannot play the title.
		allowed := request
		allowed.Settings.ConversionMode, allowed.TranscodingEnabled = "all", true
		if _, would := e.planWithHardware(ctx, tools, allowed); would == nil {
			err = streaming.ErrTranscodingDisabled
		}
	}
	switch {
	case errors.Is(err, streaming.ErrTranscodingDisabled):
		return playback.Plan{}, playback.ErrConversionOff
	case errors.Is(err, streaming.ErrQualityUnavailable):
		return playback.Plan{}, &playback.Invalid{Field: "quality", Message: "This is not a quality this title offers."}
	case err != nil:
		return playback.Plan{}, playback.ErrUnsupported
	}

	if burn != nil && request.BurnIn == nil {
		// Nobody asked for burning. A subtitle made of pictures is burned all the same when
		// the player this plan chose does not draw that kind. A capable player fetches
		// the original packets beside the stream. Text still has its WebVTT fallback.
		device := streaming.BaselineCapabilityDocument()
		if request.Device != nil {
			device = *request.Device
		}
		if burn.picture && streaming.SubtitleNeedsBurnIn(device.Profile(plan.Engine), burn.kind, plan.Mode, true) {
			request.BurnIn = &streaming.BurnInSpec{ResourceID: r.Choice.SubtitleTrackID, Revision: 1, Format: burn.format}
			plan, err = e.planWithHardware(ctx, tools, request)
			if err == nil && !isSTRM && disc == nil {
				facts, plan, err = e.refineVideoPlan(ctx, tools, r, &request, path, place, remoteID, facts, plan, err)
			}
			if err != nil {
				if errors.Is(err, streaming.ErrTranscodingDisabled) {
					return playback.Plan{}, playback.ErrConversionOff
				}
				return playback.Plan{}, playback.ErrUnsupported
			}
		} else {
			burn = nil
		}
	}

	videoCodec := plan.OutputVideoCodec
	if videoCodec == "" && plan.VideoAction != "none" {
		videoCodec = plan.SourceVideoCodec
	}
	audioCodec := plan.OutputAudioCodec
	if audioCodec == "" && plan.AudioAction != "none" {
		audioCodec = plan.SourceAudioCodec
	}
	out := playback.Plan{Mode: "stream", Player: plan.Engine, Route: routes[plan.Strategy], Strategy: strategies[plan.Strategy],
		VideoCodec: videoCodec, AudioCodec: audioCodec, Container: plan.OutputContainer,
		BitrateKbps: (plan.VideoBitrateBPS + plan.AudioBitrateBPS) / 1000, Quality: q, Notice: notice,
		Audio:  &playback.Decision{Action: action(plan.AudioAction), Reasons: plan.ReasonCodes, To: plan.OutputAudioCodec, Channels: plan.AudioChannels},
		Detail: &planned{plan: plan, request: request, path: path, place: place, remoteID: remoteID, strmFileID: r.Version.FileID, parts: parts, disc: disc}}
	if plan.Strategy == streaming.DeliveryOriginal {
		out.Mode, out.Audio.Action = "direct", "direct"
		out.Audio.Reasons, out.Audio.To = nil, ""
	}
	out.AudioTrackID = trackID(r.Version, facts, plan.AudioStream)
	if facts.VideoCodec != "" {
		out.Video = &playback.Decision{Action: action(plan.VideoAction), To: plan.OutputVideoCodec}
		if out.Mode == "direct" {
			out.Video = &playback.Decision{Action: "direct"}
		}
		if plan.ToneMap {
			out.HDR = &playback.HDR{ToneMapped: true}
		}
		if plan.VideoAction == "convert" {
			out.ConvertingToHeight = plan.TargetHeight
			out.Hardware = plan.HardwareBackend != "" && plan.HardwareBackend != "software"
		}
	}
	// Every text subtitle of the version is served beside the stream as WebVTT, whichever
	// way the title plays, so changing subtitles never interrupts it. The chosen one is in
	// force: drawn by the player itself from a file it plays directly, or fetched beside the
	// stream. Picture subtitles need burning only without a declared renderer.
	detail := out.Detail.(*planned)
	if detail.burn = burn; burn != nil {
		out.Subtitle = &playback.SubtitleInForce{TrackID: r.Choice.SubtitleTrackID, Kind: burn.kind, Delivery: "burn"}
	}
	for _, track := range r.Version.Tracks {
		format := subtitleFormat(track)
		if track.Kind != db.StreamSubtitle {
			continue
		}
		id := playback.TrackID(track)
		chosen := id == r.Choice.SubtitleTrackID && !r.Choice.SubtitlesOff
		text := subtitleTrack{track: track, format: format, selected: chosen}
		kind := subtitles.RenderingFormat(format)
		served := subtitleoffer.TextFormat(format) || kind != "text"
		if served && !track.Sidecar && track.Downloaded == "" {
			text.index, served = fileTrack(r.Version, facts, db.StreamSubtitle, "subtitle", id)
		}
		if served {
			detail.subtitles = append(detail.subtitles, text)
		}
		switch {
		case !chosen || burn != nil:
		case served && kind != "text" && request.Device != nil && request.Device.Profile(plan.Engine).RendersSubtitle(kind):
			out.Subtitle = &playback.SubtitleInForce{TrackID: id, Kind: kind, Delivery: "device"}
		case out.Mode == "direct" && !track.Sidecar && track.Downloaded == "":
			out.Subtitle = &playback.SubtitleInForce{TrackID: id, Kind: track.Codec, Delivery: "device"}
		case served:
			out.Subtitle = &playback.SubtitleInForce{TrackID: id, Kind: "text", Delivery: "sidecar"}
		}
	}
	// What the file holds against what plays here (the player's info sheet, music's signal line
	// "FLAC 24/96"), from the plan just committed and the subtitle in force, so a picture
	// converted only to burn subtitles in says so; nothing when the planner traced nothing.
	if info := streaming.PlaybackInfoForPlan(plan, subtitleFacts(r.Version, out.Subtitle)); info != nil {
		if raw, err := json.Marshal(info); err == nil {
			out.PlaybackInfo = raw
		}
	}
	// The viewer's timing nudge. An app that fetches subtitles to draw them itself (it asked
	// for "sidecar") is told the nudge in force when its stream starts and applies any
	// change itself, at once, with nothing restarted. For
	// every other player the server moves the nudge into the subtitles it sends, because a
	// player that only follows the playlist cannot: a change of nudge is then a new stream,
	// which takes a few seconds, as any change that alters the stream does.
	detail.nudgeMs, detail.sent = r.Choice.SubtitleOffsetMs, r.Choice.SubtitleDelivery != "sidecar"
	// Two plans that would produce the same stream share a key, so a change that alters
	// nothing in the stream does not interrupt it.
	raw, _ := json.Marshal(plan)
	// A download added during playback needs a new grant that serves its text. Choosing
	// between tracks already served by that grant still leaves the video uninterrupted.
	for _, text := range detail.subtitles {
		if text.track.Downloaded != "" {
			raw = append(raw, (text.track.Downloaded + text.track.DownloadedHash)...)
		}
	}
	if detail.sent && detail.nudgeMs != 0 && out.Subtitle != nil && out.Subtitle.Delivery == "sidecar" {
		raw = append(raw, fmt.Sprint("nudge ", detail.nudgeMs)...)
	}
	for _, part := range parts {
		raw = append(raw, part.Path...)
	}
	sum := sha256.Sum256(append(raw, []byte(path)...))
	out.Key = hex.EncodeToString(sum[:8])
	if burn != nil && burn.nudgeMs != 0 {
		// A burned subtitle's timing is in the picture: another nudge is another stream.
		out.Key += fmt.Sprint("+", burn.nudgeMs)
	}
	return out, nil
}

// Start runs a plan as a stream. It does not wait for the converter: Ready does.
func (e *Engine) Start(ctx context.Context, r playback.StartRequest) (playback.Stream, error) {
	p, ok := r.Plan.Detail.(*planned)
	if !ok {
		return playback.Stream{}, errors.New("the plan was not made by this engine")
	}
	request := p.request
	// The stream opens the file itself, by the path the scan recorded, following links
	// (package libraryfile); the real path is only for handing to a sandboxed tool.
	start := streaming.StartRequest{SessionID: r.SessionID, Plan: p.plan, Request: &request, Path: p.place.Path, Size: p.place.Size,
		Modified: time.Unix(0, p.place.ModifiedNS), PositionMs: r.PositionMs, Parts: p.parts}
	if p.audio != nil {
		start.Request, start.Audio, start.SeekIndex = nil, p.audio, p.index
	}
	for _, text := range p.subtitles {
		track := text.track
		rendition := streaming.TextRenditionPlan{Resource: playback.TrackID(track), Revision: 1, Language: track.Language, Label: track.Title,
			Selected: text.selected, Forced: track.Forced, HearingImpaired: track.HearingImpaired, Format: text.format, Track: text.index}
		if p.sent {
			rendition.OffsetUS = p.nudgeMs * 1000
		}
		if track.Downloaded != "" {
			source := downloadedSubtitle{dir: e.subtitleDir, hash: track.DownloadedHash}
			rendition.Path, rendition.Source = source.path(), source
		} else if track.Sidecar {
			// A subtitle no longer present is left out; the film still plays.
			beside, source, err := e.subtitleFile(ctx, track.FileID)
			if err != nil {
				continue
			}
			rendition.Path, rendition.Source = beside.Path, source
			if subtitles.RenderingFormat(text.format) == "vobsub" {
				id, err := e.db.SubtitleCompanion(ctx, track.FileID)
				if err != nil {
					continue
				}
				_, rendition.Companion, err = e.subtitleFile(ctx, id)
				if err != nil {
					continue
				}
			}
		}
		if subtitles.RenderingFormat(text.format) != "text" {
			start.OriginalSubtitles = append(start.OriginalSubtitles, rendition)
		}
		if !subtitleoffer.TextFormat(text.format) {
			continue
		}
		if text.selected {
			start.Subtitles = append([]streaming.TextRenditionPlan{rendition}, start.Subtitles...)
		} else {
			start.Subtitles = append(start.Subtitles, rendition)
		}
	}
	// stream adds the addresses of the subtitles to what the session is told.
	stream := func(s streaming.Stream) playback.Stream {
		out := stream(s)
		for _, text := range start.Subtitles {
			file := playback.SubtitleFile{TrackID: text.Resource, Format: "vtt", URL: streaming.TextURL(s.Grant, text.Resource, text.Revision)}
			if !p.sent {
				file.OffsetMs = p.nudgeMs
			}
			out.Subtitles = append(out.Subtitles, file)
		}
		for _, original := range start.OriginalSubtitles {
			base := subtitles.MediaBaseURL(s.Grant, original.Resource, original.Revision)
			for _, delivery := range subtitles.Deliveries(base, original.Format) {
				if delivery.Format == "text" {
					continue
				}
				format := delivery.Format
				if original.Format == "ssa" {
					format = "ssa"
				}
				out.Subtitles = append(out.Subtitles, playback.SubtitleFile{TrackID: original.Resource,
					Format: format, URL: delivery.URL, FontsURL: delivery.FontsURL,
					CompanionURL: delivery.CompanionURL, LinesURL: delivery.LinesURL,
					TimeDomain: "source-relative", OffsetMs: p.nudgeMs})
			}
		}
		return out
	}
	if strings.EqualFold(filepath.Ext(p.path), ".strm") {
		start.Path, start.Size = "", p.request.File.Size
		start.Source = streaming.STRMFile(func(ctx context.Context) (remote.File, error) {
			file, err := e.openSTRM(ctx, p.strmFileID, p.place, p.remoteID)
			if err != nil {
				return nil, streaming.ErrSourceUnavailable
			}
			if file.Size() != p.request.File.Size {
				file.Close()
				return nil, streaming.ErrSourceChanged
			}
			return file, nil
		})
	} else if p.remoteID != 0 {
		// A file on remote storage is read through its source, by range, never by path.
		storage, _, err := e.remote(ctx, p.remoteID)
		if err != nil {
			return playback.Stream{}, playback.ErrSourceUnavailable
		}
		start.Path, start.Source = "", streaming.RemoteFile(storage, p.path, p.place.Size, start.Modified)
	}
	if p.disc != nil {
		start.Disc = p.disc.open
	}
	if p.burn != nil {
		// Read when the converter first needs it, after the source is confined.
		start.BurnLoad = e.burnLoader(p, start.Source)
	}
	if r.Replaced != nil {
		start.Replaced = func(s streaming.Stream) { r.Replaced(stream(s)) }
	}
	if r.Failed != nil {
		start.Failed = func(s streaming.Stream) { r.Failed(stream(s)) }
	}
	in, had := e.enter(r.SessionID)
	s, err := in.streams.Start(ctx, start)
	if err != nil && !had {
		e.leave(r.SessionID, in)
	}
	switch {
	case errors.Is(err, streaming.ErrConversionCapacity), errors.Is(err, streaming.ErrConversionSpace):
		// The owner's limit on conversions: the start waits and is tried again by itself.
		return playback.Stream{}, playback.ErrBusy
	case errors.Is(err, streaming.ErrSourceUnavailable), errors.Is(err, streaming.ErrSourceChanged):
		return playback.Stream{}, playback.ErrSourceUnavailable
	case errors.Is(err, streaming.ErrNoConverter):
		return playback.Stream{}, playback.ErrConversionOff
	case errors.Is(err, streaming.ErrIncompatible):
		return playback.Stream{}, playback.ErrUnsupported
	}
	return stream(s), err
}

func stream(s streaming.Stream) playback.Stream {
	mode := "stream"
	if s.Mode == "direct" {
		mode = "direct"
	}
	out := playback.Stream{Grant: s.Grant, URL: s.URL, Mode: mode}
	if s.Audio != nil {
		out.AudioRender, _ = json.Marshal(s.Audio)
		if s.Audio.Mode == "direct" {
			out.Mode = "direct"
		}
	}
	if s.Failure == streaming.FailureNotStarted {
		out.Problem = playback.ConversionBroken
	}
	return out
}

// Stop ends a session's stream; its address stops working.
func (e *Engine) Stop(sessionID string) {
	in := e.place(sessionID)
	in.streams.Stop(sessionID)
	e.leave(sessionID, in)
}

// Alive reports whether a session's stream is still live (not stopped or failed).
func (e *Engine) Alive(sessionID string) bool {
	status, ok := e.place(sessionID).streams.Status(sessionID)
	return ok && status.State == "playing" && status.Failure == nil
}

// Ready returns once the stream has something to play. A converter that needs longer is
// "still preparing": the session layer answers the start with "try again".
func (e *Engine) Ready(ctx context.Context, sessionID string) error {
	err := e.place(sessionID).streams.Ready(ctx, sessionID)
	switch {
	case err == nil, ctx.Err() != nil, errors.Is(err, streaming.ErrGrantEnded):
		return err
	case errors.Is(err, streaming.ErrSegmentPreparing):
		return context.DeadlineExceeded
	}
	if status, ok := e.place(sessionID).streams.Status(sessionID); ok && status.Failure != nil && status.Failure.Code == streaming.FailureNotStarted {
		// The converter could not be started at all: the server's fault, not this device's.
		return fmt.Errorf("%w: %v", playback.ErrConversionBroken, err)
	}
	// The conversion failed before it produced anything: this way of playing does not work here.
	return fmt.Errorf("%w: %v", playback.ErrUnsupported, err)
}

// subtitleFacts is the subtitle in force as the playback info names it: its format, language
// and where it came from, and how it is shown. No title or file name is given. Nil when no
// subtitle is shown.
func subtitleFacts(v db.PlaybackVersion, in *playback.SubtitleInForce) *streaming.PlaybackSubtitleFacts {
	if in == nil {
		return nil
	}
	rendering := map[string]string{"burn": "burnedIn", "device": "drawnByDevice", "sidecar": "externalText"}[in.Delivery]
	if rendering == "" {
		return nil
	}
	out := &streaming.PlaybackSubtitleFacts{Rendering: rendering}
	for _, track := range v.Tracks {
		if track.Kind != db.StreamSubtitle || playback.TrackID(track) != in.TrackID {
			continue
		}
		out.Format, out.Language, out.Origin = subtitleFormat(track), track.Language, "embedded"
		switch {
		case track.Downloaded != "":
			out.Origin = "provider"
		case track.Sidecar:
			out.Origin = "sidecar"
		}
		break
	}
	return out
}
