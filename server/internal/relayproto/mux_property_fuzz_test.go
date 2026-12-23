package relayproto

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math/rand/v2"
	"net"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type modelDir struct {
	sent   bytes.Buffer
	recv   bytes.Buffer
	closed bool
	eof    bool
	reset  bool
}

type asyncWriteResult struct {
	data []byte
	n    int
	err  error
}

type modelStreamPair struct {
	id         uint32
	a          *Stream // opener
	b          *Stream // acceptor
	aSess      *Session
	bSess      *Session
	aToB       modelDir
	bToA       modelDir
	aClosed    bool // a.Close() called (drops unread b->a locally)
	bClosed    bool // b.Close() called (drops unread a->b locally)
	peerReset  bool
	asyncWrite chan asyncWriteResult
}

func waitSessionCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		runtime.Gosched()
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func isTimeoutErr(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func readAvailable(t *testing.T, st *Stream, wantAtLeast int, maxBytes int) ([]byte, error) {
	t.Helper()
	if maxBytes < 1 {
		maxBytes = 1
	}
	buf := make([]byte, maxBytes)
	if wantAtLeast > 0 {
		_ = st.SetReadDeadline(time.Now().Add(3 * time.Second))
	} else {
		_ = st.SetReadDeadline(time.Now().Add(2 * time.Millisecond))
	}
	n, err := st.Read(buf)
	_ = st.SetReadDeadline(time.Time{})
	return buf[:n], err
}

func drainUntilLen(t *testing.T, st *Stream, dir *modelDir, target int) {
	t.Helper()
	_ = st.SetReadDeadline(time.Now().Add(3 * time.Second))
	defer st.SetReadDeadline(time.Time{})

	buf := make([]byte, 8192)
	for dir.recv.Len() < target && !dir.eof {
		n, err := st.Read(buf)
		if n > 0 {
			dir.recv.Write(buf[:n])
		}
		if err == nil {
			continue
		}
		if errors.Is(err, io.EOF) {
			dir.eof = true
			return
		}
		if errors.Is(err, ErrStreamReset) || errors.Is(err, net.ErrClosed) || errors.Is(err, ErrSessionClosed) {
			dir.reset = true
			dir.eof = true
			return
		}
		t.Fatalf("unexpected read while draining stream %d to %d bytes (at %d): %v",
			st.ID(), target, dir.recv.Len(), err)
	}
}

func drainToEOF(t *testing.T, st *Stream, dir *modelDir, allowReset bool) {
	t.Helper()
	_ = st.SetReadDeadline(time.Now().Add(3 * time.Second))
	defer st.SetReadDeadline(time.Time{})

	buf := make([]byte, 8192)
	for !dir.eof {
		n, err := st.Read(buf)
		if n > 0 {
			dir.recv.Write(buf[:n])
		}
		if err == nil {
			continue
		}
		if errors.Is(err, io.EOF) {
			dir.eof = true
			return
		}
		if errors.Is(err, ErrStreamReset) || errors.Is(err, net.ErrClosed) || errors.Is(err, ErrSessionClosed) {
			dir.reset = true
			dir.eof = true
			return
		}
		if allowReset && isTimeoutErr(err) {
			dir.reset = true
			dir.eof = true
			return
		}
		t.Fatalf("unexpected drain EOF error on stream %d: %v", st.ID(), err)
	}
}

func verifyPairInvariants(t *testing.T, p *modelStreamPair) {
	t.Helper()
	checkDir := func(label string, dir *modelDir, receiverClosedEarly bool) {
		sent := dir.sent.Bytes()
		recv := dir.recv.Bytes()
		if p.peerReset || dir.reset || receiverClosedEarly {
			if !bytes.HasPrefix(sent, recv) {
				t.Fatalf("stream %d (%s) prefix mismatch: got %d bytes, sent %d bytes",
					p.id, label, len(recv), len(sent))
			}
			return
		}
		if !bytes.Equal(recv, sent) {
			t.Fatalf("stream %d (%s) lossless mismatch: got %d bytes, want %d bytes",
				p.id, label, len(recv), len(sent))
		}
	}
	checkDir("a->b", &p.aToB, p.bClosed && !p.aToB.eof)
	checkDir("b->a", &p.bToA, p.aClosed && !p.bToA.eof)
}

func TestMuxStatefulModelProperty(t *testing.T) {
	const numSeeds = 6
	const stepsPerSeed = 65

	for seedIdx := range uint64(numSeeds) {
		seed := 0x51a7e001 + seedIdx*7919
		rng := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))

		// Small StreamWindow forces frequent automatic FrameWindowUpdate cycles;
		// generous session/global limits isolate lossless flow control from ErrBufferLimit.
		budget := NewBufferBudget(1024 * 1024)
		cfg := MuxConfig{
			StreamWindow:     8 * 1024,
			MaxSessionBuffer: 512 * 1024,
			GlobalBuffer:     budget,
			MaxStreams:       32,
			AcceptBacklog:    32,
		}

		c1, c2 := net.Pipe()
		client := NewClientSession(c1, cfg)
		server := NewServerSession(c2, cfg)

		var nextSeq uint64 = 1
		fillPattern := func(n int) []byte {
			out := make([]byte, n)
			seq := nextSeq
			nextSeq++
			for i := range out {
				out[i] = byte((seq*31 + uint64(i)*17 + seed) & 0xff)
			}
			return out
		}

		var pairs []*modelStreamPair
		openPair := func() {
			if len(pairs) >= 8 {
				return
			}
			initiator, acceptor := client, server
			if rng.IntN(2) == 1 {
				initiator, acceptor = server, client
			}
			accepted := make(chan *Stream, 1)
			acceptErr := make(chan error, 1)
			go func() {
				st, err := acceptor.AcceptStream()
				if err != nil {
					acceptErr <- err
					return
				}
				accepted <- st
			}()

			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			stA, err := initiator.OpenStream(ctx)
			cancel()
			if err != nil {
				t.Fatalf("seed %d OpenStream: %v", seed, err)
			}
			var stB *Stream
			select {
			case stB = <-accepted:
			case err := <-acceptErr:
				t.Fatalf("seed %d AcceptStream: %v", seed, err)
			case <-time.After(3 * time.Second):
				t.Fatalf("seed %d AcceptStream timed out", seed)
			}
			pairs = append(pairs, &modelStreamPair{
				id:    stA.ID(),
				a:     stA,
				b:     stB,
				aSess: initiator,
				bSess: acceptor,
			})
		}

		for step := range stepsPerSeed {
			if used := budget.Used(); used < 0 || used > budget.Limit() {
				t.Fatalf("seed %d step %d buffer budget out of bounds: %d / %d",
					seed, step, used, budget.Limit())
			}
			if len(pairs) == 0 || (len(pairs) < 6 && rng.IntN(5) == 0) {
				openPair()
				continue
			}

			p := pairs[rng.IntN(len(pairs))]

			if p.asyncWrite != nil {
				select {
				case res := <-p.asyncWrite:
					p.aToB.sent.Write(res.data[:res.n])
					p.asyncWrite = nil
					if res.err != nil && !errors.Is(res.err, net.ErrClosed) && !errors.Is(res.err, ErrStreamClosed) &&
						!errors.Is(res.err, ErrStreamReset) && !isTimeoutErr(res.err) {
						t.Fatalf("seed %d step %d async write err: %v", seed, step, res.err)
					}
				default:
				}
			}

			op := rng.IntN(10)
			switch op {
			case 0, 1, 2:
				// Write on either direction; short deadline exercises partial writes on full windows.
				if p.peerReset {
					continue
				}
				forward := rng.IntN(2) == 0
				if forward && (p.aClosed || p.asyncWrite != nil) {
					continue
				}
				if !forward && p.bClosed {
					continue
				}
				st, dir := p.a, &p.aToB
				if !forward {
					st, dir = p.b, &p.bToA
				}
				sz := 1 + rng.IntN(5*1024)
				if rng.IntN(6) == 0 {
					sz = cfg.StreamWindow + 1 + rng.IntN(4*1024)
				}
				payload := fillPattern(sz)
				_ = st.SetWriteDeadline(time.Now().Add(15 * time.Millisecond))
				n, err := st.Write(payload)
				_ = st.SetWriteDeadline(time.Time{})
				dir.sent.Write(payload[:n])
				if err != nil && !isTimeoutErr(err) && !errors.Is(err, ErrStreamReset) &&
					!errors.Is(err, net.ErrClosed) && !errors.Is(err, ErrStreamClosed) {
					t.Fatalf("seed %d step %d Write(%d): %v", seed, step, sz, err)
				}

			case 3, 4, 5:
				// Read on either direction, triggering FrameWindowUpdate returns.
				forward := rng.IntN(2) == 0
				st, dir := p.b, &p.aToB
				recvClosed := p.bClosed
				if !forward {
					st, dir = p.a, &p.bToA
					recvClosed = p.aClosed
				}
				if dir.eof || recvClosed {
					continue
				}
				want := 0
				if dir.sent.Len() > dir.recv.Len() && !p.peerReset {
					want = 1
				}
				got, err := readAvailable(t, st, want, 1+rng.IntN(10*1024))
				if len(got) > 0 {
					dir.recv.Write(got)
				}
				if err != nil && !isTimeoutErr(err) {
					if errors.Is(err, io.EOF) {
						dir.eof = true
					} else if errors.Is(err, ErrStreamReset) || errors.Is(err, net.ErrClosed) {
						dir.reset = true
						dir.eof = true
					} else {
						t.Fatalf("seed %d step %d Read: %v", seed, step, err)
					}
				}

			case 6:
				// Interleave control-plane Ping traffic with active data streams.
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_, err := client.Ping(ctx)
				cancel()
				if err != nil {
					t.Fatalf("seed %d step %d Ping: %v", seed, step, err)
				}

			case 7:
				// Concurrent Write + Close (FIN) or clean unidirectional Close.
				if p.peerReset || p.aClosed || p.bClosed || p.asyncWrite != nil {
					continue
				}
				// Drain any reverse b->a data first so a.Close() doesn't hide reverse checks,
				// OR let a.Close() drop reverse unread bytes and validate prefix on b->a.
				if rng.IntN(2) == 0 {
					// Concurrent Write + Close race asserting lossless prefix before EOF.
					payload := fillPattern(1024 + rng.IntN(2*MaxFramePayload))
					var wg sync.WaitGroup
					var n int
					var werr error
					wg.Add(2)
					go func() {
						defer wg.Done()
						_ = p.a.SetWriteDeadline(time.Now().Add(2 * time.Second))
						n, werr = p.a.Write(payload)
						_ = p.a.SetWriteDeadline(time.Time{})
					}()
					go func() {
						defer wg.Done()
						for range rng.IntN(4) {
							runtime.Gosched()
						}
						_ = p.a.Close()
					}()
					drainDone := make(chan struct{})
					go func() {
						defer close(drainDone)
						drainToEOF(t, p.b, &p.aToB, false)
					}()
					wg.Wait()
					p.aToB.sent.Write(payload[:n])
					p.aClosed = true
					p.aToB.closed = true
					if werr != nil && !errors.Is(werr, net.ErrClosed) && !errors.Is(werr, ErrStreamClosed) &&
						!errors.Is(werr, ErrStreamReset) && !isTimeoutErr(werr) {
						t.Fatalf("seed %d step %d concurrent Write+Close err: %v", seed, step, werr)
					}
					<-drainDone
					if !p.aToB.reset && !bytes.Equal(p.aToB.recv.Bytes(), p.aToB.sent.Bytes()) {
						t.Fatalf("seed %d step %d concurrent Write+Close truncated: got %d, want %d",
							seed, step, p.aToB.recv.Len(), p.aToB.sent.Len())
					}
				} else {
					_ = p.a.Close()
					p.aClosed = true
					p.aToB.closed = true
				}

			case 8:
				// Async multi-window write exceeding StreamWindow to exercise window updates.
				if p.peerReset || p.aClosed || p.bClosed || p.asyncWrite != nil {
					continue
				}
				payload := fillPattern(cfg.StreamWindow*3 + 1024)
				ch := make(chan asyncWriteResult, 1)
				p.asyncWrite = ch
				go func(st *Stream, data []byte) {
					_ = st.SetWriteDeadline(time.Now().Add(2 * time.Second))
					n, err := st.Write(data)
					_ = st.SetWriteDeadline(time.Time{})
					ch <- asyncWriteResult{data: data, n: n, err: err}
				}(p.a, payload)

			case 9:
				// Trigger an explicit peer RST on one stream.
				if p.peerReset || p.asyncWrite != nil {
					continue
				}
				p.peerReset = true
				p.bClosed = true
				p.bSess.removeStream(p.id)
				p.b.forceClose(ErrStreamReset)
				p.bSess.enqueueControl(makeCloseFrame(p.id, closeFlagRST))
			}
		}

		// Finish all streams cleanly without dropping unread data on intact streams.
		for _, p := range pairs {
			var drainWG sync.WaitGroup
			if p.asyncWrite != nil {
				if !p.bClosed && !p.aToB.eof {
					drainWG.Add(1)
					go func(p *modelStreamPair) {
						defer drainWG.Done()
						drainToEOF(t, p.b, &p.aToB, p.peerReset)
					}(p)
				}
				res := <-p.asyncWrite
				p.aToB.sent.Write(res.data[:res.n])
				p.asyncWrite = nil
				if !p.aClosed {
					_ = p.a.Close()
					p.aClosed = true
					p.aToB.closed = true
				}
				drainWG.Wait()
				if !p.bClosed {
					_ = p.b.Close()
					p.bClosed = true
					p.bToA.closed = true
				}
				verifyPairInvariants(t, p)
				continue
			}

			if !p.peerReset && !p.aClosed && !p.bClosed {
				// Both ends still open: drain both directions before closing so neither
				// Close() discards reverse in-flight bytes.
				var biWG sync.WaitGroup
				biWG.Add(2)
				go func() {
					defer biWG.Done()
					drainUntilLen(t, p.b, &p.aToB, p.aToB.sent.Len())
				}()
				go func() {
					defer biWG.Done()
					drainUntilLen(t, p.a, &p.bToA, p.bToA.sent.Len())
				}()
				biWG.Wait()

				_ = p.a.Close()
				p.aClosed = true
				p.aToB.closed = true
				drainToEOF(t, p.b, &p.aToB, false)
				_ = p.b.Close()
				p.bClosed = true
				p.bToA.closed = true
				verifyPairInvariants(t, p)
				continue
			}

			// At least one end already closed or reset: finish the other end cleanly.
			if !p.aClosed {
				_ = p.a.Close()
				p.aClosed = true
				p.aToB.closed = true
			}
			if !p.bClosed && !p.aToB.eof {
				drainToEOF(t, p.b, &p.aToB, p.peerReset)
			}
			if !p.bClosed {
				_ = p.b.Close()
				p.bClosed = true
				p.bToA.closed = true
			}
			verifyPairInvariants(t, p)
		}

		waitSessionCondition(t, 3*time.Second, "streams and buffers to return to zero", func() bool {
			return client.NumStreams() == 0 && server.NumStreams() == 0 &&
				client.BufferedBytes() == 0 && server.BufferedBytes() == 0 &&
				budget.Used() == 0
		})

		_ = client.Close()
		_ = server.Close()
		<-client.Closed()
		<-server.Closed()
		if budget.Used() != 0 {
			t.Fatalf("seed %d global budget leaked after session close: %d", seed, budget.Used())
		}
	}
}

func TestMuxBufferLimitProperty(t *testing.T) {
	// Exercise tight session/global buffer limits under randomized concurrent writes & closes,
	// asserting budget bounds hold at every step and return to 0 with zero deadlocks.
	budget := NewBufferBudget(32 * 1024)
	cfg := MuxConfig{
		StreamWindow:     16 * 1024,
		MaxSessionBuffer: 24 * 1024,
		GlobalBuffer:     budget,
		MaxStreams:       16,
		AcceptBacklog:    16,
	}
	c1, c2 := net.Pipe()
	client := NewClientSession(c1, cfg)
	server := NewServerSession(c2, cfg)

	rng := rand.New(rand.NewPCG(0xbeef01, 0xcafe02))
	var serverStreams []*Stream
	var clientStreams []*Stream

	for range 6 {
		accepted := make(chan *Stream, 1)
		go func() {
			if st, err := server.AcceptStream(); err == nil {
				accepted <- st
			}
		}()
		stC, err := client.OpenStream(context.Background())
		if err != nil {
			t.Fatalf("OpenStream: %v", err)
		}
		clientStreams = append(clientStreams, stC)
		serverStreams = append(serverStreams, <-accepted)
	}

	payload := bytes.Repeat([]byte("B"), 10*1024)
	for step := range 24 {
		used := budget.Used()
		if used < 0 || used > budget.Limit() {
			t.Fatalf("step %d budget out of bounds: %d / %d", step, used, budget.Limit())
		}
		idx := rng.IntN(len(clientStreams))
		if rng.IntN(3) != 0 {
			_ = clientStreams[idx].SetWriteDeadline(time.Now().Add(10 * time.Millisecond))
			_, _ = clientStreams[idx].Write(payload[:1024+rng.IntN(len(payload)-1024)])
			_ = clientStreams[idx].SetWriteDeadline(time.Time{})
		} else {
			_ = serverStreams[idx].SetReadDeadline(time.Now().Add(5 * time.Millisecond))
			buf := make([]byte, 4096)
			_, _ = serverStreams[idx].Read(buf)
			_ = serverStreams[idx].SetReadDeadline(time.Time{})
		}
	}

	for i := range clientStreams {
		_ = clientStreams[i].Close()
		_ = serverStreams[i].Close()
	}
	_ = client.Close()
	_ = server.Close()
	<-client.Closed()
	<-server.Closed()

	if client.BufferedBytes() != 0 || server.BufferedBytes() != 0 || budget.Used() != 0 {
		t.Fatalf("buffer leak after tight-budget stress: client=%d server=%d global=%d",
			client.BufferedBytes(), server.BufferedBytes(), budget.Used())
	}
}

type fuzzMuxConn struct {
	r       *bytes.Reader
	written atomic.Int64
	closed  atomic.Bool
	onRead  func()
}

func (c *fuzzMuxConn) Read(p []byte) (int, error) {
	if c.onRead != nil {
		c.onRead()
	}
	if c.closed.Load() {
		return 0, io.EOF
	}
	return c.r.Read(p)
}

func (c *fuzzMuxConn) Write(p []byte) (int, error) {
	if c.closed.Load() {
		return 0, net.ErrClosed
	}
	c.written.Add(int64(len(p)))
	return len(p), nil
}

func (c *fuzzMuxConn) Close() error {
	c.closed.Store(true)
	return nil
}

func (c *fuzzMuxConn) LocalAddr() net.Addr              { return dummyAddr("fuzz-local") }
func (c *fuzzMuxConn) RemoteAddr() net.Addr             { return dummyAddr("fuzz-remote") }
func (c *fuzzMuxConn) SetDeadline(time.Time) error      { return nil }
func (c *fuzzMuxConn) SetReadDeadline(time.Time) error  { return nil }
func (c *fuzzMuxConn) SetWriteDeadline(time.Time) error { return nil }

type dummyAddr string

func (d dummyAddr) Network() string { return "fuzz" }
func (d dummyAddr) String() string  { return string(d) }

func encodeMuxFrameBytes(typ FrameType, streamID uint32, payload []byte) []byte {
	out := make([]byte, FrameHeaderSize+len(payload))
	out[0] = byte(typ)
	binary.BigEndian.PutUint32(out[1:5], streamID)
	binary.BigEndian.PutUint32(out[5:9], uint32(len(payload)))
	copy(out[FrameHeaderSize:], payload)
	return out
}

func FuzzMuxFrameDecode(f *testing.F) {
	var wu4 [4]byte
	binary.BigEndian.PutUint32(wu4[:], 4096)
	var wuZero [4]byte
	var wuMax [4]byte
	binary.BigEndian.PutUint32(wuMax[:], 0x7fffffff)

	var validSeq bytes.Buffer
	validSeq.Write(encodeMuxFrameBytes(FrameOpen, 1, nil))
	validSeq.Write(encodeMuxFrameBytes(FrameData, 1, []byte("hello portico mux")))
	validSeq.Write(encodeMuxFrameBytes(FrameWindowUpdate, 1, wu4[:]))
	validSeq.Write(encodeMuxFrameBytes(FramePing, 0, []byte("12345678")))
	validSeq.Write(encodeMuxFrameBytes(FramePong, 0, []byte("12345678")))
	validSeq.Write(encodeMuxFrameBytes(FrameClose, 1, []byte{closeFlagFIN}))
	validSeq.Write(encodeMuxFrameBytes(FrameGoAway, 0, nil))

	f.Add(false, validSeq.Bytes())
	f.Add(true, encodeMuxFrameBytes(FrameOpen, 2, nil))
	f.Add(false, encodeMuxFrameBytes(FrameOpen, 2, nil)) // wrong parity
	f.Add(false, encodeMuxFrameBytes(FrameOpen, 0, nil)) // zero stream ID
	f.Add(false, encodeMuxFrameBytes(FrameWindowUpdate, 1, wuZero[:]))
	f.Add(false, append(encodeMuxFrameBytes(FrameOpen, 1, nil),
		encodeMuxFrameBytes(FrameWindowUpdate, 1, wuMax[:])...))
	f.Add(false, encodeMuxFrameBytes(FramePing, 0, bytes.Repeat([]byte{'p'}, MaxPingPayload+1)))
	f.Add(false, encodeMuxFrameBytes(FrameClose, 1, []byte{closeFlagRST}))
	f.Add(false, encodeMuxFrameBytes(FrameType(99), 1, []byte{1, 2, 3}))

	var badHdr [FrameHeaderSize]byte
	badHdr[0] = byte(FrameData)
	binary.BigEndian.PutUint32(badHdr[1:5], 1)
	binary.BigEndian.PutUint32(badHdr[5:9], MaxFramePayload+1)
	f.Add(false, badHdr[:])
	f.Add(true, []byte{0x01, 0x00})

	f.Fuzz(func(t *testing.T, asClient bool, data []byte) {
		if len(data) > 256*1024 {
			data = data[:256*1024]
		}
		budget := NewBufferBudget(64 * 1024)
		cfg := MuxConfig{
			StreamWindow:     16 * 1024,
			MaxSessionBuffer: 64 * 1024,
			GlobalBuffer:     budget,
			MaxStreams:       16,
			AcceptBacklog:    16,
		}
		fc := &fuzzMuxConn{
			r: bytes.NewReader(data),
			onRead: func() {
				if used := budget.Used(); used < 0 || used > budget.Limit() {
					t.Errorf("buffer budget out of bounds during decode: %d / %d", used, budget.Limit())
				}
			},
		}
		var sess *Session
		if asClient {
			sess = NewClientSession(fc, cfg)
		} else {
			sess = NewServerSession(fc, cfg)
		}

		select {
		case <-sess.Closed():
		case <-time.After(3 * time.Second):
			_ = sess.Close()
			t.Fatalf("session did not terminate cleanly on fuzz input (%d bytes)", len(data))
		}

		if sess.BufferedBytes() != 0 || budget.Used() != 0 || sess.NumStreams() != 0 {
			t.Fatalf("resource leak after fuzz session close: buffered=%d budget=%d streams=%d",
				sess.BufferedBytes(), budget.Used(), sess.NumStreams())
		}

		if tok, err := ReadHandshake(bytes.NewReader(data)); err == nil {
			if len(tok) == 0 || len(tok) > MaxGrantTokenBytes {
				t.Fatalf("ReadHandshake returned invalid token length %d", len(tok))
			}
		}
		if _, msg, err := ReadHandshakeReply(bytes.NewReader(data)); err == nil {
			if len(msg) > MaxHandshakeMsgBytes {
				t.Fatalf("ReadHandshakeReply returned oversized msg %d", len(msg))
			}
		}
	})
}

func FuzzGrantVerify(f *testing.F) {
	var seed1, seed2 [ed25519.SeedSize]byte
	for i := range seed1 {
		seed1[i] = byte(i*13 + 7)
		seed2[i] = byte(i*29 + 3)
	}
	priv := ed25519.NewKeyFromSeed(seed1[:])
	pub := priv.Public().(ed25519.PublicKey)
	otherPub := ed25519.NewKeyFromSeed(seed2[:]).Public().(ed25519.PublicKey)

	baseNow := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	validClaims := GrantClaims{
		Version:              GrantVersion,
		ServerID:             "srv-fuzz-001",
		Namespace:            "demo.portico.direct",
		Node:                 "edge-us-1",
		TunnelAddress:        "edge-us-1.portico.direct:443",
		PublicOrigin:         "https://relay.demo.portico.direct",
		MaxStreamBitrateBps:  20_000_000,
		MaxConcurrentStreams: 16,
		MonthlyBytesQuota:    100 << 30,
		MonthlyBytesUsed:     1 << 20,
		IssuedAt:             baseNow.Add(-10 * time.Minute),
		ExpiresAt:            baseNow.Add(1 * time.Hour),
	}
	validToken, err := SignGrant(priv, validClaims)
	if err != nil {
		f.Fatalf("SignGrant valid: %v", err)
	}

	expiredClaims := validClaims
	expiredClaims.IssuedAt = baseNow.Add(-2 * time.Hour)
	expiredClaims.ExpiresAt = baseNow.Add(-1 * time.Second)
	expiredToken, err := SignGrant(priv, expiredClaims)
	if err != nil {
		f.Fatalf("SignGrant expired: %v", err)
	}

	earlyClaims := validClaims
	earlyClaims.IssuedAt = baseNow.Add(10 * time.Minute)
	earlyClaims.ExpiresAt = baseNow.Add(2 * time.Hour)
	earlyToken, err := SignGrant(priv, earlyClaims)
	if err != nil {
		f.Fatalf("SignGrant early: %v", err)
	}

	validPayloadB64, validSigB64, _ := strings.Cut(validToken, ".")
	validPayloadRaw, _ := b64.DecodeString(validPayloadB64)
	validSigRaw, _ := b64.DecodeString(validSigB64)

	tamperedClaims := validClaims
	tamperedClaims.ServerID = "srv-evil-999"
	tamperedRaw, _ := json.Marshal(tamperedClaims)
	tamperedToken := b64.EncodeToString(tamperedRaw) + "." + validSigB64

	f.Add(validToken, uint16(0), byte(0x01), int64(0))
	f.Add(expiredToken, uint16(1), byte(0x80), int64(3600))
	f.Add(earlyToken, uint16(5), byte(0x04), int64(-900))
	f.Add(tamperedToken, uint16(12), byte(0xff), int64(60))
	f.Add("", uint16(0), byte(0x01), int64(0))
	f.Add("not.a.valid.token", uint16(3), byte(0x02), int64(-1000))
	f.Add(validToken+"=", uint16(7), byte(0x10), int64(3601))
	f.Add(strings.Repeat("A", MaxGrantTokenBytes+16), uint16(0), byte(0x01), int64(0))

	f.Fuzz(func(t *testing.T, rawToken string, flipIdx uint16, flipMask byte, skewSec int64) {
		if flipMask == 0 {
			flipMask = 1
		}

		got, err := VerifyGrant(rawToken, pub, baseNow)
		switch rawToken {
		case validToken:
			if err != nil {
				t.Fatalf("validToken rejected at baseNow: %v", err)
			}
			if got.ServerID != validClaims.ServerID || got.SNI() != validClaims.SNI() {
				t.Fatalf("validToken claims mismatch: got %+v", got)
			}
		case expiredToken:
			if !errors.Is(err, ErrExpiredGrant) {
				t.Fatalf("expiredToken error = %v, want ErrExpiredGrant", err)
			}
		case earlyToken:
			if !errors.Is(err, ErrInvalidGrant) {
				t.Fatalf("earlyToken error = %v, want ErrInvalidGrant", err)
			}
		default:
			if err == nil {
				t.Fatalf("VerifyGrant unexpectedly accepted forged/mutated token %q", rawToken)
			}
		}

		// Any bit-flip in raw JSON payload MUST fail verification.
		mutPayload := append([]byte(nil), validPayloadRaw...)
		mutPayload[int(flipIdx)%len(mutPayload)] ^= flipMask
		if _, err := VerifyGrant(b64.EncodeToString(mutPayload)+"."+validSigB64, pub, baseNow); err == nil {
			t.Fatalf("tampered payload accepted (idx=%d mask=0x%02x)", flipIdx, flipMask)
		}

		// Any bit-flip in raw signature MUST fail verification.
		mutSig := append([]byte(nil), validSigRaw...)
		mutSig[int(flipIdx)%len(mutSig)] ^= flipMask
		if _, err := VerifyGrant(validPayloadB64+"."+b64.EncodeToString(mutSig), pub, baseNow); err == nil {
			t.Fatalf("tampered signature accepted (idx=%d mask=0x%02x)", flipIdx, flipMask)
		}

		// Any bit-flip in the wire token string MUST fail verification.
		mutStr := []byte(validToken)
		mutStr[int(flipIdx)%len(mutStr)] ^= flipMask
		if string(mutStr) != validToken {
			if _, err := VerifyGrant(string(mutStr), pub, baseNow); err == nil {
				t.Fatalf("mutated encoded token accepted (idx=%d mask=0x%02x)", flipIdx, flipMask)
			}
		}

		// Wrong public key MUST always reject.
		if _, err := VerifyGrant(validToken, otherPub, baseNow); !errors.Is(err, ErrInvalidGrant) {
			t.Fatalf("wrong public key error = %v, want ErrInvalidGrant", err)
		}

		// Strict expiry & clock-skew window enforcement.
		boundedSkew := skewSec % (4 * 3600)
		checkTime := baseNow.Add(time.Duration(boundedSkew) * time.Second)
		_, err = VerifyGrant(validToken, pub, checkTime)
		switch {
		case !checkTime.Before(validClaims.ExpiresAt):
			if !errors.Is(err, ErrExpiredGrant) {
				t.Fatalf("at %v (>= ExpiresAt %v): err = %v, want ErrExpiredGrant",
					checkTime, validClaims.ExpiresAt, err)
			}
		case checkTime.Add(2 * time.Minute).Before(validClaims.IssuedAt):
			if !errors.Is(err, ErrInvalidGrant) {
				t.Fatalf("at %v (< IssuedAt-2m): err = %v, want ErrInvalidGrant", checkTime, err)
			}
		default:
			if err != nil {
				t.Fatalf("at valid time %v: unexpected err = %v", checkTime, err)
			}
		}

		if len(rawToken) <= MaxGrantTokenBytes {
			_, _ = ParsePublicKey([]byte(rawToken))
		}
	})
}
