package relayproto

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"sync"
	"testing"
	"time"
)

func TestGrantSignAndVerify(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	claims := GrantClaims{
		Version:              1,
		ServerID:             "srv_test123",
		Namespace:            "ptc-abcdefghijklmnopqrst",
		Node:                 "us-east-1",
		TunnelAddress:        "relay-us-east-1.getportico.tv:8443",
		PublicOrigin:         "https://relay.ptc-abcdefghijklmnopqrst.portico.direct",
		MaxStreamBitrateBps:  8_000_000,
		MaxConcurrentStreams: 2,
		MonthlyBytesQuota:    100 << 30,
		MonthlyBytesUsed:     1 << 30,
		QuotaResetsAt:        now.Add(24 * time.Hour),
		IssuedAt:             now,
		ExpiresAt:            now.Add(time.Hour),
	}

	tok, err := SignGrant(priv, claims)
	if err != nil {
		t.Fatalf("SignGrant: %v", err)
	}
	got, err := VerifyGrant(tok, pub, now.Add(5*time.Minute))
	if err != nil {
		t.Fatalf("VerifyGrant: %v", err)
	}
	if got.ServerID != claims.ServerID || got.MaxStreamBitrateBps != claims.MaxStreamBitrateBps ||
		got.MaxConcurrentStreams != 2 || got.MonthlyBytesQuota != claims.MonthlyBytesQuota {
		t.Fatalf("claims mismatch: got %+v", got)
	}
	if got.SNI() != "relay.ptc-abcdefghijklmnopqrst.portico.direct" {
		t.Fatalf("unexpected SNI: %q", got.SNI())
	}

	// Expired token is rejected.
	if _, err := VerifyGrant(tok, pub, now.Add(time.Hour)); !errors.Is(err, ErrExpiredGrant) {
		t.Fatalf("expected ErrExpiredGrant, got %v", err)
	}

	// Wrong public key is rejected.
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	if _, err := VerifyGrant(tok, otherPub, now); !errors.Is(err, ErrInvalidGrant) {
		t.Fatalf("expected ErrInvalidGrant for wrong key, got %v", err)
	}

	// Tampered token is rejected.
	tampered := "A" + tok[1:]
	if _, err := VerifyGrant(tampered, pub, now); !errors.Is(err, ErrInvalidGrant) {
		t.Fatalf("expected ErrInvalidGrant for tampered token, got %v", err)
	}

	// ParsePublicKey supports PEM and raw base64url.
	spki, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: spki})
	parsedPEM, err := ParsePublicKey(pemBytes)
	if err != nil || !bytes.Equal(parsedPEM, pub) {
		t.Fatalf("ParsePublicKey(PEM) failed: %v", err)
	}
	rawB64 := base64.RawURLEncoding.EncodeToString(pub)
	parsedRaw, err := ParsePublicKey([]byte(rawB64))
	if err != nil || !bytes.Equal(parsedRaw, pub) {
		t.Fatalf("ParsePublicKey(raw) failed: %v", err)
	}
}

func TestHandshakeRoundTrip(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	errCh := make(chan error, 1)
	go func() {
		tok, err := ReadHandshake(c2)
		if err != nil {
			errCh <- err
			return
		}
		if tok != "payload.signature" {
			errCh <- errors.New("unexpected token: " + tok)
			return
		}
		errCh <- WriteHandshakeReply(c2, StatusOK, "")
	}()

	if err := WriteHandshake(c1, "payload.signature"); err != nil {
		t.Fatalf("WriteHandshake: %v", err)
	}
	status, msg, err := ReadHandshakeReply(c1)
	if err != nil {
		t.Fatalf("ReadHandshakeReply: %v", err)
	}
	if status != StatusOK || msg != "" {
		t.Fatalf("unexpected reply: status=%d msg=%q", status, msg)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("server handshake: %v", err)
	}
}

func TestMuxConcurrentStreamsAndFlowControl(t *testing.T) {
	c1, c2 := net.Pipe()
	client := NewClientSession(c1, MuxConfig{StreamWindow: 64 * 1024})
	server := NewServerSession(c2, MuxConfig{StreamWindow: 64 * 1024})
	defer client.Close()
	defer server.Close()

	// Verify keepalive ping/pong works.
	if _, err := client.Ping(context.Background()); err != nil {
		t.Fatalf("Ping: %v", err)
	}

	const numStreams = 6
	const payloadSize = 200 * 1024 // larger than stream window to exercise WindowUpdate flow control

	// Echo server for all accepted streams.
	go func() {
		for {
			st, err := server.AcceptStream()
			if err != nil {
				return
			}
			go func(st *Stream) {
				defer st.Close()
				_, _ = io.Copy(st, st)
			}(st)
		}
	}()

	var wg sync.WaitGroup
	for i := range numStreams {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			st, err := client.OpenStream(context.Background())
			if err != nil {
				t.Errorf("stream %d OpenStream: %v", idx, err)
				return
			}
			defer st.Close()

			want := make([]byte, payloadSize)
			for j := range want {
				want[j] = byte((idx + j) % 251)
			}
			errW := make(chan error, 1)
			go func() {
				_, err := st.Write(want)
				errW <- err
			}()
			got := make([]byte, payloadSize)
			if _, err := io.ReadFull(st, got); err != nil {
				t.Errorf("stream %d ReadFull: %v", idx, err)
				return
			}
			if err := <-errW; err != nil {
				t.Errorf("stream %d Write: %v", idx, err)
				return
			}
			if !bytes.Equal(got, want) {
				t.Errorf("stream %d echoed payload mismatch", idx)
			}
		}(i)
	}
	wg.Wait()
}

func TestPeekClientHelloSNIAndReplay(t *testing.T) {
	// Generate a self-signed cert for relay.ptc-test.portico.direct.
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "relay.ptc-test.portico.direct"},
		DNSNames:     []string{"*.ptc-test.portico.direct"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
	pool := x509.NewCertPool()
	leaf, _ := x509.ParseCertificate(der)
	pool.AddCert(leaf)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	sniCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		rawConn, err := ln.Accept()
		if err != nil {
			errCh <- err
			return
		}
		sni, replay, err := PeekClientHelloSNI(rawConn, 2*time.Second)
		if err != nil {
			rawConn.Close()
			errCh <- err
			return
		}
		sniCh <- sni
		tlsConn := tls.Server(replay, &tls.Config{Certificates: []tls.Certificate{cert}})
		defer tlsConn.Close()
		if err := tlsConn.Handshake(); err != nil {
			errCh <- err
			return
		}
		_, err = tlsConn.Write([]byte("hello-blind-tls"))
		errCh <- err
	}()

	conn, err := tls.Dial("tcp", ln.Addr().String(), &tls.Config{
		ServerName: "relay.ptc-test.portico.direct",
		RootCAs:    pool,
	})
	if err != nil {
		t.Fatalf("tls.Dial: %v", err)
	}
	defer conn.Close()
	msg, err := io.ReadAll(conn)
	if err != nil {
		t.Fatalf("ReadAll: %v", err)
	}
	if string(msg) != "hello-blind-tls" {
		t.Fatalf("unexpected message: %q", msg)
	}
	if got := <-sniCh; got != "relay.ptc-test.portico.direct" {
		t.Fatalf("unexpected peeked SNI: %q", got)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("server error: %v", err)
	}
}

func TestRateLimiterAndMeter(t *testing.T) {
	// 800 kbps = 100 KB/s, burst 10 KB -> writing 30 KB should take ~200 ms.
	lim := NewRateLimiter(800_000, 10_000)
	meter := NewMeter(nil)
	var dst bytes.Buffer
	lw := &LimitedWriter{W: &dst, Ctx: context.Background(), Limiter: lim, Meter: meter}

	payload := bytes.Repeat([]byte("x"), 30_000)
	start := time.Now()
	n, err := lw.Write(payload)
	elapsed := time.Since(start)
	if err != nil || n != len(payload) {
		t.Fatalf("Write: n=%d err=%v", n, err)
	}
	if meter.Bytes() != 30_000 {
		t.Fatalf("meter bytes = %d, want 30000", meter.Bytes())
	}
	if elapsed < 140*time.Millisecond {
		t.Fatalf("rate limiter did not pace sufficiently: elapsed=%v", elapsed)
	}

	// Quota callback aborts mid-transfer.
	var seen int64
	quotaMeter := NewMeter(func(delta int64) error {
		seen += delta
		if seen > 5000 {
			return ErrQuotaExceeded
		}
		return nil
	})
	lr := &LimitedReader{
		R:       bytes.NewReader(payload),
		Ctx:     context.Background(),
		Limiter: NewRateLimiter(0, 0),
		Meter:   quotaMeter,
	}
	_, err = io.Copy(io.Discard, lr)
	if !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("expected ErrQuotaExceeded, got %v", err)
	}
}
