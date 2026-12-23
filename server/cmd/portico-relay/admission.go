package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	// maxUnprovenPublic and maxUnprovenPerSource bound public connections that have not yet got
	// as far as a TLS handshake with a server. Anyone can open these, so they are kept from
	// using up the descriptors that established streams need.
	maxUnprovenPublic    = 2048
	maxUnprovenPerSource = 64
	// maxTunnelHandshakes and maxTunnelHandshakesPerSource bound tunnel connections that have
	// not yet presented a good grant.
	maxTunnelHandshakes          = 512
	maxTunnelHandshakesPerSource = 32
	// maxConnectionsPerSource is how many of one server's connections a single address may hold,
	// so one visitor cannot take all of them. It leaves room for a household behind one address.
	maxConnectionsPerSource = 128
)

// admission counts connections in all and for each source address.
type admission struct {
	mu       sync.Mutex
	total    int
	bySource map[string]int
}

// enter admits one connection from source unless total or perSource are already there. The
// returned function gives the place back and may be called more than once.
func (a *admission) enter(source string, total, perSource int) (leave func(), ok bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.total >= total || a.bySource[source] >= perSource {
		return nil, false
	}
	if a.bySource == nil {
		a.bySource = make(map[string]int)
	}
	a.total++
	a.bySource[source]++
	return sync.OnceFunc(func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.total--
		if a.bySource[source]--; a.bySource[source] == 0 {
			delete(a.bySource, source)
		}
	}), true
}

func (a *admission) count() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.total
}

// viewerAddr is the address a connection came from; invalid when it is not an IP address.
func viewerAddr(conn net.Conn) netip.AddrPort {
	addr, err := netip.ParseAddrPort(conn.RemoteAddr().String())
	if err != nil {
		return netip.AddrPort{}
	}
	return netip.AddrPortFrom(addr.Addr().Unmap().WithZone(""), addr.Port())
}

// sourceKey is what an address is counted under: the IPv4 address, or the /64 of an IPv6
// address, since one household is handed a whole /64.
func sourceKey(addr netip.Addr) string {
	if addr.Is6() {
		prefix, _ := addr.Prefix(64)
		return prefix.String()
	}
	return addr.String()
}

// maxAcceptBackoff is the longest pause between tries to accept after an error.
const maxAcceptBackoff = time.Second

// acceptLoop hands every connection from ln to handle until ln is closed or ctx ends. Any other
// error is waited out: running out of descriptors or memory passes, and ending the loop would
// close every tunnel on the edge because one new visitor could not be let in.
func (e *Edge) acceptLoop(ctx context.Context, ln net.Listener, handle func(context.Context, net.Conn)) {
	var pause time.Duration
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			pause = min(max(2*pause, 5*time.Millisecond), maxAcceptBackoff)
			e.log.Warn("relay could not accept a connection; retrying", "error", err, "retryIn", pause)
			select {
			case <-ctx.Done():
				return
			case <-time.After(pause):
			}
			continue
		}
		pause = 0
		e.wg.Add(1)
		go func() {
			defer e.wg.Done()
			handle(ctx, conn)
		}()
	}
}

// publicConn is a viewer's connection. It is closed when the viewer never gets past the opening
// of its TLS handshake, and when it takes no data at all for writeIdle: a stream it stopped
// reading would otherwise hold its share of the edge's buffers for as long as it liked.
type publicConn struct {
	net.Conn
	writeIdle time.Duration
	proven    func() // set once the ClientHello is read; called when anything follows it
}

// expectHandshake gives the viewer until timeout to go on with its TLS handshake, and calls
// proven when it does. Every handshake needs a further message from the client after its
// ClientHello, so anything after it shows a client that is taking part and not just an open
// socket.
func (c *publicConn) expectHandshake(timeout time.Duration, proven func()) {
	c.proven = proven
	_ = c.Conn.SetReadDeadline(time.Now().Add(timeout))
}

func (c *publicConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 && c.proven != nil {
		_ = c.Conn.SetReadDeadline(time.Time{})
		c.proven()
		c.proven = nil
	}
	return n, err
}

func (c *publicConn) Write(p []byte) (int, error) {
	if c.writeIdle > 0 {
		_ = c.Conn.SetWriteDeadline(time.Now().Add(c.writeIdle))
	}
	return c.Conn.Write(p)
}
