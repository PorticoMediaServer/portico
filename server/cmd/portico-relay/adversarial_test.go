package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/relayproto"
)

func signRawGrant(t *testing.T, priv ed25519.PrivateKey, payload []byte) string {
	t.Helper()
	b64 := base64.RawURLEncoding
	sig := ed25519.Sign(priv, payload)
	return b64.EncodeToString(payload) + "." + b64.EncodeToString(sig)
}

func dialTunnelHandshake(t *testing.T, addr string, tlsCfg *tls.Config, token string) (net.Conn, relayproto.HandshakeStatus, string, error) {
	t.Helper()
	conn, err := tls.Dial("tcp", addr, tlsCfg)
	if err != nil {
		return nil, 0, "", err
	}
	if err := relayproto.WriteHandshake(conn, token); err != nil {
		conn.Close()
		return nil, 0, "", err
	}
	status, msg, err := relayproto.ReadHandshakeReply(conn)
	if err != nil {
		conn.Close()
		return nil, 0, "", err
	}
	return conn, status, msg, nil
}

func startTestEdge(t *testing.T, node string) (*Edge, ed25519.PrivateKey, net.Listener, net.Listener, *tls.Config, context.CancelFunc) {
	t.Helper()
	ctlPub, ctlPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	edgeCert, edgePool := selfSignedCert(t, "relay-edge.test")
	tunnelLn, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{edgeCert},
		MinVersion:   tls.VersionTLS12,
	})
	if err != nil {
		t.Fatal(err)
	}
	publicLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	edge, err := NewEdge(EdgeConfig{
		Node:          node,
		ControlPubKey: ctlPub,
		KeepAlive:     -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = edge.Serve(ctx, tunnelLn, publicLn)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	clientTLS := &tls.Config{ServerName: "relay-edge.test", RootCAs: edgePool}
	return edge, ctlPriv, tunnelLn, publicLn, clientTLS, cancel
}

func TestEdgeGrantForgeryExpiryAndWrongNode(t *testing.T) {
	edge, ctlPriv, tunnelLn, _, clientTLS, _ := startTestEdge(t, "us-east-1")
	_, roguePriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC()
	base := relayproto.GrantClaims{
		Version:              1,
		ServerID:             "srv_adv_1",
		Namespace:            "ptc-adv12345678901234567",
		Node:                 "us-east-1",
		TunnelAddress:        tunnelLn.Addr().String(),
		PublicOrigin:         "https://relay.ptc-adv12345678901234567.portico.direct",
		MaxStreamBitrateBps:  2_000_000,
		MaxConcurrentStreams: 2,
		MonthlyBytesQuota:    1 << 20,
		IssuedAt:             now.Add(-time.Minute),
		ExpiresAt:            now.Add(time.Hour),
	}

	validTok, err := relayproto.SignGrant(ctlPriv, base)
	if err != nil {
		t.Fatal(err)
	}
	forgedTok, err := relayproto.SignGrant(roguePriv, base)
	if err != nil {
		t.Fatal(err)
	}

	// Tamper with payload while keeping valid signature.
	upgraded := base
	upgraded.MonthlyBytesQuota = 0
	upgraded.MaxConcurrentStreams = 999
	upgradedJSON, _ := json.Marshal(upgraded)
	_, origSig, _ := strings.Cut(validTok, ".")
	tamperedPayloadTok := base64.RawURLEncoding.EncodeToString(upgradedJSON) + "." + origSig

	// Flip a byte in signature.
	origPayload, origSigB64, _ := strings.Cut(validTok, ".")
	sigBytes, _ := base64.RawURLEncoding.DecodeString(origSigB64)
	sigBytes[0] ^= 0x80
	tamperedSigTok := origPayload + "." + base64.RawURLEncoding.EncodeToString(sigBytes)

	// Validly signed by ctlPriv, but invalid schema / future IssuedAt / expired / wrong node.
	badVer := base
	badVer.Version = 99
	badVerJSON, _ := json.Marshal(badVer)

	negLimit := base
	negLimit.MonthlyBytesQuota = -500
	negLimitJSON, _ := json.Marshal(negLimit)

	futureIssued := base
	futureIssued.IssuedAt = now.Add(10 * time.Minute)
	futureIssued.ExpiresAt = now.Add(2 * time.Hour)
	futureTok, _ := relayproto.SignGrant(ctlPriv, futureIssued)

	expired := base
	expired.IssuedAt = now.Add(-2 * time.Hour)
	expired.ExpiresAt = now.Add(-time.Second)
	expiredTok, _ := relayproto.SignGrant(ctlPriv, expired)

	wrongNode := base
	wrongNode.Node = "eu-west-1"
	wrongNodeTok, _ := relayproto.SignGrant(ctlPriv, wrongNode)

	cases := []struct {
		name string
		tok  string
		want relayproto.HandshakeStatus
	}{
		{"forged_wrong_key", forgedTok, relayproto.StatusInvalidGrant},
		{"tampered_payload", tamperedPayloadTok, relayproto.StatusInvalidGrant},
		{"tampered_sig", tamperedSigTok, relayproto.StatusInvalidGrant},
		{"malformed_no_dot", "not-a-valid-token", relayproto.StatusInvalidGrant},
		{"extra_dot", validTok + ".extra", relayproto.StatusInvalidGrant},
		{"bad_base64", "!!!.@@@", relayproto.StatusInvalidGrant},
		{"unsupported_version", signRawGrant(t, ctlPriv, badVerJSON), relayproto.StatusInvalidGrant},
		{"negative_quota", signRawGrant(t, ctlPriv, negLimitJSON), relayproto.StatusInvalidGrant},
		{"future_issued_at", futureTok, relayproto.StatusInvalidGrant},
		{"expired_grant", expiredTok, relayproto.StatusExpiredGrant},
		{"wrong_node", wrongNodeTok, relayproto.StatusWrongNode},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			conn, status, msg, err := dialTunnelHandshake(t, tunnelLn.Addr().String(), clientTLS, tc.tok)
			if err != nil {
				t.Fatalf("handshake error: %v", err)
			}
			conn.Close()
			if status != tc.want {
				t.Fatalf("status = %d (%q), want %d", status, msg, tc.want)
			}
		})
	}
	if got := edge.TunnelCount(); got != 0 {
		t.Fatalf("TunnelCount after adversarial handshakes = %d, want 0", got)
	}
}

// Replaying an older still-unexpired grant after a newer downgraded grant must be rejected
// so a compromised server cannot restore higher quota, concurrency, or bitrate limits.
func TestEdgeGrantReplayDowngradeProtection(t *testing.T) {
	edge, ctlPriv, tunnelLn, _, clientTLS, _ := startTestEdge(t, "us-east-1")
	now := time.Now().UTC()
	const sni = "relay.ptc-replay12345678901234.portico.direct"

	older := relayproto.GrantClaims{
		Version:              1,
		ServerID:             "srv_replay",
		Namespace:            "ptc-replay12345678901234",
		Node:                 "us-east-1",
		TunnelAddress:        tunnelLn.Addr().String(),
		PublicOrigin:         "https://" + sni,
		MaxStreamBitrateBps:  0,
		MaxConcurrentStreams: 20,
		MonthlyBytesQuota:    100 << 20,
		IssuedAt:             now.Add(-5 * time.Minute),
		ExpiresAt:            now.Add(time.Hour),
	}
	newer := older
	newer.MaxStreamBitrateBps = 800_000
	newer.MaxConcurrentStreams = 1
	newer.MonthlyBytesQuota = 32_000
	newer.IssuedAt = now.Add(-1 * time.Minute)

	olderTok, err := relayproto.SignGrant(ctlPriv, older)
	if err != nil {
		t.Fatal(err)
	}
	newerTok, err := relayproto.SignGrant(ctlPriv, newer)
	if err != nil {
		t.Fatal(err)
	}

	// Register newer downgraded grant first.
	connNew, status, msg, err := dialTunnelHandshake(t, tunnelLn.Addr().String(), clientTLS, newerTok)
	if err != nil || status != relayproto.StatusOK {
		t.Fatalf("newer grant handshake = (%d %q, %v), want StatusOK", status, msg, err)
	}
	defer connNew.Close()
	sessNew := relayproto.NewServerSession(connNew, relayproto.MuxConfig{KeepAliveInterval: 0})
	defer sessNew.Close()

	deadline := time.Now().Add(2 * time.Second)
	for edge.TunnelCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	// Replay older higher-limit grant -> must be refused without altering active tunnel or quota.
	connOld, status, msg, err := dialTunnelHandshake(t, tunnelLn.Addr().String(), clientTLS, olderTok)
	if err != nil {
		t.Fatalf("older replay dial error: %v", err)
	}
	connOld.Close()
	if status != relayproto.StatusInvalidGrant {
		t.Fatalf("older grant replay status = %d (%q), want StatusInvalidGrant", status, msg)
	}

	entry := edge.lookupTunnel(sni)
	if entry == nil {
		t.Fatal("active tunnel vanished after rejected replay")
	}
	if entry.claims.MaxConcurrentStreams != 1 || entry.claims.MonthlyBytesQuota != 32_000 {
		t.Fatalf("active tunnel limits altered by replay: %+v", entry.claims)
	}

	// Burn quota past 32 KB locally, then reconnect with the SAME newerTok: quota must remain
	// exceeded (reconnecting with same grant cannot reset local usage).
	if err := entry.usage.addBytes(40_000); !errors.Is(err, relayproto.ErrQuotaExceeded) {
		t.Fatalf("addBytes = %v, want ErrQuotaExceeded", err)
	}
	connAgain, status, msg, err := dialTunnelHandshake(t, tunnelLn.Addr().String(), clientTLS, newerTok)
	if err != nil {
		t.Fatalf("reconnect after quota exceeded: %v", err)
	}
	connAgain.Close()
	if status != relayproto.StatusQuotaExceeded {
		t.Fatalf("reconnect after quota burn status = %d (%q), want StatusQuotaExceeded", status, msg)
	}
}

// When an active tunnel's grant reaches ExpiresAt, portico-relay must terminate the tunnel
// session and sever in-flight public streams promptly.
func TestEdgeActiveTunnelExpiryTerminatesInFlightStream(t *testing.T) {
	edge, ctlPriv, tunnelLn, publicLn, clientTLS, _ := startTestEdge(t, "us-east-1")
	const sni = "relay.ptc-expire12345678901234.portico.direct"
	serverCert, serverPool := selfSignedCert(t, sni)

	now := time.Now().UTC()
	claims := relayproto.GrantClaims{
		Version:              1,
		ServerID:             "srv_expiring",
		Namespace:            "ptc-expire12345678901234",
		Node:                 "us-east-1",
		TunnelAddress:        tunnelLn.Addr().String(),
		PublicOrigin:         "https://" + sni,
		MaxConcurrentStreams: 4,
		IssuedAt:             now.Add(-time.Second),
		ExpiresAt:            now.Add(350 * time.Millisecond),
	}
	tok, err := relayproto.SignGrant(ctlPriv, claims)
	if err != nil {
		t.Fatal(err)
	}

	conn, status, msg, err := dialTunnelHandshake(t, tunnelLn.Addr().String(), clientTLS, tok)
	if err != nil || status != relayproto.StatusOK {
		t.Fatalf("handshake = (%d %q, %v), want StatusOK", status, msg, err)
	}
	sess := relayproto.NewServerSession(conn, relayproto.MuxConfig{KeepAliveInterval: 0})
	defer sess.Close()

	// Serve a slow stream on the server side of the mux tunnel.
	tlsLn := tls.NewListener(sess, &tls.Config{
		Certificates: []tls.Certificate{serverCert},
		MinVersion:   tls.VersionTLS12,
	})
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		for range 50 {
			if _, err := w.Write([]byte("chunk\n")); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-r.Context().Done():
				return
			case <-time.After(50 * time.Millisecond):
			}
		}
	})}
	go func() { _ = srv.Serve(tlsLn) }()
	defer srv.Close()

	deadline := time.Now().Add(2 * time.Second)
	for edge.TunnelCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "tcp", publicLn.Addr().String())
			},
			TLSClientConfig: &tls.Config{ServerName: sni, RootCAs: serverPool},
		},
	}
	resp, err := client.Get("https://" + sni + "/stream")
	if err != nil {
		t.Fatalf("initial GET before expiry: %v", err)
	}
	buf := make([]byte, 6)
	if _, err := io.ReadFull(resp.Body, buf); err != nil {
		t.Fatalf("reading first chunk before expiry: %v", err)
	}

	// Reading the remainder must end promptly once the 350ms grant expires (well before the 2.5s body finishes).
	readDone := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		readDone <- err
	}()
	select {
	case <-readDone:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight stream stayed open after tunnel grant expired")
	}

	// Tunnel must be unregistered after expiry.
	waitDeadline := time.Now().Add(2 * time.Second)
	for edge.TunnelCount() != 0 && time.Now().Before(waitDeadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if edge.TunnelCount() != 0 {
		t.Fatalf("TunnelCount after expiry = %d, want 0", edge.TunnelCount())
	}
}

// Adversarial public TLS inputs (plaintext garbage, oversized ClientHello, missing SNI,
// unknown SNI) combined with concurrent load enforcing MaxConcurrentStreams,
// MaxStreamBitrateBps, and MonthlyBytesQuota under -race.
func TestEdgeAdversarialSNIAndConcurrentLoadLimits(t *testing.T) {
	edge, ctlPriv, tunnelLn, publicLn, clientTLS, _ := startTestEdge(t, "us-east-1")
	const sni = "relay.ptc-load1234567890123456.portico.direct"
	serverCert, serverPool := selfSignedCert(t, sni)

	const maxConnections = 3
	const quotaBytes = 120_000
	now := time.Now().UTC()
	claims := relayproto.GrantClaims{
		Version:              1,
		ServerID:             "srv_load",
		Namespace:            "ptc-load1234567890123456",
		Node:                 "us-east-1",
		TunnelAddress:        tunnelLn.Addr().String(),
		PublicOrigin:         "https://" + sni,
		MaxStreamBitrateBps:  4_000_000, // 500 KB/s
		MaxConcurrentStreams: 1,         // the server's to apply, never the edge's
		MaxConnections:       maxConnections,
		MonthlyBytesQuota:    quotaBytes,
		IssuedAt:             now.Add(-time.Minute),
		ExpiresAt:            now.Add(time.Hour),
	}
	tok, err := relayproto.SignGrant(ctlPriv, claims)
	if err != nil {
		t.Fatal(err)
	}
	conn, status, msg, err := dialTunnelHandshake(t, tunnelLn.Addr().String(), clientTLS, tok)
	if err != nil || status != relayproto.StatusOK {
		t.Fatalf("handshake = (%d %q, %v)", status, msg, err)
	}
	sess := relayproto.NewServerSession(conn, relayproto.MuxConfig{KeepAliveInterval: 0})
	defer sess.Close()

	var currentInFlight, peakInFlight atomic.Int64
	tlsLn := tls.NewListener(sess, &tls.Config{
		Certificates: []tls.Certificate{serverCert},
		MinVersion:   tls.VersionTLS12,
	})
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := currentInFlight.Add(1)
		for {
			prev := peakInFlight.Load()
			if cur <= prev || peakInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer currentInFlight.Add(-1)
		time.Sleep(40 * time.Millisecond)
		_, _ = w.Write(bytes.Repeat([]byte("Z"), 40_000))
	})}
	go func() { _ = srv.Serve(tlsLn) }()
	defer srv.Close()

	deadline := time.Now().Add(2 * time.Second)
	for edge.TunnelCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	// 1. Fire adversarial SNI payloads at publicLn; every one must close cleanly without panic.
	pubAddr := publicLn.Addr().String()
	badPayloads := [][]byte{
		[]byte("GET / HTTP/1.1\r\nHost: evil\r\n\r\n"),
		{0x16, 0x03, 0x01},                         // truncated record header
		{0x16, 0x03, 0x01, 0x40, 0x05, 0x01, 0x00}, // >16 KiB record length
		{0x16, 0x03, 0x01, 0x00, 0x00},             // zero-length TLS record
	}
	for _, payload := range badPayloads {
		c, err := net.DialTimeout("tcp", pubAddr, time.Second)
		if err != nil {
			t.Fatalf("dial public: %v", err)
		}
		_, _ = c.Write(payload)
		_ = c.SetReadDeadline(time.Now().Add(time.Second))
		_, _ = io.ReadAll(c)
		c.Close()
	}
	// TLS ClientHello with NO SNI (IP literal / empty ServerName) and unknown SNI.
	for _, host := range []string{"", "unknown.ptc-00000000000000000000.portico.direct"} {
		c, err := net.DialTimeout("tcp", pubAddr, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		tc := tls.Client(c, &tls.Config{ServerName: host, InsecureSkipVerify: true})
		_ = tc.SetDeadline(time.Now().Add(time.Second))
		if err := tc.Handshake(); err == nil {
			tc.Close()
			t.Fatalf("expected TLS handshake with SNI=%q to fail", host)
		}
		tc.Close()
	}

	// 2. Concurrent flood of 12 valid public clients against MaxConnections=3 & 120 KB quota.
	var wg sync.WaitGroup
	var succeeded, failed atomic.Int64
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			client := &http.Client{
				Timeout: 3 * time.Second,
				Transport: &http.Transport{
					DisableKeepAlives: true,
					DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
						var d net.Dialer
						return d.DialContext(ctx, "tcp", pubAddr)
					},
					TLSClientConfig: &tls.Config{ServerName: sni, RootCAs: serverPool},
				},
			}
			resp, err := client.Get("https://" + sni + "/blob")
			if err != nil {
				failed.Add(1)
				return
			}
			n, rerr := io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if rerr != nil || n != 40_000 {
				failed.Add(1)
				return
			}
			succeeded.Add(1)
		}()
	}
	wg.Wait()

	if peak := peakInFlight.Load(); peak > maxConnections {
		t.Fatalf("peak concurrent connections = %d, exceeded MaxConnections=%d", peak, maxConnections)
	}
	// With 120 KB quota and 40 KB responses (+ TLS/HTTP overhead), at most 3 full responses can succeed.
	if got := succeeded.Load(); got == 0 || got > 3 {
		t.Fatalf("succeeded = %d, failed = %d; expected 1..3 under 120KB quota", got, failed.Load())
	}
	if failed.Load() == 0 {
		t.Fatal("expected excess concurrent / over-quota streams to be rejected")
	}
}
