package live

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
)

// ErrRedirectInward reports that a public internet Live TV source, redirect, or HLS sub-URI
// attempted to pivot to a private, CGNAT, loopback, link-local, or cloud metadata address.
var ErrRedirectInward = errors.New("redirect from a public address to a private or local address is not allowed")

var (
	localityCGNAT      = netip.MustParsePrefix("100.64.0.0/10")
	localitySixToFour  = netip.MustParsePrefix("2002::/16")
	localityNAT64      = netip.MustParsePrefix("64:ff9b::/96")
	localityNAT64Local = netip.MustParsePrefix("64:ff9b:1::/48")
	localityTeredo     = netip.MustParsePrefix("2001::/32")
	localitySIIT       = netip.MustParsePrefix("::ffff:0:0:0/96")
	localityCompat     = netip.MustParsePrefix("::/96")

	localityMetadataIPs = []netip.Addr{
		netip.MustParseAddr("169.254.169.254"),
		netip.MustParseAddr("fd00:ec2::254"),
		netip.MustParseAddr("100.100.100.200"),
	}
	localityMetadataNames = map[string]bool{
		"metadata":                   true,
		"metadata.google.internal":   true,
		"metadata.goog":              true,
		"instance-data":              true,
		"instance-data.ec2.internal": true,
	}
)

// isPublicIP classifies whether an IP is on the public internet. Tests may replace it.
var isPublicIP = defaultIsPublicAddr

// lookupLocalityIP resolves hostnames for redirect locality checks. Tests may replace it.
var lookupLocalityIP = net.DefaultResolver.LookupIPAddr

func embeddedIPv4(ip netip.Addr) (netip.Addr, bool) {
	if !ip.Is6() {
		return netip.Addr{}, false
	}
	b := ip.As16()
	switch {
	case localitySixToFour.Contains(ip):
		return netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]}), true
	case localityNAT64.Contains(ip), localityNAT64Local.Contains(ip), localitySIIT.Contains(ip),
		localityCompat.Contains(ip) && ip != netip.IPv6Unspecified() && ip != netip.IPv6Loopback():
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), true
	case localityTeredo.Contains(ip):
		return netip.AddrFrom4([4]byte{^b[12], ^b[13], ^b[14], ^b[15]}), true
	}
	return netip.Addr{}, false
}

func defaultIsPublicAddr(ip netip.Addr) bool {
	if !ip.IsValid() || ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	if dialguard.Forbidden(ip) != "" {
		return false
	}
	for _, meta := range localityMetadataIPs {
		if ip == meta {
			return false
		}
	}
	if ip.IsPrivate() || ip.IsLoopback() || ip.IsUnspecified() ||
		ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() ||
		localityCGNAT.Contains(ip) {
		return false
	}
	if inner, ok := embeddedIPv4(ip); ok {
		return defaultIsPublicAddr(inner)
	}
	return true
}

// localityChain tracks whether any connection in a fetch, redirect chain, or HLS session
// resolved to a public internet address. Once public, every subsequent redirect and HLS
// sub-URI must stay on public internet addresses.
type localityChain struct {
	mu     sync.Mutex
	public bool
}

func (c *localityChain) markPublic() {
	c.mu.Lock()
	c.public = true
	c.mu.Unlock()
}

func (c *localityChain) isPublic() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.public
}

type localityChainKey struct{}

func chainFromContext(ctx context.Context) *localityChain {
	if ctx == nil {
		return nil
	}
	c, _ := ctx.Value(localityChainKey{}).(*localityChain)
	return c
}

func withLocalityChain(ctx context.Context, existing *localityChain) (context.Context, *localityChain) {
	c := existing
	if c == nil {
		c = &localityChain{}
	}
	ctx = context.WithValue(ctx, localityChainKey{}, c)
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if addr, ok := info.Conn.RemoteAddr().(*net.TCPAddr); ok {
				if ip, ok := netip.AddrFromSlice(addr.IP); ok && isPublicIP(ip) {
					c.markPublic()
				}
			}
		},
	})
	return ctx, c
}

func localityControl(ctx context.Context, base func(string, string, syscall.RawConn) error) func(string, string, syscall.RawConn) error {
	return func(network, address string, raw syscall.RawConn) error {
		if base != nil {
			if err := base(network, address, raw); err != nil {
				return err
			}
		}
		if c := chainFromContext(ctx); c != nil && c.isPublic() {
			ap, err := netip.ParseAddrPort(address)
			if err != nil || !isPublicIP(ap.Addr()) {
				return ErrRedirectInward
			}
		}
		return nil
	}
}

func localityDialContext(timeout, keepAlive time.Duration, base func(string, string, syscall.RawConn) error) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		dialer := &net.Dialer{
			Timeout:   timeout,
			KeepAlive: keepAlive,
			Control:   localityControl(ctx, base),
		}
		conn, err := dialer.DialContext(ctx, network, address)
		if err != nil {
			return nil, err
		}
		if c := chainFromContext(ctx); c != nil {
			if addr, ok := conn.RemoteAddr().(*net.TCPAddr); ok {
				if ip, ok := netip.AddrFromSlice(addr.IP); ok && isPublicIP(ip) {
					c.markPublic()
				}
			}
		}
		return conn, nil
	}
}

func checkHostPublic(ctx context.Context, host string, resolve bool) error {
	clean := strings.ToLower(strings.TrimSuffix(strings.Trim(host, "[]"), "."))
	if clean == "" || localityMetadataNames[clean] || strings.Contains(clean, "%") {
		return ErrRedirectInward
	}
	if ip, err := netip.ParseAddr(clean); err == nil {
		if !isPublicIP(ip) {
			return ErrRedirectInward
		}
		return nil
	}
	if !resolve {
		return nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	addrs, err := lookupLocalityIP(lookupCtx, clean)
	if err != nil {
		return nil
	}
	for _, a := range addrs {
		ip, ok := netip.AddrFromSlice(a.IP)
		if !ok || a.Zone != "" || !isPublicIP(ip) {
			return ErrRedirectInward
		}
	}
	return nil
}

func viaWentPublic(ctx context.Context, via []*http.Request) bool {
	if c := chainFromContext(ctx); c != nil {
		return c.isPublic()
	}
	for _, prev := range via {
		host := strings.ToLower(strings.TrimSuffix(strings.Trim(prev.URL.Hostname(), "[]"), "."))
		if ip, err := netip.ParseAddr(host); err == nil {
			if isPublicIP(ip) {
				return true
			}
			continue
		}
		lookupCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		addrs, _ := lookupLocalityIP(lookupCtx, host)
		cancel()
		for _, a := range addrs {
			if ip, ok := netip.AddrFromSlice(a.IP); ok && a.Zone == "" && isPublicIP(ip) {
				return true
			}
		}
	}
	return false
}

func checkTargetLocality(ctx context.Context, rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return fmt.Errorf("%w: unsupported stream address scheme", errPermanent)
	}
	c := chainFromContext(ctx)
	if c == nil || !c.isPublic() {
		return nil
	}
	return checkHostPublic(ctx, u.Hostname(), true)
}
