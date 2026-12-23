package relayproto

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// FrameHeaderSize is the fixed 9-byte mux frame header:
	// [0] type, [1..4] streamID (uint32 BE), [5..8] length (uint32 BE).
	FrameHeaderSize = 9
	// MaxFramePayload bounds any single mux frame body.
	MaxFramePayload = 32 * 1024
	// initialStreamWindow is the wire-compatible initial per-stream receive window (256 KiB).
	// Senders initialize their send window to min(StreamWindow, initialStreamWindow) so newer
	// peers never overrun older 256 KiB peers before receiving a FrameWindowUpdate boost.
	initialStreamWindow = 256 * 1024
	// fastStartWindow is the immediate post-open receive window target for low-concurrency
	// sessions so high-RTT remote playback starts quickly before scaling up to DefaultStreamWindow.
	fastStartWindow = 1024 * 1024
	// fastStartMaxStreams caps the open stream count eligible for an immediate fastStartWindow boost.
	fastStartMaxStreams = 4
	// DefaultStreamWindow is the target per-stream flow-control receive window (2 MiB),
	// sustaining ~160 Mbps per stream at 100 ms RTT for 4K remux remote playback.
	DefaultStreamWindow = 2 * 1024 * 1024
	// DefaultMaxSessionBuffer caps total unread received bytes across all streams in a session
	// to bound memory usage against slow-reader DoS.
	DefaultMaxSessionBuffer = 16 * 1024 * 1024
	// DefaultAcceptBacklog bounds unaccepted streams before new opens are reset.
	DefaultAcceptBacklog = 128
	// DefaultMaxStreams caps concurrent open streams per tunnel session.
	DefaultMaxStreams = 1024
	// MaxPingPayload caps a FramePing body to prevent memory amplification in pong replies.
	MaxPingPayload = 256
	// maxCtrlQueue bounds pending outbound control frames before closing a stalled/flooding peer.
	maxCtrlQueue = 1024
	// maxSendWindow caps cumulative flow-control credit per stream (2^31 - 1, matching HTTP/2).
	maxSendWindow int64 = math.MaxInt32
	// smallChunkSize is the pooled chunk size used for small incoming data frames.
	smallChunkSize = 4 * 1024
	// maxWindowUpdateThreshold caps how many consumed bytes accumulate before sending
	// a FrameWindowUpdate so large windows stay filled across high-RTT links.
	maxWindowUpdateThreshold = 256 * 1024
)

// FrameType identifies a mux wire frame.
type FrameType uint8

const (
	FrameOpen         FrameType = 1
	FrameData         FrameType = 2
	FrameWindowUpdate FrameType = 3
	FrameClose        FrameType = 4
	FramePing         FrameType = 5
	FramePong         FrameType = 6
	FrameGoAway       FrameType = 7
)

const (
	closeFlagFIN uint8 = 0
	closeFlagRST uint8 = 1
)

var (
	ErrSessionClosed = errors.New("relayproto: mux session closed")
	ErrStreamClosed  = errors.New("relayproto: mux stream closed")
	ErrStreamReset   = errors.New("relayproto: mux stream reset by peer")
	ErrProtocol      = errors.New("relayproto: mux protocol error")
	ErrMaxStreams    = errors.New("relayproto: maximum concurrent mux streams reached")
	ErrBufferLimit   = errors.New("relayproto: mux receive buffer limit exceeded")

	// errLocallyClosed: data arrived for a stream this side has already closed.
	errLocallyClosed = errors.New("relayproto: data for a locally closed mux stream")
)

// MuxConfig configures a multiplexed relay tunnel session.
type MuxConfig struct {
	StreamWindow      int
	MaxSessionBuffer  int
	GlobalBuffer      *BufferBudget
	MaxStreams        int
	AcceptBacklog     int // 0 uses DefaultAcceptBacklog; < 0 rejects all peer-initiated streams
	KeepAliveInterval time.Duration
	KeepAliveTimeout  time.Duration
}

func (c MuxConfig) withDefaults() MuxConfig {
	if c.StreamWindow <= 0 {
		c.StreamWindow = DefaultStreamWindow
	}
	const maxAllowedStreamWindow = int(maxSendWindow / 2)
	if c.StreamWindow > maxAllowedStreamWindow {
		c.StreamWindow = maxAllowedStreamWindow
	}
	if c.MaxSessionBuffer <= 0 {
		c.MaxSessionBuffer = DefaultMaxSessionBuffer
		if minBuf := c.StreamWindow * 2; minBuf > c.MaxSessionBuffer {
			c.MaxSessionBuffer = minBuf
		}
	}
	if c.StreamWindow > c.MaxSessionBuffer {
		c.StreamWindow = c.MaxSessionBuffer
	}
	if c.MaxStreams <= 0 {
		c.MaxStreams = DefaultMaxStreams
	}
	if c.AcceptBacklog == 0 {
		c.AcceptBacklog = DefaultAcceptBacklog
	}
	if c.KeepAliveInterval > 0 && c.KeepAliveTimeout <= 0 {
		c.KeepAliveTimeout = c.KeepAliveInterval / 2
		if c.KeepAliveTimeout < time.Second {
			c.KeepAliveTimeout = time.Second
		}
	}
	return c
}

// Session multiplexes bidirectional flow-controlled streams over a single net.Conn.
type Session struct {
	conn   net.Conn
	cfg    MuxConfig
	client bool // true for initiator (odd stream IDs), false for responder (even)

	nextID        atomic.Uint32
	startTime     time.Time
	lastRecvNs    atomic.Int64 // monotonic nanoseconds since startTime of last received frame
	bufferedBytes atomic.Int64 // total unread data bytes buffered across all streams

	mu       sync.Mutex
	streams  map[uint32]*Stream
	closed   bool
	closeErr error
	pings    map[uint64]chan struct{}
	pingSeq  uint64

	acceptCh chan *Stream
	done     chan struct{}
	closeOne sync.Once

	// Write arbitration: data writers serialize on dataWriteMu and yield whenever any
	// control frame is queued or in flight (ctrlPending > 0). Control frames acquire
	// writeMu directly without ever touching dataWriteMu.
	dataWriteMu sync.Mutex
	writeMu     sync.Mutex

	ctrlMu      sync.Mutex
	ctrlQueue   []rawFrame
	ctrlNotify  chan struct{}
	ctrlActive  int
	ctrlDrained chan struct{}
	ctrlPending atomic.Int32
}

// NewClientSession starts a mux session on conn as the initiator (opens odd stream IDs).
func NewClientSession(conn net.Conn, cfg MuxConfig) *Session {
	return newSession(conn, cfg, true)
}

// NewServerSession starts a mux session on conn as the responder (opens even stream IDs).
func NewServerSession(conn net.Conn, cfg MuxConfig) *Session {
	return newSession(conn, cfg, false)
}

func newSession(conn net.Conn, cfg MuxConfig, client bool) *Session {
	cfg = cfg.withDefaults()
	var acceptCh chan *Stream
	if cfg.AcceptBacklog > 0 {
		acceptCh = make(chan *Stream, cfg.AcceptBacklog)
	}
	s := &Session{
		conn:       conn,
		cfg:        cfg,
		client:     client,
		startTime:  time.Now(),
		streams:    make(map[uint32]*Stream),
		pings:      make(map[uint64]chan struct{}),
		acceptCh:   acceptCh,
		done:       make(chan struct{}),
		ctrlNotify: make(chan struct{}, 1),
	}
	if client {
		s.nextID.Store(1)
	} else {
		s.nextID.Store(2)
	}
	cfg.GlobalBuffer.attach(s)
	go s.ctrlLoop()
	go s.readLoop()
	if cfg.KeepAliveInterval > 0 {
		go s.keepAliveLoop()
	}
	return s
}

// Closed returns a channel that is closed when the session terminates.
func (s *Session) Closed() <-chan struct{} { return s.done }

// Addr returns the underlying connection's local address (for net.Listener compatibility).
func (s *Session) Addr() net.Addr { return s.conn.LocalAddr() }

// RemoteAddr returns the underlying connection's remote address.
func (s *Session) RemoteAddr() net.Addr { return s.conn.RemoteAddr() }

// NumStreams returns the number of currently tracked streams.
func (s *Session) NumStreams() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.streams)
}

// BufferedBytes returns the total unread payload bytes currently buffered across all streams.
func (s *Session) BufferedBytes() int64 {
	return s.bufferedBytes.Load()
}

func (s *Session) initStreamWindows() (initWin, maxWin int) {
	maxWin = s.cfg.StreamWindow
	initWin = min(maxWin, initialStreamWindow)
	return initWin, maxWin
}

// initialWindowBoostLocked grants an immediate post-open receive window boost (up to fastStartWindow)
// when concurrency and buffer pressure are low so high-RTT playback avoids slow-start stalls while
// maintaining strict 256 KiB wire compatibility on FrameOpen.
func (s *Session) initialWindowBoostLocked(st *Stream) uint32 {
	if st.recvWindow >= st.maxWindow {
		return 0
	}
	if len(s.streams) > fastStartMaxStreams {
		return 0
	}
	if s.bufferedBytes.Load() >= int64(s.cfg.MaxSessionBuffer)/4 {
		return 0
	}
	if s.cfg.GlobalBuffer != nil && s.cfg.GlobalBuffer.Used() >= s.cfg.GlobalBuffer.Limit()/2 {
		return 0
	}
	target := min(st.maxWindow, fastStartWindow)
	if target <= st.recvWindow {
		return 0
	}
	boost := uint32(target - st.recvWindow)
	st.recvWindow = target
	return boost
}

func (s *Session) canGrowWindow() bool {
	if s.bufferedBytes.Load() >= int64(s.cfg.MaxSessionBuffer)/2 {
		return false
	}
	if s.cfg.GlobalBuffer != nil && s.cfg.GlobalBuffer.Used() >= s.cfg.GlobalBuffer.Limit()*3/4 {
		return false
	}
	return true
}

func (s *Session) tryReserveBuffer(n int64) bool {
	if n <= 0 {
		return true
	}
	limit := int64(s.cfg.MaxSessionBuffer)
	for {
		cur := s.bufferedBytes.Load()
		if cur+n > limit {
			return false
		}
		if s.bufferedBytes.CompareAndSwap(cur, cur+n) {
			break
		}
	}
	if s.cfg.GlobalBuffer != nil && !s.cfg.GlobalBuffer.TryReserve(n) {
		s.bufferedBytes.Add(-n)
		return false
	}
	return true
}

func (s *Session) releaseBuffer(n int64) {
	if n <= 0 {
		return
	}
	s.bufferedBytes.Add(-n)
	if s.cfg.GlobalBuffer != nil {
		s.cfg.GlobalBuffer.Release(n)
	}
}

// stalledReadAfter is how long a stream may hold received data without reading any of it before
// it counts as stalled when a buffer is full. A client paced to its bitrate limit reads all the
// time, so a full window alone does not make it stalled.
const stalledReadAfter = 5 * time.Second

// makeRoom resets the stream that is holding up the full buffer so that n more bytes fit, and
// reports whether it reset one other than st. Stalled streams go first, then the largest holder.
// When the shared budget is full, the streams of every session on it are considered, so one
// tunnel's stalled clients never cost another tunnel its playing stream.
func (s *Session) makeRoom(st *Stream, n int64) bool {
	sessions := []*Session{s}
	if s.bufferedBytes.Load()+n <= int64(s.cfg.MaxSessionBuffer) {
		sessions = s.cfg.GlobalBuffer.sessions()
	}
	var victim *Stream
	var most int
	var mostStalled bool
	for _, session := range sessions {
		session.mu.Lock()
		streams := make([]*Stream, 0, len(session.streams))
		for _, other := range session.streams {
			streams = append(streams, other)
		}
		session.mu.Unlock()
		now := session.sinceStart()
		for _, other := range streams {
			other.mu.Lock()
			held := other.readLen
			stalled := time.Duration(now-other.lastReadNs) >= stalledReadAfter
			other.mu.Unlock()
			if other == st {
				held += int(n)
			}
			if held == 0 {
				continue
			}
			if victim == nil || (stalled && !mostStalled) || (stalled == mostStalled && held > most) {
				victim, most, mostStalled = other, held, stalled
			}
		}
	}
	if victim == nil || victim == st {
		return false
	}
	victim.session.resetStream(victim, ErrBufferLimit)
	return true
}

// resetStream drops a stream and everything it holds, and tells the peer.
func (s *Session) resetStream(st *Stream, cause error) {
	s.removeStream(st.id)
	st.forceClose(cause)
	s.enqueueControl(makeCloseFrame(st.id, closeFlagRST))
}

// OpenStream opens a new multiplexed stream to the peer. It never waits for the connection.
func (s *Session) OpenStream(ctx context.Context) (*Stream, error) {
	return s.OpenStreamFor(ctx, netip.AddrPort{})
}

// OpenStreamFor opens a stream that carries the connection of the client at viewer, whose
// address the peer is told. A peer that does not know about viewer addresses ignores it.
func (s *Session) OpenStreamFor(ctx context.Context, viewer netip.AddrPort) (*Stream, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	id := s.nextID.Add(2) - 2
	if id == 0 {
		return nil, ErrSessionClosed
	}
	initWin, maxWin := s.initStreamWindows()
	st := newStream(s, id, initWin, maxWin)
	st.viewer = viewer
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, ErrSessionClosed
	}
	if len(s.streams) >= s.cfg.MaxStreams {
		s.mu.Unlock()
		return nil, ErrMaxStreams
	}
	s.streams[id] = st
	boost := s.initialWindowBoostLocked(st)
	s.mu.Unlock()

	// Queued rather than written here, so a connection that has stopped taking writes cannot
	// hold the caller past its context. Data frames wait for the queue, so the opening is
	// always sent before anything written to the stream.
	var payload []byte
	if viewer.IsValid() {
		payload = []byte(viewer.String())
	}
	s.enqueueControl(makeControlFrame(FrameOpen, id, payload))
	if boost > 0 {
		s.enqueueControl(makeWindowUpdateFrame(id, boost))
	}
	return st, nil
}

// AcceptStream waits for and returns the next peer-initiated stream.
func (s *Session) AcceptStream() (*Stream, error) {
	if s.acceptCh == nil {
		<-s.done
		return nil, ErrSessionClosed
	}
	select {
	case st := <-s.acceptCh:
		return st, nil
	case <-s.done:
		return nil, ErrSessionClosed
	}
}

// Accept satisfies net.Listener by returning the next accepted stream as a net.Conn.
func (s *Session) Accept() (net.Conn, error) {
	return s.AcceptStream()
}

// Ping sends a keepalive ping with control-frame priority and waits for the matching pong, for no
// longer than ctx allows even when the connection has stopped taking writes.
func (s *Session) Ping(ctx context.Context) (time.Duration, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	start := time.Now()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return 0, ErrSessionClosed
	}
	s.pingSeq++
	seq := s.pingSeq
	ch := make(chan struct{})
	s.pings[seq] = ch
	s.mu.Unlock()

	var payload [8]byte
	binary.BigEndian.PutUint64(payload[:], seq)
	s.enqueueControl(makeControlFrame(FramePing, 0, payload[:]))
	select {
	case <-ch:
		return time.Since(start), nil
	case <-s.done:
		return 0, ErrSessionClosed
	case <-ctx.Done():
		s.mu.Lock()
		delete(s.pings, seq)
		s.mu.Unlock()
		return 0, ctx.Err()
	}
}

// Close shuts down the mux session and all active streams.
func (s *Session) Close() error {
	return s.shutdown(ErrSessionClosed, true)
}

func (s *Session) shutdown(cause error, sendGoAway bool) error {
	var err error
	s.closeOne.Do(func() {
		if sendGoAway {
			_ = s.conn.SetWriteDeadline(time.Now().Add(200 * time.Millisecond))
			_ = s.writeControlFrame(FrameGoAway, 0, nil)
		}
		s.mu.Lock()
		s.closed = true
		s.closeErr = cause
		streams := make([]*Stream, 0, len(s.streams))
		for _, st := range s.streams {
			streams = append(streams, st)
		}
		clear(s.streams)
		s.mu.Unlock()
		s.cfg.GlobalBuffer.detach(s)

		for _, st := range streams {
			st.forceClose(cause)
		}
		close(s.done)
		err = s.conn.Close()
	})
	return err
}

// sinceStart is monotonic nanoseconds since the session began.
func (s *Session) sinceStart() int64 { return int64(time.Since(s.startTime)) }

func (s *Session) markRecv() { s.lastRecvNs.Store(s.sinceStart()) }

func (s *Session) keepAliveLoop() {
	interval := s.cfg.KeepAliveInterval
	timer := time.NewTimer(interval)
	defer timer.Stop()
	for {
		select {
		case <-s.done:
			return
		case <-timer.C:
			nowNs := int64(time.Since(s.startTime))
			idle := time.Duration(nowNs - s.lastRecvNs.Load())
			if idle < interval {
				rem := interval - idle
				if rem <= 0 {
					rem = time.Millisecond
				}
				timer.Reset(rem)
				continue
			}
			pingStartNs := int64(time.Since(s.startTime))
			ctx, cancel := context.WithTimeout(context.Background(), s.cfg.KeepAliveTimeout)
			_, err := s.Ping(ctx)
			cancel()
			if err != nil {
				// Any frame received after initiating the ping proves session liveness even
				// if a pong was delayed behind peer traffic.
				if errors.Is(err, context.DeadlineExceeded) && s.lastRecvNs.Load() >= pingStartNs {
					rem := interval - time.Duration(int64(time.Since(s.startTime))-s.lastRecvNs.Load())
					if rem <= 0 {
						rem = interval
					}
					timer.Reset(rem)
					continue
				}
				_ = s.shutdown(err, false)
				return
			}
			timer.Reset(interval)
		}
	}
}

func (s *Session) getStream(id uint32) *Stream {
	s.mu.Lock()
	st := s.streams[id]
	s.mu.Unlock()
	return st
}

func (s *Session) removeStream(id uint32) {
	s.mu.Lock()
	delete(s.streams, id)
	s.mu.Unlock()
}
