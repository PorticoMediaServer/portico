package streaming

import (
	"context"
	"errors"
	"io"
	"log"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/processpool"
	"github.com/PorticoMediaServer/portico/server/internal/subtitles"
)

// Conversion failure codes. The viewer sees the class; the owner also sees the
// converter's own words (with paths removed) on the diagnostics page.
const (
	FailureConverter        = "converter_failed"
	FailureDecoderMissing   = "source_codec_not_decodable"
	FailureEncoderMissing   = "encoder_unavailable"
	FailureFilterMissing    = "filter_unavailable"
	FailureSourceUnreadable = "source_unreadable"
	FailureOutOfSpace       = "conversion_storage_full"
	FailureCopyTimeline     = "copy_timeline_unavailable"

	// ReasonHardwareFailedSoftware is added to a plan whose hardware encoder
	// failed on the real source and was replaced by software mid-session.
	ReasonHardwareFailedSoftware = "hardware_encode_failed_software_retry"
	// ReasonCopyTimelineUnavailable is added to a plan that wanted to copy the
	// picture but whose source keyframes could not be indexed.
	ReasonCopyTimelineUnavailable = "copy_timeline_unavailable"
)

// tailWriter keeps the first meaningful converter error line together with the
// trailing bytes of stderr so root causes are not drowned out by trailing muxer noise.
type tailWriter struct {
	mu           sync.Mutex
	limit        int
	data         []byte
	firstLine    string
	firstErrLine string
	lineBuf      []byte
	truncated    bool
}

const maxLeadDiagnosticBytes = 512

func (w *tailWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.scanLinesLocked(p)
	w.data = append(w.data, p...)
	if w.limit > 0 && len(w.data) > w.limit {
		w.truncated = true
		w.data = append([]byte{}, w.data[len(w.data)-w.limit:]...)
	}
	return len(p), nil
}

func (w *tailWriter) scanLinesLocked(p []byte) {
	if w.firstErrLine != "" {
		return
	}
	for _, b := range p {
		if b == '\n' || b == '\r' {
			w.consumeLineLocked()
			if w.firstErrLine != "" {
				return
			}
			continue
		}
		if len(w.lineBuf) < maxLeadDiagnosticBytes {
			w.lineBuf = append(w.lineBuf, b)
		}
	}
}

func (w *tailWriter) consumeLineLocked() {
	line := strings.TrimSpace(string(w.lineBuf))
	w.lineBuf = w.lineBuf[:0]
	if line == "" {
		return
	}
	if w.firstLine == "" {
		w.firstLine = line
	}
	if w.firstErrLine == "" && isConverterErrorLine(line) {
		w.firstErrLine = line
	}
}

func isConverterErrorLine(line string) bool {
	d := strings.ToLower(line)
	// Match concrete fatal root-cause signatures rather than generic words like "error" or
	// "failed", which match routine early stream warnings (e.g. decode_slice_header error).
	for _, needle := range []string{
		"no space left", "disk full", "not enough space",
		"unknown encoder", "encoder not found",
		"no such filter", "filter not found",
		"decoder not found", "unknown decoder",
		"decoding for stream", "could not find codec parameters",
		"dolby_vision_reshaping_unavailable",
		"invalid data found", "no such file", "input/output error", "permission denied",
		"conversion failed", "error initializing output stream", "error opening input", "error during demuxing",
	} {
		if strings.Contains(d, needle) {
			return true
		}
	}
	return false
}

func (w *tailWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.lineBuf) > 0 && w.firstErrLine == "" {
		w.consumeLineLocked()
	}
	tail := string(w.data)
	if !w.truncated {
		return tail
	}
	lead := w.firstErrLine
	if lead == "" {
		lead = w.firstLine
	}
	if lead == "" || strings.Contains(tail, lead) {
		return tail
	}
	return lead + "\n" + tail
}

// sanitizeConverterOutput removes what a diagnostic must never carry: the source
// path (on Windows the converter is given the file's own path) and the server's
// generated-media root. Control characters are dropped and the text is bounded.
func sanitizeConverterOutput(text string, secrets ...string) string {
	for _, secret := range secrets {
		if len(secret) < 4 {
			continue
		}
		text = strings.ReplaceAll(text, secret, "[path]")
		text = strings.ReplaceAll(text, filepath.ToSlash(secret), "[path]")
	}
	text = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, text)
	text = strings.TrimSpace(text)
	if len(text) > 2000 {
		first, rest, hasNL := strings.Cut(text, "\n")
		first = strings.TrimSpace(first)
		if hasNL && first != "" {
			if len(first) > maxLeadDiagnosticBytes {
				cut := maxLeadDiagnosticBytes
				for cut > 0 && !utf8.RuneStart(first[cut]) {
					cut--
				}
				first = first[:cut]
			}
			keepTail := 2000 - len(first) - 1
			if keepTail > 0 && len(rest) > keepTail {
				start := len(rest) - keepTail
				for start < len(rest) && !utf8.RuneStart(rest[start]) {
					start++
				}
				rest = rest[start:]
			}
			text = first + "\n" + rest
		} else {
			start := len(text) - 2000
			for start < len(text) && !utf8.RuneStart(text[start]) {
				start++
			}
			text = text[start:]
		}
	}
	return text
}

// Local and bridge jobs use the same conservative encoder-backend grants.
func conversionJobHardware(plan *DeliveryPlan, stages ...[]decoder.HardwareStage) bool {
	for _, graph := range stages {
		for _, stage := range graph {
			if stage.Execution == decoder.ExecutionHardware {
				return true
			}
		}
	}
	return plan != nil && plan.HardwareBackend != "" && plan.HardwareBackend != string(decoder.BackendSoftware)
}

func windowConverterDiagnostic(err error, secrets ...string) string {
	var process *processpool.ProcessError
	if errors.As(err, &process) {
		return sanitizeConverterOutput(process.Stderr, secrets...)
	}
	return ""
}

// classifyConverterFailure reads the converter's diagnostics for the causes an
// owner can act on. Anything else is the general class.
func classifyConverterFailure(diagnostic string) string {
	d := strings.ToLower(diagnostic)
	switch {
	case strings.Contains(d, "dolby_vision_reshaping_unavailable"):
		return FailureDolbyVisionReshaping
	case strings.Contains(d, "no space left"), strings.Contains(d, "disk full"), strings.Contains(d, "not enough space"):
		return FailureOutOfSpace
	case strings.Contains(d, "unknown encoder"), strings.Contains(d, "encoder not found"):
		return FailureEncoderMissing
	case strings.Contains(d, "no such filter"), strings.Contains(d, "filter not found"):
		return FailureFilterMissing
	case strings.Contains(d, "decoder not found"),
		strings.Contains(d, "unknown decoder"),
		strings.Contains(d, "decoding for stream") && strings.Contains(d, "failed"),
		strings.Contains(d, "could not find codec parameters"):
		return FailureDecoderMissing
	case namesUnreadableSource(diagnostic):
		return FailureSourceUnreadable
	}
	return FailureConverter
}

// hardwareEncodeStage reports whether this plan's encoder runs on the device. It
// reads the plan's own stages, so a hardware decoder with a software encoder does
// not reserve an encode session.
func hardwareEncodeStage(stages []decoder.HardwareStage) bool {
	for _, stage := range stages {
		if stage.Operation == decoder.StageEncode && stage.Execution == decoder.ExecutionHardware {
			return true
		}
	}
	return false
}

// errHardwarePermitUnavailable says this adapter has no session slot left right
// now. It is capacity, not a failing encoder: the window runs in software without
// recording a device failure, tripping the adapter's circuit or rewriting the
// stored plan, and no other adapter is tried in this version.
var errHardwarePermitUnavailable = errors.New("hardware_permit_unavailable")

// failedWith fails a session and records why, for the people who can read it.
func (h *HLS) failedWith(ctx context.Context, id, code, diagnostic string) {
	if code == FailureOutOfSpace && h.retryMemoryOutput(id) {
		return
	}
	h.fail(ctx, id, code, diagnostic)
}

// FailureNotStarted is the failure of a stream whose converter could not be started at all
// (the media sandbox refused it). It is the server's fault, not the film's or the device's.
const FailureNotStarted = "converter_not_started"

// notStarted marks an error from before the converter ran.
type notStarted struct{ error }

func (e *notStarted) Unwrap() error { return e.error }

// A clean retry or new published output followed by throttling establishes
// that software can convert this window. Earlier output is not retry evidence.
func hardwareFailureConfirmed(softwareErr error, cancelled, throttled bool, from, before, produced int) bool {
	return !cancelled && (softwareErr == nil || throttled && produced >= from && produced > before)
}

// recordSoftwareFallback changes the stream's plan after a hardware encoder
// failed on a real source, so every later window of this stream starts in
// software and the technical details say what happened.
func (h *HLS) recordSoftwareFallback(ctx context.Context, id, backend, diagnostic string) {
	h.mu.Lock()
	if s := h.streams[id]; s != nil && s.plan != nil {
		next := *s.plan
		next.HardwareBackend, next.HardwareNative, next.HardwareDevice = string(decoder.BackendSoftware), false, ""
		if !containsReason(next.ReasonCodes, ReasonHardwareFailedSoftware) {
			next.ReasonCodes = append(append([]string{}, next.ReasonCodes...), ReasonHardwareFailedSoftware)
		}
		s.plan = &next
	}
	failure := h.rememberLocked(id, "hardware_encoder_failed:"+backend, diagnostic)
	h.mu.Unlock()
	h.hardwareFailures.Add(1)
	why := conciseFallbackDiagnostic(failure.Diagnostic)
	if why == "" {
		why = "the hardware converter gave no reason"
	}
	log.Printf("Conversion %s: hardware backend %s failed, retrying in software: %s", id, backend, why)
}

func conciseFallbackDiagnostic(diagnostic string) string {
	lines := strings.Split(diagnostic, "\n")
	parts := make([]string, 0, len(lines))
	for _, line := range lines {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			parts = append(parts, trimmed)
		}
	}
	joined := strings.Join(parts, " | ")
	const maxLen = 512
	if len(joined) <= maxLen {
		return joined
	}
	cut := maxLen - 3
	for cut > 0 && !utf8.RuneStart(joined[cut]) {
		cut--
	}
	return strings.TrimSpace(joined[:cut]) + "..."
}

func containsReason(codes []string, code string) bool {
	for _, c := range codes {
		if c == code {
			return true
		}
	}
	return false
}

// rememberConversionFailure keeps why a conversion failed or fell back: on the
// stream, for whoever asks about this playback, and in a short list of recent
// failures for the owner. Neither outlives the process; the log has the rest.
func (h *HLS) rememberConversionFailure(id, code, diagnostic string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.rememberLocked(id, code, diagnostic)
}

// rememberLocked is rememberConversionFailure for a caller that holds h.mu.
func (h *HLS) rememberLocked(id, code, diagnostic string) ConversionFailure {
	diagnostic = sanitizeConverterOutput(diagnostic, h.root, h.memoryRoot)
	failure := ConversionFailure{Code: code, Diagnostic: diagnostic, At: time.Now()}
	if s := h.streams[id]; s != nil {
		if s.plan != nil {
			failure.Strategy, failure.Backend = string(s.plan.Strategy), s.plan.HardwareBackend
			failure.Video, failure.Audio = s.plan.SourceVideoCodec, s.plan.SourceAudioCodec
		}
		s.failure = &failure
	}
	h.failures = append(h.failures, failure)
	if len(h.failures) > recentFailures {
		h.failures = append([]ConversionFailure{}, h.failures[len(h.failures)-recentFailures:]...)
	}
	return failure
}

// recentFailures is how many conversion failures the owner can look back over.
const recentFailures = 200

// downgradeCopyPlan turns a plan that copies the picture into one that converts
// it, for a source whose keyframes could not be indexed. It plans again from
// the request the stream started with, with the copying routes ruled out. It
// is refused when the owner has turned conversion off: a wrong timeline is not
// something to fall back to.
func (h *HLS) downgradeCopyPlan(ctx context.Context, id string, plan *DeliveryPlan) (*DeliveryPlan, error) {
	h.mu.Lock()
	var request *PlanRequest
	if s := h.streams[id]; s != nil && s.state == streamLive {
		request = s.request
	}
	h.mu.Unlock()
	if request == nil {
		return nil, ErrIncompatible
	}
	if !request.TranscodingEnabled {
		return nil, ErrTranscodingDisabled
	}
	input := request.deliveryInput()
	// The stream is already playing in one engine; its new plan stays there.
	input.Engine = plan.Engine
	input.AudioStream, input.HasAudioChoice = plan.AudioStream, plan.AudioStream >= 0
	input.BurnIn = plan.BurnIn != nil
	input.Config = h.configuration()
	input.TranscodingEnabled = true
	input.FMP4Output = h.fragmentedOutput()
	excluded := map[string]map[DeliveryStrategy]RouteRejection{}
	for _, engine := range []string{plan.Engine, input.Client.Engine, EngineNative, EngineMPV} {
		routes := map[DeliveryStrategy]RouteRejection{}
		for route, rejection := range input.ExcludedByEngine[engine] {
			routes[route] = rejection
		}
		for route, rejection := range input.Excluded {
			routes[route] = rejection
		}
		for _, route := range []DeliveryStrategy{DeliveryOriginal, DeliveryCopyRemux, DeliveryAudioConversion} {
			routes[route] = RouteRejection{Code: ReasonCopyTimelineUnavailable}
		}
		excluded[engine] = routes
	}
	input.ExcludedByEngine, input.Excluded = excluded, excluded[plan.Engine]
	next, err := planDelivery(input)
	if err != nil {
		return nil, err
	}
	if next.VideoAction != "convert" {
		return nil, ErrIncompatible
	}
	next.AirPlay = plan.AirPlay
	if plan.AirPlay {
		next.Renditions = nil
	}
	next.SourceSize, next.SourceModifiedNS, next.FactsRevision = plan.SourceSize, plan.SourceModifiedNS, plan.FactsRevision
	next.BurnIn = plan.BurnIn
	next.QualityID = plan.QualityID
	next.Target, next.TargetReach = plan.Target, plan.TargetReach
	next.ReasonCodes = append(next.ReasonCodes, ReasonCopyTimelineUnavailable)
	if plan.Trace != nil && plan.Trace.Audio != nil && next.Trace != nil && next.Trace.Audio != nil {
		next.Trace.Audio.ChosenBy = plan.Trace.Audio.ChosenBy
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.streams[id]
	if s == nil || s.state != streamLive {
		return nil, ErrGrantEnded
	}
	stored := next
	s.plan = &stored
	return &next, nil
}

// softwarePlan is the same conversion run by a software encoder, for a stream
// whose hardware encoder changed its initialization mid-stream. A different
// encoder has different initialization bytes, so the stream that plays it is a
// new one; the plan keeps its codec, range and layout.
func softwarePlan(plan *DeliveryPlan) (*DeliveryPlan, error) {
	if plan.VideoAction != "convert" || plan.ConversionTarget == nil {
		return nil, ErrIncompatible
	}
	next := *plan
	t, err := plan.ConversionTarget.Normalized()
	if err != nil {
		return nil, err
	}
	next.ConversionTarget = &t
	next.HardwareBackend, next.HardwareNative, next.HardwareDevice = "software", false, ""
	next.OutputContainer, next.OutputVideoCodec, next.OutputAudioCodec = t.Packaging, t.VideoCodec, t.AudioCodec
	next.TargetWidth, next.TargetHeight, next.VideoBitrateBPS, next.AudioBitrateBPS = t.Width, t.Height, t.VideoBitrateBPS, t.AudioBitrateBPS
	next.ReasonCodes = append(append([]string{}, plan.ReasonCodes...), ReasonHardwareFailedSoftware)
	next.TextRenditions = nil
	return &next, nil
}

// copyTimelineFor returns the cut list for a stream's source: from the stream,
// from this process's per-file cache for local files, or from a probe.
func (h *HLS) copyTimelineFor(
	ctx context.Context, id string, input *PlaybackInput, window subtitles.WindowInput, duration float64,
) (*copyTimeline, error) {
	h.mu.Lock()
	if t := h.timelines[id]; t != nil {
		h.mu.Unlock()
		return t, nil
	}
	if input.Keyframes != nil {
		h.mu.Unlock()
		ok := make([]bool, len(input.Keyframes))
		for i := range ok {
			ok[i] = true
		}
		return buildCopyTimeline(duration, input.Keyframes, ok)
	}
	if s := h.streams[id]; s != nil && len(s.parts) > 1 {
		// The library folders local parts are found in; parts on remote storage need none.
		local, _ := s.source.(libraryFile)
		h.mu.Unlock()
		return h.joinedVideoTimeline(ctx, s.parts, local.roots)
	}
	key := timelineKey{}
	if s := h.streams[id]; s != nil && s.plan != nil && input.InputAt == nil {
		key = timelineKey{source: s.plan.SourceID, size: s.plan.SourceSize, modified: s.plan.SourceModifiedNS}
		if remote, ok := s.source.(remoteFile); ok && remote.acquire != nil {
			// The library holds only the address: what is behind it can change on its own.
			if key.version = windowVersion(window); key.version == "" {
				key = timelineKey{}
			}
		}
	}
	cached := h.fileTimelines[key]
	h.mu.Unlock()
	if key.source != "" && cached != nil {
		return cached, nil
	}
	t, err := h.indexTimeline(ctx, input, window, duration)
	if err != nil {
		return nil, err
	}
	if key.source != "" {
		h.mu.Lock()
		if h.fileTimelines == nil || len(h.fileTimelines) >= fileTimelineLimit {
			h.fileTimelines = map[timelineKey]*copyTimeline{}
		}
		h.fileTimelines[key] = t
		h.mu.Unlock()
	}
	return t, nil
}

// timelineKey names one version of one file. A cut list is a property of the
// file's bytes, so a second stream of the same file does not index it again.
type timelineKey struct {
	source         string
	size, modified int64
	version        string
}

func windowVersion(window subtitles.WindowInput) string {
	if known, ok := window.(interface{ version() string }); ok {
		return known.version()
	}
	return ""
}

// indexTimeline makes the cut list of one file: from the table in the file itself where it
// has one, and by asking ffprobe about each grid line where it has not.
func (h *HLS) indexTimeline(ctx context.Context, input *PlaybackInput, window subtitles.WindowInput, duration float64) (*copyTimeline, error) {
	probe, packets := localTimelineProbe(h.ffprobe, input), localPacketTimelineProbe(h.ffprobe, input)
	var file io.ReaderAt
	var size int64
	if window != nil {
		probe = func(ctx context.Context, args ...string) ([]byte, error) { return window.Probe(ctx, args) }
		packets = nil
		if known, ok := window.(interface{ indexed() (io.ReaderAt, int64) }); ok {
			file, size = known.indexed()
		}
	} else if h.ffprobe == "" {
		return nil, errCopyTimeline
	} else if input.File != nil && len(input.Extra) == 0 && input.InputAt == nil {
		if info, err := input.File.Stat(); err == nil && info.Mode().IsRegular() {
			file, size = input.File, info.Size()
		}
	}
	if file != nil {
		if t, err := tableTimeline(ctx, file, size, probe, duration); err == nil || ctx.Err() != nil {
			return t, err
		}
	}
	return probeCopyTimeline(ctx, probe, packets, duration)
}

// fileTimelineLimit bounds the per-file cut lists kept in memory. They are
// rebuilt by one ffprobe pass, so the cache is simply emptied when it fills.
const fileTimelineLimit = 256

// sessionTimeline is the cut list a request for this stream's segments is
// checked against; a stream that is not copying its picture has none.
func (h *HLS) sessionTimeline(ctx context.Context, id string) *copyTimeline {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.timelines[id]
}

// siblingProbe finds ffprobe next to the ffmpeg this producer runs, which is
// where every packaged build puts it, and falls back to the search path.
func siblingProbe(ffmpeg string) string {
	name := "ffprobe"
	if runtime.GOOS == "windows" {
		name = "ffprobe.exe"
	}
	if ffmpeg != "" {
		candidate := filepath.Join(filepath.Dir(ffmpeg), name)
		if resolved, err := exec.LookPath(candidate); err == nil {
			return resolved
		}
	}
	if resolved, err := exec.LookPath(name); err == nil {
		return resolved
	}
	return ""
}

// ConfigureProbe names the ffprobe used to index copied sources.
func (h *HLS) ConfigureProbe(path string) {
	if resolved, err := exec.LookPath(path); err == nil {
		h.ffprobe = resolved
	}
}

// recordStages keeps what the conversion graph actually did, so the owner's
// playback details can say where each operation ran without working it out again.
func (h *HLS) recordStages(ctx context.Context, id string, plan *DeliveryPlan, stages []decoder.HardwareStage) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if s := h.streams[id]; s != nil {
		s.stages = append([]decoder.HardwareStage{}, stages...)
	}
}

// gridSlotName names a converted stream's slots on the fixed grid.
func gridSlotName(plan *DeliveryPlan) func(int) string {
	if plan != nil && plan.OutputContainer == "fmp4_hls" {
		return func(i int) string { return strings.TrimSuffix(hlsSegmentFile(i), ".ts") + ".m4s" }
	}
	return hlsSegmentFile
}

// softwareVideoEncode says a plan's picture is encoded by the processor: the encodes that share
// the machine's threads (decoder.ReservePlaybackEncode).
func softwareVideoEncode(plan *DeliveryPlan) bool {
	return plan != nil && plan.VideoAction == "convert" && (plan.HardwareBackend == "" || plan.HardwareBackend == string(decoder.BackendSoftware))
}
