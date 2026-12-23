package relayproto

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"
)

// Viewers stop and seek by closing their connection in the middle of a response. The server's
// handler must end each time, and the tunnel must be able to open streams afterwards.
func TestViewersLeavingMidResponseNeverUseUpTheTunnel(t *testing.T) {
	edgeConn, serverConn := testTCPPair(t)
	const maxStreams = 16
	edge := NewClientSession(edgeConn, MuxConfig{MaxStreams: maxStreams, AcceptBacklog: -1})
	server := NewServerSession(serverConn, MuxConfig{})
	defer edge.Close()
	defer server.Close()

	var entered, returned atomic.Int32
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered.Add(1)
		defer returned.Add(1)
		film := make([]byte, 64*1024)
		for {
			if _, err := w.Write(film); err != nil {
				return
			}
		}
	})}
	go func() { _ = srv.Serve(server) }()
	defer srv.Close()

	const viewers = 3 * maxStreams
	for i := range viewers {
		var st *Stream
		waitSessionCondition(t, 5*time.Second, "a free stream", func() bool {
			opened, err := edge.OpenStream(context.Background())
			if err != nil && !errors.Is(err, ErrMaxStreams) {
				t.Fatalf("viewer %d: %v", i, err)
			}
			st = opened
			return err == nil
		})
		if _, err := io.WriteString(st, "GET /film HTTP/1.1\r\nHost: portico\r\n\r\n"); err != nil {
			t.Fatal(err)
		}
		if _, err := io.ReadFull(st, make([]byte, 4096)); err != nil {
			t.Fatal(err)
		}
		_ = st.Close()
	}
	waitSessionCondition(t, 5*time.Second, "every handler to return", func() bool {
		return entered.Load() == viewers && returned.Load() == viewers
	})
	waitSessionCondition(t, 5*time.Second, "every stream to be forgotten", func() bool {
		return edge.NumStreams() == 0 && server.NumStreams() == 0
	})
}

// A writer waiting for window from a peer that has closed must be told so, not left waiting.
func TestWriteEndsWhenThePeerCloses(t *testing.T) {
	c1, c2 := testTCPPair(t)
	client := NewClientSession(c1, MuxConfig{StreamWindow: 4096})
	server := NewServerSession(c2, MuxConfig{StreamWindow: 4096})
	defer client.Close()
	defer server.Close()
	st, err := client.OpenStream(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	peer, err := server.AcceptStream()
	if err != nil {
		t.Fatal(err)
	}
	wrote := make(chan error, 1)
	go func() {
		_, err := peer.Write(make([]byte, 64*1024))
		wrote <- err
	}()
	time.Sleep(50 * time.Millisecond) // let it fill the window and wait
	_ = st.Close()
	select {
	case err := <-wrote:
		if !errors.Is(err, ErrStreamClosed) {
			t.Fatalf("Write = %v, want ErrStreamClosed", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Write is still waiting for a peer that has closed")
	}
}

// Data for a stream this side has closed is answered with a reset and the stream forgotten, so a
// peer that takes no notice of the close still stops.
func TestDataForAClosedStreamIsAnsweredWithAReset(t *testing.T) {
	c1, raw := testTCPPair(t)
	defer raw.Close()
	client := NewClientSession(c1, MuxConfig{})
	defer client.Close()
	st, err := client.OpenStream(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_ = st.Close()
	if err := writeRawMuxFrame(raw, FrameData, st.ID(), []byte("late")); err != nil {
		t.Fatal(err)
	}
	_ = raw.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		var hdr [FrameHeaderSize]byte
		if _, err := io.ReadFull(raw, hdr[:]); err != nil {
			t.Fatalf("no reset arrived: %v", err)
		}
		payload := make([]byte, binary.BigEndian.Uint32(hdr[5:9]))
		if _, err := io.ReadFull(raw, payload); err != nil {
			t.Fatal(err)
		}
		if FrameType(hdr[0]) == FrameClose && bytes.Equal(payload, []byte{closeFlagRST}) {
			break
		}
	}
	waitSessionCondition(t, 3*time.Second, "the stream to be forgotten", func() bool { return client.NumStreams() == 0 })
}

// A network path that dies during playback leaves a data write stuck in the connection. The
// keepalive must still end the session, and opening a stream must not get stuck behind it.
func TestKeepAliveEndsASessionWhoseWritesAreStuck(t *testing.T) {
	c1, dead := net.Pipe() // nothing ever reads the other end, so every write waits
	defer dead.Close()
	s := NewClientSession(c1, MuxConfig{KeepAliveInterval: 300 * time.Millisecond, KeepAliveTimeout: 300 * time.Millisecond})
	defer s.Close()

	opened := make(chan *Stream, 1)
	go func() {
		st, _ := s.OpenStream(context.Background())
		_, _ = s.OpenStream(context.Background())
		opened <- st
	}()
	select {
	case st := <-opened:
		go func() { _, _ = st.Write(make([]byte, 64*1024)) }()
	case <-time.After(200 * time.Millisecond):
		t.Fatal("OpenStream waited for a connection that takes no writes")
	}
	select {
	case <-s.Closed():
	case <-time.After(3 * time.Second):
		t.Fatal("the session is still open though nothing has been received")
	}
}

func TestOpenCarriesTheViewersAddress(t *testing.T) {
	c1, c2 := testTCPPair(t)
	client := NewClientSession(c1, MuxConfig{})
	server := NewServerSession(c2, MuxConfig{})
	defer client.Close()
	defer server.Close()
	for _, want := range []netip.AddrPort{
		netip.MustParseAddrPort("203.0.113.7:51234"),
		netip.MustParseAddrPort("[2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff]:65535"),
		{},
	} {
		if _, err := client.OpenStreamFor(context.Background(), want); err != nil {
			t.Fatal(err)
		}
		st, err := server.AcceptStream()
		if err != nil {
			t.Fatal(err)
		}
		if st.ViewerAddr() != want {
			t.Fatalf("viewer = %v, want %v", st.ViewerAddr(), want)
		}
	}
}

// When a budget shared by many tunnels is full, the client that has stopped reading loses its
// stream, not whichever one happens to receive data next.
func TestAFullSharedBudgetResetsTheStalledStream(t *testing.T) {
	for _, tc := range []struct {
		name string
		// stalledFor is how long ago the holder last read. A reader that has not stalled is
		// still the one to go when it holds the most.
		stalledFor time.Duration
		held       int
	}{{"largest holder", 0, 48 * 1024}, {"stalled holder of less", 2 * stalledReadAfter, 20 * 1024}} {
		t.Run(tc.name, func(t *testing.T) {
			budget := NewBufferBudget(64 * 1024)
			open := func() (sender, receiver *Stream) {
				c1, c2 := testTCPPair(t)
				edge := NewClientSession(c1, MuxConfig{GlobalBuffer: budget})
				server := NewServerSession(c2, MuxConfig{})
				t.Cleanup(func() { _ = edge.Close(); _ = server.Close() })
				receiver, err := edge.OpenStream(context.Background())
				if err != nil {
					t.Fatal(err)
				}
				sender, err = server.AcceptStream()
				if err != nil {
					t.Fatal(err)
				}
				return sender, receiver
			}
			stalledSender, stalled := open()
			playingSender, playing := open()

			if _, err := stalledSender.Write(make([]byte, tc.held)); err != nil {
				t.Fatal(err)
			}
			waitSessionCondition(t, 3*time.Second, "the holder's data", func() bool { return budget.Used() == int64(tc.held) })
			stalled.mu.Lock()
			stalled.lastReadNs -= int64(tc.stalledFor)
			stalled.mu.Unlock()

			film := make([]byte, 60*1024)
			go func() { _, _ = playingSender.Write(film[:30*1024]); _, _ = playingSender.Write(film[30*1024:]) }()
			waitSessionCondition(t, 3*time.Second, "the holder to be reset", func() bool {
				stalled.mu.Lock()
				defer stalled.mu.Unlock()
				return stalled.localClosed
			})
			_ = playing.SetReadDeadline(time.Now().Add(3 * time.Second))
			if _, err := io.ReadFull(playing, make([]byte, len(film))); err != nil {
				t.Fatalf("the playing stream was cut: %v", err)
			}
		})
	}
}
