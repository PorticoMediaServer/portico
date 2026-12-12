package relayclient

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/hosted"
	"github.com/PorticoMediaServer/portico/server-next/internal/relayproto"
)

func TestDormantWhenDisabledMakesZeroNetworkCalls(t *testing.T) {
	var calls atomic.Int32
	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))

	mgr := New(Options{
		Enabled: false,
		FetchGrant: func(ctx context.Context, serverID string) (hosted.RelayGrantResult, error) {
			calls.Add(1)
			return hosted.RelayGrantResult{}, hosted.ErrRelayDormant
		},
		DormantRecheck: 20 * time.Millisecond,
		Log:            log,
	})
	mgr.Linked("srv_dormant")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		mgr.Run(ctx)
		close(done)
	}()

	time.Sleep(80 * time.Millisecond)
	cancel()
	<-done

	if calls.Load() != 0 {
		t.Fatalf("expected 0 FetchGrant calls when disabled, got %d", calls.Load())
	}
	if mgr.Status().State != "dormant" {
		t.Fatalf("status = %q, want dormant", mgr.Status().State)
	}
	if logBuf.Len() != 0 {
		t.Fatalf("expected zero warn/error logs when dormant, got %q", logBuf.String())
	}
}

func TestDormantOn404Or503HasZeroErrorSpam(t *testing.T) {
	var calls atomic.Int32
	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))

	mgr := New(Options{
		Enabled: true,
		FetchGrant: func(ctx context.Context, serverID string) (hosted.RelayGrantResult, error) {
			calls.Add(1)
			return hosted.RelayGrantResult{RetryAfterMs: 25}, hosted.ErrRelayDormant
		},
		DormantRecheck: 25 * time.Millisecond,
		Log:            log,
	})
	mgr.Linked("srv_dormant404")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		mgr.Run(ctx)
		close(done)
	}()

	time.Sleep(90 * time.Millisecond)
	cancel()
	<-done

	if calls.Load() == 0 {
		t.Fatalf("expected at least 1 FetchGrant poll when enabled")
	}
	if mgr.Status().State != "dormant" {
		t.Fatalf("status = %q, want dormant", mgr.Status().State)
	}
	if logBuf.Len() != 0 {
		t.Fatalf("expected zero info/warn/error logs on dormant 404/503, got %q", logBuf.String())
	}
}

func testEdgeCert(t *testing.T) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "relay-edge.test"},
		DNSNames:     []string{"relay-edge.test"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, pool
}

type mockRelayServer struct {
	ln       net.Listener
	pool     *x509.CertPool
	sessions chan *relayproto.Session
	mu       sync.Mutex
	all      []*relayproto.Session
}

func startMockRelayServer(t *testing.T) *mockRelayServer {
	t.Helper()
	cert, pool := testEdgeCert(t)
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := &mockRelayServer{
		ln:       ln,
		pool:     pool,
		sessions: make(chan *relayproto.Session, 8),
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				if _, err := relayproto.ReadHandshake(conn); err != nil {
					_ = conn.Close()
					return
				}
				if err := relayproto.WriteHandshakeReply(conn, relayproto.StatusOK, ""); err != nil {
					_ = conn.Close()
					return
				}
				sess := relayproto.NewClientSession(conn, relayproto.MuxConfig{})
				srv.mu.Lock()
				srv.all = append(srv.all, sess)
				srv.mu.Unlock()
				srv.sessions <- sess
			}(c)
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		srv.mu.Lock()
		for _, s := range srv.all {
			_ = s.Close()
		}
		srv.mu.Unlock()
	})
	return srv
}

func TestMakeBeforeBreakGrantRotation(t *testing.T) {
	srv := startMockRelayServer(t)

	var grantNum atomic.Int32
	mgr := New(Options{
		Enabled:      true,
		KeepAlive:    -1,
		DrainTimeout: 3 * time.Second,
		BaseBackoff:  20 * time.Millisecond,
		TLSConfig:    &tls.Config{ServerName: "relay-edge.test", RootCAs: srv.pool},
		FetchGrant: func(ctx context.Context, serverID string) (hosted.RelayGrantResult, error) {
			n := grantNum.Add(1)
			now := time.Now().UTC()
			ttl := time.Hour
			bitrate := int64(20_000_000)
			if n == 1 {
				// Rotation triggers at 3/4 * ttl (~600ms) while grant stays valid for another ~200ms+,
				// giving ample headroom under -race to verify in-flight stream survival across rotation.
				ttl = 1200 * time.Millisecond
				bitrate = 10_000_000
			}
			return hosted.RelayGrantResult{
				Grant: "grant-token",
				Relay: relayproto.GrantClaims{
					Version:              1,
					ServerID:             serverID,
					Namespace:            "ptc-mbb12345678901234567",
					Node:                 "us-east-1",
					TunnelAddress:        srv.ln.Addr().String(),
					PublicOrigin:         "https://relay.ptc-mbb12345678901234567.portico.direct",
					MaxStreamBitrateBps:  bitrate,
					MaxConcurrentStreams: 4,
					IssuedAt:             now,
					ExpiresAt:            now.Add(ttl),
				},
			}, nil
		},
	})
	mgr.Linked("srv_mbb")

	ctx, cancel := context.WithCancel(context.Background())
	mgrDone := make(chan struct{})
	go func() {
		defer close(mgrDone)
		mgr.Run(ctx)
	}()
	defer func() {
		cancel()
		<-mgrDone
	}()

	// Wait for Tunnel 1.
	var sess1 *relayproto.Session
	select {
	case sess1 = <-srv.sessions:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for initial tunnel session")
	}

	// Open an in-flight stream S1 on Tunnel 1 before grant rotation fires.
	edgeStream1, err := sess1.OpenStream(context.Background())
	if err != nil {
		t.Fatalf("sess1.OpenStream: %v", err)
	}
	clientConn1, err := mgr.Listener().Accept()
	if err != nil {
		t.Fatalf("Listener.Accept stream 1: %v", err)
	}

	// Exchange pre-rotation bytes on S1.
	if _, err := edgeStream1.Write([]byte("before-rotation")); err != nil {
		t.Fatalf("edgeStream1 pre-rotation write: %v", err)
	}
	buf := make([]byte, len("before-rotation"))
	if _, err := io.ReadFull(clientConn1, buf); err != nil {
		t.Fatalf("clientConn1 pre-rotation read: %v", err)
	}
	if string(buf) != "before-rotation" {
		t.Fatalf("got %q, want before-rotation", string(buf))
	}

	// Wait for Tunnel 2 to connect proactively (make-before-break).
	var sess2 *relayproto.Session
	select {
	case sess2 = <-srv.sessions:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for replacement tunnel session during rotation")
	}

	// Verify Tunnel 1 is draining (NOT closed yet!) and status already reflects Grant 2.
	deadline := time.Now().Add(2 * time.Second)
	for mgr.Status().MaxStreamBitrateBps != 20_000_000 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := mgr.Status().MaxStreamBitrateBps; got != 20_000_000 {
		t.Fatalf("Manager.Status().MaxStreamBitrateBps = %d, want 20000000 after swap", got)
	}
	if got := mgr.DrainingCount(); got != 1 {
		t.Fatalf("Manager.DrainingCount() = %d, want 1 while S1 is active", got)
	}

	// New stream S2 must route cleanly through Tunnel 2 while S1 stays alive on Tunnel 1.
	edgeStream2, err := sess2.OpenStream(context.Background())
	if err != nil {
		t.Fatalf("sess2.OpenStream: %v", err)
	}
	clientConn2, err := mgr.Listener().Accept()
	if err != nil {
		t.Fatalf("Listener.Accept stream 2: %v", err)
	}
	if _, err := edgeStream2.Write([]byte("on-new-session")); err != nil {
		t.Fatalf("edgeStream2 write: %v", err)
	}
	buf2 := make([]byte, len("on-new-session"))
	if _, err := io.ReadFull(clientConn2, buf2); err != nil {
		t.Fatalf("clientConn2 read: %v", err)
	}
	if string(buf2) != "on-new-session" {
		t.Fatalf("stream 2 got %q, want on-new-session", string(buf2))
	}
	_ = edgeStream2.Close()
	_ = clientConn2.Close()

	// S1 on draining Tunnel 1 must STILL be completely alive and transfer post-rotation bytes!
	if _, err := clientConn1.Write([]byte("after-rotation-ok")); err != nil {
		t.Fatalf("clientConn1 post-rotation write failed (stream dropped on rotation!): %v", err)
	}
	bufAfter := make([]byte, len("after-rotation-ok"))
	if _, err := io.ReadFull(edgeStream1, bufAfter); err != nil {
		t.Fatalf("edgeStream1 post-rotation read failed: %v", err)
	}
	if string(bufAfter) != "after-rotation-ok" {
		t.Fatalf("stream 1 post-rotation got %q, want after-rotation-ok", string(bufAfter))
	}

	// Finishing S1 must allow Tunnel 1 to retire cleanly.
	_ = edgeStream1.Close()
	_ = clientConn1.Close()

	drainDeadline := time.Now().Add(2 * time.Second)
	for mgr.DrainingCount() != 0 && time.Now().Before(drainDeadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := mgr.DrainingCount(); got != 0 {
		t.Fatalf("Manager.DrainingCount() = %d after S1 finished, want 0", got)
	}
	select {
	case <-sess1.Closed():
	case <-time.After(2 * time.Second):
		t.Fatal("draining Tunnel 1 did not close after its last stream finished")
	}
	if mgr.Status().State != "active" {
		t.Fatalf("Manager.Status().State = %q, want active", mgr.Status().State)
	}
}

func TestMakeBeforeBreakRotationRetryKeepsSessionAlive(t *testing.T) {
	srv := startMockRelayServer(t)

	var calls atomic.Int32
	mgr := New(Options{
		Enabled:      true,
		KeepAlive:    -1,
		DrainTimeout: 2 * time.Second,
		BaseBackoff:  15 * time.Millisecond,
		MaxBackoff:   30 * time.Millisecond,
		TLSConfig:    &tls.Config{ServerName: "relay-edge.test", RootCAs: srv.pool},
		FetchGrant: func(ctx context.Context, serverID string) (hosted.RelayGrantResult, error) {
			c := calls.Add(1)
			now := time.Now().UTC()
			if c == 2 || c == 3 {
				return hosted.RelayGrantResult{}, errors.New("temporary control plane 503")
			}
			ttl := time.Hour
			if c == 1 {
				ttl = 800 * time.Millisecond
			}
			return hosted.RelayGrantResult{
				Grant: "grant-token",
				Relay: relayproto.GrantClaims{
					Version:       1,
					ServerID:      serverID,
					Namespace:     "ptc-retry123456789012345",
					Node:          "us-east-1",
					TunnelAddress: srv.ln.Addr().String(),
					PublicOrigin:  "https://relay.ptc-retry123456789012345.portico.direct",
					IssuedAt:      now,
					ExpiresAt:     now.Add(ttl),
				},
			}, nil
		},
	})
	mgr.Linked("srv_retry")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		mgr.Run(ctx)
	}()
	defer func() {
		cancel()
		<-done
	}()

	sess1 := <-srv.sessions
	edgeStream, err := sess1.OpenStream(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer edgeStream.Close()
	clientConn, err := mgr.Listener().Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer clientConn.Close()

	// Wait for Tunnel 2 after the 2 failed refresh attempts.
	select {
	case <-srv.sessions:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for replacement tunnel after retries (FetchGrant calls=%d)", calls.Load())
	}
	if calls.Load() < 4 {
		t.Fatalf("expected >=4 FetchGrant calls (1 initial + 2 failures + 1 success), got %d", calls.Load())
	}

	// Stream on Tunnel 1 must have survived all refresh retries.
	if _, err := edgeStream.Write([]byte("still-alive")); err != nil {
		t.Fatalf("stream dropped during failed refresh retries: %v", err)
	}
	got := make([]byte, len("still-alive"))
	if _, err := io.ReadFull(clientConn, got); err != nil {
		t.Fatalf("read failed after refresh retries: %v", err)
	}
	if string(got) != "still-alive" {
		t.Fatalf("got %q, want still-alive", string(got))
	}
}

func TestMakeBeforeBreakDrainTimeoutAndUnlinkTeardown(t *testing.T) {
	srv := startMockRelayServer(t)

	var calls atomic.Int32
	mgr := New(Options{
		Enabled:      true,
		KeepAlive:    -1,
		DrainTimeout: 120 * time.Millisecond,
		BaseBackoff:  15 * time.Millisecond,
		TLSConfig:    &tls.Config{ServerName: "relay-edge.test", RootCAs: srv.pool},
		FetchGrant: func(ctx context.Context, serverID string) (hosted.RelayGrantResult, error) {
			c := calls.Add(1)
			now := time.Now().UTC()
			ttl := time.Hour
			if c == 1 {
				ttl = 1200 * time.Millisecond
			}
			return hosted.RelayGrantResult{
				Grant: "grant-token",
				Relay: relayproto.GrantClaims{
					Version:       1,
					ServerID:      serverID,
					Namespace:     "ptc-drain123456789012345",
					Node:          "us-east-1",
					TunnelAddress: srv.ln.Addr().String(),
					PublicOrigin:  "https://relay.ptc-drain123456789012345.portico.direct",
					IssuedAt:      now,
					ExpiresAt:     now.Add(ttl),
				},
			}, nil
		},
	})
	mgr.Linked("srv_drain")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		mgr.Run(ctx)
	}()
	defer func() {
		cancel()
		<-done
	}()

	sess1 := <-srv.sessions
	st1, err := sess1.OpenStream(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer st1.Close()
	c1, err := mgr.Listener().Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer c1.Close()

	// Wait for rotation to Tunnel 2 while c1 stays intentionally open (stalled stream).
	sess2 := <-srv.sessions

	// Bounded DrainTimeout (120ms) must tear down sess1 cleanly even though c1 never closed.
	select {
	case <-sess1.Closed():
	case <-time.After(2 * time.Second):
		t.Fatal("stalled draining session did not close within DrainTimeout")
	}

	// Unlinked() must cleanly tear down the active replacement session too.
	mgr.Unlinked()
	select {
	case <-sess2.Closed():
	case <-time.After(2 * time.Second):
		t.Fatal("active replacement session did not close on Unlinked()")
	}
}
