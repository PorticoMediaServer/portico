package main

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
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/api"
	"github.com/PorticoMediaServer/portico/server-next/internal/hosted"
	"github.com/PorticoMediaServer/portico/server-next/internal/relayclient"
	"github.com/PorticoMediaServer/portico/server-next/internal/relayproto"
	"github.com/PorticoMediaServer/portico/server-next/internal/tlsport"
)

func selfSignedCert(t *testing.T, dnsNames ...string) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: dnsNames[0]},
		DNSNames:     dnsNames,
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

func TestBlindTLSEndToEnd(t *testing.T) {
	ctlPub, ctlPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	// Edge holds ONLY its own tunnel cert (relay-edge.test).
	// It NEVER holds the server's *.ptc-abcdefghijklmnopqrst.portico.direct key!
	edgeCert, edgePool := selfSignedCert(t, "relay-edge.test")
	serverCert, serverPool := selfSignedCert(t, "*.ptc-abcdefghijklmnopqrst.portico.direct")

	// Capture usage rollups sent by portico-relay.
	const nodeSecret = "relay-node-secret-xyz"
	var usageMu sync.Mutex
	var rollups []relayproto.UsageRollup
	controlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/relay/usage" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+nodeSecret {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var rollup relayproto.UsageRollup
		if err := json.NewDecoder(r.Body).Decode(&rollup); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		usageMu.Lock()
		rollups = append(rollups, rollup)
		usageMu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	defer controlSrv.Close()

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
		Node:          "us-east-1",
		ControlPubKey: ctlPub,
		ControlURL:    controlSrv.URL,
		NodeSecret:    nodeSecret,
		UsageInterval: 100 * time.Millisecond,
		KeepAlive:     -1,
	})
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	edgeDone := make(chan struct{})
	go func() {
		defer close(edgeDone)
		_ = edge.Serve(ctx, tunnelLn, publicLn)
	}()

	const relayHost = "relay.ptc-abcdefghijklmnopqrst.portico.direct"
	const maxBitrateBps int64 = 1_600_000 // 200 KB/s (burst 100 KB)
	const maxStreams = 2

	now := time.Now().UTC()
	claims := relayproto.GrantClaims{
		Version:              1,
		ServerID:             "srv_e2e_1",
		Namespace:            "ptc-abcdefghijklmnopqrst",
		Node:                 "us-east-1",
		TunnelAddress:        tunnelLn.Addr().String(),
		PublicOrigin:         "https://" + relayHost,
		MaxStreamBitrateBps:  maxBitrateBps,
		MaxConcurrentStreams: maxStreams,
		MonthlyBytesQuota:    10 << 20, // 10 MiB
		MonthlyBytesUsed:     0,
		IssuedAt:             now,
		ExpiresAt:            now.Add(time.Hour),
	}
	token, err := relayproto.SignGrant(ctlPriv, claims)
	if err != nil {
		t.Fatal(err)
	}

	mgr := relayclient.New(relayclient.Options{
		Enabled: true,
		FetchGrant: func(context.Context, string) (hosted.RelayGrantResult, error) {
			return hosted.RelayGrantResult{Grant: token, Relay: claims}, nil
		},
		TLSConfig: &tls.Config{ServerName: "relay-edge.test", RootCAs: edgePool},
		KeepAlive: -1,
	})
	mgr.Linked(claims.ServerID)
	mgrDone := make(chan struct{})
	go func() {
		defer close(mgrDone)
		mgr.Run(ctx)
	}()

	// Wait until the relay tunnel is registered on the edge.
	deadline := time.Now().Add(3 * time.Second)
	for edge.TunnelCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if edge.TunnelCount() != 1 {
		t.Fatalf("expected 1 registered tunnel, got %d", edge.TunnelCount())
	}

	// Wire tlsport.ListenMulti with a local primary listener + relayclient.Listener()
	// and a Store serving ONLY the server's real *.ptc-...portico.direct certificate.
	primaryLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	store := tlsport.NewStore(t.TempDir(), nil, time.Now)
	store.ServeZone("ptc-abcdefghijklmnopqrst.portico.direct", func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		return &serverCert, nil
	})
	multiLn := tlsport.ListenMulti(primaryLn, &tls.Config{
		GetCertificate: store.GetCertificate,
		MinVersion:     tls.VersionTLS12,
	}, mgr.Listener())
	defer multiLn.Close()

	holdCh := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("/whoami", func(w http.ResponseWriter, r *http.Request) {
		info, ok := api.RelayInfoFromContext(r.Context())
		if !ok {
			http.Error(w, "missing relay context", http.StatusInternalServerError)
			return
		}
		_, _ = fmt.Fprintf(w, "relayed:%d:%d", info.MaxStreamBitrateBps, info.MaxConcurrentStreams)
	})
	mux.HandleFunc("/blob", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(bytes.Repeat([]byte("A"), 160_000)) // 160 KB
	})
	mux.HandleFunc("/hold", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-holdCh:
		case <-r.Context().Done():
		}
	})

	httpSrv := &http.Server{
		Handler: mux,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			if info, ok := api.ExtractRelayInfo(c); ok {
				return api.WithRelayInfo(ctx, info)
			}
			return ctx
		},
	}
	go func() { _ = httpSrv.Serve(multiLn) }()
	defer httpSrv.Close()

	// Build a public HTTPS client that dials portico-relay's publicAddr with SNI = relayHost
	// and STRICTLY validates the server's real TLS certificate via serverPool!
	newPublicClient := func() *http.Client {
		return &http.Client{
			Timeout: 5 * time.Second,
			Transport: &http.Transport{
				DisableKeepAlives: true,
				DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
					var d net.Dialer
					return d.DialContext(ctx, "tcp", publicLn.Addr().String())
				},
				TLSClientConfig: &tls.Config{
					ServerName: relayHost,
					RootCAs:    serverPool,
				},
			},
		}
	}

	// 1. Prove blind-TLS end-to-end works AND RelayContext arrives in HTTP handlers.
	client := newPublicClient()
	resp, err := client.Get("https://" + relayHost + "/whoami")
	if err != nil {
		t.Fatalf("blind-TLS GET /whoami failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	wantBody := fmt.Sprintf("relayed:%d:%d", maxBitrateBps, maxStreams)
	if string(body) != wantBody {
		t.Fatalf("GET /whoami = %q, want %q", string(body), wantBody)
	}

	// 2. Prove MaxStreamBitrateBps paces downloads (160 KB @ 200 KB/s with 100 KB burst -> >= 200 ms).
	start := time.Now()
	resp, err = client.Get("https://" + relayHost + "/blob")
	if err != nil {
		t.Fatalf("GET /blob: %v", err)
	}
	blob, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	elapsed := time.Since(start)
	if err != nil || len(blob) != 160_000 {
		t.Fatalf("blob read: len=%d err=%v", len(blob), err)
	}
	if elapsed < 180*time.Millisecond {
		t.Fatalf("expected bitrate pacing >= 180ms for 160KB @ 1.6Mbps, got %v", elapsed)
	}

	// 3. Prove MaxConcurrentStreams (2) rejects a 3rd simultaneous public connection at the edge.
	// Close step 1-2's idle keep-alive connection and wait for the edge to release its slot first.
	client.CloseIdleConnections()
	drainDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(drainDeadline) {
		edge.mu.RLock()
		entry := edge.tunnels[relayHost]
		edge.mu.RUnlock()
		if entry != nil && entry.active.Load() == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	openHold := func() *http.Response {
		c := newPublicClient()
		r, err := c.Get("https://" + relayHost + "/hold")
		if err != nil {
			t.Fatalf("open hold stream: %v", err)
		}
		return r
	}
	r1 := openHold()
	r2 := openHold()
	defer r1.Body.Close()
	defer r2.Body.Close()

	c3 := newPublicClient()
	c3.Timeout = 1500 * time.Millisecond
	if resp3, err := c3.Get("https://" + relayHost + "/whoami"); err == nil {
		resp3.Body.Close()
		t.Fatalf("expected 3rd concurrent stream to be rejected by edge MaxConcurrentStreams=%d", maxStreams)
	}
	close(holdCh)
	r1.Body.Close()
	r2.Body.Close()

	// 4. Prove usage rollup is posted to control plane with Bearer secret and positive byte count.
	cancel()
	<-mgrDone
	<-edgeDone

	usageMu.Lock()
	defer usageMu.Unlock()
	var totalReported int64
	for _, rollup := range rollups {
		if rollup.Node != "us-east-1" {
			t.Errorf("rollup node = %q, want us-east-1", rollup.Node)
		}
		for _, rep := range rollup.Reports {
			if rep.ServerID == "srv_e2e_1" {
				totalReported += rep.Bytes
			}
		}
	}
	if totalReported < 160_000 {
		t.Fatalf("expected reported usage >= 160000 bytes, got %d (rollups=%d)", totalReported, len(rollups))
	}
}

func TestEdgeMonthlyQuotaEnforcement(t *testing.T) {
	ctlPub, ctlPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	edgeCert, edgePool := selfSignedCert(t, "relay-edge.test")
	serverCert, serverPool := selfSignedCert(t, "*.ptc-quota123456789012345.portico.direct")

	tunnelLn, _ := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{edgeCert}, MinVersion: tls.VersionTLS12})
	publicLn, _ := net.Listen("tcp", "127.0.0.1:0")
	edge, err := NewEdge(EdgeConfig{Node: "us-east-1", ControlPubKey: ctlPub, KeepAlive: -1})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = edge.Serve(ctx, tunnelLn, publicLn) }()

	const relayHost = "relay.ptc-quota123456789012345.portico.direct"
	now := time.Now().UTC()
	claims := relayproto.GrantClaims{
		Version:           1,
		ServerID:          "srv_quota",
		Namespace:         "ptc-quota123456789012345",
		Node:              "us-east-1",
		TunnelAddress:     tunnelLn.Addr().String(),
		PublicOrigin:      "https://" + relayHost,
		MonthlyBytesQuota: 16_000, // tiny 16 KB quota
		MonthlyBytesUsed:  10_000, // only 6 KB remaining
		IssuedAt:          now,
		ExpiresAt:         now.Add(time.Hour),
	}
	tok, err := relayproto.SignGrant(ctlPriv, claims)
	if err != nil {
		t.Fatal(err)
	}
	mgr := relayclient.New(relayclient.Options{
		Enabled: true,
		FetchGrant: func(context.Context, string) (hosted.RelayGrantResult, error) {
			return hosted.RelayGrantResult{Grant: tok, Relay: claims}, nil
		},
		TLSConfig: &tls.Config{ServerName: "relay-edge.test", RootCAs: edgePool},
		KeepAlive: -1,
	})
	mgr.Linked(claims.ServerID)
	go mgr.Run(ctx)

	deadline := time.Now().Add(3 * time.Second)
	for edge.TunnelCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	primaryLn, _ := net.Listen("tcp", "127.0.0.1:0")
	store := tlsport.NewStore(t.TempDir(), nil, time.Now)
	store.ServeZone("ptc-quota123456789012345.portico.direct", func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		return &serverCert, nil
	})
	multiLn := tlsport.ListenMulti(primaryLn, &tls.Config{GetCertificate: store.GetCertificate, MinVersion: tls.VersionTLS12}, mgr.Listener())
	defer multiLn.Close()

	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(bytes.Repeat([]byte("Q"), 64_000))
	})}
	go func() { _ = srv.Serve(multiLn) }()
	defer srv.Close()

	client := &http.Client{
		Timeout: 2 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "tcp", publicLn.Addr().String())
			},
			TLSClientConfig: &tls.Config{ServerName: relayHost, RootCAs: serverPool},
		},
	}
	resp, err := client.Get("https://" + relayHost + "/big")
	if err == nil {
		data, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if readErr == nil && len(data) == 64_000 {
			t.Fatalf("expected transfer to abort when MonthlyBytesQuota (16KB) is exceeded, got full %d bytes", len(data))
		}
	}
	// Subsequent request must be rejected because quota is now exhausted.
	if resp2, err := client.Get("https://" + relayHost + "/big"); err == nil {
		resp2.Body.Close()
		t.Fatalf("expected subsequent request after quota exhaustion to be rejected")
	}
}
