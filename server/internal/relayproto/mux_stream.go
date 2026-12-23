package relayproto

import (
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"time"
)

// Stream is a single flow-controlled bidirectional byte stream over a Session.
// It implements net.Conn.
type Stream struct {
	session   *Session
	id        uint32
	maxWindow int
	// viewer is the address of the client whose connection this stream carries, as the peer
	// named it when it opened the stream. It is invalid when the peer named none.
	viewer netip.AddrPort

	mu             sync.Mutex
	chunks         chunkQueue
	readLen        int
	recvWindow     int
	unackedRead    int
	sendWindow     int64
	peerClosed     bool
	peerReset      bool
	localClosed    bool
	inflightWrites int
	pendingFIN     bool
	closeErr       error
	readDeadline   time.Time
	writeDeadline  time.Time
	lastReadNs     int64 // session time of the last Read that took data, or of the opening

	readNotify  chan struct{}
	writeNotify chan struct{}
}

func newStream(s *Session, id uint32, initWindow, maxWindow int) *Stream {
	return &Stream{
		session:     s,
		id:          id,
		maxWindow:   maxWindow,
		recvWindow:  initWindow,
		lastReadNs:  s.sinceStart(),
		sendWindow:  int64(initWindow),
		readNotify:  make(chan struct{}, 1),
		writeNotify: make(chan struct{}, 1),
	}
}

// ID returns the stream's numeric identifier within the session.
func (st *Stream) ID() uint32 { return st.id }

// ViewerAddr returns the address of the client this stream carries, as named by the peer that
// opened it. It is invalid when the peer named none.
func (st *Stream) ViewerAddr() netip.AddrPort { return st.viewer }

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

// pushChunk buffers received data. When there is no room for it, the stream that is holding the
// most without reading it is reset to make some, whoever sent last; only when there is no such
// stream does this one fail.
func (st *Stream) pushChunk(c dataChunk) error {
	n := c.end - c.off
	err := st.tryPushChunk(c)
	if errors.Is(err, ErrBufferLimit) && st.session.makeRoom(st, int64(n)) {
		err = st.tryPushChunk(c)
	}
	if errors.Is(err, ErrBufferLimit) {
		c.release()
	}
	return err
}

// tryPushChunk takes ownership of c except when it returns ErrBufferLimit.
func (st *Stream) tryPushChunk(c dataChunk) error {
	n := c.end - c.off
	if n == 0 {
		c.release()
		return nil
	}
	st.mu.Lock()
	if st.localClosed {
		// Nothing here will ever read this or return the window it used, so a peer still
		// sending is told to stop. A FIN still waiting behind a write is left to say so
		// itself: a reset sent ahead of it would cut that write short for the peer.
		finSent := !st.pendingFIN
		st.mu.Unlock()
		c.release()
		if finSent {
			return errLocallyClosed
		}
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
	// A reset after the peer's FIN only answers data that crossed it: everything the peer sent
	// had already arrived, so reads still end in EOF.
	reset = reset && !st.peerClosed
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
	st.pendingFIN = false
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
			st.lastReadNs = st.session.sinceStart()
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
		if st.peerClosed {
			// A close ends both directions: the peer dropped its buffers and will never
			// return the window, so waiting for more would never end.
			st.mu.Unlock()
			return written, ErrStreamClosed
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
			st.inflightWrites++
			st.mu.Unlock()

			err := st.session.writeDataFrame(st.id, p[written:written+chunk])

			st.mu.Lock()
			st.inflightWrites--
			sendFIN := st.inflightWrites == 0 && st.pendingFIN
			if sendFIN {
				st.pendingFIN = false
			}
			st.mu.Unlock()
			if sendFIN {
				st.session.enqueueControl(makeCloseFrame(st.id, closeFlagFIN))
			}

			if err != nil {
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
	sendFIN := st.inflightWrites == 0
	if !sendFIN {
		st.pendingFIN = true
	}
	peerClosed := st.peerClosed
	dropped, chunks := st.clearChunksLocked()
	st.mu.Unlock()

	st.releaseDetachedChunks(dropped, chunks)
	if peerClosed {
		st.session.removeStream(st.id)
	}
	if sendFIN {
		st.session.enqueueControl(makeCloseFrame(st.id, closeFlagFIN))
	}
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
