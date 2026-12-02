package dialguard

import (
	"errors"
	"net"
	"net/netip"
	"testing"
)

func TestForbiddenAddresses(t *testing.T) {
	for addr, refused := range map[string]bool{
		"127.0.0.1":                            true,
		"127.8.9.1":                            true,
		"::1":                                  true,
		"0.0.0.0":                              true,
		"0.1.2.3":                              true,
		"::":                                   true,
		"169.254.169.254":                      true,
		"fe80::1":                              true,
		"224.0.0.251":                          true,
		"255.255.255.255":                      true,
		"::ffff:127.0.0.1":                     true,
		"::ffff:169.254.169.254":               true,
		"2002:7f00:1::":                        true,
		"2002:a9fe:a9fe::":                     true,
		"64:ff9b::7f00:1":                      true,
		"64:ff9b::a9fe:a9fe":                   true,
		"64:ff9b:1::a9fe:a9fe":                 true,
		"::127.0.0.1":                          true,
		"2001:0:4136:e378:8000:63bf:80ff:fffe": true, // Teredo carrying 127.0.0.1
		// Private LAN and public addresses remain permitted.
		"192.168.1.20":    false,
		"10.0.0.5":        false,
		"172.16.4.4":      false,
		"100.101.102.103": false,
		"fd12::5":         false,
		"203.0.113.9":     false,
		"2001:db8::1":     false,
		"2002:c0a8:114::": false,
	} {
		if got := Forbidden(netip.MustParseAddr(addr)) != ""; got != refused {
			t.Errorf("%s refused = %v, want %v", addr, got, refused)
		}
	}
}

func TestCheckDialOwnPortAndLAN(t *testing.T) {
	orig := interfaceAddrs
	t.Cleanup(func() { interfaceAddrs = orig })
	interfaceAddrs = func() ([]net.Addr, error) {
		return []net.Addr{
			&net.IPNet{IP: net.ParseIP("192.168.1.50"), Mask: net.CIDRMask(24, 32)},
			&net.IPNet{IP: net.ParseIP("127.0.0.1"), Mask: net.CIDRMask(8, 32)},
		}, nil
	}

	var g Guard
	g.ListensOn(32500)

	// Loopback, link-local, and own listen port on own LAN IP are refused.
	for _, blocked := range []string{
		"127.0.0.1:8080",
		"[::1]:8080",
		"169.254.169.254:80",
		"[::ffff:169.254.169.254]:80",
		"192.168.1.50:32500",
		"[::ffff:192.168.1.50]:32500",
	} {
		err := g.CheckDial(blocked)
		if !errors.Is(err, ErrForbidden) {
			t.Errorf("CheckDial(%q) = %v, want ErrForbidden", blocked, err)
		}
	}

	// Other LAN devices (HDHomeRun / NAS) and other ports on this machine are permitted.
	for _, allowed := range []string{
		"192.168.1.20:80",
		"192.168.1.20:32500",
		"192.168.1.50:8123",
		"10.0.0.12:5004",
		"172.16.0.9:8096",
		"203.0.113.10:443",
	} {
		if err := g.CheckDial(allowed); err != nil {
			t.Errorf("CheckDial(%q) = %v, want nil", allowed, err)
		}
	}
}
