package api

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"net"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/discovery"
	"github.com/PorticoMediaServer/portico/server-next/internal/portmap"
	"github.com/PorticoMediaServer/portico/server-next/internal/publicaddr"
)

// A phone at home is given the server's own home address first, at the port the server
// listens on and under its Portico name, so it reaches the server over HTTPS without going
// through the router; the public address follows at the public port. Addresses that are not
// on the home networks, the machine itself, and public addresses of the machine are not home.
func TestHomeAddressesComeFirst(t *testing.T) {
	t.Parallel()
	ip := netip.MustParseAddr
	networks := auth.Networks{Home: []netip.Prefix{netip.MustParsePrefix("192.168.1.0/24"), netip.MustParsePrefix("10.8.0.0/16")}}
	mine := []interfaceAddress{{"lo", ip("127.0.0.1")}, {"docker0", ip("172.17.0.1")}, {"eth1", ip("10.8.0.5")},
		{"eth0", ip("192.168.1.20")}, {"eth0", ip("203.0.113.4")}, {"eth0", ip("fd00::5")}}
	home := homeAddresses(mine, ip("192.168.1.20"), networks)
	if len(home) != 2 || home[0] != ip("192.168.1.20") || home[1] != ip("10.8.0.5") {
		t.Fatalf("the home addresses are %v", home)
	}
	got := publish(home, 32400, "198.51.100.7", 40000, "ab12cd.portico.direct")
	want := []PublishedAddress{
		{Address: "192.168.1.20", Port: 32400, Home: true, Name: "192-168-1-20.ab12cd.portico.direct"},
		{Address: "10.8.0.5", Port: 32400, Home: true, Name: "10-8-0-5.ab12cd.portico.direct"},
		{Address: "198.51.100.7", Port: 40000, Name: "198-51-100-7.ab12cd.portico.direct"},
	}
	if len(got) != len(want) {
		t.Fatalf("published %+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("address %d is %+v, want %+v", i, got[i], want[i])
		}
	}
	// With no Portico zone (local sign-in) the addresses carry no name; a private address
	// is never given as the public one.
	if got := publish(home, 32400, "10.0.0.1", 32500, ""); len(got) != 2 || got[0].Name != "" {
		t.Fatalf("with no zone: %+v", got)
	}
}

// A server that listens only on this machine publishes nothing.
func TestLoopbackServerPublishesNoAddresses(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	if got := s.PublishedAddresses(); len(got) != 0 {
		t.Fatalf("a loopback-only server publishes %+v", got)
	}
}

// Container bridges, virtual machine bridges and VPN tunnels are never home addresses, and
// with no router found they cannot push the real home address out of the four.
func TestVirtualInterfacesAreNotHome(t *testing.T) {
	t.Parallel()
	ip := netip.MustParseAddr
	networks := auth.Networks{Home: []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16")}}
	mine := []interfaceAddress{{"docker0", ip("172.17.0.1")}, {"br-1a2b", ip("172.18.0.1")}, {"virbr0", ip("192.168.122.1")},
		{"wg0", ip("10.8.0.1")}, {"tun0", ip("10.9.0.1")}, {"veth12", ip("172.19.0.1")}, {"enp3s0", ip("192.168.1.20")}}
	if got := homeAddresses(mine, netip.Addr{}, networks); len(got) != 1 || got[0] != ip("192.168.1.20") {
		t.Fatalf("with no router found the home addresses are %v", got)
	}
	if got := homeAddresses(mine, ip("172.17.0.1"), networks); len(got) != 1 || got[0] != ip("192.168.1.20") {
		t.Fatalf("with the route to the router through a bridge the home addresses are %v", got)
	}
}

// Only an address the internet can route to is published as the public one.
func TestOnlyARoutableAddressIsPublishedAsPublic(t *testing.T) {
	t.Parallel()
	for _, reported := range []string{"100.64.3.9", "0.0.0.0", "127.0.0.1", "169.254.1.1", "224.0.0.1", "10.0.0.1"} {
		if got := publish(nil, 32500, reported, 32500, ""); len(got) != 0 {
			t.Errorf("%s was published as the public address: %+v", reported, got)
		}
	}
	if got := publish(nil, 32500, "198.51.100.7", 32500, ""); len(got) != 1 {
		t.Errorf("a public address was not published: %+v", got)
	}
}

// Under Enhanced, the name this server publishes for its public address is one it answers at:
// an app away from home is given that name and nothing else. A zone alone puts Enhanced in force.
func TestEnhancedAnswersAtThePublishedPorticoName(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	owner := setupFrom(t, s, "127.0.0.1", SetupRemote{}).AccessToken
	reach(s, "POST", "/v1/setup/finish", owner, "127.0.0.1", "localhost", false, SetupFinish{})
	s.SetPorticoZone("ab12cd.portico.direct", func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return &tls.Certificate{}, nil })
	var st RemoteAccessStatus
	jsonInto(reach(s, "GET", "/v1/admin/remote-access", owner, "127.0.0.1", "localhost", false, nil), &st)
	if st.RemoteSecurity.Active != "enhanced" {
		t.Fatalf("Enhanced is not in force with a Portico zone: %+v", st.RemoteSecurity)
	}
	name := publish(nil, 32500, "198.51.100.7", 32500, s.porticoZone())[0].Name
	if code := reach(s, "GET", "/v1/system", "", away, name+":32500", true, nil).Code; code != 200 {
		t.Errorf("the published name %s answered %d from outside under Enhanced", name, code)
	}
	for _, host := range []string{"media.example.com", name + ":8443", "198-51-100-7.other99.portico.direct:32500"} {
		if code := reach(s, "GET", "/v1/system", "", away, host, true, nil).Code; code != 403 {
			t.Errorf("%s answered %d under Enhanced", host, code)
		}
	}
	// With the hosted side's address and certificate as well, the published name still works.
	s.SetPorticoAddress("ab12cd.portico.direct", true, "")
	if code := reach(s, "GET", "/v1/system", "", away, name+":32500", true, nil).Code; code != 200 {
		t.Errorf("the published name answered %d once the Portico address was set", code)
	}
}

func TestIPv6NameUsesServicesCanonicalEdgeCompression(t *testing.T) {
	t.Parallel()
	if got := porticoName(netip.MustParseAddr("2606:4700::"), "fixture.portico.direct"); got != "2606-4700-0-0-0-0-0-0.fixture.portico.direct" {
		t.Fatal(got)
	}
}

// The saved choice filters local routes; losing it restores automatic discovery.
func TestPreferredNetworkInterface(t *testing.T) {
	t.Parallel()
	ip := netip.MustParseAddr
	all := []discovery.DiscoveryInterface{{Name: "eth0", Addresses: []string{"192.168.1.2"}}, {Name: "wg0", Addresses: []string{"10.1.0.2"}}}
	mine := []interfaceAddress{{"eth0", ip("192.168.1.2")}, {"wg0", ip("10.1.0.2")}}
	networks := auth.Networks{Home: []netip.Prefix{netip.MustParsePrefix("192.168.0.0/16"), netip.MustParsePrefix("10.0.0.0/8")}}
	chosen := discovery.PreferredInterface("wg0", all)
	if got := advertisedHomeAddresses(mine, ip("192.168.1.2"), networks, chosen); len(got) != 1 || got[0] != ip("10.1.0.2") {
		t.Fatalf("chosen interface: %v", got)
	}
	chosen = discovery.PreferredInterface("gone", all)
	if chosen != "" {
		t.Fatal("missing interface did not fall back to automatic")
	}
	if got := advertisedHomeAddresses(mine, ip("192.168.1.2"), networks, chosen); len(got) != 1 || got[0] != ip("192.168.1.2") {
		t.Fatalf("automatic fallback: %v", got)
	}
	s := newTestServer(t)
	token := setupFrom(t, s, "127.0.0.1", SetupRemote{}).AccessToken
	settings := get[RemoteAccessSettings](t, s, token, "/v1/admin/settings/remote-access")
	settings.AdvertisedInterface = "gone"
	if code := reach(s, "PUT", "/v1/admin/settings/remote-access", token, "127.0.0.1", "localhost", false, settings).Code; code != 200 {
		t.Fatal(code)
	}
	settings = get[RemoteAccessSettings](t, s, token, "/v1/admin/settings/remote-access")
	if settings.AdvertisedInterface != "gone" || !strings.Contains(settings.InterfaceNote, "Using Automatic") {
		t.Fatalf("fallback row: %+v", settings)
	}
}

// Home IPv6 addresses (ULA or global in the home networks) are advertised after IPv4
// addresses (preserving IPv4 priority), while link-local IPv6 is excluded.
func TestHomeAddressesIncludeRoutableIPv6AfterIPv4(t *testing.T) {
	t.Parallel()
	ip := netip.MustParseAddr
	networks := auth.Networks{Home: []netip.Prefix{
		netip.MustParsePrefix("192.168.1.0/24"),
		netip.MustParsePrefix("fd12:3456::/48"),
		netip.MustParsePrefix("fe80::/10"),
	}}
	mine := []interfaceAddress{
		{"eth0", ip("fe80::1")},
		{"eth0", ip("fd12:3456::5")},
		{"eth0", ip("192.168.1.20")},
	}
	got := homeAddresses(mine, ip("192.168.1.20"), networks)
	if len(got) != 2 || got[0] != ip("192.168.1.20") || got[1] != ip("fd12:3456::5") {
		t.Fatalf("got %v, want IPv4 first then ULA IPv6 without link-local", got)
	}
}

// underOwnZone accepts the IPv6 mapped external port as well as listen/public/IPv4 ports.
func TestUnderOwnZoneAcceptsIPv6MappedPort(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	s.access.mu.Lock()
	s.access.listenPort = 32400
	s.access.mu.Unlock()
	s.SetPorticoZone("ptc-234567abcdefghijkmnp.portico.direct", func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return &tls.Certificate{}, nil })

	// Start a fake loopback IPv6 PCP responder returning external port 41234.
	ln, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback})
	if err != nil {
		t.Skip("IPv6 loopback unavailable")
	}
	defer ln.Close()
	go func() {
		buf := make([]byte, 128)
		for {
			n, from, err := ln.ReadFromUDP(buf)
			if err != nil || n < 60 {
				return
			}
			resp := make([]byte, 60)
			resp[0], resp[1] = 2, 0x81
			binary.BigEndian.PutUint32(resp[4:], 3600)
			copy(resp[24:36], buf[24:36])
			resp[36] = 6
			copy(resp[40:42], buf[40:42])
			binary.BigEndian.PutUint16(resp[42:], 41234)
			copy(resp[44:60], netip.MustParseAddr("2605:a144:2327:3137::1").AsSlice())
			ln.WriteToUDP(resp, from)
		}
	}()
	opened := make(chan struct{}, 1)
	s.ports6 = portmap.NewIPv6(s.networkLog, func() portmap.Router {
		return portmap.Router{Gateway: netip.MustParseAddr("::1"), Client: netip.MustParseAddr("::1"), PMPPort: ln.LocalAddr().(*net.UDPAddr).Port}
	})
	s.ports6.OnChange = func() {
		if s.ports6.Status().State == "open" {
			select {
			case opened <- struct{}{}:
			default:
			}
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	s.ports6.Set(true, 32400, 32400)
	go s.ports6.Run(ctx)
	select {
	case <-opened:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for IPv6 portmap open (status: %+v)", s.ports6.Status())
	}
	v, _ := s.access.current()
	if !s.underOwnZone("2605-a144-2327-3137--1.ptc-234567abcdefghijkmnp.portico.direct:41234", v) {
		t.Fatalf("underOwnZone rejected IPv6 external port 41234 (status: %+v)", s.ports6.Status())
	}
}

// CGNAT and Double-NAT suppress unreachable IPv4 public routes and surface diagnostics in RemoteAccessStatus.
func TestCGNATAndDoubleNATDetection(t *testing.T) {
	t.Parallel()
	if code, _ := ipv4NATIssue(portmap.Status{State: "open", ExternalIP: "198.51.100.7"}, "198.51.100.7"); code != "" {
		t.Fatalf("matching public IP flagged as %q", code)
	}
	if code, msg := ipv4NATIssue(portmap.Status{State: "open", ExternalIP: "100.64.12.34"}, "198.51.100.7"); code != "cgnat_detected" || !strings.Contains(msg, "CGNAT") {
		t.Fatalf("CGNAT got %q %q", code, msg)
	}
	if code, msg := ipv4NATIssue(portmap.Status{State: "open", ExternalIP: "192.168.0.2"}, "198.51.100.7"); code != "double_nat_detected" || !strings.Contains(msg, "double NAT") {
		t.Fatalf("private WAN got %q %q", code, msg)
	}
	if code, msg := ipv4NATIssue(portmap.Status{State: "open", ExternalIP: "203.0.113.5"}, "198.51.100.7"); code != "double_nat_detected" || !strings.Contains(msg, "differs") {
		t.Fatalf("egress mismatch got %q %q", code, msg)
	}

	// End-to-end: fake loopback PCP router reporting CGNAT 100.64.12.34 while publicaddr sees 198.51.100.7.
	s := newTestServer(t)
	owner := setupFrom(t, s, "127.0.0.1", SetupRemote{}).AccessToken
	if s.ports.OnChange == nil {
		t.Fatal("s.ports.OnChange is not wired")
	}
	ln, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		buf := make([]byte, 128)
		for {
			n, from, err := ln.ReadFromUDP(buf)
			if err != nil || n < 60 {
				return
			}
			resp := make([]byte, 60)
			resp[0], resp[1] = 2, 0x81
			binary.BigEndian.PutUint32(resp[4:], 3600)
			copy(resp[24:36], buf[24:36])
			resp[36] = 6
			copy(resp[40:44], buf[40:44])
			copy(resp[44:60], netip.AddrFrom16(netip.MustParseAddr("100.64.12.34").As16()).AsSlice())
			ln.WriteToUDP(resp, from)
		}
	}()
	s.access.mu.Lock()
	s.access.listenPort = 32400
	s.access.mu.Unlock()
	portsOpened := make(chan struct{}, 1)
	s.ports = portmap.New(s.networkLog, func() portmap.Router {
		return portmap.Router{Gateway: netip.MustParseAddr("127.0.0.1"), PMPPort: ln.LocalAddr().(*net.UDPAddr).Port}
	})
	s.ports.OnChange = func() {
		if s.ports.Status().State == "open" {
			select {
			case portsOpened <- struct{}{}:
			default:
			}
		}
	}
	publicReady := make(chan struct{}, 1)
	s.public = publicaddr.WithServices(s.networkLog, []publicaddr.Service{{Name: "A"}, {Name: "B"}}, func(context.Context, publicaddr.Service) (netip.Addr, error) {
		return netip.MustParseAddr("198.51.100.7"), nil
	})
	s.public.OnChange = func(address string) {
		if address == "198.51.100.7" {
			select {
			case publicReady <- struct{}{}:
			default:
			}
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	s.ports.Set(true, 32400, 32500)
	s.public.Set(true)
	go s.ports.Run(ctx)
	go s.public.Run(ctx)
	select {
	case <-portsOpened:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for IPv4 portmap open (status: %+v)", s.ports.Status())
	}
	select {
	case <-publicReady:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for public address (answer: %+v)", s.public.Answer())
	}
	for _, a := range s.PublishedAddresses() {
		if !a.Home && a.Address == "198.51.100.7" {
			t.Fatalf("published unreachable CGNAT IPv4 public address: %+v", a)
		}
	}
	var st RemoteAccessStatus
	jsonInto(reach(s, "GET", "/v1/admin/remote-access", owner, "127.0.0.1", "localhost", false, nil), &st)
	if st.Router.State != "failed" || !strings.Contains(st.Router.Problem, "CGNAT") {
		t.Fatalf("router status under CGNAT: %+v", st.Router)
	}
	if !slices.ContainsFunc(st.Warnings, func(w Warning) bool { return w.Code == "cgnat_detected" }) {
		t.Fatalf("missing cgnat_detected warning: %+v", st.Warnings)
	}
}
