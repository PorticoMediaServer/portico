package dialguard

import (
	"context"
	"errors"
	"math/rand/v2"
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
		"169.254.170.2":                        true,
		"fd00:ec2::254":                        true, // AWS IPv6 IMDS
		"100.100.100.200":                      true, // Alibaba Cloud IMDS
		"fe80::1":                              true,
		"224.0.0.251":                          true,
		"255.255.255.255":                      true,
		"::ffff:127.0.0.1":                     true,
		"::ffff:169.254.169.254":               true,
		"::ffff:100.100.100.200":               true,
		"::ffff:0:127.0.0.1":                   true, // Stateless SIIT carrying loopback
		"::ffff:0:169.254.169.254":             true, // Stateless SIIT carrying IMDS
		"::ffff:0:100.100.100.200":             true, // Stateless SIIT carrying Alibaba IMDS
		"2002:7f00:1::":                        true,
		"2002:a9fe:a9fe::":                     true,
		"2002:6464:64c8::":                     true, // 6to4 carrying Alibaba IMDS
		"64:ff9b::7f00:1":                      true,
		"64:ff9b::a9fe:a9fe":                   true,
		"64:ff9b::6464:64c8":                   true, // NAT64 carrying Alibaba IMDS
		"64:ff9b:1::a9fe:a9fe":                 true,
		"::127.0.0.1":                          true,
		"2001:0:4136:e378:8000:63bf:80ff:fffe": true, // Teredo carrying 127.0.0.1
		"2001:0:4136:e378:8000:63bf:9b9b:9b37": true, // Teredo carrying 100.100.100.200
		// Private LAN and public addresses remain permitted by Forbidden.
		"192.168.1.20":       false,
		"10.0.0.5":           false,
		"172.16.4.4":         false,
		"100.101.102.103":    false,
		"fd12::5":            false,
		"203.0.113.9":        false,
		"2001:db8::1":        false,
		"2002:c0a8:114::":    false,
		"::ffff:0:10.0.0.1":  false,
		"64:ff9b::10.0.0.1":  false,
		"fd00:ec2::253":      false, // Non-metadata ULA stays allowed on LAN
		"100.100.100.201":    false, // Non-metadata CGNAT stays allowed on LAN
		"2606:4700:4700::11": false,
	} {
		if got := Forbidden(netip.MustParseAddr(addr)) != ""; got != refused {
			t.Errorf("Forbidden(%s) refused = %v, want %v", addr, got, refused)
		}
	}
}

func TestPublicForbiddenMatrixAndProperty(t *testing.T) {
	// Direct matrix covering cloud metadata, private ranges, and IPv6 transition encodings.
	for addr, refused := range map[string]bool{
		"127.0.0.1":                            true,
		"::1":                                  true,
		"169.254.169.254":                      true,
		"fd00:ec2::254":                        true,
		"100.100.100.200":                      true,
		"10.0.0.1":                             true,
		"172.16.0.1":                           true,
		"192.168.1.1":                          true,
		"100.64.0.1":                           true,
		"fc00::1":                              true,
		"fd12::5":                              true,
		"::ffff:10.0.0.1":                      true,
		"::ffff:100.64.0.1":                    true,
		"::ffff:0:10.0.0.1":                    true, // SIIT private
		"::ffff:0:172.16.0.1":                  true, // SIIT private
		"::ffff:0:192.168.1.1":                 true, // SIIT private
		"::ffff:0:100.64.0.1":                  true, // SIIT CGNAT
		"64:ff9b::10.0.0.1":                    true, // NAT64 private
		"64:ff9b::192.168.1.1":                 true, // NAT64 private
		"64:ff9b::100.64.0.1":                  true, // NAT64 CGNAT
		"64:ff9b:1::140.82.121.6":              true, // Local-use NAT64
		"2002:0a00:0001::1":                    true, // 6to4 carrying 10.0.0.1
		"2002:c0a8:0101::1":                    true, // 6to4 carrying 192.168.1.1
		"2002:6440:0001::1":                    true, // 6to4 carrying 100.64.0.1
		"2001:0:4136:e378:8000:63bf:f5ff:fffe": true, // Teredo carrying 10.0.0.1
		"::10.0.0.1":                           true, // IPv4-compat carrying 10.0.0.1
		"140.82.121.6":                         false,
		"1.1.1.1":                              false,
		"2606:4700:4700::1111":                 false,
	} {
		if got := PublicForbidden(netip.MustParseAddr(addr)) != ""; got != refused {
			t.Errorf("PublicForbidden(%s) refused = %v, want %v", addr, got, refused)
		}
	}

	// Randomized property test: any IPv4 wrapped in any transition encoding inherits the exact
	// Forbidden / PublicForbidden refusal of its embedded IPv4 (and local NAT64 is never public).
	wrapAll := func(v4 [4]byte) []struct {
		name     string
		addr     netip.Addr
		nonPubV6 bool
	} {
		var mapped, siitAddr, nat64Addr, nat64Loc, six4, teredoAddr, compatAddr [16]byte
		mapped[10], mapped[11] = 0xff, 0xff
		copy(mapped[12:], v4[:])
		siitAddr[8], siitAddr[9] = 0xff, 0xff
		copy(siitAddr[12:], v4[:])
		nat64Addr[0], nat64Addr[1], nat64Addr[2], nat64Addr[3] = 0x00, 0x64, 0xff, 0x9b
		copy(nat64Addr[12:], v4[:])
		nat64Loc[0], nat64Loc[1], nat64Loc[2], nat64Loc[3], nat64Loc[5] = 0x00, 0x64, 0xff, 0x9b, 0x01
		copy(nat64Loc[12:], v4[:])
		six4[0], six4[1] = 0x20, 0x02
		copy(six4[2:6], v4[:])
		teredoAddr[0], teredoAddr[1] = 0x20, 0x01
		for i := range 4 {
			teredoAddr[12+i] = ^v4[i]
		}
		copy(compatAddr[12:], v4[:])
		return []struct {
			name     string
			addr     netip.Addr
			nonPubV6 bool
		}{
			{"v4mapped", netip.AddrFrom16(mapped), false},
			{"siit", netip.AddrFrom16(siitAddr), false},
			{"nat64", netip.AddrFrom16(nat64Addr), false},
			{"nat64local", netip.AddrFrom16(nat64Loc), true},
			{"6to4", netip.AddrFrom16(six4), false},
			{"teredo", netip.AddrFrom16(teredoAddr), false},
			{"compat", netip.AddrFrom16(compatAddr), false},
		}
	}

	rng := rand.New(rand.NewPCG(42, 99))
	samples := [][4]byte{
		{127, 0, 0, 1}, {169, 254, 169, 254}, {100, 100, 100, 200},
		{10, 0, 0, 1}, {172, 16, 1, 2}, {192, 168, 1, 1}, {100, 64, 0, 1},
		{0, 0, 0, 0}, {0, 0, 0, 1}, {224, 0, 0, 1}, {255, 255, 255, 255},
		{140, 82, 121, 6}, {8, 8, 8, 8},
	}
	for range 200 {
		samples = append(samples, [4]byte{byte(rng.IntN(256)), byte(rng.IntN(256)), byte(rng.IntN(256)), byte(rng.IntN(256))})
	}
	for _, raw := range samples {
		base := netip.AddrFrom4(raw)
		wantForb := Forbidden(base) != ""
		wantPubForb := PublicForbidden(base) != ""
		for _, w := range wrapAll(raw) {
			if got := Forbidden(w.addr) != ""; got != wantForb {
				t.Fatalf("%s(%s) = %s: Forbidden=%v, want %v", w.name, base, w.addr, got, wantForb)
			}
			wantPub := wantPubForb || w.nonPubV6
			if got := PublicForbidden(w.addr) != ""; got != wantPub {
				t.Fatalf("%s(%s) = %s: PublicForbidden=%v, want %v", w.name, base, w.addr, got, wantPub)
			}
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

	// Loopback, link-local, cloud metadata, and own listen port (even via transition encodings) are refused.
	for _, blocked := range []string{
		"127.0.0.1:8080",
		"[::1]:8080",
		"169.254.169.254:80",
		"[fd00:ec2::254]:80",
		"100.100.100.200:80",
		"[::ffff:169.254.169.254]:80",
		"[::ffff:0:169.254.169.254]:80",
		"192.168.1.50:32500",
		"[::ffff:192.168.1.50]:32500",
		"[::ffff:0:192.168.1.50]:32500",
		"[64:ff9b::192.168.1.50]:32500",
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

	// CheckPublicDial refuses LAN addresses and embedded private IPv4s, permitting only public IPs.
	for _, nonPublic := range []string{
		"192.168.1.20:80",
		"10.0.0.12:5004",
		"100.64.0.1:443",
		"[64:ff9b::10.0.0.1]:443",
		"[2002:c0a8:0101::1]:443",
		"[::ffff:0:10.0.0.1]:443",
		"[fd00:ec2::254]:80",
		"100.100.100.200:80",
	} {
		if err := g.CheckPublicDial(nonPublic); !errors.Is(err, ErrForbidden) {
			t.Errorf("CheckPublicDial(%q) = %v, want ErrForbidden", nonPublic, err)
		}
	}
	if err := g.CheckPublicDial("140.82.121.6:443"); err != nil {
		t.Errorf("CheckPublicDial(public) = %v, want nil", err)
	}

	// Chain context propagation works cleanly.
	ch := NewChain()
	if ch.IsPublic() {
		t.Fatal("fresh chain must not be public")
	}
	ctx := WithChain(context.Background(), ch, nil)
	if ChainFrom(ctx) != ch {
		t.Fatal("ChainFrom did not return attached chain")
	}
	ch.MarkPublic()
	if !ch.IsPublic() {
		t.Fatal("chain should be marked public")
	}
}
