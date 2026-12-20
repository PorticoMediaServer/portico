// Package discovery lets apps on the home network list this server without an address being
// typed ("Find this server at home"). It answers multicast DNS (RFC 6762) questions for the
// DNS-SD service _portico._tcp.local with the server's address and port and, in its TXT
// record, the server's id and identity fingerprint. It never carries the server's name.
//
// An announcement is a hint, never trust: an app checks the server's identity proof at the
// address before it sends anything else.
package discovery

import (
	"context"
	"encoding/binary"
	"log/slog"
	"net"
	"net/netip"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	service = "_portico._tcp.local."
	ttl     = 120 // seconds, as RFC 6762 suggests for records naming a host
)

var group = &net.UDPAddr{IP: net.IPv4(224, 0, 0, 251), Port: 5353}

// Record is what is announced.
type Record struct {
	// ServerID and Fingerprint are the server's identity, as its identity proof states them.
	ServerID, Fingerprint string
	Port                  int
}

// names are the instance and host names: "Portico-" and the first eight characters of the
// fingerprint, which tell two servers apart without saying anything about either.
func (r Record) names() (instance, host string) {
	tag := strings.ToLower(strings.Map(func(c rune) rune {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' {
			return c
		}
		return -1
	}, r.Fingerprint))
	if len(tag) > 8 {
		tag = tag[:8]
	}
	return "Portico-" + tag + "." + service, "portico-" + tag + ".local."
}

func name(n string) []byte {
	var out []byte
	for _, label := range strings.Split(strings.TrimSuffix(n, "."), ".") {
		out = append(out, byte(len(label)))
		out = append(out, label...)
	}
	return append(out, 0)
}

// readName reads a possibly compressed name, lower case, with its end; ok is false for one
// that is malformed or loops.
func readName(p []byte, at int) (string, int, bool) {
	var labels []string
	end := -1
	for hops := 0; hops < 64; hops++ {
		if at >= len(p) {
			return "", 0, false
		}
		n := int(p[at])
		switch {
		case n == 0:
			if end < 0 {
				end = at + 1
			}
			return strings.ToLower(strings.Join(labels, ".")) + ".", end, true
		case n&0xc0 == 0xc0:
			if at+1 >= len(p) {
				return "", 0, false
			}
			if end < 0 {
				end = at + 2
			}
			at = (n&0x3f)<<8 | int(p[at+1])
		case n > 63 || at+1+n > len(p):
			return "", 0, false
		default:
			labels = append(labels, string(p[at+1:at+1+n]))
			at += 1 + n
		}
	}
	return "", 0, false
}

// asked reports whether a query packet asks about this server.
func asked(p []byte, r Record) bool {
	if len(p) < 12 || p[2]&0x80 != 0 { // too short, or an answer
		return false
	}
	instance, host := r.names()
	at := 12
	for range binary.BigEndian.Uint16(p[4:]) {
		n, end, ok := readName(p, at)
		if !ok || end+4 > len(p) {
			return false
		}
		at = end + 4
		if n == service || n == strings.ToLower(instance) || n == host {
			return true
		}
	}
	return false
}

// answer is the full answer for addr, with the given time to live (0 says goodbye).
func answer(r Record, addr netip.Addr, live uint32) []byte {
	return answerAddrs(r, []netip.Addr{addr}, live)
}

// answerAddrs builds a DNS-SD answer for the given addresses (IPv4 A records and IPv6 AAAA records).
func answerAddrs(r Record, addrs []netip.Addr, live uint32) []byte {
	instance, host := r.names()
	p := make([]byte, 12)
	binary.BigEndian.PutUint16(p[2:], 0x8400) // an authoritative answer
	add := func(owner string, kind uint16, unique bool, data []byte) {
		p = append(p, name(owner)...)
		class := uint16(1)
		if unique {
			class |= 0x8000 // cache-flush: this server alone owns these records
		}
		p = binary.BigEndian.AppendUint16(p, kind)
		p = binary.BigEndian.AppendUint16(p, class)
		p = binary.BigEndian.AppendUint32(p, live)
		p = binary.BigEndian.AppendUint16(p, uint16(len(data)))
		p = append(p, data...)
		binary.BigEndian.PutUint16(p[6:], binary.BigEndian.Uint16(p[6:])+1)
	}
	add(service, 12, false, name(instance))
	srv := binary.BigEndian.AppendUint16(make([]byte, 4), uint16(r.Port))
	add(instance, 33, true, append(srv, name(host)...))
	var txt []byte
	for _, kv := range []string{"v=1", "id=" + r.ServerID, "fp=" + r.Fingerprint, "port=" + strconv.Itoa(r.Port), "path=/"} {
		txt = append(append(txt, byte(len(kv))), kv...)
	}
	add(instance, 16, true, txt)
	for _, addr := range addrs {
		addr = addr.Unmap()
		if addr.Is4() {
			a := addr.As4()
			add(host, 1, true, a[:])
		} else if addr.Is6() {
			a := addr.As16()
			add(host, 28, true, a[:])
		}
	}
	return p
}

// Announcer answers on every network interface with a private IPv4 address while on.
type Announcer struct {
	log    *slog.Logger
	record Record

	mu        sync.Mutex
	on        bool
	preferred string
	changed   chan struct{}
}

// New makes an announcer for record. It is off until Set turns it on.
func New(log *slog.Logger, record Record) *Announcer {
	return &Announcer{log: log, record: record, changed: make(chan struct{}, 1)}
}

// Set turns the announcement on or off.
func (a *Announcer) Set(on bool) {
	a.mu.Lock()
	differs := a.on != on
	a.on = on
	a.mu.Unlock()
	if differs {
		select {
		case a.changed <- struct{}{}:
		default:
		}
	}
}

// SetInterface changes the interface used for announcements. Empty is automatic.
func (a *Announcer) SetInterface(name string) {
	a.mu.Lock()
	differs := a.preferred != name
	a.preferred = name
	a.mu.Unlock()
	if differs {
		select {
		case a.changed <- struct{}{}:
		default:
		}
	}
}

func (a *Announcer) isOn() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.on
}

// Run answers until ctx ends. When it is turned off, or stops, it says goodbye so apps drop
// the server from their lists at once.
func (a *Announcer) Run(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		if a.isOn() {
			a.serve(ctx)
		}
		select {
		case <-ctx.Done():
			return
		case <-a.changed:
		case <-ticker.C:
		}
	}
}

type socket struct {
	conn  *net.UDPConn
	addrs []netip.Addr
}

// interfaceDiscoveryAddrs returns the private IPv4 address first, followed by a routable/ULA
// non-link-local IPv6 address on the same interface when present.
func interfaceDiscoveryAddrs(rawAddrs []net.Addr) []netip.Addr {
	var v4, v6 netip.Addr
	for _, raw := range rawAddrs {
		p, err := netip.ParsePrefix(raw.String())
		if err != nil {
			continue
		}
		ip := p.Addr().Unmap()
		if !v4.IsValid() && ip.Is4() && ip.IsPrivate() {
			v4 = ip
		} else if !v6.IsValid() && ip.Is6() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() && (ip.IsPrivate() || ip.IsGlobalUnicast()) {
			v6 = ip
		}
	}
	var out []netip.Addr
	if v4.IsValid() {
		out = append(out, v4)
	}
	if v6.IsValid() {
		out = append(out, v6)
	}
	return out
}

// serve joins the group on each private IPv4 interface, announces, answers, and says goodbye.
func (a *Announcer) serve(ctx context.Context) {
	var socks []socket
	ifaces, _ := net.Interfaces()
	a.mu.Lock()
	interfaces := Interfaces()
	preferred := PreferredInterface(a.preferred, interfaces)
	a.mu.Unlock()
	for _, iface := range ifaces {
		if preferred != "" && iface.Name != preferred {
			continue
		}
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagMulticast == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		rawAddrs, _ := iface.Addrs()
		addrs := interfaceDiscoveryAddrs(rawAddrs)
		if len(addrs) == 0 || !addrs[0].Is4() {
			continue
		}
		conn, err := net.ListenMulticastUDP("udp4", &iface, group)
		if err != nil {
			a.log.Warn("this server cannot be announced on a network", "interface", iface.Name, "error", err)
			continue
		}
		socks = append(socks, socket{conn, addrs})
	}
	if len(socks) == 0 {
		return
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for _, s := range socks {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, 9000)
			for {
				n, _, err := s.conn.ReadFromUDP(buf)
				if err != nil {
					return
				}
				if asked(buf[:n], a.record) {
					s.conn.WriteToUDP(answerAddrs(a.record, s.addrs, ttl), group)
				}
			}
		}()
	}
	// Announce twice, a second apart, as RFC 6762 asks, and then only answer.
	for i := range 2 {
		for _, s := range socks {
			s.conn.WriteToUDP(answerAddrs(a.record, s.addrs, ttl), group)
		}
		if i == 0 {
			select {
			case <-time.After(time.Second):
			case <-ctx.Done():
			case <-stop:
			}
		}
	}

	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
waiting:
	for {
		select {
		case <-ctx.Done():
			break waiting
		case <-ticker.C:
			if reflect.DeepEqual(interfaces, Interfaces()) {
				continue
			}
			select {
			case a.changed <- struct{}{}:
			default:
			}
			break waiting
		case <-a.changed:
			// Run looks at the switch again; put the signal back for it.
			select {
			case a.changed <- struct{}{}:
			default:
			}
			break waiting
		}
	}

	close(stop)
	for _, s := range socks {
		s.conn.WriteToUDP(answerAddrs(a.record, s.addrs, 0), group)
		s.conn.Close()
	}
	wg.Wait()
}
