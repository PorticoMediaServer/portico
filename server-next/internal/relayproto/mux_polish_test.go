package relayproto

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type writeRecord struct {
	size     int
	typ      FrameType
	streamID uint32
	bodyLen  uint32
}

type writeSpyConn struct {
	net.Conn
	delay time.Duration

	mu      sync.Mutex
	records []writeRecord
}

func (w *writeSpyConn) Write(p []byte) (int, error) {
	if w.delay > 0 {
		time.Sleep(w.delay)
	}
	rec := writeRecord{size: len(p)}
	if len(p) >= FrameHeaderSize {
		rec.typ = FrameType(p[0])
		rec.streamID = binary.BigEndian.Uint32(p[1:5])
		rec.bodyLen = binary.BigEndian.Uint32(p[5:9])
	}
	w.mu.Lock()
	w.records = append(w.records, rec)
	w.mu.Unlock()
	return w.Conn.Write(p)
}

func (w *writeSpyConn) snapshot() []writeRecord {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := make([]writeRecord, len(w.records))
	copy(out, w.records)
	return out
}

func testTCPPair(t *testing.T) (net.Conn, net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	srvCh := make(chan net.Conn, 1)
	errCh := make(chan error, 1)
	go func() {
		c, aerr := ln.Accept()
		if aerr != nil {
			errCh <- aerr
			return
		}
		srvCh <- c
	}()

	c1, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	select {
	case c2 := <-srvCh:
		return c1, c2
	case err := <-errCh:
		c1.Close()
		t.Fatal(err)
		return nil, nil
	}
}

func TestMuxSingleWriteFraming(t *testing.T) {
	raw1, raw2 := testTCPPair(t)
	spy := &writeSpyConn{Conn: raw1}

	client := NewClientSession(spy, MuxConfig{StreamWindow: initialStreamWindow})
	server := NewServerSession(raw2, MuxConfig{StreamWindow: initialStreamWindow})
	defer client.Close()
	defer server.Close()

	// Drain accepted streams on server.
	received := make(chan []byte, 1)
	go func() {
		st, err := server.AcceptStream()
		if err != nil {
			return
		}
		defer st.Close()
		all, _ := io.ReadAll(st)
		received <- all
	}()

	st, err := client.OpenStream(context.Background())
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}

	sizes := []int{1, 128, 4096, 16384, MaxFramePayload}
	var want bytes.Buffer
	for _, sz := range sizes {
		buf := bytes.Repeat([]byte{byte(sz % 251)}, sz)
		want.Write(buf)
		if _, err := st.Write(buf); err != nil {
			t.Fatalf("Write(%d): %v", sz, err)
		}
	}
	if _, err := client.Ping(context.Background()); err != nil {
		t.Fatalf("Ping: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	got := <-received
	if !bytes.Equal(got, want.Bytes()) {
		t.Fatalf("received payload mismatch: got %d bytes, want %d bytes", len(got), want.Len())
	}

	records := spy.snapshot()
	dataWrites := 0
	for i, r := range records {
		if r.size < FrameHeaderSize {
			t.Fatalf("write[%d]: size=%d < FrameHeaderSize (split header write detected)", i, r.size)
		}
		if r.size != FrameHeaderSize+int(r.bodyLen) {
			t.Fatalf("write[%d] typ=%d: conn.Write size=%d != header(%d)+body(%d)",
				i, r.typ, r.size, FrameHeaderSize, r.bodyLen)
		}
		if r.typ == FrameData {
			dataWrites++
		}
	}
	if dataWrites != len(sizes) {
		t.Fatalf("expected exactly %d single-write FrameData calls, got %d", len(sizes), dataWrites)
	}
}

func TestMuxBufferPoolingRaceSafety(t *testing.T) {
	c1, c2 := testTCPPair(t)
	budget := NewBufferBudget(16 * 1024 * 1024)
	client := NewClientSession(c1, MuxConfig{GlobalBuffer: budget})
	server := NewServerSession(c2, MuxConfig{GlobalBuffer: budget})
	defer client.Close()
	defer server.Close()

	// Echo server handling mixed sizes and concurrent streams.
	go func() {
		for {
			st, err := server.AcceptStream()
			if err != nil {
				return
			}
			go func(st *Stream) {
				defer st.Close()
				buf := make([]byte, 32*1024)
				_, _ = io.CopyBuffer(st, st, buf)
			}(st)
		}
	}()

	const numStreams = 10
	chunkSizes := []int{1, 7, 513, 4095, 4096, 4097, 16384, MaxFramePayload, 96 * 1024}

	var wg sync.WaitGroup
	for sIdx := range numStreams {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			st, err := client.OpenStream(context.Background())
			if err != nil {
				t.Errorf("stream %d OpenStream: %v", idx, err)
				return
			}
			defer st.Close()

			var want bytes.Buffer
			for _, sz := range chunkSizes {
				chunk := make([]byte, sz)
				for j := range chunk {
					chunk[j] = byte((idx*31 + sz + j) % 251)
				}
				want.Write(chunk)
			}
			payload := want.Bytes()

			errW := make(chan error, 1)
			go func() {
				off := 0
				for _, sz := range chunkSizes {
					if _, werr := st.Write(payload[off : off+sz]); werr != nil {
						errW <- werr
						return
					}
					off += sz
				}
				errW <- nil
			}()

			got := make([]byte, len(payload))
			if _, err := io.ReadFull(st, got); err != nil {
				t.Errorf("stream %d ReadFull: %v", idx, err)
				return
			}
			if err := <-errW; err != nil {
				t.Errorf("stream %d Write: %v", idx, err)
				return
			}
			if !bytes.Equal(got, payload) {
				t.Errorf("stream %d echoed data corrupted", idx)
			}
		}(sIdx)
	}
	wg.Wait()

	// Also exercise abrupt local close with unread data buffered to verify pooled chunks are released.
	abrupt, err := client.OpenStream(context.Background())
	if err != nil {
		t.Fatalf("OpenStream abrupt: %v", err)
	}
	_, _ = abrupt.Write(bytes.Repeat([]byte("X"), 128*1024))
	time.Sleep(30 * time.Millisecond)
	_ = abrupt.Close()

	_ = client.Close()
	_ = server.Close()
	<-client.Closed()
	<-server.Closed()

	if got := client.BufferedBytes(); got != 0 {
		t.Fatalf("client BufferedBytes after close = %d, want 0", got)
	}
	if got := server.BufferedBytes(); got != 0 {
		t.Fatalf("server BufferedBytes after close = %d, want 0", got)
	}
	if got := budget.Used(); got != 0 {
		t.Fatalf("global BufferBudget.Used after close = %d, want 0", got)
	}
}

func TestMuxSmallFrameCoalescingNoMemoryAmplification(t *testing.T) {
	c1, c2 := testTCPPair(t)
	client := NewClientSession(c1, MuxConfig{StreamWindow: initialStreamWindow})
	server := NewServerSession(c2, MuxConfig{StreamWindow: initialStreamWindow})
	defer client.Close()
	defer server.Close()

	stC, err := client.OpenStream(context.Background())
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	defer stC.Close()
	stS, err := server.AcceptStream()
	if err != nil {
		t.Fatalf("AcceptStream: %v", err)
	}
	defer stS.Close()

	const count = smallChunkSize // 4096 x 1-byte frames
	for i := range count {
		if _, err := stC.Write([]byte{byte(i % 251)}); err != nil {
			t.Fatalf("Write byte %d: %v", i, err)
		}
	}

	deadline := time.Now().Add(3 * time.Second)
	for server.BufferedBytes() < count && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := server.BufferedBytes(); got != count {
		t.Fatalf("server BufferedBytes = %d, want %d", got, count)
	}

	stS.mu.Lock()
	numChunks := stS.chunks.len()
	stS.mu.Unlock()
	if numChunks > 2 {
		t.Fatalf("expected small frames to coalesce into <=2 chunks, got %d chunks for %d bytes", numChunks, count)
	}

	got := make([]byte, count)
	if _, err := io.ReadFull(stS, got); err != nil {
		t.Fatalf("ReadFull: %v", err)
	}
	for i := range count {
		if got[i] != byte(i%251) {
			t.Fatalf("byte %d mismatch: got %d want %d", i, got[i], byte(i%251))
		}
	}
	if server.BufferedBytes() != 0 {
		t.Fatalf("server BufferedBytes after read = %d, want 0", server.BufferedBytes())
	}
}

func TestMuxIdleOnlyPingAndAnyFrameLiveness(t *testing.T) {
	t.Run("active_traffic_suppresses_ping", func(t *testing.T) {
		raw1, raw2 := testTCPPair(t)
		spy := &writeSpyConn{Conn: raw1}

		client := NewClientSession(spy, MuxConfig{
			KeepAliveInterval: 60 * time.Millisecond,
			KeepAliveTimeout:  60 * time.Millisecond,
		})
		server := NewServerSession(raw2, MuxConfig{})
		defer client.Close()
		defer server.Close()

		stC, err := client.OpenStream(context.Background())
		if err != nil {
			t.Fatalf("OpenStream: %v", err)
		}
		defer stC.Close()
		stS, err := server.AcceptStream()
		if err != nil {
			t.Fatalf("AcceptStream: %v", err)
		}
		defer stS.Close()

		// Continuously send frames from server -> client every 20ms for 260ms (>4x KeepAliveInterval).
		doneRead := make(chan struct{})
		go func() {
			defer close(doneRead)
			buf := make([]byte, 64)
			for {
				if _, err := stC.Read(buf); err != nil {
					return
				}
			}
		}()

		end := time.Now().Add(260 * time.Millisecond)
		for time.Now().Before(end) {
			if _, err := stS.Write([]byte("alive")); err != nil {
				t.Fatalf("server Write: %v", err)
			}
			time.Sleep(20 * time.Millisecond)
		}

		select {
		case <-client.Closed():
			t.Fatal("client session closed unexpectedly during active traffic")
		default:
		}

		for _, rec := range spy.snapshot() {
			if rec.typ == FramePing {
				t.Fatal("client sent FramePing while continuously receiving frames from peer")
			}
		}

		_ = stS.Close()
		_ = stC.Close()
		<-doneRead
	})

	t.Run("idle_triggers_ping_and_unresponsive_peer_closes", func(t *testing.T) {
		raw1, raw2 := testTCPPair(t)
		defer raw2.Close()
		spy := &writeSpyConn{Conn: raw1}

		client := NewClientSession(spy, MuxConfig{
			KeepAliveInterval: 50 * time.Millisecond,
			KeepAliveTimeout:  60 * time.Millisecond,
		})
		defer client.Close()

		// Drain raw2 without sending any pongs or frames back (simulating blackholed peer).
		go func() {
			_, _ = io.Copy(io.Discard, raw2)
		}()

		select {
		case <-client.Closed():
		case <-time.After(2 * time.Second):
			t.Fatal("idle session with unresponsive peer did not close")
		}

		sawPing := false
		for _, rec := range spy.snapshot() {
			if rec.typ == FramePing {
				sawPing = true
				break
			}
		}
		if !sawPing {
			t.Fatal("expected idle session to send at least one FramePing before closing")
		}
	})

	t.Run("received_frame_during_ping_proves_liveness", func(t *testing.T) {
		raw1, raw2 := testTCPPair(t)
		defer raw2.Close()

		client := NewClientSession(raw1, MuxConfig{
			KeepAliveInterval: 50 * time.Millisecond,
			KeepAliveTimeout:  80 * time.Millisecond,
		})
		defer client.Close()

		// Peer reads frames and deliberately ignores FramePing (never replies with FramePong),
		// instead sending a FrameData frame while Ping is waiting — proving peer liveness.
		peerDone := make(chan struct{})
		go func() {
			defer close(peerDone)
			var hdr [FrameHeaderSize]byte
			pingsSeen := 0
			for {
				if _, err := io.ReadFull(raw2, hdr[:]); err != nil {
					return
				}
				length := binary.BigEndian.Uint32(hdr[5:9])
				if length > 0 {
					buf := make([]byte, length)
					if _, err := io.ReadFull(raw2, buf); err != nil {
						return
					}
				}
				if FrameType(hdr[0]) == FramePing {
					pingsSeen++
					// Respond with a non-pong frame (zero-length FrameData) instead of FramePong.
					_ = writeRawMuxFrame(raw2, FrameData, 0, nil)
					if pingsSeen >= 2 {
						return
					}
				}
			}
		}()

		select {
		case <-peerDone:
		case <-time.After(2 * time.Second):
			t.Fatal("did not observe 2 keepalive cycles")
		}

		select {
		case <-client.Closed():
			t.Fatal("session closed even though peer sent valid frames during keepalive window")
		default:
		}
	})
}

func TestMuxControlFramePriorityUnderSaturatedDataWrites(t *testing.T) {
	raw1, raw2 := testTCPPair(t)
	// Pace each underlying conn.Write by 2ms so 4 concurrent 32 KiB data writers saturate the link.
	spy := &writeSpyConn{Conn: raw1, delay: 2 * time.Millisecond}

	client := NewClientSession(spy, MuxConfig{
		KeepAliveInterval: 0,
	})
	server := NewServerSession(raw2, MuxConfig{})
	defer client.Close()
	defer server.Close()

	// Drain all accepted streams on the server.
	go func() {
		for {
			st, err := server.AcceptStream()
			if err != nil {
				return
			}
			go func(st *Stream) {
				defer st.Close()
				buf := make([]byte, 32*1024)
				for {
					if _, err := st.Read(buf); err != nil {
						return
					}
				}
			}(st)
		}
	}()

	const numStreams = 4
	streams := make([]*Stream, numStreams)
	for i := range numStreams {
		st, err := client.OpenStream(context.Background())
		if err != nil {
			t.Fatalf("OpenStream %d: %v", i, err)
		}
		streams[i] = st
	}

	// Continuously saturate data writes across all 4 streams.
	stopWrite := make(chan struct{})
	var dataFramesWritten atomic.Int64
	var wg sync.WaitGroup
	chunk := bytes.Repeat([]byte("V"), MaxFramePayload)
	for _, st := range streams {
		wg.Add(1)
		go func(st *Stream) {
			defer wg.Done()
			for {
				select {
				case <-stopWrite:
					return
				default:
				}
				if _, err := st.Write(chunk); err != nil {
					return
				}
				dataFramesWritten.Add(1)
			}
		}(st)
	}

	// Wait until saturation is well underway.
	deadline := time.Now().Add(2 * time.Second)
	for dataFramesWritten.Load() < 8 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}

	// Issue multiple Ping calls while writes are fully saturated; each must jump ahead of queued data writes.
	for i := range 5 {
		beforeIdx := len(spy.snapshot())
		pingCtx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		rtt, err := client.Ping(pingCtx)
		cancel()
		if err != nil {
			close(stopWrite)
			wg.Wait()
			t.Fatalf("Ping %d starved under saturated data writes: %v", i, err)
		}
		// Verify Ping did not queue behind a backlog of data frames.
		recs := spy.snapshot()[beforeIdx:]
		dataAhead := 0
		foundPing := false
		for _, r := range recs {
			if r.typ == FramePing {
				foundPing = true
				break
			}
			if r.typ == FrameData {
				dataAhead++
			}
		}
		if !foundPing {
			t.Fatalf("Ping %d not recorded on spy", i)
		}
		if dataAhead > 2 {
			t.Fatalf("Ping %d waited behind %d data frames (rtt=%v); expected control priority <= 2 in-flight frames",
				i, dataAhead, rtt)
		}
		time.Sleep(10 * time.Millisecond)
	}

	close(stopWrite)
	for _, st := range streams {
		_ = st.Close()
	}
	wg.Wait()
}

// delayedConn adds a fixed one-way propagation delay to every Write while preserving byte order
// and high link bandwidth, simulating high-RTT WAN links (e.g. 100 ms RTT).
type delayedConn struct {
	net.Conn
	oneWay time.Duration

	mu      sync.Mutex
	closed  bool
	queue   chan delayedPacket
	closeCh chan struct{}
}

type delayedPacket struct {
	data    []byte
	deliver time.Time
}

func newDelayedConn(c net.Conn, oneWay time.Duration) *delayedConn {
	dc := &delayedConn{
		Conn:    c,
		oneWay:  oneWay,
		queue:   make(chan delayedPacket, 4096),
		closeCh: make(chan struct{}),
	}
	go dc.pump()
	return dc
}

func (dc *delayedConn) pump() {
	for {
		select {
		case <-dc.closeCh:
			return
		case pkt := <-dc.queue:
			if wait := time.Until(pkt.deliver); wait > 0 {
				timer := time.NewTimer(wait)
				select {
				case <-dc.closeCh:
					timer.Stop()
					return
				case <-timer.C:
				}
			}
			if _, err := dc.Conn.Write(pkt.data); err != nil {
				return
			}
		}
	}
}

func (dc *delayedConn) Write(p []byte) (int, error) {
	cp := append([]byte(nil), p...)
	dc.mu.Lock()
	if dc.closed {
		dc.mu.Unlock()
		return 0, net.ErrClosed
	}
	dc.mu.Unlock()
	select {
	case dc.queue <- delayedPacket{data: cp, deliver: time.Now().Add(dc.oneWay)}:
		return len(p), nil
	case <-dc.closeCh:
		return 0, net.ErrClosed
	}
}

func (dc *delayedConn) Close() error {
	dc.mu.Lock()
	if !dc.closed {
		dc.closed = true
		close(dc.closeCh)
	}
	dc.mu.Unlock()
	return dc.Conn.Close()
}

func TestMuxHighRTTWindowThroughputAndBackpressure(t *testing.T) {
	t.Run("high_rtt_throughput_beats_256k_ceiling", func(t *testing.T) {
		measureTransfer := func(cfg MuxConfig, totalBytes int) time.Duration {
			raw1, raw2 := testTCPPair(t)
			// 50 ms one-way = 100 ms RTT.
			d1 := newDelayedConn(raw1, 50*time.Millisecond)
			d2 := newDelayedConn(raw2, 50*time.Millisecond)

			client := NewClientSession(d1, cfg)
			server := NewServerSession(d2, cfg)
			defer client.Close()
			defer server.Close()

			readDone := make(chan error, 1)
			go func() {
				st, err := server.AcceptStream()
				if err != nil {
					readDone <- err
					return
				}
				defer st.Close()
				buf := make([]byte, 64*1024)
				rem := totalBytes
				for rem > 0 {
					n, rerr := st.Read(buf[:min(len(buf), rem)])
					rem -= n
					if rerr != nil {
						readDone <- rerr
						return
					}
				}
				readDone <- nil
			}()

			st, err := client.OpenStream(context.Background())
			if err != nil {
				t.Fatalf("OpenStream: %v", err)
			}
			defer st.Close()

			payload := bytes.Repeat([]byte("M"), 64*1024)
			start := time.Now()
			rem := totalBytes
			for rem > 0 {
				n := min(len(payload), rem)
				if _, err := st.Write(payload[:n]); err != nil {
					t.Fatalf("Write: %v", err)
				}
				rem -= n
			}
			if err := <-readDone; err != nil {
				t.Fatalf("server read: %v", err)
			}
			return time.Since(start)
		}

		const transferSize = 3 * 1024 * 1024 // 3 MiB
		legacyDur := measureTransfer(MuxConfig{StreamWindow: 256 * 1024}, transferSize)
		defaultDur := measureTransfer(MuxConfig{}, transferSize)

		legacyMbps := float64(transferSize*8) / legacyDur.Seconds() / 1e6
		defaultMbps := float64(transferSize*8) / defaultDur.Seconds() / 1e6
		t.Logf("100ms RTT 3 MiB transfer: 256 KiB window = %v (%.1f Mbps), default 2 MiB window = %v (%.1f Mbps)",
			legacyDur, legacyMbps, defaultDur, defaultMbps)

		if defaultDur >= legacyDur/2 {
			t.Fatalf("expected 2 MiB window (%v) to be at least 2x faster than 256 KiB window (%v) at 100ms RTT",
				defaultDur, legacyDur)
		}
		if defaultMbps < 50.0 {
			t.Fatalf("default 2 MiB window throughput at 100ms RTT = %.1f Mbps, want >= 50 Mbps", defaultMbps)
		}
	})

	t.Run("mixed_version_256k_peer_compatibility", func(t *testing.T) {
		c1, c2 := testTCPPair(t)
		newPeer := NewClientSession(c1, MuxConfig{})                        // 2 MiB target window
		oldPeer := NewServerSession(c2, MuxConfig{StreamWindow: 256 * 1024}) // legacy 256 KiB peer
		defer newPeer.Close()
		defer oldPeer.Close()

		const payloadSize = 1536 * 1024 // 1.5 MiB each way
		go func() {
			st, err := oldPeer.AcceptStream()
			if err != nil {
				return
			}
			defer st.Close()
			buf := make([]byte, 32*1024)
			_, _ = io.CopyBuffer(st, st, buf)
		}()

		st, err := newPeer.OpenStream(context.Background())
		if err != nil {
			t.Fatalf("OpenStream: %v", err)
		}
		defer st.Close()

		want := make([]byte, payloadSize)
		for i := range want {
			want[i] = byte(i % 251)
		}
		errW := make(chan error, 1)
		go func() {
			_, werr := st.Write(want)
			errW <- werr
		}()
		got := make([]byte, payloadSize)
		if _, err := io.ReadFull(st, got); err != nil {
			t.Fatalf("ReadFull against 256KiB peer: %v", err)
		}
		if err := <-errW; err != nil {
			t.Fatalf("Write against 256KiB peer: %v", err)
		}
		if !bytes.Equal(got, want) {
			t.Fatal("mixed-version echo mismatch")
		}
	})

	t.Run("per_session_and_global_buffer_backpressure_bounds", func(t *testing.T) {
		c1, c2 := testTCPPair(t)
		const sessionLimit = 384 * 1024
		const globalLimit = 384 * 1024
		budget := NewBufferBudget(globalLimit)

		client := NewClientSession(c1, MuxConfig{StreamWindow: 256 * 1024})
		server := NewServerSession(c2, MuxConfig{
			StreamWindow:     256 * 1024,
			MaxSessionBuffer: sessionLimit,
			GlobalBuffer:     budget,
		})
		defer client.Close()
		defer server.Close()

		// Open 4 streams and never read from any of them on the server side.
		var srvStreams []*Stream
		var cliStreams []*Stream
		for i := range 4 {
			stC, err := client.OpenStream(context.Background())
			if err != nil {
				t.Fatalf("OpenStream %d: %v", i, err)
			}
			stS, err := server.AcceptStream()
			if err != nil {
				t.Fatalf("AcceptStream %d: %v", i, err)
			}
			cliStreams = append(cliStreams, stC)
			srvStreams = append(srvStreams, stS)
		}

		// Blast 256 KiB onto each stream (1 MiB total > 384 KiB limit); server must enforce
		// the memory ceiling and reset streams that would exceed MaxSessionBuffer / GlobalBuffer.
		chunk := bytes.Repeat([]byte("B"), 32*1024)
		sawReset := false
		for _, st := range cliStreams {
			for range 8 {
				if _, err := st.Write(chunk); err != nil {
					if errors.Is(err, ErrStreamReset) || errors.Is(err, ErrSessionClosed) {
						sawReset = true
					}
					break
				}
				if got := server.BufferedBytes(); got > sessionLimit {
					t.Fatalf("server BufferedBytes=%d exceeded MaxSessionBuffer=%d", got, sessionLimit)
				}
				if got := budget.Used(); got > globalLimit {
					t.Fatalf("global BufferBudget.Used=%d exceeded limit=%d", got, globalLimit)
				}
			}
		}

		// Give readLoop time to process remaining frames and trigger buffer-limit reset.
		time.Sleep(50 * time.Millisecond)
		if got := server.BufferedBytes(); got > sessionLimit {
			t.Fatalf("server BufferedBytes=%d exceeded MaxSessionBuffer=%d", got, sessionLimit)
		}
		if got := budget.Used(); got > globalLimit {
			t.Fatalf("global BufferBudget.Used=%d exceeded limit=%d", got, globalLimit)
		}
		// At least one server stream should have been force-closed with ErrBufferLimit.
		for _, stS := range srvStreams {
			stS.mu.Lock()
			if errors.Is(stS.closeErr, ErrBufferLimit) {
				sawReset = true
			}
			stS.mu.Unlock()
		}
		if !sawReset {
			t.Fatal("expected slow-reader stream exceeding MaxSessionBuffer to be reset with ErrBufferLimit")
		}

		for _, st := range cliStreams {
			_ = st.Close()
		}
		for _, st := range srvStreams {
			_ = st.Close()
		}
		if got := server.BufferedBytes(); got != 0 {
			t.Fatalf("server BufferedBytes after closing streams = %d, want 0", got)
		}
		if got := budget.Used(); got != 0 {
			t.Fatalf("global BufferBudget.Used after closing streams = %d, want 0", got)
		}
	})

	t.Run("disabled_accept_backlog_resets_peer_opens", func(t *testing.T) {
		c1, c2 := testTCPPair(t)
		edge := NewClientSession(c1, MuxConfig{AcceptBacklog: -1})
		rogue := NewServerSession(c2, MuxConfig{})
		defer edge.Close()
		defer rogue.Close()

		st, err := rogue.OpenStream(context.Background())
		if err != nil {
			t.Fatalf("OpenStream: %v", err)
		}
		defer st.Close()

		// Edge must reset the peer-initiated stream immediately and track 0 streams.
		_ = st.SetReadDeadline(time.Now().Add(2 * time.Second))
		buf := make([]byte, 16)
		_, rerr := st.Read(buf)
		if !errors.Is(rerr, ErrStreamReset) {
			t.Fatalf("expected ErrStreamReset for peer open when AcceptBacklog<0, got %v", rerr)
		}
		if got := edge.NumStreams(); got != 0 {
			t.Fatalf("edge NumStreams = %d, want 0", got)
		}
	})
}
