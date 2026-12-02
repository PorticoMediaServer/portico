package live

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
)

func firstLANIPv4() (netip.Addr, bool) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return netip.Addr{}, false
	}
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		addr, ok := netip.AddrFromSlice(ipNet.IP)
		if !ok {
			continue
		}
		addr = addr.Unmap()
		if addr.Is4() && addr.IsPrivate() && dialguard.Forbidden(addr) == "" {
			return addr, true
		}
	}
	return netip.Addr{}, false
}

func TestLiveClientsBlockSSRFAndAllowLAN(t *testing.T) {
	svc, err := New(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var hits atomic.Int32
	loopback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		io.WriteString(w, "#EXTM3U\n")
	}))
	defer loopback.Close()

	// Both source client and stream client must reject loopback at dial time.
	for name, client := range map[string]*http.Client{
		"source": svc.Client(),
		"stream": svc.StreamClient(),
	} {
		resp, err := client.Get(loopback.URL + "/playlist.m3u")
		if err == nil {
			resp.Body.Close()
			t.Fatalf("%s client reached loopback %s", name, loopback.URL)
		}
		if !errors.Is(err, dialguard.ErrForbidden) {
			t.Fatalf("%s client loopback error = %v, want ErrForbidden", name, err)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("loopback handler was hit %d times", hits.Load())
	}

	// Link-local (cloud metadata) and embedded IPv4-in-IPv6 are rejected at dial time.
	for _, rawURL := range []string{
		"http://169.254.169.254/latest/meta-data",
		"http://[::1]:8080/playlist.m3u",
		"http://[::ffff:127.0.0.1]:8080/playlist.m3u",
		"http://[::ffff:169.254.169.254]/latest/meta-data",
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		resp, err := svc.Client().Do(req)
		cancel()
		if err == nil {
			resp.Body.Close()
			t.Fatalf("client reached forbidden address %s", rawURL)
		}
		if !errors.Is(err, dialguard.ErrForbidden) {
			t.Fatalf("client error for %s = %v, want ErrForbidden", rawURL, err)
		}
	}

	// RFC1918 LAN addresses (e.g. HDHomeRun / NAS) pass the dial guard.
	for _, lan := range []string{"192.168.1.20:5004", "10.0.0.5:80", "172.16.4.4:8096"} {
		if err := svc.control("tcp4", lan, nil); err != nil {
			t.Errorf("RFC1918 LAN address %s refused: %v", lan, err)
		}
	}

	// If this host has an RFC1918 interface, verify end-to-end LAN access and self-port blocking.
	if lanIP, ok := firstLANIPv4(); ok {
		ln, err := net.Listen("tcp4", net.JoinHostPort(lanIP.String(), "0"))
		if err == nil {
			defer ln.Close()
			srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				io.WriteString(w, "#EXTM3U\n")
			})}
			go srv.Serve(ln)
			defer srv.Close()

			lanPort := ln.Addr().(*net.TCPAddr).Port
			lanURL := "http://" + ln.Addr().String() + "/playlist.m3u"

			resp, err := svc.Client().Get(lanURL)
			if err != nil {
				t.Fatalf("RFC1918 LAN request to %s failed: %v", lanURL, err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("RFC1918 LAN status = %d, want 200", resp.StatusCode)
			}

			// Blocking Portico's own listen port stops requests to this host:port.
			svc.ListensOn(lanPort)
			resp, err = svc.Client().Get(lanURL)
			if err == nil {
				resp.Body.Close()
				t.Fatalf("client reached Portico's own listen port %s", lanURL)
			}
			if !errors.Is(err, dialguard.ErrForbidden) {
				t.Fatalf("self-port error = %v, want ErrForbidden", err)
			}
		}
	}
}
