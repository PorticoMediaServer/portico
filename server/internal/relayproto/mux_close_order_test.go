package relayproto

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"runtime"
	"sync"
	"testing"
	"time"
)

func waitUntilStreamParkedInControlWait(t *testing.T, s *Session, st *Stream) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st.mu.Lock()
		inflight := st.inflightWrites
		st.mu.Unlock()
		s.ctrlMu.Lock()
		waiting := s.ctrlDrained != nil
		s.ctrlMu.Unlock()
		if inflight > 0 && waiting {
			return
		}
		runtime.Gosched()
		time.Sleep(time.Millisecond)
	}
	t.Fatal("timed out waiting for stream write to park in waitControlDrained")
}

func TestStreamCloseDefersFINBehindInflightWrite(t *testing.T) {
	c1, c2 := net.Pipe()
	client := NewClientSession(c1, MuxConfig{StreamWindow: 64 * 1024})
	server := NewServerSession(c2, MuxConfig{StreamWindow: 64 * 1024})
	defer client.Close()
	defer server.Close()

	stC, err := client.OpenStream(context.Background())
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	stS, err := server.AcceptStream()
	if err != nil {
		t.Fatalf("AcceptStream: %v", err)
	}
	defer stS.Close()

	payload := bytes.Repeat([]byte("portico-mux-order-"), 1024)

	// Hold a synthetic control frame in flight so Write parks in waitControlDrained.
	client.beginControl()
	writeDone := make(chan struct {
		n   int
		err error
	}, 1)
	go func() {
		n, werr := stC.Write(payload)
		writeDone <- struct {
			n   int
			err error
		}{n: n, err: werr}
	}()

	waitUntilStreamParkedInControlWait(t, client, stC)

	if err := stC.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	client.endControl()

	res := <-writeDone
	if res.err != nil || res.n != len(payload) {
		t.Fatalf("Write returned (%d, %v), want (%d, nil)", res.n, res.err, len(payload))
	}

	got, err := io.ReadAll(stS)
	if err != nil {
		t.Fatalf("peer ReadAll: %v", err)
	}
	if !bytes.Equal(got, payload[:res.n]) {
		t.Fatalf("peer received %d bytes, want %d bytes matching payload", len(got), res.n)
	}
}

func TestStreamCloseFINWireOrderingBehindInflightData(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c2.Close()
	client := NewClientSession(c1, MuxConfig{StreamWindow: 64 * 1024})
	defer client.Close()

	type wireFrame struct {
		typ      FrameType
		streamID uint32
		payload  []byte
	}
	frames := make(chan wireFrame, 16)
	readErr := make(chan error, 1)
	go func() {
		var hdr [FrameHeaderSize]byte
		for {
			if _, err := io.ReadFull(c2, hdr[:]); err != nil {
				readErr <- err
				return
			}
			typ := FrameType(hdr[0])
			sid := binary.BigEndian.Uint32(hdr[1:5])
			n := binary.BigEndian.Uint32(hdr[5:9])
			body := make([]byte, n)
			if n > 0 {
				if _, err := io.ReadFull(c2, body); err != nil {
					readErr <- err
					return
				}
			}
			frames <- wireFrame{typ: typ, streamID: sid, payload: body}
			if typ == FrameClose {
				readErr <- nil
				return
			}
		}
	}()

	stC, err := client.OpenStream(context.Background())
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	payload := bytes.Repeat([]byte("wire-order-"), 512)

	client.beginControl()
	writeRes := make(chan struct {
		n   int
		err error
	}, 1)
	go func() {
		n, werr := stC.Write(payload)
		writeRes <- struct {
			n   int
			err error
		}{n: n, err: werr}
	}()

	waitUntilStreamParkedInControlWait(t, client, stC)
	if err := stC.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	client.endControl()

	res := <-writeRes
	if res.err != nil || res.n != len(payload) {
		t.Fatalf("Write returned (%d, %v), want (%d, nil)", res.n, res.err, len(payload))
	}

	var dataBuf bytes.Buffer
	sawFIN := false
	for !sawFIN {
		select {
		case f := <-frames:
			if f.streamID != stC.ID() {
				continue
			}
			switch f.typ {
			case FrameData:
				dataBuf.Write(f.payload)
			case FrameClose:
				if len(f.payload) != 1 || f.payload[0] != closeFlagFIN {
					t.Fatalf("unexpected close payload: %v", f.payload)
				}
				sawFIN = true
			}
		case err := <-readErr:
			if err != nil {
				t.Fatalf("wire reader ended before FIN: %v", err)
			}
			readErr <- nil // it ended on the FIN, which is still in frames
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for wire frames")
		}
	}
	if err := <-readErr; err != nil {
		t.Fatalf("wire reader error: %v", err)
	}
	if !bytes.Equal(dataBuf.Bytes(), payload) {
		t.Fatalf("wire data before FIN was %d bytes, want %d bytes", dataBuf.Len(), len(payload))
	}
}

func TestStreamConcurrentWriteAndCloseNeverTruncates(t *testing.T) {
	c1, c2 := net.Pipe()
	client := NewClientSession(c1, MuxConfig{StreamWindow: 128 * 1024})
	server := NewServerSession(c2, MuxConfig{StreamWindow: 128 * 1024})
	defer client.Close()
	defer server.Close()

	// Drive concurrent control traffic so writeDataFrame frequently enters waitControlDrained.
	pingDone := make(chan struct{})
	var pingWG sync.WaitGroup
	pingWG.Add(1)
	go func() {
		defer pingWG.Done()
		for {
			select {
			case <-pingDone:
				return
			default:
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				_, _ = client.Ping(ctx)
				cancel()
			}
		}
	}()
	defer func() {
		close(pingDone)
		pingWG.Wait()
	}()

	type peerResult struct {
		data []byte
		err  error
	}
	var peerMu sync.Mutex
	peerResults := map[uint32]chan peerResult{}
	getPeerCh := func(id uint32) chan peerResult {
		peerMu.Lock()
		defer peerMu.Unlock()
		ch, ok := peerResults[id]
		if !ok {
			ch = make(chan peerResult, 1)
			peerResults[id] = ch
		}
		return ch
	}

	go func() {
		for {
			st, err := server.AcceptStream()
			if err != nil {
				return
			}
			go func(st *Stream) {
				defer st.Close()
				got, rerr := io.ReadAll(st)
				getPeerCh(st.ID()) <- peerResult{data: got, err: rerr}
			}(st)
		}
	}()

	const iterations = 120
	for i := range iterations {
		st, err := client.OpenStream(context.Background())
		if err != nil {
			t.Fatalf("iter %d OpenStream: %v", i, err)
		}
		// Mix sizes from small single-frame payloads up to multi-frame payloads.
		size := 1024 + (i%5)*MaxFramePayload + (i * 37 % 4096)
		payload := make([]byte, size)
		for j := range payload {
			payload[j] = byte((i + j*13) % 251)
		}

		if i%3 == 0 {
			// Two concurrent writers racing with Close.
			split := len(payload) / 2
			var wg sync.WaitGroup
			var n1, n2 int
			wg.Add(3)
			go func() {
				defer wg.Done()
				n1, _ = st.Write(payload[:split])
			}()
			go func() {
				defer wg.Done()
				n2, _ = st.Write(payload[split:])
			}()
			go func() {
				defer wg.Done()
				for range i % 4 {
					runtime.Gosched()
				}
				_ = st.Close()
			}()
			wg.Wait()
			pr := <-getPeerCh(st.ID())
			if pr.err != nil {
				if errors.Is(pr.err, ErrStreamReset) {
					continue
				}
				t.Fatalf("iter %d peer read error: %v", i, pr.err)
			}
			if len(pr.data) != n1+n2 {
				t.Fatalf("iter %d (multi-writer) peer got %d bytes before EOF, want %d (n1=%d, n2=%d)",
					i, len(pr.data), n1+n2, n1, n2)
			}
			continue
		}

		// Single writer racing with Close: verify exact byte-for-byte prefix equality.
		var wg sync.WaitGroup
		var written int
		var werr error
		wg.Add(2)
		go func() {
			defer wg.Done()
			written, werr = st.Write(payload)
		}()
		go func() {
			defer wg.Done()
			for range i % 5 {
				runtime.Gosched()
			}
			_ = st.Close()
		}()
		wg.Wait()
		if werr != nil && !errors.Is(werr, net.ErrClosed) && !errors.Is(werr, ErrStreamReset) {
			t.Fatalf("iter %d unexpected write err: %v", i, werr)
		}
		pr := <-getPeerCh(st.ID())
		if pr.err != nil {
			if errors.Is(pr.err, ErrStreamReset) {
				continue
			}
			t.Fatalf("iter %d peer read error: %v", i, pr.err)
		}
		if !bytes.Equal(pr.data, payload[:written]) {
			t.Fatalf("iter %d peer received %d bytes, want exact prefix of %d bytes", i, len(pr.data), written)
		}
	}
}
