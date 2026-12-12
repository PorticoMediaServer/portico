package relayproto

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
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
)

// BufferBudget tracks and bounds total unread stream buffer bytes across one or more sessions.
type BufferBudget struct {
	limit int64
	used  atomic.Int64
}

// NewBufferBudget returns a BufferBudget enforcing limitBytes across all attached sessions.
// A non-positive limitBytes returns nil (unlimited).
func NewBufferBudget(limitBytes int64) *BufferBudget {
	if limitBytes <= 0 {
		return nil
	}
	return &BufferBudget{limit: limitBytes}
}

// Limit returns the budget's maximum byte capacity.
func (b *BufferBudget) Limit() int64 {
	if b == nil {
		return 0
	}
	return b.limit
}

// Used returns the currently reserved bytes across all sessions sharing this budget.
func (b *BufferBudget) Used() int64 {
	if b == nil {
		return 0
	}
	return b.used.Load()
}

// TryReserve atomically reserves n bytes if doing so stays within the budget limit.
func (b *BufferBudget) TryReserve(n int64) bool {
	if b == nil || n <= 0 {
		return true
	}
	for {
		cur := b.used.Load()
		if cur+n > b.limit {
			return false
		}
		if b.used.CompareAndSwap(cur, cur+n) {
			return true
		}
	}
}

// Release returns n previously reserved bytes back to the budget.
func (b *BufferBudget) Release(n int64) {
	if b == nil || n <= 0 {
		return
	}
	for {
		cur := b.used.Load()
		next := cur - n
		if next < 0 {
			next = 0
		}
		if b.used.CompareAndSwap(cur, next) {
			return
		}
	}
}

// Fixed-size buffer pools eliminate per-frame heap allocations without ever retaining
// oversized buffers or incurring interface boxing allocations on Put.
var (
	writeBufPool = sync.Pool{
		New: func() any { return new([FrameHeaderSize + MaxFramePayload]byte) },
	}
	ctrlWriteBufPool = sync.Pool{
		New: func() any { return new([FrameHeaderSize + MaxPingPayload]byte) },
	}
	largePayloadPool = sync.Pool{
		New: func() any { return new([MaxFramePayload]byte) },
	}
	smallPayloadPool = sync.Pool{
		New: func() any { return new([smallChunkSize]byte) },
	}
)

func getWriteBuf() *[FrameHeaderSize + MaxFramePayload]byte {
	return writeBufPool.Get().(*[FrameHeaderSize + MaxFramePayload]byte)
}

func putWriteBuf(b *[FrameHeaderSize + MaxFramePayload]byte) {
	writeBufPool.Put(b)
}

func getCtrlWriteBuf() *[FrameHeaderSize + MaxPingPayload]byte {
	return ctrlWriteBufPool.Get().(*[FrameHeaderSize + MaxPingPayload]byte)
}

func putCtrlWriteBuf(b *[FrameHeaderSize + MaxPingPayload]byte) {
	ctrlWriteBufPool.Put(b)
}

func getLargePayloadBuf() *[MaxFramePayload]byte {
	return largePayloadPool.Get().(*[MaxFramePayload]byte)
}

func putLargePayloadBuf(b *[MaxFramePayload]byte) {
	largePayloadPool.Put(b)
}

func getSmallPayloadBuf() *[smallChunkSize]byte {
	return smallPayloadPool.Get().(*[smallChunkSize]byte)
}

func putSmallPayloadBuf(b *[smallChunkSize]byte) {
	smallPayloadPool.Put(b)
}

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

type rawFrame struct {
	typ       FrameType
	streamID  uint32
	inlineLen uint8
	inline    [8]byte
	extra     []byte
}

func (f *rawFrame) payload() []byte {
	if f.extra != nil {
		return f.extra
	}
	if f.inlineLen > 0 {
		return f.inline[:f.inlineLen]
	}
	return nil
}

func makeWindowUpdateFrame(streamID, delta uint32) rawFrame {
	f := rawFrame{typ: FrameWindowUpdate, streamID: streamID, inlineLen: 4}
	binary.BigEndian.PutUint32(f.inline[:4], delta)
	return f
}

func makeCloseFrame(streamID uint32, flag uint8) rawFrame {
	f := rawFrame{typ: FrameClose, streamID: streamID, inlineLen: 1}
	f.inline[0] = flag
	return f
}

func makeControlFrame(typ FrameType, streamID uint32, payload []byte) rawFrame {
	f := rawFrame{typ: typ, streamID: streamID}
	if len(payload) <= len(f.inline) {
		f.inlineLen = uint8(len(payload))
		copy(f.inline[:], payload)
	} else {
		f.extra = append([]byte(nil), payload...)
	}
	return f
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

// OpenStream opens a new multiplexed stream to the peer.
func (s *Session) OpenStream(ctx context.Context) (*Stream, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	id := s.nextID.Add(2) - 2
	if id == 0 {
		return nil, ErrSessionClosed
	}
	initWin, maxWin := s.initStreamWindows()
	st := newStream(s, id, initWin, maxWin)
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

	if err := s.writeControlFrame(FrameOpen, id, nil); err != nil {
		s.removeStream(id)
		return nil, err
	}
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

// Ping sends a keepalive ping with control-frame priority and waits for the matching pong.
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
	if err := s.writeControlFrame(FramePing, 0, payload[:]); err != nil {
		s.mu.Lock()
		delete(s.pings, seq)
		s.mu.Unlock()
		return 0, err
	}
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

		for _, st := range streams {
			st.forceClose(cause)
		}
		close(s.done)
		err = s.conn.Close()
	})
	return err
}

func (s *Session) markRecv() {
	s.lastRecvNs.Store(int64(time.Since(s.startTime)))
}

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

func (s *Session) incCtrlActiveLocked() {
	s.ctrlActive++
	s.ctrlPending.Add(1)
}

func (s *Session) decCtrlActiveLocked() {
	s.ctrlActive--
	s.ctrlPending.Add(-1)
	if s.ctrlActive == 0 && s.ctrlDrained != nil {
		close(s.ctrlDrained)
		s.ctrlDrained = nil
	}
}

func (s *Session) beginControl() {
	s.ctrlMu.Lock()
	s.incCtrlActiveLocked()
	s.ctrlMu.Unlock()
}

func (s *Session) endControl() {
	s.ctrlMu.Lock()
	s.decCtrlActiveLocked()
	s.ctrlMu.Unlock()
}

func (s *Session) waitControlDrained() error {
	for s.ctrlPending.Load() > 0 {
		s.ctrlMu.Lock()
		if s.ctrlActive == 0 {
			s.ctrlMu.Unlock()
			return nil
		}
		if s.ctrlDrained == nil {
			s.ctrlDrained = make(chan struct{})
		}
		drained := s.ctrlDrained
		s.ctrlMu.Unlock()
		select {
		case <-drained:
		case <-s.done:
			return ErrSessionClosed
		}
	}
	return nil
}

func (s *Session) enqueueControl(f rawFrame) {
	s.ctrlMu.Lock()
	if len(s.ctrlQueue) >= maxCtrlQueue {
		s.ctrlMu.Unlock()
		_ = s.shutdown(ErrProtocol, false)
		return
	}
	s.ctrlQueue = append(s.ctrlQueue, f)
	s.incCtrlActiveLocked()
	s.ctrlMu.Unlock()
	select {
	case s.ctrlNotify <- struct{}{}:
	default:
	}
}

func (s *Session) ctrlLoop() {
	for {
		select {
		case <-s.done:
			return
		case <-s.ctrlNotify:
			for {
				s.ctrlMu.Lock()
				if len(s.ctrlQueue) == 0 {
					s.ctrlMu.Unlock()
					break
				}
				f := s.ctrlQueue[0]
				s.ctrlQueue[0] = rawFrame{}
				s.ctrlQueue = s.ctrlQueue[1:]
				if len(s.ctrlQueue) == 0 {
					s.ctrlQueue = s.ctrlQueue[:0]
				}
				s.ctrlMu.Unlock()

				err := s.writeFrameRaw(f.typ, f.streamID, f.payload())

				s.ctrlMu.Lock()
				s.decCtrlActiveLocked()
				s.ctrlMu.Unlock()

				if err != nil {
					_ = s.shutdown(err, false)
					return
				}
			}
		}
	}
}

// writeFrame writes a single mux frame with header and payload combined into one conn.Write.
// Control frames take priority over FrameData.
func (s *Session) writeFrame(typ FrameType, streamID uint32, payload []byte) error {
	if typ == FrameData {
		return s.writeDataFrame(streamID, payload)
	}
	return s.writeControlFrame(typ, streamID, payload)
}

func (s *Session) writeControlFrame(typ FrameType, streamID uint32, payload []byte) error {
	s.beginControl()
	defer s.endControl()
	return s.writeFrameRaw(typ, streamID, payload)
}

func (s *Session) writeDataFrame(streamID uint32, payload []byte) error {
	if len(payload) > MaxFramePayload {
		return fmt.Errorf("%w: frame payload %d exceeds %d", ErrProtocol, len(payload), MaxFramePayload)
	}

	s.dataWriteMu.Lock()
	defer s.dataWriteMu.Unlock()

	if err := s.waitControlDrained(); err != nil {
		return err
	}
	return s.writeFrameRaw(FrameData, streamID, payload)
}

func (s *Session) writeFrameRaw(typ FrameType, streamID uint32, payload []byte) error {
	if len(payload) > MaxFramePayload {
		return fmt.Errorf("%w: frame payload %d exceeds %d", ErrProtocol, len(payload), MaxFramePayload)
	}
	n := FrameHeaderSize + len(payload)
	if n <= FrameHeaderSize+MaxPingPayload {
		bp := getCtrlWriteBuf()
		buf := bp[:n]
		buf[0] = byte(typ)
		binary.BigEndian.PutUint32(buf[1:5], streamID)
		binary.BigEndian.PutUint32(buf[5:9], uint32(len(payload)))
		if len(payload) > 0 {
			copy(buf[FrameHeaderSize:], payload)
		}
		s.writeMu.Lock()
		_, err := s.conn.Write(buf)
		s.writeMu.Unlock()
		putCtrlWriteBuf(bp)
		return err
	}

	bp := getWriteBuf()
	buf := bp[:n]
	buf[0] = byte(typ)
	binary.BigEndian.PutUint32(buf[1:5], streamID)
	binary.BigEndian.PutUint32(buf[5:9], uint32(len(payload)))
	copy(buf[FrameHeaderSize:], payload)

	s.writeMu.Lock()
	_, err := s.conn.Write(buf)
	s.writeMu.Unlock()
	putWriteBuf(bp)
	return err
}

func (s *Session) readLoop() {
	var hdr [FrameHeaderSize]byte
	var ctrlScratch [MaxPingPayload]byte
	for {
		if _, err := io.ReadFull(s.conn, hdr[:]); err != nil {
			_ = s.shutdown(err, false)
			return
		}
		typ := FrameType(hdr[0])
		streamID := binary.BigEndian.Uint32(hdr[1:5])
		length := binary.BigEndian.Uint32(hdr[5:9])
		if length > MaxFramePayload {
			_ = s.shutdown(ErrProtocol, false)
			return
		}
		if typ == FrameData {
			if length == 0 {
				s.markRecv()
				continue
			}
			var chunk dataChunk
			var payload []byte
			if length <= smallChunkSize {
				sp := getSmallPayloadBuf()
				payload = sp[:length]
				chunk = dataChunk{small: sp, end: int(length)}
			} else {
				lp := getLargePayloadBuf()
				payload = lp[:length]
				chunk = dataChunk{large: lp, end: int(length)}
			}
			if _, err := io.ReadFull(s.conn, payload); err != nil {
				chunk.release()
				_ = s.shutdown(err, false)
				return
			}
			s.markRecv()
			st := s.getStream(streamID)
			if st == nil {
				chunk.release()
				continue
			}
			if err := st.pushChunk(chunk); err != nil {
				s.removeStream(streamID)
				st.forceClose(err)
				s.enqueueControl(makeCloseFrame(streamID, closeFlagRST))
			}
			continue
		}

		var payload []byte
		var largeScratch *[MaxFramePayload]byte
		if length > 0 {
			if length <= uint32(len(ctrlScratch)) {
				payload = ctrlScratch[:length]
			} else {
				largeScratch = getLargePayloadBuf()
				payload = largeScratch[:length]
			}
			if _, err := io.ReadFull(s.conn, payload); err != nil {
				if largeScratch != nil {
					putLargePayloadBuf(largeScratch)
				}
				_ = s.shutdown(err, false)
				return
			}
		}
		s.markRecv()
		err := s.handleControlFrame(typ, streamID, payload)
		if largeScratch != nil {
			putLargePayloadBuf(largeScratch)
		}
		if err != nil {
			_ = s.shutdown(err, false)
			return
		}
	}
}

func (s *Session) handleControlFrame(typ FrameType, streamID uint32, payload []byte) error {
	switch typ {
	case FrameOpen:
		return s.handleOpen(streamID)
	case FrameWindowUpdate:
		if len(payload) != 4 {
			return ErrProtocol
		}
		delta := binary.BigEndian.Uint32(payload)
		if delta == 0 {
			return ErrProtocol
		}
		if st := s.getStream(streamID); st != nil {
			if err := st.addSendWindow(int64(delta)); err != nil {
				return err
			}
		}
		return nil
	case FrameClose:
		rst := len(payload) > 0 && payload[0] == closeFlagRST
		if st := s.getStream(streamID); st != nil {
			st.handlePeerClose(rst)
		}
		return nil
	case FramePing:
		if len(payload) > MaxPingPayload {
			return ErrProtocol
		}
		s.enqueueControl(makeControlFrame(FramePong, 0, payload))
		return nil
	case FramePong:
		if len(payload) == 8 {
			seq := binary.BigEndian.Uint64(payload)
			s.mu.Lock()
			if ch, ok := s.pings[seq]; ok {
				delete(s.pings, seq)
				close(ch)
			}
			s.mu.Unlock()
		}
		return nil
	case FrameGoAway:
		return ErrSessionClosed
	default:
		return ErrProtocol
	}
}

func (s *Session) handleOpen(streamID uint32) error {
	// Clients initiate odd stream IDs and servers initiate even stream IDs; reject peers
	// attempting to open stream IDs from the local parity space (which would collide with nextID).
	if streamID == 0 || (streamID%2 == 1) == s.client {
		return ErrProtocol
	}
	if s.acceptCh == nil {
		s.enqueueControl(makeCloseFrame(streamID, closeFlagRST))
		return nil
	}
	initWin, maxWin := s.initStreamWindows()
	st := newStream(s, streamID, initWin, maxWin)
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	if _, exists := s.streams[streamID]; exists || len(s.streams) >= s.cfg.MaxStreams {
		s.mu.Unlock()
		s.enqueueControl(makeCloseFrame(streamID, closeFlagRST))
		return nil
	}
	s.streams[streamID] = st
	boost := s.initialWindowBoostLocked(st)
	s.mu.Unlock()

	select {
	case s.acceptCh <- st:
		if boost > 0 {
			s.enqueueControl(makeWindowUpdateFrame(streamID, boost))
		}
	default:
		s.removeStream(streamID)
		st.forceClose(ErrStreamReset)
		s.enqueueControl(makeCloseFrame(streamID, closeFlagRST))
	}
	return nil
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

type dataChunk struct {
	large *[MaxFramePayload]byte
	small *[smallChunkSize]byte
	off   int
	end   int
}

func (c *dataChunk) cap() int {
	if c.large != nil {
		return MaxFramePayload
	}
	if c.small != nil {
		return smallChunkSize
	}
	return 0
}

func (c *dataChunk) avail() int { return c.cap() - c.end }

func (c *dataChunk) bytes() []byte {
	if c.large != nil {
		return c.large[c.off:c.end]
	}
	if c.small != nil {
		return c.small[c.off:c.end]
	}
	return nil
}

func (c *dataChunk) appendBytes(p []byte) {
	if c.large != nil {
		copy(c.large[c.end:], p)
	} else {
		copy(c.small[c.end:], p)
	}
	c.end += len(p)
}

func (c *dataChunk) release() {
	if c.large != nil {
		putLargePayloadBuf(c.large)
		c.large = nil
	} else if c.small != nil {
		putSmallPayloadBuf(c.small)
		c.small = nil
	}
	c.off = 0
	c.end = 0
}

type chunkQueue struct {
	items []dataChunk
	head  int
	count int
}

func (q *chunkQueue) len() int { return q.count }

func (q *chunkQueue) front() *dataChunk {
	return &q.items[q.head]
}

func (q *chunkQueue) back() *dataChunk {
	return &q.items[(q.head+q.count-1)%len(q.items)]
}

func (q *chunkQueue) push(c dataChunk) {
	if q.count == len(q.items) {
		newCap := len(q.items) * 2
		if newCap == 0 {
			newCap = 8
		}
		grown := make([]dataChunk, newCap)
		if q.count > 0 {
			first := copy(grown, q.items[q.head:])
			copy(grown[first:], q.items[:q.head])
		}
		q.items = grown
		q.head = 0
	}
	q.items[(q.head+q.count)%len(q.items)] = c
	q.count++
}

func (q *chunkQueue) pop() dataChunk {
	c := q.items[q.head]
	q.items[q.head] = dataChunk{}
	q.head = (q.head + 1) % len(q.items)
	q.count--
	if q.count == 0 {
		q.head = 0
		if len(q.items) > 32 {
			q.items = nil
		}
	}
	return c
}

// Stream is a single flow-controlled bidirectional byte stream over a Session.
// It implements net.Conn.
type Stream struct {
	session   *Session
	id        uint32
	maxWindow int

	mu            sync.Mutex
	chunks        chunkQueue
	readLen       int
	recvWindow    int
	unackedRead   int
	sendWindow    int64
	peerClosed    bool
	peerReset     bool
	localClosed   bool
	closeErr      error
	readDeadline  time.Time
	writeDeadline time.Time

	readNotify  chan struct{}
	writeNotify chan struct{}
}

func newStream(s *Session, id uint32, initWindow, maxWindow int) *Stream {
	return &Stream{
		session:     s,
		id:          id,
		maxWindow:   maxWindow,
		recvWindow:  initWindow,
		sendWindow:  int64(initWindow),
		readNotify:  make(chan struct{}, 1),
		writeNotify: make(chan struct{}, 1),
	}
}

// ID returns the stream's numeric identifier within the session.
func (st *Stream) ID() uint32 { return st.id }

func (st *Stream) signalRead() {
	select {
	case st.readNotify <- struct{}{}:
	default:
	}
}

func (st *Stream) signalWrite() {
	select {
	case st.writeNotify <- struct{}{}:
	default:
	}
}

func (st *Stream) pushChunk(c dataChunk) error {
	n := c.end - c.off
	if n == 0 {
		c.release()
		return nil
	}
	st.mu.Lock()
	if st.localClosed {
		st.mu.Unlock()
		c.release()
		return nil
	}
	streamLimit := st.recvWindow * 2
	if st.recvWindow > initialStreamWindow {
		streamLimit = st.recvWindow + MaxFramePayload
	}
	if st.readLen+n > streamLimit {
		st.mu.Unlock()
		c.release()
		return ErrProtocol
	}
	if !st.session.tryReserveBuffer(int64(n)) {
		st.mu.Unlock()
		c.release()
		return ErrBufferLimit
	}
	if st.chunks.len() > 0 {
		tail := st.chunks.back()
		if tail.avail() >= n {
			tail.appendBytes(c.bytes())
			st.readLen += n
			st.mu.Unlock()
			c.release()
			st.signalRead()
			return nil
		}
	}
	st.chunks.push(c)
	st.readLen += n
	st.mu.Unlock()
	st.signalRead()
	return nil
}

func (st *Stream) clearChunksLocked() (int, []dataChunk) {
	dropped := st.readLen
	st.readLen = 0
	if st.chunks.len() == 0 {
		return dropped, nil
	}
	toRelease := make([]dataChunk, 0, st.chunks.len())
	for st.chunks.len() > 0 {
		toRelease = append(toRelease, st.chunks.pop())
	}
	return dropped, toRelease
}

func (st *Stream) releaseDetachedChunks(dropped int, chunks []dataChunk) {
	for i := range chunks {
		chunks[i].release()
	}
	if dropped > 0 {
		st.session.releaseBuffer(int64(dropped))
	}
}

func (st *Stream) addSendWindow(delta int64) error {
	if delta <= 0 {
		return ErrProtocol
	}
	st.mu.Lock()
	if delta > maxSendWindow-st.sendWindow {
		st.mu.Unlock()
		return ErrProtocol
	}
	st.sendWindow += delta
	st.mu.Unlock()
	st.signalWrite()
	return nil
}

func (st *Stream) handlePeerClose(reset bool) {
	st.mu.Lock()
	st.peerClosed = true
	if reset {
		st.peerReset = true
		if st.closeErr == nil {
			st.closeErr = ErrStreamReset
		}
	}
	bothClosed := st.localClosed
	st.mu.Unlock()
	if bothClosed {
		st.session.removeStream(st.id)
	}
	st.signalRead()
	st.signalWrite()
}

func (st *Stream) forceClose(err error) {
	st.mu.Lock()
	st.localClosed = true
	st.peerClosed = true
	if st.closeErr == nil {
		st.closeErr = err
	}
	dropped, chunks := st.clearChunksLocked()
	st.mu.Unlock()
	st.releaseDetachedChunks(dropped, chunks)
	st.signalRead()
	st.signalWrite()
}

func (st *Stream) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		st.mu.Lock()
		if st.readLen > 0 {
			var freed [8]dataChunk
			freedCount := 0
			var extraFreed []dataChunk
			copied := 0
			for copied < len(p) && st.chunks.len() > 0 {
				front := st.chunks.front()
				n := copy(p[copied:], front.bytes())
				front.off += n
				copied += n
				if front.off == front.end {
					doneChunk := st.chunks.pop()
					if freedCount < len(freed) {
						freed[freedCount] = doneChunk
						freedCount++
					} else {
						extraFreed = append(extraFreed, doneChunk)
					}
				}
			}
			st.readLen -= copied
			st.unackedRead += copied
			var credit uint32
			if !st.peerClosed && !st.localClosed {
				thresh := min(st.recvWindow/4, maxWindowUpdateThreshold)
				if thresh < 1 {
					thresh = 1
				}
				if st.unackedRead >= thresh {
					credit = uint32(st.unackedRead)
					st.unackedRead = 0
					if st.recvWindow < st.maxWindow && st.session.canGrowWindow() {
						nextWin := min(st.recvWindow*2, st.maxWindow)
						grow := nextWin - st.recvWindow
						st.recvWindow = nextWin
						credit += uint32(grow)
					}
				}
			}
			st.mu.Unlock()

			for i := range freedCount {
				freed[i].release()
			}
			for i := range extraFreed {
				extraFreed[i].release()
			}
			st.session.releaseBuffer(int64(copied))
			if credit > 0 {
				st.session.enqueueControl(makeWindowUpdateFrame(st.id, credit))
			}
			return copied, nil
		}
		if st.peerReset {
			err := st.closeErr
			st.mu.Unlock()
			if err == nil {
				err = ErrStreamReset
			}
			return 0, err
		}
		if st.peerClosed {
			st.mu.Unlock()
			return 0, io.EOF
		}
		if st.localClosed {
			err := st.closeErr
			st.mu.Unlock()
			if err == nil {
				err = net.ErrClosed
			}
			return 0, err
		}
		deadline := st.readDeadline
		st.mu.Unlock()

		var timer *time.Timer
		var timeoutCh <-chan time.Time
		if !deadline.IsZero() {
			rem := time.Until(deadline)
			if rem <= 0 {
				return 0, timeoutError{}
			}
			timer = time.NewTimer(rem)
			timeoutCh = timer.C
		}
		select {
		case <-st.readNotify:
			if timer != nil {
				timer.Stop()
			}
		case <-st.session.done:
			if timer != nil {
				timer.Stop()
			}
			return 0, io.EOF
		case <-timeoutCh:
			return 0, timeoutError{}
		}
	}
}

func (st *Stream) Write(p []byte) (int, error) {
	written := 0
	for written < len(p) {
		st.mu.Lock()
		if st.localClosed {
			err := st.closeErr
			st.mu.Unlock()
			if err == nil {
				err = net.ErrClosed
			}
			return written, err
		}
		if st.peerReset {
			err := st.closeErr
			st.mu.Unlock()
			if err == nil {
				err = ErrStreamReset
			}
			return written, err
		}
		avail := st.sendWindow
		deadline := st.writeDeadline
		if avail > 0 {
			chunk := len(p) - written
			if int64(chunk) > avail {
				chunk = int(avail)
			}
			if chunk > MaxFramePayload {
				chunk = MaxFramePayload
			}
			st.sendWindow -= int64(chunk)
			st.mu.Unlock()

			if err := st.session.writeDataFrame(st.id, p[written:written+chunk]); err != nil {
				return written, err
			}
			written += chunk
			continue
		}
		st.mu.Unlock()

		var timer *time.Timer
		var timeoutCh <-chan time.Time
		if !deadline.IsZero() {
			rem := time.Until(deadline)
			if rem <= 0 {
				return written, timeoutError{}
			}
			timer = time.NewTimer(rem)
			timeoutCh = timer.C
		}
		select {
		case <-st.writeNotify:
			if timer != nil {
				timer.Stop()
			}
		case <-st.session.done:
			if timer != nil {
				timer.Stop()
			}
			return written, ErrSessionClosed
		case <-timeoutCh:
			return written, timeoutError{}
		}
	}
	return written, nil
}

// Close closes this stream and notifies the peer.
func (st *Stream) Close() error {
	st.mu.Lock()
	if st.localClosed {
		st.mu.Unlock()
		return nil
	}
	st.localClosed = true
	if st.closeErr == nil {
		st.closeErr = net.ErrClosed
	}
	peerClosed := st.peerClosed
	dropped, chunks := st.clearChunksLocked()
	st.mu.Unlock()

	st.releaseDetachedChunks(dropped, chunks)
	if peerClosed {
		st.session.removeStream(st.id)
	}
	st.session.enqueueControl(makeCloseFrame(st.id, closeFlagFIN))
	st.signalRead()
	st.signalWrite()
	return nil
}

func (st *Stream) LocalAddr() net.Addr  { return st.session.conn.LocalAddr() }
func (st *Stream) RemoteAddr() net.Addr { return st.session.conn.RemoteAddr() }

func (st *Stream) SetDeadline(t time.Time) error {
	st.mu.Lock()
	st.readDeadline = t
	st.writeDeadline = t
	st.mu.Unlock()
	st.signalRead()
	st.signalWrite()
	return nil
}

func (st *Stream) SetReadDeadline(t time.Time) error {
	st.mu.Lock()
	st.readDeadline = t
	st.mu.Unlock()
	st.signalRead()
	return nil
}

func (st *Stream) SetWriteDeadline(t time.Time) error {
	st.mu.Lock()
	st.writeDeadline = t
	st.mu.Unlock()
	st.signalWrite()
	return nil
}

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }
