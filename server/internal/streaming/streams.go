package streaming

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/audiofacts"
	"github.com/PorticoMediaServer/portico/server/internal/mediatools"
	"github.com/PorticoMediaServer/portico/server/internal/processpool"
	"github.com/PorticoMediaServer/portico/server/internal/subtitles"
	"github.com/PorticoMediaServer/portico/server/internal/supervise"
)

// ErrNoConverter says this server has no ffmpeg, so only original files play.
var ErrNoConverter = errors.New("This server cannot convert media: ffmpeg was not found.")

// Options configure the streams of one server process.
type Options struct {
	// Folder is where conversions are written. Everything in it is removed at
	// start: no stream survives a restart, so nothing in it can be asked for.
	Folder string
	// MemoryFolder is an optional private folder on a memory filesystem that
	// conversions are written to first, within the owner's memory setting.
	MemoryFolder string
	// FFmpeg is the converter to run; empty finds the bundled or installed one.
	FFmpeg string
	// Settings are the owner's delivery settings, read whenever they matter.
	Settings DeliverySettings
	// Libraries returns the library folders configured now. A file is opened
	// only if its path is written beneath one of them (package libraryfile).
	Libraries func() []string
	// Processes bounds the confined tools that convert music. Nil gives the
	// streams a small pool of their own.
	Processes *processpool.Supervisor
}

// Streams is every stream this server process is serving, in memory. A stream
// is found by the grant in its address or by the session that owns it. Nothing
// here is stored: after a restart every old address answers a hidden 404 and the
// player starts again.
type Streams struct {
	hls       *HLS
	libraries func() []string
	processes *processpool.Supervisor
	// byGrant and bySession are guarded by hls.mu, the same mutex that orders
	// producer admission, so stopping a stream and starting its converter can
	// never interleave.
	byGrant   map[string]*stream
	bySession map[string]*stream
	// genByID records each active stream's session generation; replaced remembers
	// recently superseded grants for 2 minutes so stale URLs answer 410 stream_replaced.
	// Both are guarded by hls.mu.
	genByID  map[string]int
	replaced replacedGrantCache
	now      func() time.Time
	// live is each live viewing's HLS, by viewing (live.go); also guarded by hls.mu.
	live map[string]*liveConversion
	// subtitleCacheMu serializes bounded disk-cache pruning for extracted embedded subtitles.
	subtitleCacheMu sync.Mutex
}

// StartRequest is one stream to serve.
type StartRequest struct {
	// SessionID is the playback session this stream belongs to. A session has
	// one stream; starting another replaces it once the replacement is admitted.
	SessionID string
	// Generation is the session presentation generation for this stream (optional).
	Generation int
	// Replacing names same-device sessions pending teardown once this stream is admitted,
	// excluded from conversion capacity counts so a device never blocks its own switch.
	Replacing []string
	// Plan is how the file reaches the device, from Plan.
	Plan DeliveryPlan
	// Request is what Plan was made from. With it, a stream whose picture turns
	// out not to be copyable plans again by itself and converts; without it that
	// stream fails with its reason.
	Request *PlanRequest
	// Path is the file as the scanner recorded it (library folder, folder
	// beneath it, name: never text from a request), with the size and modified
	// time the scanner recorded; a file that no longer matches is refused. Source
	// replaces all three for any other kind of source.
	Path     string
	Size     int64
	Modified time.Time
	Source   Source
	// Parts, for a title in several files that plays as one (an audiobook in parts), are its
	// files in order, the first of them in place of Path. The stream runs across all of them
	// on one clock, so every position in it is a place in the whole title. Plan it with
	// PlanRequest.Joined and the whole title's length.
	Parts []JoinedPart
	// Disc, for the main feature of a film disc, opens the title for each converter run; Path
	// is then the disc's index file. Plan it with PlanRequest.Disc. Its output is kept on disk.
	Disc func() (*PlaybackInput, error)
	// PositionMs is where the viewer starts, so the converter starts there too.
	PositionMs int64
	// Subtitles are the text subtitles offered in the playlist, the selected one
	// first. Burn is the subtitle a plan with burn-in draws into the picture.
	Subtitles []TextRenditionPlan
	// OriginalSubtitles are styled tracks delivered with their authored formatting.
	OriginalSubtitles []TextRenditionPlan
	Burn              *BurnSubtitle
	// BurnLoad reads the subtitle to burn when the converter first needs it, in
	// place of Burn. Reading a track out of a large file takes a while: this way
	// the stream is started at once and shows "getting ready" meanwhile, and the
	// reading stops if the stream does. Its context ends with the stream.
	BurnLoad func(context.Context) (*BurnSubtitle, error)
	// Audio makes this a planned music stream (from PlanAudio): the device
	// decodes the original or an exact conversion with the server's trim and
	// gain. Plan is not read. SeekIndex is the file's seek index, for a direct
	// plan that names one. The next track got ready in advance for a gapless
	// join is a stream of its own under a second session id, stopped if the
	// join never happens.
	Audio     *AudioPlan
	SeekIndex *audiofacts.SeekIndex
	// Replaced is called when this stream gives way to another by itself: a
	// hardware encoder that changed its output mid-stream carries on in software
	// under a new address. Nil fails such a stream instead.
	Replaced func(Stream)
	// Failed is called, once, when a stream started here, or one that replaced
	// it, fails for good, with the stream that failed. Its address has stopped
	// working by then.
	Failed func(Stream)
}

// Stream is what a player is given.
type Stream struct {
	// Grant is the unguessable part of the address. URL is the address to load.
	Grant string
	URL   string
	// Mode is "direct" for the original file by byte range, "audio" for a
	// planned music stream, "hls" otherwise.
	Mode string
	// Audio is a planned music stream's plan with this stream's addresses in it:
	// what the device's own music engine plays from.
	Audio *AudioPlan
	// Failure is why the stream failed, as a ConversionFailure code, on the copy handed to
	// StartRequest.Failed.
	Failure string
}

// StreamStatus is what the session layer can say about a session's stream.
type StreamStatus struct {
	Stream Stream
	// State is "playing", "stopped" or "failed". Failure says why.
	State   string
	Failure *ConversionFailure
	// Plan is the plan as it stands, after any fallback the stream made.
	Plan DeliveryPlan
	// Execution is what the converter actually ran; Speed is its latest reported
	// rate against real time, zero when it is not running.
	Execution ConversionExecution
	Speed     float64
}

// New prepares the streams of this process. A server without ffmpeg still
// serves original files; Start answers ErrNoConverter for anything else.
func New(ctx context.Context, o Options) (*Streams, error) {
	binary := o.FFmpeg
	if binary == "" {
		binary = mediatools.Resolve("ffmpeg")
	}
	var h *HLS
	if _, err := exec.LookPath(binary); err != nil {
		if err = os.MkdirAll(o.Folder, 0700); err != nil {
			return nil, err
		}
		if err = emptyDirectory(o.Folder); err != nil {
			return nil, err
		}
		h = &HLS{
			streams: map[string]*stream{}, root: o.Folder, active: map[string]context.CancelFunc{},
			windows: map[string]*hlsWindow{}, freed: map[string]int{}, usage: map[string]*hlsUsage{},
			timelines: map[string]*copyTimeline{}, ctx: ctx,
		}
	} else if h, err = NewHLS(ctx, o.Folder, binary); err != nil {
		return nil, err
	}
	h.ConfigureSettings(o.Settings)
	if o.MemoryFolder != "" && h.binary != "" {
		// Memory output is a preference. A folder that cannot be used leaves
		// conversions on disk.
		if err := h.ConfigureMemory(o.MemoryFolder); err == nil {
			_ = h.emptyMemory()
		}
	}
	libraries := o.Libraries
	if libraries == nil {
		libraries = func() []string { return nil }
	}
	processes := o.Processes
	if processes == nil {
		processes = &processpool.Supervisor{Limit: 4}
	}
	h.processes = processes
	s := &Streams{hls: h, libraries: libraries, processes: processes, byGrant: map[string]*stream{}, bySession: map[string]*stream{},
		genByID: map[string]int{}, now: time.Now}
	h.replace = s.replace
	return s, nil
}

// Run keeps conversions inside their budgets until ctx ends.
func (s *Streams) Run(ctx context.Context) { s.hls.Run(ctx) }

// Shutdown stops every stream and waits for the converters to exit.
func (s *Streams) Shutdown(ctx context.Context) error {
	s.hls.mu.Lock()
	for _, st := range s.byGrant {
		if st.state == streamLive {
			st.state = streamStopped
			s.hls.signalLocked(st)
		}
	}
	var live []string
	for session := range s.live {
		live = append(live, session)
	}
	s.hls.mu.Unlock()
	for _, session := range live {
		s.StopLive(session)
	}
	err := s.hls.Shutdown(ctx)
	if err == nil {
		// Every converter has exited, so what they wrote can go now and not at
		// the next start.
		_ = emptyDirectory(s.hls.root)
		if s.hls.memoryRoot != "" {
			_ = s.hls.emptyMemory()
		}
	}
	return err
}

// Start registers a stream for a session and returns its address. It does not
// wait for the converter: Ready does. A session that already has a stream gets
// a new one with a new grant, and the old one is stopped.
func (s *Streams) Start(ctx context.Context, r StartRequest) (Stream, error) {
	if r.SessionID == "" {
		return Stream{}, errors.New("a stream needs its session")
	}
	mode := "hls"
	if r.Plan.Mode == "direct" || r.Plan.Strategy == DeliveryOriginal {
		mode = "direct"
	}
	if r.Audio != nil {
		mode = "audio"
	}
	if mode == "hls" && s.hls.binary == "" {
		return Stream{}, ErrNoConverter
	}
	source := r.Source
	if source == nil {
		source = libraryFile{path: r.Path, size: r.Size, modified: r.Modified, roots: s.libraries}
	}
	var open inputOpener
	if len(r.Parts) > 1 {
		first := r.Parts[0]
		source, open = libraryFile{path: first.Path, size: first.Size, modified: first.Modified, roots: s.libraries}, joinedInput(r.Parts, s.libraries, s.hls)
		if first.Remote != nil {
			source = remoteFile{storage: first.Remote, path: first.Path, size: first.Size, modified: first.Modified}
		}
	}
	if r.Disc != nil {
		open = func(context.Context, float64) (*PlaybackInput, subtitles.WindowInput, error) {
			input, err := r.Disc()
			return input, nil, err
		}
	}
	// A file that cannot be opened is refused now, in plain words, not as a
	// failed conversion a moment later.
	probe, _, _, err := source.Open(ctx)
	if err != nil {
		return Stream{}, err
	}
	probe.Close()
	if r.Disc != nil {
		// What is read out of the stream's source (a subtitle track) is read from the title.
		source = discSource(r.Disc)
	}
	plan := r.Plan
	if plan.SourceSize == 0 && !r.Modified.IsZero() {
		plan.SourceSize, plan.SourceModifiedNS = r.Size, r.Modified.UnixNano()
	}
	st := &stream{
		id: token(), session: r.SessionID, grant: token(), mode: mode, source: source, plan: &plan, request: r.Request,
		originals: append([]TextRenditionPlan{}, r.OriginalSubtitles...),
		duration:  plan.Duration, text: append([]TextRenditionPlan{}, r.Subtitles...), burn: r.Burn, burnLoad: r.BurnLoad,
		changed: make(chan struct{}), replaced: r.Replaced, failedHook: r.Failed, served: -1, audio: r.Audio, seekIndex: r.SeekIndex,
		openInput: open, disc: r.Disc != nil, parts: append([]JoinedPart(nil), r.Parts...), initialPosition: float64(r.PositionMs) / 1000,
	}
	old, err := s.stage(st, r.Replacing)
	if err != nil {
		return Stream{}, err
	}
	if mode == "hls" {
		if err := s.hls.start(ctx, st.id, s.hls.startIndex(st.id, float64(r.PositionMs)/1000)); err != nil &&
			!errors.Is(err, ErrSegmentPreparing) && !errors.Is(err, ErrConversionSpace) {
			s.stop(st)
			return Stream{}, err
		}
	}
	if err := s.commitSwap(st, old, r.Generation); err != nil {
		s.stop(st)
		return Stream{}, err
	}
	if old != nil {
		// The old stream's address is already dead. Waiting here for its converter to end and
		// its folder to go would hold up the new one's answer, and with it the moment the
		// session learns which stream it plays.
		supervise.Go("streaming.stop-superseded", func() { s.stop(old) })
	}
	return st.public(), nil
}

func (s *Streams) clock() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

func (s *Streams) stage(st *stream, replacing []string) (*stream, error) {
	h := s.hls
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ctx.Err() != nil {
		return nil, h.ctx.Err()
	}
	old := s.bySession[st.session]
	if err := s.admitExcludingLocked(st.plan, old, replacing); err != nil {
		return nil, err
	}
	h.streams[st.id] = st
	return old, nil
}

func (s *Streams) commitSwap(st, old *stream, generation int) error {
	h := s.hls
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ctx.Err() != nil {
		return h.ctx.Err()
	}
	if s.bySession[st.session] != old {
		// Another start for this session won the race; it is the stream now.
		return errors.New("this playback session was started again")
	}
	if s.genByID == nil {
		s.genByID = map[string]int{}
	}
	gen := generation
	if gen <= 0 {
		if old != nil {
			gen = s.genByID[old.id] + 1
		}
		if gen <= 0 {
			gen = 1
		}
	}
	s.genByID[st.id] = gen
	if old != nil {
		if old.state == streamLive {
			old.state = streamStopped
		}
		delete(s.byGrant, old.grant)
		s.replaced.record(old.grant, old.session, gen, s.clock())
		h.signalLocked(old)
		slog.Info("playback stream replaced", "session_id", st.session, "reason", "stream_replaced", "generation", gen, "mode", st.mode)
	}
	s.byGrant[st.grant] = st
	s.bySession[st.session] = st
	return nil
}

// RecordReplacedGrant records a superseded grant (for example when a session swaps across
// conversion folders) so stale requests answer 410 stream_replaced for two minutes.
func (s *Streams) RecordReplacedGrant(oldGrant, sessionID string, newGeneration int) {
	if oldGrant == "" {
		return
	}
	s.hls.mu.Lock()
	s.replaced.record(oldGrant, sessionID, newGeneration, s.clock())
	s.hls.mu.Unlock()
}

// admitLocked holds a new picture conversion to the owner's limits: all
// conversions, and those on the hardware encoder or in software. A play that
// needs no picture conversion is never held back. Caller holds hls.mu.
func (s *Streams) admitLocked(plan *DeliveryPlan) error {
	return s.admitExcludingLocked(plan, nil, nil)
}

func (s *Streams) admitExcludingLocked(plan *DeliveryPlan, replacingStream *stream, replacingSessions []string) error {
	cfg := s.hls.configuration()
	if plan.VideoAction != "convert" || cfg.MaxConversions <= 0 && cfg.MaxHardwareConversions <= 0 && cfg.MaxSoftwareConversions <= 0 {
		return nil
	}
	excludedSession := func(id string) bool {
		for _, r := range replacingSessions {
			if r == id {
				return true
			}
		}
		return false
	}
	hardwarePlan := func(p *DeliveryPlan) bool { return p.HardwareBackend != "" && p.HardwareBackend != "software" }
	// Qualification carries the same observed physical ID as the owner's hardware read.
	// Unidentified driver defaults share one group rather than inventing separate devices.
	deviceID := func(p *DeliveryPlan) string {
		if p.ConversionProbe != nil {
			return p.ConversionProbe.SelectedDeviceID
		}
		return ""
	}
	total, hardware, software := 0, 0, 0
	// Scan both s.byGrant and s.hls.streams (deduplicated) so committed streams
	// and staged conversions that have not yet reached commitSwap both count
	// toward MaxConversions / hardware / software limits.
	seen := make(map[*stream]struct{}, len(s.byGrant)+len(s.hls.streams))
	countStream := func(other *stream) {
		if other == nil || other == replacingStream || excludedSession(other.session) {
			return
		}
		if _, dup := seen[other]; dup {
			return
		}
		seen[other] = struct{}{}
		if other.mode != "hls" || other.state != streamLive || other.plan == nil || other.plan.VideoAction != "convert" {
			return
		}
		total++
		if hardwarePlan(other.plan) {
			if deviceID(other.plan) == deviceID(plan) {
				hardware++
			}
		} else {
			software++
		}
	}
	for _, other := range s.byGrant {
		countStream(other)
	}
	for _, other := range s.hls.streams {
		countStream(other)
	}
	// A live channel's conversion for one device counts as any other: a second device
	// converting the same channel is one more conversion.
	for _, other := range s.live {
		if excludedSession(other.session) {
			continue
		}
		if other.plan.VideoAction != "convert" || other.ended || other.failure != nil {
			continue
		}
		total++
		if hardwarePlan(other.plan) {
			if deviceID(other.plan) == deviceID(plan) {
				hardware++
			}
		} else {
			software++
		}
	}
	usesHardware := hardwarePlan(plan)
	if cfg.MaxConversions > 0 && total >= cfg.MaxConversions ||
		usesHardware && cfg.MaxHardwareConversions > 0 && hardware >= cfg.MaxHardwareConversions ||
		!usesHardware && cfg.MaxSoftwareConversions > 0 && software >= cfg.MaxSoftwareConversions {
		s.hls.conversionsRefused.Add(1)
		return ErrConversionCapacity
	}
	return nil
}

func (st *stream) public() Stream {
	url := "/v1/media/" + st.grant + "/original"
	if st.mode == "hls" {
		url = "/v1/media/" + st.grant + "/master.m3u8"
	}
	out := Stream{Grant: st.grant, URL: url, Mode: st.mode}
	if st.mode == "audio" {
		// The plan was made before this stream had its grant: its addresses are set here.
		plan := *st.audio
		out.URL, plan.URL = st.audioURL(), st.audioURL()
		if plan.SeekIndex != nil {
			plan.SeekIndex = &AudioSeekIndex{URL: "/v1/media/" + st.grant + "/audio-index"}
		}
		out.Audio = &plan
	}
	return out
}

// token is 128 random bits in URL-safe text: a grant nobody can guess, or the
// name of a stream's output folder.
func token() string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(raw[:])
}

// startIndex is the segment covering a position in a stream's timeline.
func (h *HLS) startIndex(id string, positionSeconds float64) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.startIndexLocked(id, positionSeconds)
}

func (h *HLS) startIndexLocked(id string, positionSeconds float64) int {
	index := 0
	if positionSeconds > 0 {
		index = int(positionSeconds) / HLSSegmentSeconds
	}
	timeline := h.timelines[id]
	if timeline != nil {
		index = timeline.indexAt(positionSeconds)
	}
	duration := 0.0
	if s := h.streams[id]; s != nil {
		duration = s.duration
	}
	return clampStartIndex(index, duration, timeline)
}

// Stop ends a session's stream: its address stops working at once, its
// converter is cancelled and waited for, and its output is removed. Stopping a
// session with no stream does nothing.
func (s *Streams) Stop(sessionID string) {
	s.hls.mu.Lock()
	st := s.bySession[sessionID]
	s.hls.mu.Unlock()
	if st != nil {
		s.stop(st)
	}
}

func (s *Streams) stop(st *stream) {
	h := s.hls
	h.mu.Lock()
	if st.state == streamLive {
		st.state = streamStopped
	}
	delete(s.byGrant, st.grant)
	if s.bySession[st.session] == st {
		delete(s.bySession, st.session)
	}
	waits := []<-chan struct{}{}
	if st.bookAhead != nil {
		st.bookAhead.cancel()
		waits = append(waits, st.bookAhead.done)
	}
	for key, cancel := range h.active {
		if producerSession(key) == st.id {
			if w := h.windows[key]; w != nil {
				w.retired = true
				waits = append(waits, w.done)
			}
			cancel()
		}
	}
	h.signalLocked(st)
	h.mu.Unlock()
	for _, done := range waits {
		<-done
	}
	// A reader may still be copying a segment out, or the output may be moving
	// off memory. Removal waits for it, for up to five seconds. After that the
	// stream is forgotten and its folder is left to sweepOrphanDirectories,
	// which the maintenance loop runs every thirty seconds and which removes any
	// folder, on disk or in memory, that no stream owns once it is two minutes old.
	defer func() {
		h.mu.Lock()
		delete(s.genByID, st.id)
		h.mu.Unlock()
	}()
	for attempt := 0; attempt < 50; attempt++ {
		if err := h.remove(st.id); !errors.Is(err, ErrSegmentPreparing) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	h.mu.Lock()
	delete(h.streams, st.id)
	h.mu.Unlock()
}

// Restart discards what a session's stream has converted and starts converting
// again at a position, under the same address. A stream of the original file
// has nothing to restart.
func (s *Streams) Restart(ctx context.Context, sessionID string, positionMs int64) error {
	st, err := s.session(sessionID)
	if err != nil {
		return err
	}
	if st.mode != "hls" {
		return nil
	}
	s.hls.restart(ctx, st.id, float64(positionMs)/1000)
	_, err = s.hls.liveStream(st.id)
	return err
}

// Ready waits until a session's stream has something to play: at once for the
// original file, and until the playlist is published for a conversion. It
// answers ErrSegmentPreparing if that takes more than twenty seconds (ask
// again), the stream's failure if it fails first, and ctx's error if the caller
// gives up.
func (s *Streams) Ready(ctx context.Context, sessionID string) error {
	st, err := s.session(sessionID)
	if err != nil {
		return err
	}
	if st.mode != "hls" {
		return nil
	}
	return s.hls.Ready(ctx, st.id)
}

// Status reports a session's stream, and false when it has none.
func (s *Streams) Status(sessionID string) (StreamStatus, bool) {
	h := s.hls
	h.mu.Lock()
	defer h.mu.Unlock()
	st := s.bySession[sessionID]
	if st == nil {
		return StreamStatus{}, false
	}
	out := StreamStatus{Stream: st.public(), State: "playing", Failure: st.failure, Plan: *st.plan, Execution: st.execution}
	if st.state != streamLive {
		out.State = st.state
	}
	if time.Since(st.speedAt) < 5*time.Second {
		out.Speed = st.speed
	}
	return out, true
}

// RecentFailures is the conversion failures since this process started, oldest
// first, for the owner's troubleshooting page.
func (s *Streams) RecentFailures() []ConversionFailure {
	s.hls.mu.Lock()
	defer s.hls.mu.Unlock()
	return append([]ConversionFailure{}, s.hls.failures...)
}

// Conversions reports how many conversions are running against the owner's limit.
func (s *Streams) Conversions() ConversionCapacity {
	out := s.hls.Conversions()
	// A live channel's conversion for a device is running while its converter is.
	s.hls.mu.Lock()
	for _, l := range s.live {
		if l.cancel != nil && l.plan.VideoAction == "convert" {
			out.Active++
		}
	}
	s.hls.mu.Unlock()
	return out
}

func (s *Streams) session(sessionID string) (*stream, error) {
	s.hls.mu.Lock()
	defer s.hls.mu.Unlock()
	st := s.bySession[sessionID]
	if st == nil {
		return nil, ErrGrantEnded
	}
	return st, finishedStreamError(st.state)
}

func (s *Streams) grant(grant string) (*stream, error) {
	s.hls.mu.Lock()
	defer s.hls.mu.Unlock()
	st := s.byGrant[grant]
	if st == nil || st.state != streamLive {
		if rep, ok := s.replaced.lookup(grant, s.clock()); ok {
			return nil, &GrantReplacedError{SessionID: rep.sessionID, NewGeneration: rep.newGeneration}
		}
		// A failed stream is hidden behind the same answer as one that ended.
		return nil, ErrGrantEnded
	}
	return st, nil
}

// Serves reports whether an address of ServeMedia belongs to a stream that is
// live or recently replaced here, for a server that runs more than one set of streams.
func (s *Streams) Serves(grant, file string) bool {
	if grant == "subtitles" {
		grant, _, _ = strings.Cut(file, "/")
	}
	_, err := s.grant(grant)
	return err == nil || errors.Is(err, ErrGrantReplaced)
}

// replace swaps a stream for the same conversion under a new plan and a new
// address, at the position the old one had reached, and tells the session
// layer. It reports false when nobody would be told: the caller fails the
// stream instead. It runs on the old stream's producer, so the old converter is
// stopped by a goroutine of its own.
func (s *Streams) replace(id string, plan *DeliveryPlan, position float64) bool {
	h := s.hls
	h.mu.Lock()
	old := h.streams[id]
	if old == nil || old.state != streamLive || old.replaced == nil || s.bySession[old.session] != old {
		h.mu.Unlock()
		return false
	}
	next := &stream{
		id: token(), session: old.session, grant: token(), mode: "hls", source: old.source, plan: plan, request: old.request,
		duration: old.duration, text: old.text, originals: old.originals, burn: old.burn, burnLoad: old.burnLoad, openInput: old.openInput, disc: old.disc,
		changed: make(chan struct{}), replaced: old.replaced, failedHook: old.failedHook, served: -1, initialPosition: position,
	}
	old.state = streamStopped
	delete(s.byGrant, old.grant)
	if s.genByID == nil {
		s.genByID = map[string]int{}
	}
	nextGen := s.genByID[old.id] + 1
	if nextGen <= 1 {
		nextGen = 2
	}
	s.genByID[next.id] = nextGen
	s.replaced.record(old.grant, old.session, nextGen, s.clock())
	h.streams[next.id] = next
	s.byGrant[next.grant] = next
	s.bySession[next.session] = next
	h.signalLocked(old)
	h.mu.Unlock()
	supervise.Go("streaming.replace", func() {
		s.stop(old)
		// The session is told of its new stream before that stream can fail, so a
		// failure is never reported for a stream the session has not heard of.
		next.replaced(next.public())
		_ = h.start(h.ctx, next.id, int(position)/HLSSegmentSeconds)
	})
	return true
}

// emptyMemory removes stream folders left in the memory folder by an earlier
// process. The ownership marker stays.
func (h *HLS) emptyMemory() error {
	entries, err := os.ReadDir(h.memoryRoot)
	if err != nil {
		return err
	}
	h.mu.Lock()
	h.inMemory = map[string]bool{}
	h.mu.Unlock()
	for _, entry := range entries {
		if entry.Name() == memoryOwnershipMarker {
			continue
		}
		if err = os.RemoveAll(h.memoryRoot + string(os.PathSeparator) + entry.Name()); err != nil {
			return err
		}
	}
	return nil
}

// inputOpener opens a stream's source for one converter run. It exists for
// sources that are not one library file, such as a disc title.
// position is where the run starts in the title, in seconds: an opener may start its input
// there itself (PlaybackInput.Positioned).
type inputOpener func(ctx context.Context, position float64) (*PlaybackInput, subtitles.WindowInput, error)
