package relayproto

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"io"
	"net"
	"sync"
	"testing"
	"time"
)

func writeRawMuxFrame(w io.Writer, typ FrameType, streamID uint32, payload []byte) error {
	var hdr [FrameHeaderSize]byte
	hdr[0] = byte(typ)
	binary.BigEndian.PutUint32(hdr[1:5], streamID)
	binary.BigEndian.PutUint32(hdr[5:9], uint32(len(payload)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		_, err := w.Write(payload)
		return err
	}
	return nil
}

func TestMuxRejectsWrongStreamIDParity(t *testing.T) {
	for _, tc := range []struct {
		name      string
		newSess   func(net.Conn) *Session
		badPeerID uint32
	}{
		{
			name:      "server_rejects_even_peer_stream",
			newSess:   func(c net.Conn) *Session { return NewServerSession(c, MuxConfig{}) },
			badPeerID: 2, // server owns even IDs; client must only open odd
		},
		{
			name:      "client_rejects_odd_peer_stream",
			newSess:   func(c net.Conn) *Session { return NewClientSession(c, MuxConfig{}) },
			badPeerID: 1, // client owns odd IDs; server must only open even
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c1, c2 := net.Pipe()
			defer c1.Close()
			defer c2.Close()

			sess := tc.newSess(c1)
			defer sess.Close()

			if err := writeRawMuxFrame(c2, FrameOpen, tc.badPeerID, nil); err != nil {
				t.Fatalf("writeRawMuxFrame: %v", err)
			}
			select {
			case <-sess.Closed():
			case <-time.After(2 * time.Second):
				t.Fatal("session did not close on wrong-parity FrameOpen")
			}
		})
	}
}

func TestMuxRejectsOversizedPingAndCtrlQueueFlood(t *testing.T) {
	t.Run("oversized_ping_payload", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c1.Close()
		defer c2.Close()

		sess := NewServerSession(c1, MuxConfig{})
		defer sess.Close()

		bigPing := bytes.Repeat([]byte("P"), MaxPingPayload+1)
		if err := writeRawMuxFrame(c2, FramePing, 0, bigPing); err != nil {
			t.Fatalf("writeRawMuxFrame: %v", err)
		}
		select {
		case <-sess.Closed():
		case <-time.After(2 * time.Second):
			t.Fatal("session did not close on oversized FramePing")
		}
	})

	t.Run("ctrl_queue_flood_without_reading", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c1.Close()
		defer c2.Close()

		sess := NewServerSession(c1, MuxConfig{})
		defer sess.Close()

		// Send pings without ever reading pongs from c2 so ctrlLoop blocks on write and ctrlQueue fills.
		go func() {
			for i := 0; i < maxCtrlQueue+64; i++ {
				if err := writeRawMuxFrame(c2, FramePing, 0, []byte("12345678")); err != nil {
					return
				}
			}
		}()

		select {
		case <-sess.Closed():
		case <-time.After(3 * time.Second):
			t.Fatal("session did not shut down when ctrlQueue overflowed")
		}
	})
}

func TestMuxRejectsZeroAndOverflowWindowUpdate(t *testing.T) {
	for _, tc := range []struct {
		name   string
		deltas []uint32
	}{
		{name: "zero_delta", deltas: []uint32{0}},
		{name: "overflow_delta", deltas: []uint32{0x7fffffff, 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c1, c2 := net.Pipe()
			defer c1.Close()
			defer c2.Close()

			sess := NewServerSession(c1, MuxConfig{StreamWindow: 64 * 1024})
			defer sess.Close()

			if err := writeRawMuxFrame(c2, FrameOpen, 1, nil); err != nil {
				t.Fatalf("open: %v", err)
			}
			st, err := sess.AcceptStream()
			if err != nil {
				t.Fatalf("AcceptStream: %v", err)
			}
			defer st.Close()

			for _, d := range tc.deltas {
				var buf [4]byte
				binary.BigEndian.PutUint32(buf[:], d)
				if err := writeRawMuxFrame(c2, FrameWindowUpdate, 1, buf[:]); err != nil {
					break
				}
			}
			select {
			case <-sess.Closed():
			case <-time.After(2 * time.Second):
				t.Fatalf("session did not close on %s WindowUpdate", tc.name)
			}
		})
	}
}

func TestMuxBidirectionalConcurrentStress(t *testing.T) {
	c1, c2 := net.Pipe()
	client := NewClientSession(c1, MuxConfig{StreamWindow: 32 * 1024})
	server := NewServerSession(c2, MuxConfig{StreamWindow: 32 * 1024})
	defer client.Close()
	defer server.Close()

	echo := func(s *Session) {
		for {
			st, err := s.AcceptStream()
			if err != nil {
				return
			}
			go func(st *Stream) {
				defer st.Close()
				_, _ = io.Copy(st, st)
			}(st)
		}
	}
	go echo(server)
	go echo(client)

	var wg sync.WaitGroup
	for _, s := range []*Session{client, server} {
		for i := range 6 {
			wg.Add(1)
			go func(sess *Session, idx int) {
				defer wg.Done()
				if _, err := sess.Ping(context.Background()); err != nil {
					t.Errorf("Ping: %v", err)
				}
				st, err := sess.OpenStream(context.Background())
				if err != nil {
					t.Errorf("OpenStream: %v", err)
					return
				}
				defer st.Close()
				msg := bytes.Repeat([]byte{byte('a' + idx)}, 40*1024)
				errCh := make(chan error, 1)
				go func() {
					_, err := st.Write(msg)
					errCh <- err
				}()
				got := make([]byte, len(msg))
				if _, err := io.ReadFull(st, got); err != nil {
					t.Errorf("ReadFull: %v", err)
					return
				}
				if err := <-errCh; err != nil {
					t.Errorf("Write: %v", err)
					return
				}
				if !bytes.Equal(got, msg) {
					t.Errorf("echo mismatch")
				}
			}(s, i)
		}
	}
	wg.Wait()
}

type byteConn struct {
	net.Conn
	r *bytes.Reader
}

func (b *byteConn) Read(p []byte) (int, error)         { return b.r.Read(p) }
func (b *byteConn) SetReadDeadline(t time.Time) error  { return nil }
func (b *byteConn) Close() error                       { return nil }

func FuzzPeekClientHelloSNI(f *testing.F) {
	f.Add([]byte{})
	f.Add([]byte{0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00})
	f.Add([]byte("GET / HTTP/1.1\r\nHost: evil\r\n\r\n"))
	f.Fuzz(func(t *testing.T, data []byte) {
		conn := &byteConn{r: bytes.NewReader(data)}
		_, replay, err := PeekClientHelloSNI(conn, time.Second)
		if err == nil && replay != nil {
			all, _ := io.ReadAll(replay)
			if !bytes.Equal(all, data) {
				t.Fatalf("replay bytes diverged from input")
			}
		}
	})
}

func FuzzVerifyGrant(f *testing.F) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	f.Add("")
	f.Add("abc.def")
	f.Add("eyJ2IjoxfQ.AAAA")
	f.Fuzz(func(t *testing.T, token string) {
		if _, err := VerifyGrant(token, pub, time.Now()); err == nil {
			t.Fatalf("VerifyGrant unexpectedly accepted fuzz token %q", token)
		}
	})
}
