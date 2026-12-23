package tlsport

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// writeCert writes a self-signed certificate for name, valid until notAfter, and returns it.
func writeCert(t *testing.T, dir, name string, notAfter time.Time) *x509.Certificate {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: name},
		DNSNames: []string{name}, NotBefore: time.Now().Add(-time.Hour), NotAfter: notAfter}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, _ := x509.MarshalECPrivateKey(key)
	os.WriteFile(filepath.Join(dir, "certificate.pem"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600)
	os.WriteFile(filepath.Join(dir, "certificate.key"), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600)
	cert, _ := x509.ParseCertificate(der)
	return cert
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// The owner's certificate is served on the same port as plain HTTP. A renewed one in the same
// files is served without a restart; a broken or wrong one is reported in plain words while
// the last good one goes on being served; and the owner is warned before expiry.
func TestOwnCertificateOnTheOnePort(t *testing.T) {
	keys := t.TempDir()
	store := NewStore(keys, quiet, time.Now)
	src := Source{Domain: "media.example.com", CertificateFile: "certificate.pem", KeyFile: "certificate.key", WarnBefore: 14 * 24 * time.Hour}
	store.Use(src)
	if st := store.Status(); st.State != "problem" || st.Problem != "The certificate file certificate.pem is not in the Keys folder." {
		t.Fatalf("with no files the status is %+v", st)
	}
	first := writeCert(t, keys, "media.example.com", time.Now().Add(90*24*time.Hour))
	store.Check()
	if st := store.Status(); st.State != "ok" || st.ExpiresSoon || len(st.Names) != 1 {
		t.Fatalf("with a good certificate the status is %+v", st)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS != nil {
			io.WriteString(w, "secure")
		} else {
			io.WriteString(w, "plain")
		}
	}), ReadHeaderTimeout: 5 * time.Second}
	go srv.Serve(Listen(ln, &tls.Config{GetCertificate: store.GetCertificate, MinVersion: tls.VersionTLS12}))
	t.Cleanup(func() { srv.Close() })
	addr := ln.Addr().String()

	get := func(scheme string, trust *x509.Certificate) (string, error) {
		pool := x509.NewCertPool()
		if trust != nil {
			pool.AddCert(trust)
		}
		client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "media.example.com"}, DisableKeepAlives: true}}
		resp, err := client.Get(scheme + "://" + addr + "/")
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		return string(body), nil
	}
	if body, err := get("http", nil); err != nil || body != "plain" {
		t.Fatalf("plain HTTP on the port: %q %v", body, err)
	}
	if body, err := get("https", first); err != nil || body != "secure" {
		t.Fatalf("HTTPS on the same port: %q %v", body, err)
	}

	// A renewal that expires within the warning time is picked up and warned about.
	time.Sleep(10 * time.Millisecond)
	renewed := writeCert(t, keys, "media.example.com", time.Now().Add(10*24*time.Hour))
	store.Check()
	if st := store.Status(); st.State != "ok" || !st.ExpiresSoon {
		t.Fatalf("after a renewal the status is %+v", st)
	}
	if body, err := get("https", renewed); err != nil || body != "secure" {
		t.Fatalf("the renewed certificate is not served: %q %v", body, err)
	}

	// A certificate for another name is refused, and the last good one stays.
	time.Sleep(10 * time.Millisecond)
	writeCert(t, keys, "other.example.com", time.Now().Add(90*24*time.Hour))
	store.Check()
	if st := store.Status(); st.State != "problem" || st.Problem != "The certificate is not for media.example.com." {
		t.Fatalf("with a certificate for another name the status is %+v", st)
	}
	if body, err := get("https", renewed); err != nil || body != "secure" {
		t.Fatalf("the last good certificate is no longer served: %q %v", body, err)
	}

	// Turning the own address off serves no certificate, and plain HTTP goes on.
	store.Use(Source{})
	if _, err := get("https", renewed); err == nil {
		t.Fatal("HTTPS still answered with no certificate set")
	}
	if body, err := get("http", nil); err != nil || body != "plain" {
		t.Fatalf("plain HTTP after HTTPS was turned off: %q %v", body, err)
	}
}

// A plain HTTP connection keeps the kernel's file-to-socket copy for media, and the Keys folder
// exists for the owner to put the files in.
func TestPlainConnectionsKeepSendfileAndKeysExist(t *testing.T) {
	var conn net.Conn = &peeked{}
	if _, ok := conn.(io.ReaderFrom); !ok {
		t.Fatal("a plain connection lost ReadFrom, so media would be copied through user space")
	}
	keys := filepath.Join(t.TempDir(), "Keys")
	NewStore(keys, quiet, time.Now)
	if info, err := os.Stat(keys); err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
		t.Fatalf("the Keys folder: %v %v", info, err)
	}
}

// The Portico certificate is served for every name under the server's Portico zone, its home
// names included, and the owner's own certificate for any other name.
func TestPorticoZoneGetsThePorticoCertificate(t *testing.T) {
	keys := t.TempDir()
	store := NewStore(keys, quiet, time.Now)
	own := writeCert(t, keys, "media.example.com", time.Now().Add(90*24*time.Hour))
	store.Use(Source{Domain: "media.example.com", CertificateFile: "certificate.pem", KeyFile: "certificate.key", WarnBefore: time.Hour})
	portico := &tls.Certificate{Certificate: [][]byte{[]byte("portico")}}
	store.ServeZone("ab12cd.portico.direct", func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return portico, nil })
	for name, want := range map[string]string{
		"192-168-1-20.ab12cd.portico.direct": "portico",
		"198-51-100-7.AB12CD.portico.direct": "portico",
		"media.example.com":                  "own",
		"portico.direct":                     "own",
	} {
		got, err := store.GetCertificate(&tls.ClientHelloInfo{ServerName: name})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		which := "own"
		if got == portico {
			which = "portico"
		} else if string(got.Certificate[0]) != string(own.Raw) {
			which = "other"
		}
		if which != want {
			t.Errorf("%s got the %s certificate, want %s", name, which, want)
		}
	}
	store.ServeZone("", nil)
	if got, _ := store.GetCertificate(&tls.ClientHelloInfo{ServerName: "192-168-1-20.ab12cd.portico.direct"}); got == portico {
		t.Error("the Portico certificate is still served after the zone was removed")
	}
}

func TestSniffBoundsConcurrentSlowConnections(t *testing.T) {
	origMax, origTimeout := maxInFlightSniffs, sniffTimeout
	maxInFlightSniffs = 2
	sniffTimeout = 150 * time.Millisecond
	t.Cleanup(func() {
		maxInFlightSniffs = origMax
		sniffTimeout = origTimeout
	})

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{
		Handler:           http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") }),
		ReadHeaderTimeout: 2 * time.Second,
	}
	wrapped := Listen(ln, &tls.Config{MinVersion: tls.VersionTLS12}).(*listener)
	go srv.Serve(wrapped)
	t.Cleanup(func() { srv.Close() })
	addr := ln.Addr().String()

	// Occupy all sniff slots with silent TCP connections that send no bytes.
	var slow []net.Conn
	for range maxInFlightSniffs {
		c, err := net.DialTimeout("tcp", addr, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		slow = append(slow, c)
	}

	// Wait until both sniff slots are occupied.
	deadline := time.Now().Add(time.Second)
	for wrapped.slots.inUse() < maxInFlightSniffs && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if wrapped.slots.inUse() != maxInFlightSniffs {
		t.Fatalf("expected %d in-flight sniffers, got %d", maxInFlightSniffs, wrapped.slots.inUse())
	}

	// An excess connection while all sniff slots are full is closed immediately rather than
	// spawning an unbounded goroutine.
	extra, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer extra.Close()
	extra.SetReadDeadline(time.Now().Add(time.Second))
	var one [1]byte
	if _, err := extra.Read(one[:]); err == nil {
		t.Fatal("expected excess connection to be closed immediately when sniff slots are full")
	}

	// After sniffTimeout expires, the slow connections are dropped and normal requests succeed.
	time.Sleep(sniffTimeout + 100*time.Millisecond)
	resp, err := (&http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}).Get("http://" + addr + "/")
	if err != nil {
		t.Fatalf("normal request after sniff timeout failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "ok" {
		t.Fatalf("body = %q, want ok", body)
	}
}

type stubRelayConn struct {
	net.Conn
	bps     int64
	streams int
}

func (c *stubRelayConn) RelayContext() (int64, int, bool) { return c.bps, c.streams, true }

type stubRelayListener struct {
	net.Listener
	bps     int64
	streams int
}

func (l *stubRelayListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &stubRelayConn{Conn: c, bps: l.bps, streams: l.streams}, nil
}

func TestListenMultiPreservesRelayContext(t *testing.T) {
	dir := t.TempDir()
	leaf := writeCert(t, dir, "relay.example.test", time.Now().Add(time.Hour))
	store := NewStore(dir, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now)
	store.Use(Source{Domain: "relay.example.test", CertificateFile: "certificate.pem", KeyFile: "certificate.key"})
	pool := x509.NewCertPool()
	pool.AddCert(leaf)

	primaryLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	auxRaw, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	auxLn := &stubRelayListener{Listener: auxRaw, bps: 5_000_000, streams: 3}

	ln := ListenMulti(primaryLn, &tls.Config{GetCertificate: store.GetCertificate, MinVersion: tls.VersionTLS12}, auxLn)
	defer ln.Close()

	type key struct{}
	srv := &http.Server{
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			for depth := 0; c != nil && depth < 8; depth++ {
				if rc, ok := c.(interface{ RelayContext() (int64, int, bool) }); ok {
					if bps, st, present := rc.RelayContext(); present {
						return context.WithValue(ctx, key{}, [2]int64{bps, int64(st)})
					}
				}
				if nc, ok := c.(interface{ NetConn() net.Conn }); ok {
					c = nc.NetConn()
					continue
				}
				break
			}
			return ctx
		},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if v, ok := r.Context().Value(key{}).([2]int64); ok && v[0] == 5_000_000 && v[1] == 3 {
				_, _ = w.Write([]byte("relayed"))
				return
			}
			_, _ = w.Write([]byte("direct"))
		}),
	}
	go srv.Serve(ln)
	defer srv.Close()

	client := &http.Client{
		Transport: &http.Transport{
			DisableKeepAlives: true,
			TLSClientConfig:   &tls.Config{ServerName: "relay.example.test", RootCAs: pool},
		},
	}
	// Primary listener serves direct TLS without relay context.
	resp, err := client.Get("https://" + primaryLn.Addr().String() + "/")
	if err != nil {
		t.Fatalf("primary GET: %v", err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(b) != "direct" {
		t.Fatalf("primary body = %q, want direct", string(b))
	}

	// Auxiliary listener serves TLS with RelayContext preserved through tls.Server + peeked.
	resp, err = client.Get("https://" + auxRaw.Addr().String() + "/")
	if err != nil {
		t.Fatalf("aux GET: %v", err)
	}
	b, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(b) != "relayed" {
		t.Fatalf("aux body = %q, want relayed", string(b))
	}
}

func (s *sniffSlots) inUse() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.taken
}

// failingListener fails its first accepts as a process out of file descriptors does.
type failingListener struct {
	net.Listener
	left atomic.Int32
}

func (l *failingListener) Accept() (net.Conn, error) {
	if l.left.Add(-1) >= 0 {
		return nil, &net.OpError{Op: "accept", Net: "tcp", Err: syscall.EMFILE}
	}
	return l.Listener.Accept()
}

func TestAFailedAcceptDoesNotCloseThePort(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	failing := &failingListener{Listener: ln}
	failing.left.Store(3)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ok") })}
	served := make(chan error, 1)
	go func() { served <- srv.Serve(Listen(failing, &tls.Config{MinVersion: tls.VersionTLS12})) }()
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Get("http://" + ln.Addr().String() + "/")
	if err != nil {
		t.Fatalf("the port stopped answering: %v", err)
	}
	resp.Body.Close()
	if left := failing.left.Load(); left >= 0 {
		t.Fatalf("%d accepts did not fail", left)
	}
	// A listener closed under the server does end it.
	ln.Close()
	select {
	case err := <-served:
		if !errors.Is(err, net.ErrClosed) {
			t.Fatalf("Serve ended with %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve goes on with a closed listener")
	}
}

func TestSilentConnectionsKeepOutOnlyWhoeverOpensThem(t *testing.T) {
	at := func(text string) source { return sourceOf(net.TCPAddrFromAddrPort(netip.MustParseAddrPort(text))) }
	s := sniffSlots{most: 64, bySource: map[string]int{}}
	fill := func(from source) (n int) {
		for s.take(from) {
			n++
		}
		return n
	}
	if n := fill(at("203.0.113.9:1000")); n != 8 {
		t.Errorf("one outside address holds %d of 64 places", n)
	}
	if n := fill(at("203.0.113.9:2000")); n != 0 {
		t.Errorf("the same address from another port has %d more", n)
	}
	if n := fill(at("[2001:db8:1:2::1]:1000")) + fill(at("[2001:db8:1:2::2]:1000")); n != 8 {
		t.Errorf("one IPv6 network holds %d places", n)
	}
	if !s.take(at("198.51.100.7:1000")) {
		t.Error("another outside address is kept out")
	}
	for n := range 32 {
		fill(at(fmt.Sprintf("198.51.100.%d:1000", 100+n)))
	}
	if s.away != 48 {
		t.Errorf("connections from outside hold %d of 64 places", s.away)
	}
	if n := fill(at("192.168.1.20:1000")); n != 16 {
		t.Errorf("the home network has %d places left", n)
	}
	s.give(at("203.0.113.9:1000"))
	if s.away != 47 || s.taken != 63 || !s.take(at("127.0.0.1:1000")) {
		t.Errorf("a place given back is not there: %d, %d", s.away, s.taken)
	}
}
