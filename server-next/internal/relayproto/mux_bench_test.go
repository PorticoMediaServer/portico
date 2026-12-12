package relayproto

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net"
	"sync"
	"testing"
	"time"
)

// benchBufConnPair returns a pair of in-memory net.Conns backed by buffered pipes
// (loopback TCP sockets) so benchmarks exercise real net.Conn streaming without
// net.Pipe's synchronous lockstep bottleneck.
func benchTCPPair(b *testing.B) (net.Conn, net.Conn) {
	b.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		b.Fatal(err)
	}
	defer ln.Close()

	srvCh := make(chan net.Conn, 1)
	errCh := make(chan error, 1)
	go func() {
		c, aerr := ln.Accept()
		if aerr != nil {
			errCh <- aerr
			return
		}
		srvCh <- c
	}()

	c1, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		b.Fatal(err)
	}
	select {
	case c2 := <-srvCh:
		return c1, c2
	case err := <-errCh:
		c1.Close()
		b.Fatal(err)
		return nil, nil
	}
}

func BenchmarkMuxSingleStream32K(b *testing.B) {
	c1, c2 := benchTCPPair(b)
	client := NewClientSession(c1, MuxConfig{})
	server := NewServerSession(c2, MuxConfig{})
	defer client.Close()
	defer server.Close()

	const chunkSize = 32 * 1024
	payload := make([]byte, chunkSize)
	for i := range payload {
		payload[i] = byte(i)
	}

	srvDone := make(chan struct{})
	go func() {
		defer close(srvDone)
		st, err := server.AcceptStream()
		if err != nil {
			return
		}
		defer st.Close()
		buf := make([]byte, chunkSize)
		for {
			if _, err := st.Read(buf); err != nil {
				return
			}
		}
	}()

	st, err := client.OpenStream(context.Background())
	if err != nil {
		b.Fatal(err)
	}

	b.SetBytes(chunkSize)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := st.Write(payload); err != nil {
			b.Fatal(err)
		}
	}
	b.StopTimer()
	_ = st.Close()
	<-srvDone
}

func BenchmarkMuxSingleStream256K(b *testing.B) {
	c1, c2 := benchTCPPair(b)
	client := NewClientSession(c1, MuxConfig{})
	server := NewServerSession(c2, MuxConfig{})
	defer client.Close()
	defer server.Close()

	const chunkSize = 256 * 1024
	payload := make([]byte, chunkSize)
	for i := range payload {
		payload[i] = byte(i)
	}

	srvDone := make(chan struct{})
	go func() {
		defer close(srvDone)
		st, err := server.AcceptStream()
		if err != nil {
			return
		}
		defer st.Close()
		buf := make([]byte, 64*1024)
		for {
			if _, err := st.Read(buf); err != nil {
				return
			}
		}
	}()

	st, err := client.OpenStream(context.Background())
	if err != nil {
		b.Fatal(err)
	}

	b.SetBytes(chunkSize)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := st.Write(payload); err != nil {
			b.Fatal(err)
		}
	}
	b.StopTimer()
	_ = st.Close()
	<-srvDone
}

func BenchmarkMuxConcurrent4Streams(b *testing.B) {
	c1, c2 := benchTCPPair(b)
	client := NewClientSession(c1, MuxConfig{})
	server := NewServerSession(c2, MuxConfig{})
	defer client.Close()
	defer server.Close()

	const numStreams = 4
	const chunkSize = 32 * 1024
	payload := make([]byte, chunkSize)

	var srvWG sync.WaitGroup
	srvWG.Add(numStreams)
	go func() {
		for range numStreams {
			st, err := server.AcceptStream()
			if err != nil {
				return
			}
			go func(st *Stream) {
				defer srvWG.Done()
				defer st.Close()
				buf := make([]byte, chunkSize)
				for {
					if _, err := st.Read(buf); err != nil {
						return
					}
				}
			}(st)
		}
	}()

	streams := make([]*Stream, numStreams)
	for i := range numStreams {
		st, err := client.OpenStream(context.Background())
		if err != nil {
			b.Fatal(err)
		}
		streams[i] = st
	}

	b.SetBytes(numStreams * chunkSize)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		var wg sync.WaitGroup
		wg.Add(numStreams)
		for _, st := range streams {
			go func(st *Stream) {
				defer wg.Done()
				_, _ = st.Write(payload)
			}(st)
		}
		wg.Wait()
	}
	b.StopTimer()
	for _, st := range streams {
		_ = st.Close()
	}
	srvWG.Wait()
}

type benchDiscardConn struct {
	net.Conn
}

func (benchDiscardConn) Read(p []byte) (int, error)         { select {} }
func (benchDiscardConn) Write(p []byte) (int, error)        { return len(p), nil }
func (benchDiscardConn) Close() error                       { return nil }
func (benchDiscardConn) LocalAddr() net.Addr                { return nil }
func (benchDiscardConn) RemoteAddr() net.Addr               { return nil }
func (benchDiscardConn) SetDeadline(t time.Time) error      { return nil }
func (benchDiscardConn) SetReadDeadline(t time.Time) error  { return nil }
func (benchDiscardConn) SetWriteDeadline(t time.Time) error { return nil }

func BenchmarkMuxWriteFrame32K(b *testing.B) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	// Drain c2 silently in background; measure writeFrame directly via a discard conn.
	s := &Session{
		conn:       benchDiscardConn{},
		done:       make(chan struct{}),
		ctrlNotify: make(chan struct{}, 1),
	}
	payload := make([]byte, MaxFramePayload)

	b.SetBytes(MaxFramePayload)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := s.writeFrame(FrameData, 1, payload); err != nil {
			b.Fatal(err)
		}
	}
}

// BenchmarkMuxEchoRoundTrip measures bidirectional echo latency and allocation overhead.
func BenchmarkMuxEchoRoundTrip(b *testing.B) {
	c1, c2 := benchTCPPair(b)
	client := NewClientSession(c1, MuxConfig{})
	server := NewServerSession(c2, MuxConfig{})
	defer client.Close()
	defer server.Close()

	const msgSize = 64 * 1024
	sendBuf := make([]byte, msgSize)
	recvBuf := make([]byte, msgSize)

	go func() {
		st, err := server.AcceptStream()
		if err != nil {
			return
		}
		defer st.Close()
		buf := make([]byte, 32*1024)
		_, _ = io.CopyBuffer(st, st, buf)
	}()

	st, err := client.OpenStream(context.Background())
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()

	b.SetBytes(msgSize * 2)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		errCh := make(chan error, 1)
		go func() {
			_, werr := st.Write(sendBuf)
			errCh <- werr
		}()
		if _, err := io.ReadFull(st, recvBuf); err != nil {
			b.Fatal(err)
		}
		if err := <-errCh; err != nil {
			b.Fatal(err)
		}
	}
}

func benchTLSPair(b *testing.B) (net.Conn, net.Conn) {
	b.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		b.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "bench.local"},
		DNSNames:     []string{"bench.local"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		b.Fatal(err)
	}
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
	pool := x509.NewCertPool()
	leaf, _ := x509.ParseCertificate(der)
	pool.AddCert(leaf)

	raw1, raw2 := benchTCPPair(b)
	srvTLS := tls.Server(raw2, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS13})
	cliTLS := tls.Client(raw1, &tls.Config{ServerName: "bench.local", RootCAs: pool, MinVersion: tls.VersionTLS13})

	errCh := make(chan error, 1)
	go func() { errCh <- srvTLS.Handshake() }()
	if err := cliTLS.Handshake(); err != nil {
		b.Fatal(err)
	}
	if err := <-errCh; err != nil {
		b.Fatal(err)
	}
	return cliTLS, srvTLS
}

func BenchmarkMuxSingleStreamTLS32K(b *testing.B) {
	c1, c2 := benchTLSPair(b)
	client := NewClientSession(c1, MuxConfig{})
	server := NewServerSession(c2, MuxConfig{})
	defer client.Close()
	defer server.Close()

	const chunkSize = 32 * 1024
	payload := make([]byte, chunkSize)
	for i := range payload {
		payload[i] = byte(i)
	}

	srvDone := make(chan struct{})
	go func() {
		defer close(srvDone)
		st, err := server.AcceptStream()
		if err != nil {
			return
		}
		defer st.Close()
		buf := make([]byte, chunkSize)
		for {
			if _, err := st.Read(buf); err != nil {
				return
			}
		}
	}()

	st, err := client.OpenStream(context.Background())
	if err != nil {
		b.Fatal(err)
	}

	b.SetBytes(chunkSize)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := st.Write(payload); err != nil {
			b.Fatal(err)
		}
	}
	b.StopTimer()
	_ = st.Close()
	<-srvDone
}
