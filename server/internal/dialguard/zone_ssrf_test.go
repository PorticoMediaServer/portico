package dialguard

import (
	"errors"
	"net"
	"net/netip"
	"testing"
)

func TestIPv6ZoneIDSSRFRejection(t *testing.T) {
	orig := interfaceAddrs
	t.Cleanup(func() { interfaceAddrs = orig })
	interfaceAddrs = func() ([]net.Addr, error) {
		return []net.Addr{
			&net.IPNet{IP: net.ParseIP("192.168.1.50"), Mask: net.CIDRMask(24, 32)},
			&net.IPNet{IP: net.ParseIP("fd12::50"), Mask: net.CIDRMask(64, 128)},
			&net.IPNet{IP: net.ParseIP("2001:db8::50"), Mask: net.CIDRMask(64, 128)},
			&net.IPNet{IP: net.ParseIP("127.0.0.1"), Mask: net.CIDRMask(8, 32)},
		}, nil
	}

	var g Guard
	g.ListensOn(32500)

	// Every IPv6 address carrying a zone identifier MUST be rejected by both Forbidden and CheckDial,
	// including link-local, loopback, unspecified, IPv4-mapped, transition prefixes, private ULA,
	// public IPv6, and Portico's own interface IPv6 address.
	scopedTargets := []string{
		"[fe80::1%eth0]:80",
		"[fe80::1%lo]:32500",
		"[::1%lo]:80",
		"[::1%eth0]:32500",
		"[::%eth0]:80",
		"[::ffff:127.0.0.1%lo]:80",
		"[::ffff:169.254.169.254%eth0]:80",
		"[::ffff:192.168.1.50%eth0]:32500",
		"[2002:7f00:1::%eth0]:80",
		"[64:ff9b::7f00:1%eth0]:80",
		"[64:ff9b::a9fe:a9fe%eth0]:80",
		"[fd12::50%eth0]:32500",
		"[fd12::50%eth0]:80",
		"[2001:db8::50%eth0]:32500",
		"[2001:db8::1%eth0]:443",
	}
	for _, target := range scopedTargets {
		ap := netip.MustParseAddrPort(target)
		if why := Forbidden(ap.Addr()); why == "" {
			t.Errorf("Forbidden(%q) = \"\", want refusal", ap.Addr())
		}
		if err := g.CheckDial(target); !errors.Is(err, ErrForbidden) {
			t.Errorf("CheckDial(%q) = %v, want ErrForbidden", target, err)
		}
	}

	// Own IPv6 interface addresses on Portico's listen port must be refused even without zone IDs.
	for _, own := range []string{"[fd12::50]:32500", "[2001:db8::50]:32500"} {
		if err := g.CheckDial(own); !errors.Is(err, ErrForbidden) {
			t.Errorf("CheckDial(%q) = %v, want ErrForbidden", own, err)
		}
	}

	// Defense in depth: ownAddress strips zone IDs even if called directly.
	if !ownAddress(netip.MustParseAddr("fd12::50%eth0")) {
		t.Fatal("ownAddress failed to match own interface IPv6 with zone ID")
	}

	// Unscoped non-own LAN and public IPv6 remain allowed.
	for _, okTarget := range []string{"[fd12::51]:8096", "[fd12::50]:8096", "[2001:db8::1]:443"} {
		if err := g.CheckDial(okTarget); err != nil {
			t.Errorf("CheckDial(%q) = %v, want nil", okTarget, err)
		}
	}
}
