package relayproto

import (
	"bytes"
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
	// DefaultStreamWindow is the initial per-stream flow-control receive window.
	DefaultStreamWindow = 256 * 1024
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
)

// MuxConfig configures a multiplexed relay tunnel session.
type MuxConfig struct {
	StreamWindow      int
	MaxStreams        int
	AcceptBacklog     int
	KeepAliveInterval time.Duration
	KeepAliveTimeout  time.Duration
}

func (c MuxConfig) withDefaults() MuxConfig {
	if c.StreamWindow <= 0 {
		c.StreamWindow = DefaultStreamWindow
	}
	if c.MaxStreams <= 0 {
		c.MaxStreams = DefaultMaxStreams
	}
	if c.AcceptBacklog <= 0 {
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
	typ      FrameType
	streamID uint32
	payload  []byte
}

// Session multiplexes bidirectional flow-controlled streams over a single net.Conn.
type Session struct {
	conn   net.Conn
	cfg    MuxConfig
	client bool // true for initiator (odd stream IDs), false for responder (even)

	nextID atomic.Uint32

	mu       sync.Mutex
	streams  map[uint32]*Stream
	closed   bool
	closeErr error
	pings    map[uint64]chan struct{}
	pingSeq  uint64

	acceptCh chan *Stream
	done     chan struct{}
	closeOne sync.Once

	writeMu    sync.Mutex
	ctrlMu     sync.Mutex
	ctrlQueue  []rawFrame
	ctrlNotify chan struct{}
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
	s := &Session{
		conn:       conn,
		cfg:        cfg,
		client:     client,
		streams:    make(map[uint32]*Stream),
		pings:      make(map[uint64]chan struct{}),
		acceptCh:   make(chan *Stream, cfg.AcceptBacklog),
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

// OpenStream opens a new multiplexed stream to the peer.
func (s *Session) OpenStream(ctx context.Context) (*Stream, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	id := s.nextID.Add(2) - 2
	if id == 0 {
		return nil, ErrSessionClosed
	}
	st := newStream(s, id, s.cfg.StreamWindow)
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
	s.mu.Unlock()

	if err := s.writeFrame(FrameOpen, id, nil); err != nil {
		s.removeStream(id)
		return nil, err
	}
	return st, nil
}

// AcceptStream waits for and returns the next peer-initiated stream.
func (s *Session) AcceptStream() (*Stream, error) {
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

// Ping sends a keepalive ping and waits for the matching pong.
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
	if err := s.writeFrame(FramePing, 0, payload[:]); err != nil {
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
			_ = s.writeFrame(FrameGoAway, 0, nil)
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

func (s *Session) keepAliveLoop() {
	ticker := time.NewTicker(s.cfg.KeepAliveInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.done:
			return
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(context.Background(), s.cfg.KeepAliveTimeout)
			_, err := s.Ping(ctx)
			cancel()
			if err != nil {
				_ = s.shutdown(err, false)
				return
			}
		}
	}
}

func (s *Session) enqueueControl(f rawFrame) {
	s.ctrlMu.Lock()
	if len(s.ctrlQueue) >= maxCtrlQueue {
		s.ctrlMu.Unlock()
		_ = s.shutdown(ErrProtocol, false)
		return
	}
	s.ctrlQueue = append(s.ctrlQueue, f)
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
				if err := s.writeFrame(f.typ, f.streamID, f.payload); err != nil {
					_ = s.shutdown(err, false)
					return
				}
			}
		}
	}
}

func (s *Session) writeFrame(typ FrameType, streamID uint32, payload []byte) error {
	if len(payload) > MaxFramePayload {
		return fmt.Errorf("%w: frame payload %d exceeds %d", ErrProtocol, len(payload), MaxFramePayload)
	}
	var hdr [FrameHeaderSize]byte
	hdr[0] = byte(typ)
	binary.BigEndian.PutUint32(hdr[1:5], streamID)
	binary.BigEndian.PutUint32(hdr[5:9], uint32(len(payload)))

	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.conn.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := s.conn.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

func (s *Session) readLoop() {
	var hdr [FrameHeaderSize]byte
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
		var payload []byte
		if length > 0 {
			payload = make([]byte, length)
			if _, err := io.ReadFull(s.conn, payload); err != nil {
				_ = s.shutdown(err, false)
				return
			}
		}
		if err := s.handleFrame(typ, streamID, payload); err != nil {
			_ = s.shutdown(err, false)
			return
		}
	}
}

func (s *Session) handleFrame(typ FrameType, streamID uint32, payload []byte) error {
	switch typ {
	case FrameOpen:
		return s.handleOpen(streamID)
	case FrameData:
		st := s.getStream(streamID)
		if st == nil {
			return nil
		}
		if err := st.pushData(payload); err != nil {
			s.removeStream(streamID)
			st.forceClose(err)
			s.enqueueControl(rawFrame{typ: FrameClose, streamID: streamID, payload: []byte{closeFlagRST}})
		}
		return nil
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
		cp := append([]byte(nil), payload...)
		s.enqueueControl(rawFrame{typ: FramePong, streamID: 0, payload: cp})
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
	st := newStream(s, streamID, s.cfg.StreamWindow)
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	if _, exists := s.streams[streamID]; exists || len(s.streams) >= s.cfg.MaxStreams {
		s.mu.Unlock()
		s.enqueueControl(rawFrame{typ: FrameClose, streamID: streamID, payload: []byte{closeFlagRST}})
		return nil
	}
	s.streams[streamID] = st
	s.mu.Unlock()

	select {
	case s.acceptCh <- st:
	default:
		s.removeStream(streamID)
		st.forceClose(ErrStreamReset)
		s.enqueueControl(rawFrame{typ: FrameClose, streamID: streamID, payload: []byte{closeFlagRST}})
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

// Stream is a single flow-controlled bidirectional byte stream over a Session.
// It implements net.Conn.
type Stream struct {
	session   *Session
	id        uint32
	maxWindow int

	mu            sync.Mutex
	readBuf       bytes.Buffer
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

func newStream(s *Session, id uint32, window int) *Stream {
	return &Stream{
		session:     s,
		id:          id,
		maxWindow:   window,
		sendWindow:  int64(window),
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

func (st *Stream) pushData(data []byte) error {
	st.mu.Lock()
	if st.localClosed {
		st.mu.Unlock()
		return nil
	}
	if st.readBuf.Len()+len(data) > st.maxWindow*2 {
		st.mu.Unlock()
		return ErrProtocol
	}
	st.readBuf.Write(data)
	st.mu.Unlock()
	st.signalRead()
	return nil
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
	st.mu.Unlock()
	st.signalRead()
	st.signalWrite()
}

func (st *Stream) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		st.mu.Lock()
		if st.readBuf.Len() > 0 {
			n, _ := st.readBuf.Read(p)
			st.unackedRead += n
			var credit uint32
			if st.unackedRead >= st.maxWindow/4 && !st.peerClosed && !st.localClosed {
				credit = uint32(st.unackedRead)
				st.unackedRead = 0
			}
			st.mu.Unlock()
			if credit > 0 {
				var buf [4]byte
				binary.BigEndian.PutUint32(buf[:], credit)
				st.session.enqueueControl(rawFrame{typ: FrameWindowUpdate, streamID: st.id, payload: buf[:]})
			}
			return n, nil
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

			if err := st.session.writeFrame(FrameData, st.id, p[written:written+chunk]); err != nil {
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
	st.mu.Unlock()

	if peerClosed {
		st.session.removeStream(st.id)
	}
	st.session.enqueueControl(rawFrame{typ: FrameClose, streamID: st.id, payload: []byte{closeFlagFIN}})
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
