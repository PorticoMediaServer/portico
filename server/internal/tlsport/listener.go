package tlsport

import (
	"bufio"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"time"
)

// sniffTimeout is how long a new connection has to send its first byte. Tightened below the
// header timeout so slow-connect floods cannot hold file descriptors or sniff goroutines open.
var sniffTimeout = 3 * time.Second

// maxInFlightSniffs bounds how many connections may be peeking their first byte concurrently.
// Excess connections are closed immediately instead of spawning unbounded goroutines.
// sniffSlots shares the places out.
var maxInFlightSniffs = 256

// The wait after a failed accept, which doubles while accepts go on failing.
const (
	acceptRetry     = 5 * time.Millisecond
	acceptRetryMost = time.Second
)

// Listen wraps ln so that a connection that opens with a TLS handshake is answered over TLS
// with config, and any other is plain HTTP. The first byte of a TLS connection is always 22
// (a handshake record), which no HTTP request starts with. Each new connection is looked at in
// its own bounded goroutine, so a slow one never holds up the others or exhausts resources.
func Listen(ln net.Listener, config *tls.Config) net.Listener {
	return ListenMulti(ln, config)
}

// ListenMulti wraps primary alongside any optional auxiliary listeners (such as a blind-TLS
// relay tunnel listener) so connections from every listener share config, sniffing, and HTTP
// serving. An accept that fails is tried again on whichever listener it was: only a listener
// that is closed ends, and only the primary's end, or Close, tears down the combined listener.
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
		slots:    sniffSlots{most: limit, bySource: map[string]int{}},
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
	slots  sniffSlots
	once   sync.Once
	mu     sync.Mutex
	err    error
}

// acceptLoop takes connections until its listener is closed. Any other failure passes: a
// process out of file descriptors has some again when a client leaves, and a server that
// closed its port over one would answer nobody until it was started again by hand.
func (l *listener) acceptLoop(src net.Listener, primary bool) {
	wait := time.Duration(0)
	for {
		c, err := src.Accept()
		if err != nil && !errors.Is(err, net.ErrClosed) {
			if wait == 0 {
				slog.Warn("a connection could not be accepted; trying again", "error", err)
			}
			wait = min(max(2*wait, acceptRetry), acceptRetryMost)
			select {
			case <-time.After(wait):
				continue
			case <-l.done:
				return
			}
		}
		if err != nil {
			if primary {
				l.mu.Lock()
				l.err = err
				l.mu.Unlock()
				l.Close()
			}
			return
		}
		wait = 0
		source := sourceOf(c.RemoteAddr())
		if !l.slots.take(source) {
			c.Close()
			continue
		}
		go l.sniff(c, source)
	}
}

// source is who a connection counts against while its first byte is awaited.
type source struct {
	key  string
	kind sourceKind
}

type sourceKind int

const (
	sourceOutside sourceKind = iota
	sourceHome               // a private network
	sourceHere               // this machine, where a reverse proxy may carry everyone's connections
	sourceUnnamed            // a connection that carries no address, such as a relayed one
)

func (s source) outside() bool { return s.kind == sourceOutside || s.kind == sourceUnnamed }

func sourceOf(addr net.Addr) source {
	if addr == nil {
		return source{kind: sourceUnnamed}
	}
	at, err := netip.ParseAddrPort(addr.String())
	if err != nil {
		return source{kind: sourceUnnamed}
	}
	ip := at.Addr().Unmap().WithZone("")
	switch {
	case ip.IsLoopback():
		return source{kind: sourceHere}
	case ip.IsPrivate(), ip.IsLinkLocalUnicast():
		return source{key: ip.String(), kind: sourceHome}
	case ip.Is6():
		// One IPv6 customer has a whole /64 to connect from.
		network, _ := ip.Prefix(64)
		return source{key: network.String()}
	}
	return source{key: ip.String()}
}

// sniffSlots shares out the places in which a new connection's first byte is awaited, so that
// connections which send nothing can keep out only whoever opens them. One outside address
// has at most an eighth of the places, one device at home half, and everything from outside
// together three quarters: the rest are always there for the home network.
type sniffSlots struct {
	mu       sync.Mutex
	most     int
	taken    int
	away     int // taken by connections from outside, or from nobody knows where
	bySource map[string]int
}

func (s *sniffSlots) take(from source) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	each := s.most
	switch from.kind {
	case sourceOutside:
		each = s.most / 8
	case sourceHome:
		each = s.most / 2
	}
	if s.taken >= s.most || s.bySource[from.key] >= max(each, 1) {
		return false
	}
	if from.outside() {
		if s.away >= max(s.most-s.most/4, 1) {
			return false
		}
		s.away++
	}
	s.taken++
	s.bySource[from.key]++
	return true
}

func (s *sniffSlots) give(from source) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.taken--
	if from.outside() {
		s.away--
	}
	if s.bySource[from.key]--; s.bySource[from.key] <= 0 {
		delete(s.bySource, from.key)
	}
}

func (l *listener) sniff(c net.Conn, from source) {
	defer l.slots.give(from)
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
