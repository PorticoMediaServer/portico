package fetch

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
)

// PublicAddress reports whether ip is on the Internet: not this machine, the local network,
// a link-local address, unspecified/0.0.0.0/8, broadcast/multicast, CGNAT, or an IPv6
// transition range (definition area 4, rule 7: a provider's answer never sends the server to
// an address of its own network).
func PublicAddress(ip net.IP) bool {
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	addr = addr.Unmap()
	if dialguard.Forbidden(addr) != "" {
		return false
	}
	if addr.IsPrivate() || sharedAddresses.Contains(addr) {
		return false
	}
	if addr.Is6() {
		for _, p := range transitionPrefixes {
			if p.Contains(addr) {
				return false
			}
		}
	}
	return true
}

// sharedAddresses is 100.64.0.0/10, the carrier-grade NAT range that Tailscale and similar
// private networks also use.
var sharedAddresses = netip.MustParsePrefix("100.64.0.0/10")

// transitionPrefixes are IPv6 transition ranges (6to4, NAT64, Teredo, IPv4-compatible) that
// can smuggle private or forbidden IPv4 addresses.
var transitionPrefixes = []netip.Prefix{
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2001::/32"),
	netip.MustParsePrefix("::/96"),
}

// InternetTransport connects to a host that checked says to check only at an address it has
// just looked up and found on the Internet, so a name that answered a public address when an
// answer named it cannot answer a local one when the connection is made. A host checked says
// not to check is dialled as it is: a test's stand-in on this machine.
func InternetTransport(checked func(host string) bool) *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	var dialer net.Dialer
	t.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil || !checked(host) {
			return dialer.DialContext(ctx, network, address)
		}
		if strings.Contains(host, "%") {
			return nil, fmt.Errorf("%s is not on the Internet", host)
		}
		addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
		if err != nil {
			return nil, err
		}
		for _, a := range addresses {
			if a.Zone != "" || !PublicAddress(a.IP) {
				return nil, fmt.Errorf("%s is not on the Internet", host)
			}
		}
		for _, a := range addresses {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(a.IP.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			err = dialErr
		}
		if err == nil {
			err = fmt.Errorf("%s has no address", host)
		}
		return nil, err
	}
	return t
}
