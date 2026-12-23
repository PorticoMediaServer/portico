package api

import (
	"net"
	"net/http"
	"net/netip"
	"strconv"
)

// porticoOrigin is the HTTPS origin the caller can open this server at. Many home routers do not
// send a connection to their own public address back inside, so a page opened there from home
// waits until it times out: a caller at home is given the name of a home address instead, the
// one it already reached the server at when that is among them.
func (s *Server) porticoOrigin(r *http.Request, home bool) string {
	settings, _ := s.access.current()
	if settings.RemoteAccess != "on" {
		return ""
	}
	return originFor(s.PublishedAddresses(), reachedAt(r), home)
}

// publicPorticoOrigin is the origin that works from any network.
func (s *Server) publicPorticoOrigin() string {
	settings, _ := s.access.current()
	if settings.RemoteAccess != "on" {
		return ""
	}
	return originFor(s.PublishedAddresses(), netip.Addr{}, false)
}

// reachedAt is the address of this machine that r's connection was made to.
func reachedAt(r *http.Request) netip.Addr {
	local, _ := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if local == nil {
		return netip.Addr{}
	}
	at, _ := netip.ParseAddrPort(local.String())
	return at.Addr().Unmap().WithZone("")
}

// originFor picks from the published addresses. Published Portico names exist only while their
// certificate can be served. Reuse that list and its actual ports, without taking an address
// from Host. A server with no named home address offers its public one to everyone.
func originFor(published []PublishedAddress, reached netip.Addr, home bool) string {
	var public, near string
	for _, address := range published {
		if address.Name == "" {
			continue
		}
		host := address.Name
		if address.Port != 443 {
			host = net.JoinHostPort(host, strconv.Itoa(address.Port))
		}
		switch origin := "https://" + host; {
		case !address.Home && public == "":
			public = origin
		case address.Home && (near == "" || address.Address == reached.String()):
			near = origin
		}
	}
	if home && near != "" {
		return near
	}
	return public
}
