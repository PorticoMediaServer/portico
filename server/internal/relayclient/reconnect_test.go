package relayclient

import (
	"context"
	"crypto/tls"
	"net"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/hosted"
	"github.com/PorticoMediaServer/portico/server/internal/relayproto"
)

func testGrant(srv *mockRelayServer, serverID string, ttl time.Duration) hosted.RelayGrantResult {
	now := time.Now().UTC()
	return hosted.RelayGrantResult{Grant: "grant-token", Relay: relayproto.GrantClaims{
		Version: 1, ServerID: serverID, Namespace: "ptc-reconnect", Node: "n1",
		TunnelAddress: srv.ln.Addr().String(), PublicOrigin: "https://relay.ptc-reconnect.portico.direct",
		IssuedAt: now, ExpiresAt: now.Add(ttl),
	}}
}

func runManager(t *testing.T, mgr *Manager) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		mgr.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
}

func nextSession(t *testing.T, srv *mockRelayServer) *relayproto.Session {
	t.Helper()
	select {
	case s := <-srv.sessions:
		return s
	case <-time.After(3 * time.Second):
		t.Fatal("no tunnel was opened")
		return nil
	}
}

// Portico Services being busy says nothing about the grant a tunnel is already open on.
func TestABusyAnswerAtRefreshKeepsTheTunnel(t *testing.T) {
	srv := startMockRelayServer(t)
	var calls atomic.Int32
	mgr := New(Options{
		Enabled: true, KeepAlive: -1, BaseBackoff: 10 * time.Millisecond,
		TLSConfig: &tls.Config{ServerName: "relay-edge.test", RootCAs: srv.pool},
		FetchGrant: func(_ context.Context, serverID string) (hosted.RelayGrantResult, error) {
			if calls.Add(1) > 1 {
				return hosted.RelayGrantResult{}, &hosted.BusyError{Wait: 1000 * time.Hour}
			}
			return testGrant(srv, serverID, 1200*time.Millisecond), nil
		},
	})
	mgr.Linked("srv_busy")
	runManager(t, mgr)
	sess := nextSession(t, srv)
	for deadline := time.Now().Add(3 * time.Second); calls.Load() < 2; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the grant was never refreshed")
		}
	}
	time.Sleep(100 * time.Millisecond)
	select {
	case <-sess.Closed():
		t.Fatal("a busy answer closed a tunnel whose grant is still good")
	default:
	}
	if got := mgr.Status().State; got != "active" {
		t.Fatalf("state = %q, want active", got)
	}
	// Once the tunnel does end, the wait it was told is still kept to.
	_ = sess.Close()
	time.Sleep(150 * time.Millisecond)
	if calls.Load() != 2 {
		t.Fatalf("Portico Services was asked %d times, though it said to wait", calls.Load())
	}
	if got := mgr.retryAfter(1000 * time.Hour); got != maxRetryAfter {
		t.Fatalf("a wait of 1000 hours is kept as %v, want %v", got, maxRetryAfter)
	}
}

// A relay restart drops every tunnel at once. Servers come back on the grants they hold, so the
// restart does not reach Portico Services.
func TestADroppedTunnelIsOpenedAgainOnTheSameGrant(t *testing.T) {
	srv := startMockRelayServer(t)
	var calls atomic.Int32
	mgr := New(Options{
		Enabled: true, KeepAlive: -1, BaseBackoff: 5 * time.Millisecond,
		TLSConfig: &tls.Config{ServerName: "relay-edge.test", RootCAs: srv.pool},
		FetchGrant: func(_ context.Context, serverID string) (hosted.RelayGrantResult, error) {
			calls.Add(1)
			return testGrant(srv, serverID, time.Hour), nil
		},
	})
	mgr.Linked("srv_reuse")
	runManager(t, mgr)
	for range 3 {
		_ = nextSession(t, srv).Close()
	}
	nextSession(t, srv)
	if calls.Load() != 1 {
		t.Fatalf("Portico Services was asked for %d grants, want 1", calls.Load())
	}
	// A new link is a new grant, even for the same server.
	mgr.Unlinked()
	mgr.Linked("srv_reuse")
	nextSession(t, srv)
	if calls.Load() != 2 {
		t.Fatalf("after linking again %d grants were asked for, want 2", calls.Load())
	}
}

// Two servers with one identity replace each other's tunnel the moment they connect, so a tunnel
// that did not last must not reset the backoff.
func TestTunnelsThatDoNotLastBackOff(t *testing.T) {
	srv := startMockRelayServer(t)
	var reconnects atomic.Int32
	mgr := New(Options{
		Enabled: true, KeepAlive: -1, BaseBackoff: 20 * time.Millisecond, MaxBackoff: time.Hour,
		TLSConfig: &tls.Config{ServerName: "relay-edge.test", RootCAs: srv.pool},
		FetchGrant: func(_ context.Context, serverID string) (hosted.RelayGrantResult, error) {
			return testGrant(srv, serverID, time.Hour), nil
		},
	})
	mgr.Linked("srv_twin")
	runManager(t, mgr)
	stop := time.After(1500 * time.Millisecond)
	for {
		select {
		case s := <-srv.sessions:
			reconnects.Add(1)
			_ = s.Close()
			continue
		case <-stop:
		}
		break
	}
	// The waits at least double from 16 ms, so no more than seven fit.
	if n := reconnects.Load(); n < 2 || n > 7 {
		t.Fatalf("%d tunnels in 1.5 s, want them to become rarer", n)
	}
}

func TestARelayedConnectionHasTheViewersAddress(t *testing.T) {
	c1, c2 := net.Pipe()
	edge := relayproto.NewClientSession(c1, relayproto.MuxConfig{})
	server := relayproto.NewServerSession(c2, relayproto.MuxConfig{})
	defer edge.Close()
	defer server.Close()
	for viewer, want := range map[string]string{
		"203.0.113.9:4000":   "203.0.113.9:4000",
		"[2001:db8::9]:4000": "[2001:db8::9]:4000",
		"192.168.1.20:4000":  "relay", // could be read as the home network
		"127.0.0.1:4000":     "relay",
		"100.100.20.3:4000":  "relay",
		"[fd00::20]:4000":    "relay",
		"[fe80::1]:4000":     "relay",
		"":                   "relay",
	} {
		addr, _ := netip.ParseAddrPort(viewer)
		if _, err := edge.OpenStreamFor(context.Background(), addr); err != nil {
			t.Fatal(err)
		}
		st, err := server.AcceptStream()
		if err != nil {
			t.Fatal(err)
		}
		conn := &RelayConn{Stream: st}
		if got := conn.RemoteAddr().String(); got != want {
			t.Errorf("viewer %q has address %q, want %q", viewer, got, want)
		}
		if _, _, relayed := conn.RelayContext(); !relayed {
			t.Errorf("viewer %q is not marked as relayed", viewer)
		}
	}
}
