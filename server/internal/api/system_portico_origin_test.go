package api

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/publicaddr"
)

func TestPublicSystemNamesOnlyTheAvailablePorticoHTTPSOrigin(t *testing.T) {
	t.Parallel()
	s := newTestServer(t)
	onMainProfile(t, s)
	found := make(chan struct{})
	finder := publicaddr.WithServices(s.log, []publicaddr.Service{{Name: "one", Timeout: time.Second}, {Name: "two", Timeout: time.Second}},
		func(context.Context, publicaddr.Service) (netip.Addr, error) {
			return netip.MustParseAddr("198.51.100.7"), nil
		})
	finder.OnChange = func(string) { close(found) }
	s.public = finder
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); finder.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	finder.Set(true)
	select {
	case <-found:
	case <-time.After(3 * time.Second):
		t.Fatal("the stand-ins did not supply the public address")
	}
	s.access.mu.Lock()
	s.access.listenPort = 32500
	s.access.mu.Unlock()
	settings, _ := s.access.current()
	settings.RemoteAccess, settings.PublicPort = "on", 32510
	s.access.set(settings, true)
	check := func(want string) {
		t.Helper()
		if got := s.porticoOrigin(httptest.NewRequest("GET", "/v1/system", nil), false); got != want {
			t.Fatalf("away from home: origin %q, want %q", got, want)
		}
		if want != "" {
			// A caller at home is answered with a home address of this machine, if it has one.
			want = originFor(s.PublishedAddresses(), netip.Addr{}, true)
		}
		// Signed out and plain HTTP: the page needs this before it can offer the secure address.
		w := reach(s, "GET", "/v1/system", "", "127.0.0.1", "untrusted.example:32500", false, nil)
		if w.Code != 200 {
			t.Fatalf("system answered %d", w.Code)
		}
		var answer map[string]json.RawMessage
		if err := json.Unmarshal(w.Body.Bytes(), &answer); err != nil {
			t.Fatal(err)
		}
		raw, present := answer["porticoOrigin"]
		if want == "" {
			if present {
				t.Fatalf("unavailable origin was published: %s", raw)
			}
			return
		}
		var got string
		if err := json.Unmarshal(raw, &got); err != nil || got != want {
			t.Fatalf("origin %q, want %q: %v", got, want, err)
		}
	}
	check("")
	s.SetPorticoZone("abc123.portico.direct", func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return &tls.Certificate{}, nil })
	check("https://198-51-100-7.abc123.portico.direct:32510")
	settings.RemoteAccess = "off"
	s.access.set(settings, true)
	check("")
	settings.RemoteAccess, settings.PublicPort = "on", 443
	s.access.set(settings, true)
	check("https://198-51-100-7.abc123.portico.direct")
	s.SetPorticoZone("", nil)
	check("")
}

func TestACallerAtHomeIsGivenAnAddressThatAnswersThere(t *testing.T) {
	t.Parallel()
	const zone = "abc123.portico.direct"
	wired, wireless := netip.MustParseAddr("192.168.1.20"), netip.MustParseAddr("192.168.1.21")
	both := publish([]netip.Addr{wired, wireless}, 32500, "198.51.100.7", 443, zone)
	const public = "https://198-51-100-7." + zone
	for _, tc := range []struct {
		name      string
		published []PublishedAddress
		reached   string
		home      bool
		want      string
	}{
		{"away", both, "192.168.1.20", false, public},
		{"on this machine", both, "127.0.0.1", true, "https://192-168-1-20." + zone + ":32500"},
		{"on the network", both, "192.168.1.21", true, "https://192-168-1-21." + zone + ":32500"},
		{"an unknown local address", both, "", true, "https://192-168-1-20." + zone + ":32500"},
		{"no home address to name", publish(nil, 32500, "198.51.100.7", 443, zone), "127.0.0.1", true, public},
		{"no public address, at home", publish([]netip.Addr{wired}, 32500, "", 443, zone), "", true, "https://192-168-1-20." + zone + ":32500"},
		{"no public address, away", publish([]netip.Addr{wired}, 32500, "", 443, zone), "", false, ""},
		{"no certificate", publish([]netip.Addr{wired}, 32500, "198.51.100.7", 443, ""), "", true, ""},
	} {
		reached, _ := netip.ParseAddr(tc.reached)
		if got := originFor(tc.published, reached, tc.home); got != tc.want {
			t.Errorf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
	for local, want := range map[string]string{"192.168.1.20:32500": "192.168.1.20", "[::ffff:192.168.1.20]:32500": "192.168.1.20", "": "invalid IP"} {
		r := httptest.NewRequest("GET", "/v1/system", nil)
		if at, err := netip.ParseAddrPort(local); err == nil {
			r = r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, net.TCPAddrFromAddrPort(at)))
		}
		if got := reachedAt(r).String(); got != want {
			t.Errorf("reached at %q: %q, want %q", local, got, want)
		}
	}
}
