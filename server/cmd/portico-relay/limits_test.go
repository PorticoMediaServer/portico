package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/relayproto"
)

func testEdge(t *testing.T, cfg EdgeConfig) *Edge {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ControlPubKey, cfg.KeepAlive = pub, -1
	edge, err := NewEdge(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return edge
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// failingListener fails to accept a few times, as a process out of descriptors does.
type failingListener struct {
	net.Listener
	mu    sync.Mutex
	fails int
}

func (l *failingListener) Accept() (net.Conn, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.fails > 0 {
		l.fails--
		return nil, &net.OpError{Op: "accept", Err: syscall.EMFILE}
	}
	return l.Listener.Accept()
}

func TestRunningOutOfDescriptorsDoesNotEndTheAcceptLoop(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	edge := testEdge(t, EdgeConfig{})
	accepted := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		edge.acceptLoop(context.Background(), &failingListener{Listener: ln, fails: 4}, func(_ context.Context, c net.Conn) {
			_ = c.Close()
			accepted <- struct{}{}
		})
	}()
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	select {
	case <-accepted:
	case <-time.After(3 * time.Second):
		t.Fatal("no connection was accepted after the errors passed")
	}
	_ = ln.Close()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("the loop outlived its listener")
	}
}

func TestAdmissionLimitsEachSourceAndTheTotal(t *testing.T) {
	var a admission
	leave, ok := a.enter("one", 3, 2)
	if !ok {
		t.Fatal("the first connection was refused")
	}
	if _, ok := a.enter("one", 3, 2); !ok {
		t.Fatal("the second connection was refused")
	}
	if _, ok := a.enter("one", 3, 2); ok {
		t.Fatal("one source took more than its share")
	}
	if _, ok := a.enter("two", 3, 2); !ok {
		t.Fatal("another source was refused")
	}
	if _, ok := a.enter("three", 3, 2); ok {
		t.Fatal("the total was exceeded")
	}
	leave()
	leave() // giving a place back twice gives back one
	if a.count() != 2 {
		t.Fatalf("count = %d, want 2", a.count())
	}
}

// registerTunnel puts a tunnel for a server straight on the edge and answers the server's end.
func registerTunnel(t *testing.T, edge *Edge, sni string) *relayproto.Session {
	t.Helper()
	c1, c2 := net.Pipe()
	claims := relayproto.GrantClaims{ServerID: "srv_limits", IssuedAt: edge.now(), ExpiresAt: edge.now().Add(time.Hour)}
	usage, _ := edge.getOrCreateUsage(claims)
	session := relayproto.NewClientSession(c1, edge.muxConfigForGrant(claims))
	server := relayproto.NewServerSession(c2, relayproto.MuxConfig{})
	edge.tunnels[sni] = &tunnelEntry{sni: sni, claims: claims, session: session, usage: usage,
		replacedCh: make(chan struct{}), drainNotify: make(chan struct{}, 1)}
	t.Cleanup(func() { _ = session.Close(); _ = server.Close() })
	return server
}

// clientHello is the first message of a TLS handshake for sni.
func clientHello(t *testing.T, sni string) []byte {
	t.Helper()
	name := append([]byte{0, byte(len(sni) + 3), 0, 0, byte(len(sni))}, sni...)
	ext := append([]byte{0, 0, 0, byte(len(name))}, name...)
	body := append([]byte{3, 3}, make([]byte, 32)...)
	body = append(body, 0, 0, 2, 0x13, 0x01, 1, 0, 0, byte(len(ext)))
	body = append(body, ext...)
	hello := append([]byte{1, 0, 0, byte(len(body))}, body...)
	return append([]byte{0x16, 3, 1, 0, byte(len(hello))}, hello...)
}

// A connection that names a server and then says nothing is closed, so idle sockets cannot hold
// a server's connections. One that goes on with its handshake is left alone.
func TestAViewerThatNeverGoesOnWithItsHandshakeIsClosed(t *testing.T) {
	const sni = "relay.ptc-limits.portico.direct"
	edge := testEdge(t, EdgeConfig{PublicHandshake: 150 * time.Millisecond})
	server := registerTunnel(t, edge, sni)
	go func() {
		for {
			st, err := server.AcceptStream()
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(io.Discard, st); _ = st.Close() }()
		}
	}()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go edge.acceptLoop(context.Background(), ln, edge.handlePublicConn)

	dial := func() net.Conn {
		c, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := c.Write(clientHello(t, sni)); err != nil {
			t.Fatal(err)
		}
		return c
	}
	silent, going := dial(), dial()
	defer silent.Close()
	defer going.Close()
	if _, err := going.Write([]byte{0x14, 3, 3, 0, 1, 1}); err != nil {
		t.Fatal(err)
	}
	_ = silent.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := silent.Read(make([]byte, 1)); err == nil || errors.Is(err, context.DeadlineExceeded) || isTimeout(err) {
		t.Fatalf("a silent connection is still open: %v", err)
	}
	_ = going.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	if _, err := going.Read(make([]byte, 1)); !isTimeout(err) {
		t.Fatalf("a connection that went on with its handshake was closed: %v", err)
	}
	if edge.unproven.count() != 0 {
		t.Fatalf("%d connections still count as unproven", edge.unproven.count())
	}
}

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func TestAViewerThatStopsReadingIsClosed(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c2.Close()
	viewer := &publicConn{Conn: c1, writeIdle: 50 * time.Millisecond}
	go func() { _, _ = io.ReadFull(c2, make([]byte, 1)) }()
	if _, err := viewer.Write([]byte{1}); err != nil {
		t.Fatalf("a viewer that reads was refused: %v", err)
	}
	if _, err := viewer.Write([]byte{2}); !isTimeout(err) {
		t.Fatalf("Write to a viewer that stopped reading = %v, want a timeout", err)
	}
}

// An answer that is lost after the bytes were counted leads to the same report again, under the
// same ID; bytes counted since go in the next.
func TestUsageSentAgainKeepsItsReportID(t *testing.T) {
	var mu sync.Mutex
	var got []relayproto.UsageReport
	lose := true
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var rollup relayproto.UsageRollup
		_ = json.NewDecoder(r.Body).Decode(&rollup)
		mu.Lock()
		defer mu.Unlock()
		got = append(got, rollup.Reports...)
		if lose {
			lose = false
			w.WriteHeader(http.StatusBadGateway)
		}
	}))
	defer control.Close()
	now := time.Now()
	edge := testEdge(t, EdgeConfig{ControlURL: control.URL, Now: func() time.Time { return now }})
	usage, _ := edge.getOrCreateUsage(relayproto.GrantClaims{ServerID: "srv_usage", IssuedAt: now, ExpiresAt: now.Add(time.Hour)})

	_ = usage.addBytes(1000)
	edge.FlushUsage(context.Background())
	_ = usage.addBytes(234)
	edge.FlushUsage(context.Background())
	edge.FlushUsage(context.Background())
	edge.FlushUsage(context.Background())

	mu.Lock()
	defer mu.Unlock()
	if len(got) != 3 || got[0].Bytes != 1000 || got[1].Bytes != 1000 || got[2].Bytes != 234 {
		t.Fatalf("reports = %+v, want 1000, 1000 again, then 234", got)
	}
	if got[0].ID == "" || got[0].ID != got[1].ID || got[2].ID == got[0].ID {
		t.Fatalf("report IDs = %q %q %q", got[0].ID, got[1].ID, got[2].ID)
	}
}

func TestUsageOfServersThatHaveGoneIsForgotten(t *testing.T) {
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer control.Close()
	now := time.Now()
	edge := testEdge(t, EdgeConfig{ControlURL: control.URL, Now: func() time.Time { return now }})
	usage, _ := edge.getOrCreateUsage(relayproto.GrantClaims{ServerID: "srv_gone", IssuedAt: now, ExpiresAt: now.Add(time.Hour)})
	edge.FlushUsage(context.Background())
	if len(edge.usage) != 1 {
		t.Fatal("a server whose grant is still good was forgotten, and with it the check against older grants")
	}
	now = now.Add(2 * time.Hour)
	leave, _ := usage.conns.enter("203.0.113.1", 1, 1)
	edge.FlushUsage(context.Background())
	if len(edge.usage) != 1 {
		t.Fatal("a server with an open connection was forgotten")
	}
	leave()
	_ = usage.addBytes(10)
	edge.forgetIdleServers()
	if len(edge.usage) != 1 {
		t.Fatal("a server with bytes to report was forgotten")
	}
	edge.FlushUsage(context.Background())
	if len(edge.usage) != 0 {
		t.Fatal("a server that has gone is still held")
	}
}
