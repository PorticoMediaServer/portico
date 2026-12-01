package webhooks

import (
	"errors"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
)

// Where the sender may connect. The owner types the address, and owners point webhooks at
// Home Assistant and the like on their own network, so private addresses (10.x, 192.168.x,
// 172.16-31.x, 100.64/10, fc00::/7) are allowed. What is never reached, whatever the
// address says and whatever its name resolves to at the moment of connecting:
//
//   - loopback (127.0.0.0/8, ::1), "this host" (0.0.0.0/8, ::), link-local (169.254.0.0/16,
//     where cloud metadata services live, and fe80::/10), multicast and broadcast;
//   - the same, hidden inside an IPv6 address (IPv4-mapped, IPv4-compatible, 6to4, NAT64,
//     Teredo);
//   - any of this machine's own addresses on the port Portico itself listens on, so a
//     webhook can never call Portico's own API. Another port on this machine (Home
//     Assistant beside Portico) is allowed.
//
// The check runs on the address actually dialled, after the name is resolved, so a name
// that resolves elsewhere later cannot get round it. No redirect is ever followed, so the
// only addresses reached are what the owner's own address resolves to. No proxy from the
// environment is used.

// ValidURL says what is wrong with an address the owner typed, or "" when it can be used.
func ValidURL(raw string) string {
	if raw == "" || len(raw) > 2048 || !utf8.ValidString(raw) || strings.ContainsAny(raw, " \t\r\n") {
		return "Enter the full address, starting with http:// or https://."
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.Opaque != "" {
		return "Enter the full address, starting with http:// or https://."
	}
	if u.User != nil {
		return "Leave the username and password out of the address; check the signature instead."
	}
	if u.Fragment != "" {
		return "Leave out the part after #."
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return "A webhook cannot call this machine's loopback address. Use its network address instead."
	}
	if ip, err := netip.ParseAddr(host); err == nil && forbidden(ip) != "" {
		return "A webhook cannot call " + forbidden(ip) + "."
	}
	return ""
}

// forbidden names the kind of address ip is when the sender must never connect to it.
func forbidden(ip netip.Addr) string { return dialguard.Forbidden(ip) }

var errForbidden = dialguard.ErrForbidden

// checkDial is the rule above, applied to the address being dialled.
func (s *Service) checkDial(address string) error {
	err := s.guard.CheckDial(address)
	var refused *dialguard.RefusedError
	if errors.As(err, &refused) {
		return &dialRefused{refused.What}
	}
	return err
}

type dialRefused struct{ what string }

func (e *dialRefused) Error() string { return "webhooks may not call " + e.what }
func (e *dialRefused) Unwrap() error { return errForbidden }

// control runs on every connection the sender makes, after the name is resolved.
func (s *Service) control(_, address string, _ syscall.RawConn) error {
	return s.allow(address)
}
