package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net"
	"net/http"
	"testing"
	"time"

	"golang.org/x/net/http2"

	"github.com/PorticoMediaServer/portico/server-next/internal/tlsport"
)

func selfSignedCert(t *testing.T, host string) (*tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: host},
		DNSNames:     []string{host},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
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
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, pool
}

func TestTLSListenerNegotiatesHTTP2AndHTTP1(t *testing.T) {
	cert, pool := selfSignedCert(t, "portico.test")

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, r.Proto)
		}),
		ReadHeaderTimeout: 5 * time.Second,
	}
	tlsConfig, err := configureTLS(srv, func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
		return cert, nil
	})
	if err != nil {
		t.Fatalf("configureTLS: %v", err)
	}
	go srv.Serve(tlsport.Listen(ln, tlsConfig))
	t.Cleanup(func() { srv.Close() })
	addr := ln.Addr().String()

	// 1. HTTP/2 over TLS (ALPN "h2")
	h2Transport := &http2.Transport{
		TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "portico.test"},
	}
	t.Cleanup(h2Transport.CloseIdleConnections)
	resp, err := (&http.Client{Timeout: 5 * time.Second, Transport: h2Transport}).Get("https://" + addr + "/")
	if err != nil {
		t.Fatalf("HTTPS/h2 request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Proto != "HTTP/2.0" || string(body) != "HTTP/2.0" {
		t.Fatalf("h2 client got resp.Proto=%q body=%q, want HTTP/2.0", resp.Proto, body)
	}

	// 2. HTTP/1.1 over TLS (ALPN "http/1.1" only)
	h1TLS := &http.Transport{
		TLSClientConfig:   &tls.Config{RootCAs: pool, ServerName: "portico.test", NextProtos: []string{"http/1.1"}},
		DisableKeepAlives: true,
	}
	resp, err = (&http.Client{Timeout: 5 * time.Second, Transport: h1TLS}).Get("https://" + addr + "/")
	if err != nil {
		t.Fatalf("HTTPS/1.1 request failed: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Proto != "HTTP/1.1" || string(body) != "HTTP/1.1" {
		t.Fatalf("TLS http/1.1 client got resp.Proto=%q body=%q, want HTTP/1.1", resp.Proto, body)
	}

	// 3. Plain HTTP/1.1 on the same port still works.
	plain := &http.Transport{DisableKeepAlives: true}
	resp, err = (&http.Client{Timeout: 5 * time.Second, Transport: plain}).Get("http://" + addr + "/")
	if err != nil {
		t.Fatalf("plain HTTP request failed: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Proto != "HTTP/1.1" || string(body) != "HTTP/1.1" {
		t.Fatalf("plain HTTP client got resp.Proto=%q body=%q, want HTTP/1.1", resp.Proto, body)
	}
}
