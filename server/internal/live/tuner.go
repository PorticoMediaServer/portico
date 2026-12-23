package live

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/dialguard"
	"github.com/PorticoMediaServer/portico/server/internal/diskspace"
)

// ErrNoTuner reports that every tuner of a source is busy (either locally tracked or
// reported upstream via HTTP 503 / "All Tuners In Use").
var ErrNoTuner = errors.New("every tuner is busy")

var (
	errPermanent     = errors.New("permanent stream error")
	errStreamStalled = errors.New("the source stopped sending data")
)

type streamStatusError struct {
	code       int
	retryAfter time.Duration
	permanent  bool
	err        error
}

func (e *streamStatusError) Error() string {
	if e.err != nil {
		return fmt.Sprintf("the source answered %d: %v", e.code, e.err)
	}
	return fmt.Sprintf("the source answered %d", e.code)
}

func (e *streamStatusError) Unwrap() []error {
	var errs []error
	if e.permanent {
		errs = append(errs, errPermanent)
	}
	if e.err != nil {
		errs = append(errs, e.err)
	}
	return errs
}

// Use is one thing holding a channel's input: a viewer or a recording.
type Use struct {
	Record bool
	UserID int64
	// Name is what the account's own people see it as: the device or the programme.
	Name string
	// Away is a viewer outside the home networks, for the owner's Now playing.
	Away bool
}

// NoTuner says every tuner of the source is busy, and with what.
type NoTuner struct{ Using []Use }

func (e *NoTuner) Error() string { return ErrNoTuner.Error() }
func (e *NoTuner) Unwrap() error { return ErrNoTuner }

// Tuning settings: how much can be rewound (in time and at most in bytes, per channel), and
// how long a source that stops sending is tried again before the channel is said to have
// stopped.
type Tuning struct {
	Buffer      time.Duration
	UserAgent   string
	Stretch     time.Duration
	MaxBytes    int64
	Retry       time.Duration
	ReadTimeout time.Duration
}

// DefaultTuning is the owner's defaults: 30 minutes of rewind but never more than 1.5 GB a
// channel (30 minutes of a broadcast HD channel is about 4 GB, so the rewind of such a
// channel is shorter), and 60 seconds of retrying. The server reads the owner's live document
// for the stretch and retry time.
var DefaultTuning = Tuning{Buffer: 8 * time.Second, UserAgent: "Portico", Stretch: 30 * time.Minute, MaxBytes: 1536 << 20, Retry: 60 * time.Second, ReadTimeout: defaultReadTimeout}

const (
	segmentLength      = 4 * time.Second
	lingerAfter        = time.Minute // a channel's input ends a minute after its last viewer leaves
	packet             = 188         // MPEG-TS packets: a segment always ends on one
	defaultReadTimeout = 20 * time.Second
	maxRetryBackoff    = 15 * time.Second
	maxRetryAfter      = 60 * time.Second
)

// StreamClient reads a channel's stream: a connection that lasts as long as anyone watches,
// so it has no overall time limit, only one on connecting and on the first answer.
func StreamClient() *http.Client {
	var guard dialguard.Guard
	return streamClientWith(guard.Control)
}

func streamClientWith(control func(network, address string, c syscall.RawConn) error) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = localityDialContext(10*time.Second, 30*time.Second, control)
	transport.ResponseHeaderTimeout = 15 * time.Second
	return &http.Client{Transport: transport, CheckRedirect: checkRedirect}
}

// Tuners runs every channel's shared input. It is running state: after a restart nothing is
// tuned and the rewind stretch starts again, and the folder is emptied at start.
type Tuners struct {
	dir    string
	client *http.Client
	log    *slog.Logger
	now    func() time.Time
	tuning func() Tuning

	mu           sync.Mutex
	inputs       map[int64]*Input
	closing      map[int64][]<-chan struct{}
	recentClosed map[int64]time.Time
}

// NewTuners empties dir and makes the tuner manager.
func NewTuners(dir string, client *http.Client, log *slog.Logger, now func() time.Time, tuning func() Tuning) *Tuners {
	os.RemoveAll(dir)
	return &Tuners{dir: dir, client: client, log: log, now: now, tuning: tuning, inputs: map[int64]*Input{}, closing: map[int64][]<-chan struct{}{}}
}

func (t *Tuners) recordClosingLocked(sourceID int64, done <-chan struct{}) {
	if t.recentClosed == nil {
		t.recentClosed = map[int64]time.Time{}
	}
	t.recentClosed[sourceID] = t.now()
	if done == nil {
		return
	}
	if t.closing == nil {
		t.closing = map[int64][]<-chan struct{}{}
	}
	t.closing[sourceID] = append(t.closing[sourceID], done)
}

func (t *Tuners) pendingClosingLocked(sourceID int64) []<-chan struct{} {
	list := t.closing[sourceID]
	if len(list) == 0 {
		return nil
	}
	kept := list[:0]
	for _, ch := range list {
		select {
		case <-ch:
		default:
			kept = append(kept, ch)
		}
	}
	if len(kept) == 0 {
		delete(t.closing, sourceID)
		return nil
	}
	t.closing[sourceID] = kept
	out := make([]<-chan struct{}, len(kept))
	copy(out, kept)
	return out
}

// Input is one channel's connection to its source, shared by everyone watching or recording
// it, kept as short segment files reaching back over the rewind stretch.
type Input struct {
	ChannelID, SourceID int64
	locator             string
	headers             StreamHeaders
	dir                 string
	t                   *Tuners

	mu       sync.Mutex
	changed  *sync.Cond
	uses     map[*Use]bool
	segments []segment
	nextSeg  uint64
	started  time.Time
	stopped  error // why the source stopped sending, once it has
	left     time.Time
	cancel   context.CancelFunc
	// The last HLS piece copied, by media sequence, so a connection made again carries on
	// after it. Only pump uses them.
	hlsLast    int64
	hlsStarted bool
	done       chan struct{}
}

type segment struct {
	path  string
	start time.Time
	size  int64
	open  bool
}

// Tune joins a channel's input, starting it when nobody has it yet. A channel already tuned
// can always be joined; a new one needs a free tuner of its source, or NoTuner says what
// is using them.
func (t *Tuners) Tune(channelID, sourceID int64, tuners int, locator string, use *Use) (*Input, error) {
	return t.TuneWithHeaders(channelID, sourceID, tuners, locator, StreamHeaders{}, use)
}

// TuneWithHeaders is Tune with optional per-source or per-channel HTTP headers.
func (t *Tuners) TuneWithHeaders(channelID, sourceID int64, tuners int, locator string, headers StreamHeaders, use *Use) (*Input, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if in := t.inputs[channelID]; in != nil && in.alive() {
		in.join(use)
		return in, nil
	}
	busy := 0
	var using []Use
	var idle []int64
	for id, in := range t.inputs {
		if in.SourceID == sourceID && in.alive() {
			busy++
			in.mu.Lock()
			for u := range in.uses {
				using = append(using, *u)
			}
			if len(in.uses) == 0 {
				idle = append(idle, id)
			}
			in.mu.Unlock()
		}
	}
	// An input nobody holds lingers for a minute in case its viewer comes back; a tuner that is
	// needed now is taken back from it at once.
	evicted := false
	for _, id := range idle {
		if busy < max(tuners, 1) {
			break
		}
		old := t.inputs[id]
		old.cancel()
		t.recordClosingLocked(sourceID, old.done)
		delete(t.inputs, id)
		busy--
		evicted = true
	}
	if busy >= max(tuners, 1) {
		return nil, &NoTuner{Using: using}
	}
	waitClosed := t.pendingClosingLocked(sourceID)
	recentlyClosed := evicted || len(waitClosed) > 0 ||
		(!t.recentClosed[sourceID].IsZero() && t.now().Sub(t.recentClosed[sourceID]) < 2*time.Second)
	ctx, cancel := context.WithCancel(context.Background())
	in := &Input{ChannelID: channelID, SourceID: sourceID, locator: locator, headers: headers, t: t, uses: map[*Use]bool{}, started: t.now(),
		dir: filepath.Join(t.dir, fmt.Sprintf("%d-%d", channelID, t.now().UnixNano())), cancel: cancel, done: make(chan struct{})}
	in.changed = sync.NewCond(&in.mu)
	in.uses[use] = true
	t.inputs[channelID] = in
	go in.pump(ctx, waitClosed, recentlyClosed)
	return in, nil
}

// Using lists what holds each tuned channel of a source, for the owner's Tuners page.
func (t *Tuners) Using(sourceID int64) map[int64][]Use {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := map[int64][]Use{}
	for id, in := range t.inputs {
		if in.SourceID == sourceID && in.alive() {
			in.mu.Lock()
			for u := range in.uses {
				out[id] = append(out[id], *u)
			}
			in.mu.Unlock()
		}
	}
	return out
}

// Close ends every input at once, as at shutdown.
func (t *Tuners) Close() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, in := range t.inputs {
		in.cancel()
		delete(t.inputs, id)
	}
}

// Run ends inputs nobody has held for a minute, until ctx ends.
func (t *Tuners) Run(ctx context.Context) {
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			t.Close()
			return
		case <-tick.C:
		}
		t.mu.Lock()
		for id, in := range t.inputs {
			in.mu.Lock()
			idle := len(in.uses) == 0 && t.now().Sub(in.left) >= lingerAfter
			ended := in.stopped != nil && len(in.uses) == 0
			in.mu.Unlock()
			if idle || ended {
				in.cancel()
				t.recordClosingLocked(in.SourceID, in.done)
				delete(t.inputs, id)
			}
		}
		t.mu.Unlock()
	}
}

func (in *Input) alive() bool {
	in.mu.Lock()
	defer in.mu.Unlock()
	return in.stopped == nil
}

func (in *Input) join(use *Use) {
	in.mu.Lock()
	in.uses[use] = true
	in.mu.Unlock()
}

// Leave lets go of the input; it ends a minute after the last one leaves.
func (in *Input) Leave(use *Use) {
	in.mu.Lock()
	delete(in.uses, use)
	if len(in.uses) == 0 {
		in.left = in.t.now()
	}
	in.mu.Unlock()
}

// OnlyFor says whether nothing but use holds the input, so letting go of it frees the tuner.
func (in *Input) OnlyFor(use *Use) bool {
	in.mu.Lock()
	defer in.mu.Unlock()
	return len(in.uses) == 1 && in.uses[use]
}

// Stopped says why the source stopped sending, or nil while it sends.
func (in *Input) Stopped() error {
	in.mu.Lock()
	defer in.mu.Unlock()
	return in.stopped
}

// Window is the stretch that can be played: from the oldest kept moment to live.
func (in *Input) Window() (oldest, live time.Time) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if len(in.segments) == 0 {
		return in.started, in.started
	}
	return in.segments[0].start, in.t.now()
}

// pump reads the source into segment files, trying again for the retry time when it stops,
// and drops segments older than the rewind stretch. When idle inputs on the same source were
// stopped to free a tuner, pump waits briefly for their upstream connections to close first.
func (in *Input) pump(ctx context.Context, waitClosed []<-chan struct{}, recentlyClosed bool) {
	defer close(in.done)
	defer func() {
		in.mu.Lock()
		in.segments = nil
		in.changed.Broadcast()
		in.mu.Unlock()
		os.RemoveAll(in.dir)
	}()
	if err := os.MkdirAll(in.dir, 0o700); err != nil {
		in.stop(err)
		return
	}
	if len(waitClosed) > 0 {
		timer := time.NewTimer(2 * time.Second)
		for _, done := range waitClosed {
			select {
			case <-done:
			case <-ctx.Done():
				timer.Stop()
				in.stop(context.Canceled)
				return
			case <-timer.C:
			}
		}
		timer.Stop()
	}
	// A source that drops is connected again at once. It is given up on only when it has sent
	// nothing for the retry time and at least three connections in a row have brought nothing,
	// as playback gives up on a stream that fails three times without progress. Any data
	// starts the count again, so a source that blips now and then keeps playing.
	var failingSince time.Time
	failures := 0
	takeoverRetries := 0
	for ctx.Err() == nil {
		delivered, err := in.read(ctx)
		if ctx.Err() != nil {
			break
		}
		if recentlyClosed && !delivered && errors.Is(err, ErrNoTuner) && takeoverRetries < 4 {
			// An HDHomeRun or upstream gateway may take a moment after TCP FIN to release
			// the hardware tuner from an idle input we just stopped.
			takeoverRetries++
			select {
			case <-ctx.Done():
				in.stop(context.Canceled)
				return
			case <-time.After(150 * time.Millisecond):
			}
			continue
		}
		if errors.Is(err, errPermanent) || errors.Is(err, ErrRedirectInward) {
			in.stop(fmt.Errorf("the channel stopped: %w", err))
			return
		}
		if delivered {
			failingSince, failures = in.t.now(), 0 // it dropped just now, after sending
		} else {
			failures++
		}
		if failingSince.IsZero() {
			failingSince = in.t.now()
		}
		if failures >= 3 && in.t.now().Sub(failingSince) >= in.t.tuning().Retry {
			in.stop(fmt.Errorf("the channel stopped: %w", err))
			return
		}
		delay := retryBackoff(delivered, failures, err)
		select {
		case <-ctx.Done():
		case <-time.After(delay):
		}
	}
	in.stop(context.Canceled)
}

func retryBackoff(delivered bool, failures int, err error) time.Duration {
	var base time.Duration
	if delivered {
		base = 250 * time.Millisecond
	} else {
		shift := max(failures-1, 0)
		if shift > 5 {
			shift = 5
		}
		base = min(500*time.Millisecond<<shift, maxRetryBackoff)
	}
	jitter := time.Duration(0)
	if span := int64(base / 4); span > 0 {
		jitter = time.Duration(rand.Int64N(span))
	}
	delay := base + jitter
	var se *streamStatusError
	if errors.As(err, &se) && se.retryAfter > 0 {
		delay = max(delay, min(se.retryAfter, maxRetryAfter))
	}
	return delay
}

func (in *Input) readTimeout() time.Duration {
	if d := in.t.tuning().ReadTimeout; d > 0 {
		return d
	}
	return defaultReadTimeout
}

// idleTimeoutReader aborts a silently stalled HTTP body if no bytes arrive within timeout.
type idleTimeoutReader struct {
	r        io.ReadCloser
	cancel   context.CancelFunc
	timeout  time.Duration
	timer    *time.Timer
	timedOut atomic.Bool
}

func newIdleTimeoutReader(r io.ReadCloser, cancel context.CancelFunc, timeout time.Duration) *idleTimeoutReader {
	ir := &idleTimeoutReader{r: r, cancel: cancel, timeout: timeout}
	ir.timer = time.AfterFunc(timeout, func() {
		ir.timedOut.Store(true)
		cancel()
		r.Close()
	})
	return ir
}

func (ir *idleTimeoutReader) Read(p []byte) (int, error) {
	n, err := ir.r.Read(p)
	if n > 0 {
		ir.timer.Reset(ir.timeout)
	}
	if err != nil && ir.timedOut.Load() {
		return n, errStreamStalled
	}
	return n, err
}

func (ir *idleTimeoutReader) Close() error {
	ir.timer.Stop()
	ir.cancel()
	return ir.r.Close()
}

func (in *Input) stop(err error) {
	in.mu.Lock()
	if in.stopped == nil {
		in.stopped = err
	}
	if n := len(in.segments); n > 0 {
		in.segments[n-1].open = false
	}
	in.changed.Broadcast()
	in.mu.Unlock()
}

// read copies one connection to the source into segments until it ends, and says whether it
// brought any data. A source that answers with an HLS playlist is followed piece by piece.
func (in *Input) read(ctx context.Context) (delivered bool, _ error) {
	reqCtx, reqCancel := context.WithCancel(ctx)
	defer reqCancel()
	reqCtx, chain := withLocalityChain(reqCtx, nil)
	resp, err := in.get(reqCtx, in.locator)
	if err != nil {
		return false, err
	}
	stopBody := context.AfterFunc(reqCtx, func() { resp.Body.Close() })
	defer stopBody()
	guarded := newIdleTimeoutReader(resp.Body, reqCancel, in.readTimeout())
	defer guarded.Close()
	w := &segmentWriter{in: in}
	defer w.close()
	body := bufio.NewReaderSize(guarded, packet*348) // about 64 KiB
	if start, _ := body.Peek(64); strings.HasPrefix(strings.TrimSpace(strings.TrimPrefix(string(start), "\uFEFF")), "#EXTM3U") {
		hlsCtx, _ := withLocalityChain(ctx, chain)
		err = in.followHLS(hlsCtx, resp.Request.URL, body, w)
	} else {
		_, err = io.Copy(w, body)
	}
	if err == nil || errors.Is(err, io.ErrUnexpectedEOF) {
		err = io.EOF
	}
	return w.delivered, err
}

func parseRetryAfter(h string, now time.Time) time.Duration {
	h = strings.TrimSpace(h)
	if h == "" {
		return 0
	}
	if secs, err := strconv.Atoi(h); err == nil && secs > 0 {
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(h); err == nil {
		if d := t.Sub(now); d > 0 {
			return d
		}
	}
	return 0
}

// get asks the source for one address and answers only a 200.
func (in *Input) get(ctx context.Context, address string) (*http.Response, error) {
	return in.getRange(ctx, address, "")
}

// getRange asks the source for one address, with an optional HTTP Range header.
func (in *Input) getRange(ctx context.Context, address, byteRange string) (*http.Response, error) {
	if err := checkTargetLocality(ctx, address); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	agent := in.headers.UserAgent
	if agent == "" {
		agent = in.t.tuning().UserAgent
	}
	if agent == "" {
		agent = "Portico"
	}
	req.Header.Set("User-Agent", agent)
	if in.headers.Referer != "" {
		req.Header.Set("Referer", in.headers.Referer)
	}
	if byteRange != "" {
		req.Header.Set("Range", "bytes="+byteRange)
	}
	resp, err := in.t.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusOK || (byteRange != "" && resp.StatusCode == http.StatusPartialContent) {
		return resp, nil
	}
	retry := parseRetryAfter(resp.Header.Get("Retry-After"), in.t.now())
	hdhrErr := resp.Header.Get("X-HDHomeRun-Error")
	snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone:
		return nil, &streamStatusError{code: resp.StatusCode, permanent: true}
	case http.StatusTooManyRequests:
		return nil, &streamStatusError{code: resp.StatusCode, retryAfter: retry}
	case http.StatusServiceUnavailable:
		// HDHomeRun returns 503 with X-HDHomeRun-Error: 805 All Tuners In Use (or body mentioning tuners).
		text := strings.ToLower(hdhrErr + " " + string(snippet))
		allBusy := strings.Contains(text, "805") || strings.Contains(text, "all tuners") || strings.Contains(text, "no tuner")
		status := &streamStatusError{code: resp.StatusCode, retryAfter: retry, permanent: allBusy}
		if allBusy {
			status.err = ErrNoTuner
		}
		return nil, status
	default:
		return nil, &streamStatusError{code: resp.StatusCode, retryAfter: retry}
	}
}

// segmentWriter writes a source's MPEG-TS into the input's segment files, aligned on 0x47
// sync bytes (whole 188-byte packets only), or raw fMP4 bytes when raw is true.
type segmentWriter struct {
	in        *Input
	file      *os.File
	held      []byte
	init      []byte // optional fMP4 init segment prepended to each newly opened segment file
	raw       bool
	synced    bool
	delivered bool
}

func (s *segmentWriter) setInit(init []byte) {
	s.raw = true
	if bytes.Equal(s.init, init) {
		return
	}
	s.init = append([]byte(nil), init...)
	if s.file != nil {
		// Force a fresh segment file so the new init segment leads it cleanly.
		s.close()
	}
}

func (s *segmentWriter) Write(p []byte) (int, error) {
	if s.raw {
		if len(p) == 0 {
			return 0, nil
		}
		if err := s.writeChunk(p); err != nil {
			return 0, err
		}
		return len(p), nil
	}
	s.held = append(s.held, p...)
	if !s.alignMPEGTS() {
		return len(p), nil
	}
	whole := len(s.held) / packet * packet
	if whole == 0 {
		return len(p), nil
	}
	if err := s.writeChunk(s.held[:whole]); err != nil {
		return 0, err
	}
	s.held = s.held[:copy(s.held, s.held[whole:])]
	return len(p), nil
}

// alignMPEGTS ensures s.held starts on a confirmed 0x47 MPEG-TS sync byte whenever the
// stream carries MPEG-TS sync bytes, while still passing through synthetic streams that
// never contain 0x47 packets.
func (s *segmentWriter) alignMPEGTS() bool {
	if len(s.held) < packet {
		return false
	}
	if s.held[0] == 0x47 {
		if len(s.held) > packet && s.held[packet] == 0x47 {
			s.synced = true
		}
		return true
	}
	// Search for a confirmed 0x47 ... 0x47 pair separated by 188 bytes.
	if len(s.held) >= 2*packet {
		limit := len(s.held) - packet
		for i := 0; i < limit; i++ {
			if s.held[i] == 0x47 && s.held[i+packet] == 0x47 {
				s.held = s.held[:copy(s.held, s.held[i:])]
				s.synced = true
				return len(s.held) >= packet
			}
		}
		if s.synced {
			// Previously synced MPEG-TS stream lost sync: drop noise while keeping the
			// trailing 2*packet-1 bytes in case a sync boundary straddles the next read.
			if len(s.held) > 4*packet {
				keep := 2*packet - 1
				s.held = s.held[:copy(s.held, s.held[len(s.held)-keep:])]
			}
			return false
		}
		// Stream has never exhibited 0x47 sync bytes: pass through whole packet multiples.
		return true
	}
	// Wait until we have at least 2*packet bytes before deciding whether leading bytes
	// are unaligned MPEG-TS garbage or non-0x47 test data.
	return false
}

func (s *segmentWriter) writeChunk(data []byte) error {
	now := s.in.t.now()
	if s.file == nil || s.in.segmentDue(now) {
		s.close()
		var err error
		if s.file, err = s.in.newSegment(now); err != nil {
			return err
		}
		if len(s.init) > 0 {
			if _, err := s.file.Write(s.init); err != nil {
				return err
			}
			s.in.mu.Lock()
			s.in.segments[len(s.in.segments)-1].size += int64(len(s.init))
			s.in.mu.Unlock()
		}
	}
	if _, err := s.file.Write(data); err != nil {
		return err
	}
	s.delivered = true
	s.in.mu.Lock()
	s.in.segments[len(s.in.segments)-1].size += int64(len(data))
	s.in.changed.Broadcast()
	s.in.mu.Unlock()
	return nil
}

func (s *segmentWriter) close() {
	if s.file != nil {
		s.file.Close()
		s.file = nil
	}
}

func (in *Input) segmentDue(now time.Time) bool {
	in.mu.Lock()
	defer in.mu.Unlock()
	return now.Sub(in.segments[len(in.segments)-1].start) >= segmentLength
}

func (in *Input) newSegment(now time.Time) (*os.File, error) {
	in.mu.Lock()
	in.nextSeg++
	seq := in.nextSeg
	in.mu.Unlock()
	path := filepath.Join(in.dir, fmt.Sprintf("%d-%d.ts", now.UnixNano(), seq))
	file, err := os.Create(path)
	if err != nil {
		return nil, err
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	if n := len(in.segments); n > 0 {
		in.segments[n-1].open = false
	}
	in.segments = append(in.segments, segment{path: path, start: now, open: true})
	// Keep the rewind stretch and one segment more, within the channel's bytes; a reader on a
	// dropped file keeps reading it, since a removed file stays readable while open. When the
	// disk is short of room for new files, keep only the newest: the rewind shortens, live
	// keeps playing, and the database's disk never fills.
	tuning := in.t.tuning()
	var held int64
	for _, seg := range in.segments {
		held += seg.size
	}
	short := !diskspace.Room(in.dir, diskspace.ProducerFloor)
	for len(in.segments) > 2 && (now.Sub(in.segments[1].start) > tuning.Stretch || tuning.MaxBytes > 0 && held > tuning.MaxBytes || short) {
		held -= in.segments[0].size
		os.Remove(in.segments[0].path)
		in.segments = in.segments[1:]
	}
	return file, nil
}

// Read follows the input from the moment at (or from live when at is zero) for as long as it
// is read: it waits for what is still to come. A moment older than the stretch starts at its
// oldest point. Closing ends the reading.
func (in *Input) Read(ctx context.Context, at time.Time, w io.Writer) error {
	return in.ReadFrom(ctx, at, w, nil)
}

// ReadFrom is Read, and tells began, before anything is written, the moment the reading
// really starts with: segments are read whole, so that is the start of the one holding at,
// at or a few seconds before it.
func (in *Input) ReadFrom(ctx context.Context, at time.Time, w io.Writer, began func(time.Time)) error {
	in.mu.Lock()
	next := len(in.segments) - 1
	if !at.IsZero() {
		next = 0
		for n, s := range in.segments {
			if !s.start.After(at) {
				next = n
			}
		}
	}
	var current segment
	if next >= 0 && next < len(in.segments) {
		current = in.segments[next]
	}
	in.mu.Unlock()
	stop := context.AfterFunc(ctx, func() { in.mu.Lock(); in.changed.Broadcast(); in.mu.Unlock() })
	defer stop()
	var offset int64
	chunk := make([]byte, 64<<10)
	for ctx.Err() == nil {
		if current.path == "" {
			in.mu.Lock()
			for len(in.segments) == 0 && in.stopped == nil && ctx.Err() == nil {
				in.changed.Wait()
			}
			if len(in.segments) == 0 {
				err := in.stopped
				in.mu.Unlock()
				return err
			}
			current, offset = in.segments[0], 0
			in.mu.Unlock()
		}
		file, err := os.Open(current.path)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				in.mu.Lock()
				stillListed := false
				for _, s := range in.segments {
					if s.path == current.path {
						stillListed = true
						break
					}
				}
				if !stillListed {
					if len(in.segments) > 0 {
						current, offset = in.segments[0], 0
						in.mu.Unlock()
						continue
					}
					stopped := in.stopped
					in.mu.Unlock()
					if stopped != nil {
						return stopped
					}
					current, offset = segment{}, 0
					continue
				}
				in.mu.Unlock()
			}
			return err
		}
		if began != nil {
			began(current.start)
			began = nil
		}
		for {
			if ctx.Err() != nil {
				file.Close()
				return ctx.Err()
			}
			n, rerr := file.ReadAt(chunk, offset)
			if n > 0 {
				if _, werr := w.Write(chunk[:n]); werr != nil {
					file.Close()
					return werr
				}
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				offset += int64(n)
				continue
			}
			if rerr != nil && rerr != io.EOF {
				file.Close()
				return rerr
			}
			// At the end of what is written: wait for more of this segment or the next one.
			in.mu.Lock()
			var following *segment
			for {
				idx := -1
				for k, s := range in.segments {
					if s.path == current.path {
						idx = k
						current.open, current.size = s.open, s.size
					}
				}
				if idx >= 0 && idx+1 < len(in.segments) {
					following = &in.segments[idx+1]
				}
				if idx < 0 && len(in.segments) > 0 {
					// Read too slowly for the stretch: carry on from its oldest point.
					following, current.open, current.size = &in.segments[0], false, offset
					break
				}
				if current.size > offset || following != nil && !current.open || in.stopped != nil || ctx.Err() != nil {
					break
				}
				in.changed.Wait()
			}
			stopped := in.stopped
			var next segment
			if following != nil {
				next = *following
			}
			in.mu.Unlock()
			if current.size > offset {
				continue
			}
			file.Close()
			switch {
			case next.path != "":
				current, offset = next, 0
			case stopped != nil:
				return stopped
			default:
				return ctx.Err()
			}
			break
		}
	}
	return ctx.Err()
}
