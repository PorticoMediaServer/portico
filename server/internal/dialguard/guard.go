// Package dialguard checks outbound TCP connections at dial time, after DNS resolution.
// Owners point webhooks, Live TV sources, and .strm files at devices on their own network
// (Home Assistant, HDHomeRun tuners, NAS servers) as well as the Internet, so private
// addresses (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, fc00::/7) are
// permitted. Loopback, link-local (including cloud metadata 169.254.169.254), non-link-local
// cloud metadata endpoints (AWS IPv6 fd00:ec2::254, Alibaba 100.100.100.200), unspecified,
// multicast/broadcast, embedded IPv4-in-IPv6 equivalents (including stateless SIIT), and
// Portico's own listen port on any local interface address are always refused.
package dialguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http/httptrace"
	"net/netip"
	"sync/atomic"
	"syscall"
)

// ErrForbidden is wrapped by every refusal returned by Guard.CheckDial and Guard.CheckPublicDial.
var ErrForbidden = errors.New("refused")

// ErrRedirectInward is returned when a request that has contacted a public Internet origin
// attempts to pivot (via HTTP redirect or playlist sub-resource) to a private/local address.
var ErrRedirectInward = fmt.Errorf("%w: redirected from a public address to a private network", ErrForbidden)

// RefusedError explains why an outbound dial was refused.
type RefusedError struct {
	What string
}

func (e *RefusedError) Error() string { return "connections to " + e.What + " are not allowed" }
func (e *RefusedError) Unwrap() error { return ErrForbidden }

// Guard enforces the outbound dial policy and tracks Portico's own listen port so outbound
// features can never call Portico's own HTTP API on any of this machine's addresses.
// The zero value is ready to use.
type Guard struct {
	ownPort atomic.Int32
}

// ListensOn records the TCP port Portico itself serves on.
func (g *Guard) ListensOn(port int) {
	if g != nil {
		g.ownPort.Store(int32(port))
	}
}

// OwnPort returns the configured Portico listen port, or 0 if unset.
func (g *Guard) OwnPort() int {
	if g == nil {
		return 0
	}
	return int(g.ownPort.Load())
}

// CheckDial refuses forbidden IP classes and Portico's own listen address/port.
func (g *Guard) CheckDial(address string) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	if why := Forbidden(ap.Addr()); why != "" {
		return &RefusedError{What: why}
	}
	if g != nil {
		if port := g.ownPort.Load(); port != 0 && int(ap.Port()) == int(port) {
			ip := ap.Addr().Unmap().WithZone("")
			if ownAddress(ip) {
				return &RefusedError{What: "Portico's own address"}
			}
			if inner, ok := embeddedIPv4(ip); ok && ownAddress(inner) {
				return &RefusedError{What: "Portico's own address"}
			}
		}
	}
	return nil
}

// CheckPublicDial refuses everything CheckDial refuses plus private/CGNAT/ULA/local-NAT64
// addresses and IPv6-transition encodings of private/CGNAT IPv4 addresses.
func (g *Guard) CheckPublicDial(address string) error {
	if err := g.CheckDial(address); err != nil {
		return err
	}
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	if why := PublicForbidden(ap.Addr()); why != "" {
		return &RefusedError{What: why}
	}
	return nil
}

// Control is a net.Dialer.Control callback that enforces CheckDial on every resolved
// address right before connect(2).
func (g *Guard) Control(_, address string, _ syscall.RawConn) error {
	return g.CheckDial(address)
}

// PublicControl is a net.Dialer.Control callback that enforces CheckPublicDial on every
// resolved address right before connect(2).
func (g *Guard) PublicControl(_, address string, _ syscall.RawConn) error {
	return g.CheckPublicDial(address)
}

// Forbidden names the forbidden address class when outbound connections must never reach ip,
// or returns "" when ip is allowed (public or RFC1918/CGNAT/ULA private).
func Forbidden(ip netip.Addr) string {
	if ip.Zone() != "" {
		return "a scoped IPv6 address"
	}
	ip = ip.Unmap()
	if inner, ok := embeddedIPv4(ip); ok {
		if why := Forbidden(inner); why != "" {
			return why
		}
	}
	switch {
	case ip == awsIMDSv6, ip == alibabaIMDS:
		return "a cloud metadata address"
	case ip.IsLoopback():
		return "a loopback address"
	case ip.IsUnspecified(), ip.Is4() && ip.As4()[0] == 0:
		return "an unspecified address"
	case ip.IsLinkLocalUnicast():
		return "a link-local address"
	case ip.IsMulticast(), ip == netip.AddrFrom4([4]byte{255, 255, 255, 255}):
		return "a multicast or broadcast address"
	}
	return ""
}

// PublicForbidden names the forbidden address class when an internet-only outbound dial
// must never reach ip, or returns "" when ip is a public Internet address.
func PublicForbidden(ip netip.Addr) string {
	if why := Forbidden(ip); why != "" {
		return why
	}
	ip = ip.Unmap()
	if inner, ok := embeddedIPv4(ip); ok {
		if why := PublicForbidden(inner); why != "" {
			return why
		}
	}
	switch {
	case ip.IsPrivate(), cgnat.Contains(ip), nat64Local.Contains(ip):
		return "a private network address"
	}
	return ""
}

// IsPublic reports whether ip is a globally routable public Internet address.
func IsPublic(ip netip.Addr) bool { return PublicForbidden(ip) == "" }

var (
	awsIMDSv6   = netip.MustParseAddr("fd00:ec2::254")
	alibabaIMDS = netip.MustParseAddr("100.100.100.200")
	cgnat       = netip.MustParsePrefix("100.64.0.0/10")
	sixToFour   = netip.MustParsePrefix("2002::/16")
	nat64       = netip.MustParsePrefix("64:ff9b::/96")
	nat64Local  = netip.MustParsePrefix("64:ff9b:1::/48")
	teredo      = netip.MustParsePrefix("2001::/32")
	compat      = netip.MustParsePrefix("::/96")
	siit        = netip.MustParsePrefix("::ffff:0:0:0/96")
)

// embeddedIPv4 extracts the IPv4 address hidden inside IPv6 transition encodings.
func embeddedIPv4(ip netip.Addr) (netip.Addr, bool) {
	if !ip.Is6() {
		return netip.Addr{}, false
	}
	b := ip.As16()
	switch {
	case sixToFour.Contains(ip):
		return netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]}), true
	case nat64.Contains(ip), nat64Local.Contains(ip), siit.Contains(ip),
		compat.Contains(ip) && ip != netip.IPv6Unspecified() && ip != netip.IPv6Loopback():
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), true
	case teredo.Contains(ip):
		return netip.AddrFrom4([4]byte{^b[12], ^b[13], ^b[14], ^b[15]}), true
	}
	return netip.Addr{}, false
}

// Chain tracks whether a request or playlist session has contacted a public Internet origin,
// so redirects and sub-resource fetches cannot pivot inward into a private/local network.
type Chain struct {
	public atomic.Bool
}

// NewChain returns an empty locality chain.
func NewChain() *Chain { return &Chain{} }

// MarkPublic records that a public Internet host has been contacted.
func (c *Chain) MarkPublic() {
	if c != nil {
		c.public.Store(true)
	}
}

// IsPublic reports whether any hop in this chain contacted a public Internet host.
func (c *Chain) IsPublic() bool { return c != nil && c.public.Load() }

type chainKey struct{}

// ChainFrom returns the locality chain attached to ctx, or nil.
func ChainFrom(ctx context.Context) *Chain {
	if ctx == nil {
		return nil
	}
	c, _ := ctx.Value(chainKey{}).(*Chain)
	return c
}

// WithChain attaches c to ctx and marks it public whenever a connected TCP peer is classified
// as public by isPublic (defaulting to IsPublic on the peer's IP when nil).
func WithChain(ctx context.Context, c *Chain, isPublic func(netip.AddrPort) bool) context.Context {
	if c == nil {
		c = NewChain()
	}
	if isPublic == nil {
		isPublic = func(ap netip.AddrPort) bool { return IsPublic(ap.Addr()) }
	}
	ctx = context.WithValue(ctx, chainKey{}, c)
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if addr, ok := info.Conn.RemoteAddr().(*net.TCPAddr); ok {
				if ip, ok := netip.AddrFromSlice(addr.IP); ok && isPublic(netip.AddrPortFrom(ip, uint16(addr.Port))) {
					c.MarkPublic()
				}
			}
		},
	})
}

// interfaceAddrs is net.InterfaceAddrs; tests may replace it to check own-port refusal deterministically.
var interfaceAddrs = net.InterfaceAddrs

// ownAddress says whether ip is assigned to one of this machine's network interfaces.
func ownAddress(ip netip.Addr) bool {
	ip = ip.Unmap().WithZone("")
	addrs, err := interfaceAddrs()
	if err != nil {
		return true // cannot tell, so do not risk it
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok {
			if mine, ok := netip.AddrFromSlice(n.IP); ok && mine.Unmap().WithZone("") == ip {
				return true
			}
		}
	}
	return false
}
