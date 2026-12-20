package tlsport

import (
	"bufio"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"sync"
	"time"
)

// sniffTimeout is how long a new connection has to send its first byte. Tightened below the
// header timeout so slow-connect floods cannot hold file descriptors or sniff goroutines open.
var sniffTimeout = 3 * time.Second

// maxInFlightSniffs bounds how many connections may be peeking their first byte concurrently.
// Excess connections are closed immediately instead of spawning unbounded goroutines.
var maxInFlightSniffs = 256

// Listen wraps ln so that a connection that opens with a TLS handshake is answered over TLS
// with config, and any other is plain HTTP. The first byte of a TLS connection is always 22
// (a handshake record), which no HTTP request starts with. Each new connection is looked at in
// its own bounded goroutine, so a slow one never holds up the others or exhausts resources.
func Listen(ln net.Listener, config *tls.Config) net.Listener {
	return ListenMulti(ln, config)
}

// ListenMulti wraps primary alongside any optional auxiliary listeners (such as a blind-TLS
// relay tunnel listener) so connections from every listener share config, sniffing, and HTTP
// serving. Auxiliary listener errors stop only that listener; primary listener errors or
// Close tear down the combined listener.
func ListenMulti(primary net.Listener, config *tls.Config, extra ...net.Listener) net.Listener {
	limit := maxInFlightSniffs
	if limit < 1 {
		limit = 1
	}
	aux := make([]net.Listener, 0, len(extra))
	for _, ln := range extra {
		if ln != nil {
			aux = append(aux, ln)
		}
	}
	l := &listener{
		Listener: primary,
		extra:    aux,
		config:   config,
		ready:    make(chan net.Conn),
		done:     make(chan struct{}),
		sem:      make(chan struct{}, limit),
	}
	go l.acceptLoop(primary, true)
	for _, ln := range aux {
		go l.acceptLoop(ln, false)
	}
	return l
}

type listener struct {
	net.Listener
	extra  []net.Listener
	config *tls.Config
	ready  chan net.Conn
	done   chan struct{}
	sem    chan struct{}
	once   sync.Once
	mu     sync.Mutex
	err    error
}

func (l *listener) acceptLoop(src net.Listener, primary bool) {
	for {
		c, err := src.Accept()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				time.Sleep(10 * time.Millisecond)
				continue
			}
			if primary {
				l.mu.Lock()
				l.err = err
				l.mu.Unlock()
				l.Close()
			}
			return
		}
		select {
		case l.sem <- struct{}{}:
			go l.sniff(c)
		default:
			c.Close()
		}
	}
}

func (l *listener) sniff(c net.Conn) {
	defer func() { <-l.sem }()
	c.SetReadDeadline(time.Now().Add(sniffTimeout))
	br := bufio.NewReaderSize(c, 1024)
	first, err := br.Peek(1)
	c.SetReadDeadline(time.Time{})
	if err != nil {
		c.Close()
		return
	}
	var out net.Conn = &peeked{Conn: c, r: br}
	if first[0] == 22 {
		out = tls.Server(out, l.config)
	}
	select {
	case l.ready <- out:
	case <-l.done:
		c.Close()
	}
}

func (l *listener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ready:
		return c, nil
	case <-l.done:
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.err != nil {
			return nil, l.err
		}
		return nil, net.ErrClosed
	}
}

func (l *listener) Close() error {
	var err error
	l.once.Do(func() {
		close(l.done)
		err = l.Listener.Close()
		for _, ln := range l.extra {
			_ = ln.Close()
		}
	})
	return err
}

// peeked is a connection whose first bytes were read to look at and are read again.
type peeked struct {
	net.Conn
	r *bufio.Reader
}

func (p *peeked) Read(b []byte) (int, error) { return p.r.Read(b) }

// NetConn and Unwrap expose the underlying connection so ConnContext hooks can inspect
// metadata (such as RelayContext) even after tls.Server wraps the peeked connection.
func (p *peeked) NetConn() net.Conn { return p.Conn }
func (p *peeked) Unwrap() net.Conn  { return p.Conn }

// ReadFrom keeps the kernel's file-to-socket copy (sendfile) that net/http uses for media:
// io.Copy hands over to the TCP connection's own ReadFrom. Writes never pass the peek buffer.
func (p *peeked) ReadFrom(r io.Reader) (int64, error) { return io.Copy(p.Conn, r) }
