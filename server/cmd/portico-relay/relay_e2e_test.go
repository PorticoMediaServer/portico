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
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/api"
	"github.com/PorticoMediaServer/portico/server/internal/hosted"
	"github.com/PorticoMediaServer/portico/server/internal/relayclient"
	"github.com/PorticoMediaServer/portico/server/internal/relayproto"
	"github.com/PorticoMediaServer/portico/server/internal/tlsport"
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
	const maxStreams = 1 // playback, which the server counts: it never limits connections
	const maxConnections = 2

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
		MaxConnections:       maxConnections,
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

	// 3. Prove MaxConnections (2) rejects a 3rd simultaneous public connection at the edge.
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
		t.Fatalf("expected 3rd concurrent stream to be rejected by edge MaxConnections=%d", maxConnections)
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

func TestEdgeMakeBeforeBreakGrantRotationEndToEnd(t *testing.T) {
	ctlPub, ctlPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	const relayHost = "relay.ptc-mbb12345678901234567.portico.direct"
	edgeCert, edgePool := selfSignedCert(t, "relay-edge.test")
	serverCert, serverPool := selfSignedCert(t, "*.ptc-mbb12345678901234567.portico.direct")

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
		KeepAlive:     -1,
		DrainTimeout:  3 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	edgeDone := make(chan struct{})
	go func() {
		defer close(edgeDone)
		_ = edge.Serve(ctx, tunnelLn, publicLn)
	}()
	defer func() {
		cancel()
		<-edgeDone
	}()

	var grantSeq atomic.Int32
	mgr := relayclient.New(relayclient.Options{
		Enabled:      true,
		KeepAlive:    -1,
		DrainTimeout: 3 * time.Second,
		TLSConfig:    &tls.Config{ServerName: "relay-edge.test", RootCAs: edgePool},
		FetchGrant: func(context.Context, string) (hosted.RelayGrantResult, error) {
			seq := grantSeq.Add(1)
			now := time.Now().UTC()
			claims := relayproto.GrantClaims{
				Version:              1,
				ServerID:             "srv_mbb_e2e",
				Namespace:            "ptc-mbb12345678901234567",
				Node:                 "us-east-1",
				TunnelAddress:        tunnelLn.Addr().String(),
				PublicOrigin:         "https://" + relayHost,
				MaxStreamBitrateBps:  20_000_000,
				MaxConcurrentStreams: 4,
				IssuedAt:             now,
				ExpiresAt:            now.Add(time.Hour),
			}
			if seq == 1 {
				// First grant triggers proactive rotation at ~900ms while remaining valid until 1200ms+.
				claims.MaxStreamBitrateBps = 10_000_000
				claims.IssuedAt = now.Add(-time.Second)
				claims.ExpiresAt = now.Add(1200 * time.Millisecond)
			}
			tok, signErr := relayproto.SignGrant(ctlPriv, claims)
			if signErr != nil {
				return hosted.RelayGrantResult{}, signErr
			}
			return hosted.RelayGrantResult{Grant: tok, Relay: claims}, nil
		},
	})
	mgr.Linked("srv_mbb_e2e")
	mgrDone := make(chan struct{})
	go func() {
		defer close(mgrDone)
		mgr.Run(ctx)
	}()
	defer func() {
		cancel()
		<-mgrDone
	}()

	deadline := time.Now().Add(3 * time.Second)
	for edge.TunnelCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if edge.TunnelCount() != 1 {
		t.Fatalf("expected 1 registered tunnel, got %d", edge.TunnelCount())
	}

	primaryLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	store := tlsport.NewStore(t.TempDir(), nil, time.Now)
	store.ServeZone("ptc-mbb12345678901234567.portico.direct", func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		return &serverCert, nil
	})
	multiLn := tlsport.ListenMulti(primaryLn, &tls.Config{
		GetCertificate: store.GetCertificate,
		MinVersion:     tls.VersionTLS12,
	}, mgr.Listener())
	defer multiLn.Close()

	releaseStream := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("/stream", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		_, _ = w.Write([]byte("part1:"))
		if flusher != nil {
			flusher.Flush()
		}
		select {
		case <-releaseStream:
		case <-r.Context().Done():
			return
		}
		_, _ = w.Write([]byte("part2"))
		if flusher != nil {
			flusher.Flush()
		}
	})
	mux.HandleFunc("/whoami", func(w http.ResponseWriter, r *http.Request) {
		info, ok := api.RelayInfoFromContext(r.Context())
		if !ok {
			http.Error(w, "missing relay context", http.StatusInternalServerError)
			return
		}
		_, _ = fmt.Fprintf(w, "bitrate:%d", info.MaxStreamBitrateBps)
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

	newPublicClient := func() *http.Client {
		return &http.Client{
			Timeout: 5 * time.Second,
			Transport: &http.Transport{
				DisableKeepAlives: true,
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					var d net.Dialer
					return d.DialContext(ctx, "tcp", publicLn.Addr().String())
				},
				TLSClientConfig: &tls.Config{ServerName: relayHost, RootCAs: serverPool},
			},
		}
	}

	// 1. Start an in-flight stream on Grant 1 and read part 1 before rotation triggers.
	c1 := newPublicClient()
	resp1, err := c1.Get("https://" + relayHost + "/stream")
	if err != nil {
		t.Fatalf("GET /stream before rotation: %v", err)
	}
	defer resp1.Body.Close()
	part1 := make([]byte, len("part1:"))
	if _, err := io.ReadFull(resp1.Body, part1); err != nil {
		t.Fatalf("read part1: %v", err)
	}
	if string(part1) != "part1:" {
		t.Fatalf("part1 = %q, want part1:", string(part1))
	}

	// 2. Wait for Grant 2 to register while stream 1 is still open on the draining Grant 1 session.
	rotDeadline := time.Now().Add(3 * time.Second)
	for (grantSeq.Load() < 2 || edge.DrainingCount() == 0) && time.Now().Before(rotDeadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if edge.TunnelCount() != 1 {
		t.Fatalf("edge.TunnelCount() during rotation = %d, want 1", edge.TunnelCount())
	}
	if edge.DrainingCount() != 1 {
		t.Fatalf("edge.DrainingCount() during rotation = %d, want 1", edge.DrainingCount())
	}

	// 3. A brand-new public request must route to Grant 2 (bitrate 20_000_000) while stream 1 is still active.
	c2 := newPublicClient()
	resp2, err := c2.Get("https://" + relayHost + "/whoami")
	if err != nil {
		t.Fatalf("GET /whoami on replacement session: %v", err)
	}
	whoBody, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	if string(whoBody) != "bitrate:20000000" {
		t.Fatalf("new request routed to %q, want bitrate:20000000 (replacement session)", string(whoBody))
	}

	// 4. Release stream 1 and prove it finishes cleanly on the draining Grant 1 session.
	close(releaseStream)
	part2, err := io.ReadAll(resp1.Body)
	resp1.Body.Close()
	if err != nil {
		t.Fatalf("in-flight stream dropped during grant rotation: %v", err)
	}
	if string(part2) != "part2" {
		t.Fatalf("part2 = %q, want part2", string(part2))
	}

	// 5. Draining session must retire cleanly on both edge and relayclient once stream 1 closes.
	retireDeadline := time.Now().Add(3 * time.Second)
	for (edge.DrainingCount() != 0 || mgr.DrainingCount() != 0) && time.Now().Before(retireDeadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if edge.DrainingCount() != 0 || mgr.DrainingCount() != 0 {
		t.Fatalf("draining sessions did not retire cleanly: edge=%d mgr=%d", edge.DrainingCount(), mgr.DrainingCount())
	}
	if edge.TunnelCount() != 1 {
		t.Fatalf("edge.TunnelCount() after drain = %d, want 1", edge.TunnelCount())
	}
}

func TestEdgeRejectsServerInitiatedStreams(t *testing.T) {
	edge, ctlPriv, tunnelLn, _, clientTLS, _ := startTestEdge(t, "us-east-1")
	const sni = "relay.ptc-srvopen1234567890123.portico.direct"
	now := time.Now().UTC()
	claims := relayproto.GrantClaims{
		Version:              1,
		ServerID:             "srv_rogue_open",
		Namespace:            "ptc-srvopen1234567890123",
		Node:                 "us-east-1",
		TunnelAddress:        tunnelLn.Addr().String(),
		PublicOrigin:         "https://" + sni,
		MaxConcurrentStreams: 2,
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

	deadline := time.Now().Add(2 * time.Second)
	for edge.TunnelCount() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	// Attempt to open a stream from server -> edge (edge only initiates streams, never accepts them).
	st, err := sess.OpenStream(context.Background())
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	defer st.Close()
	_ = st.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 16)
	_, rerr := st.Read(buf)
	if !errors.Is(rerr, relayproto.ErrStreamReset) {
		t.Fatalf("expected edge to reset server-initiated stream with ErrStreamReset, got %v", rerr)
	}
}
