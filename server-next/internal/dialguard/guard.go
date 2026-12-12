// Package dialguard checks outbound TCP connections at dial time, after DNS resolution.
// Owners point webhooks, Live TV sources, and .strm files at devices on their own network
// (Home Assistant, HDHomeRun tuners, NAS servers) as well as the Internet, so private
// addresses (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, fc00::/7) are
// permitted. Loopback, link-local (including cloud metadata 169.254.169.254), unspecified,
// multicast/broadcast, embedded IPv4-in-IPv6 equivalents, and Portico's own listen port
// on any local interface address are always refused.
package dialguard

import (
	"errors"
	"net"
	"net/netip"
	"sync/atomic"
	"syscall"
)

// ErrForbidden is wrapped by every refusal returned by Guard.CheckDial.
var ErrForbidden = errors.New("refused")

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
		if port := g.ownPort.Load(); port != 0 && int(ap.Port()) == int(port) && ownAddress(ap.Addr().Unmap().WithZone("")) {
			return &RefusedError{What: "Portico's own address"}
		}
	}
	return nil
}

// Control is a net.Dialer.Control callback that enforces CheckDial on every resolved
// address right before connect(2).
func (g *Guard) Control(_, address string, _ syscall.RawConn) error {
	return g.CheckDial(address)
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

var (
	sixToFour  = netip.MustParsePrefix("2002::/16")
	nat64      = netip.MustParsePrefix("64:ff9b::/96")
	nat64Local = netip.MustParsePrefix("64:ff9b:1::/48")
	teredo     = netip.MustParsePrefix("2001::/32")
	compat     = netip.MustParsePrefix("::/96")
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
	case nat64.Contains(ip), nat64Local.Contains(ip), compat.Contains(ip) && ip != netip.IPv6Unspecified() && ip != netip.IPv6Loopback():
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), true
	case teredo.Contains(ip):
		return netip.AddrFrom4([4]byte{^b[12], ^b[13], ^b[14], ^b[15]}), true
	}
	return netip.Addr{}, false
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
