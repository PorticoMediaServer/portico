package strm

import (
	"bytes"
	"context"
	"errors"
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

func TestSTRMBlocksSSRFAndAllowsLAN(t *testing.T) {
	var hits atomic.Int32
	loopback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.ServeContent(w, r, "film.mkv", time.Time{}, bytes.NewReader([]byte("filmdata")))
	}))
	defer loopback.Close()

	c := New()
	if _, err := c.Open(context.Background(), loopback.URL+"/film.mkv"); !errors.Is(err, ErrRefused) {
		t.Fatalf("loopback Open() = %v, want ErrRefused", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("loopback handler was hit %d times", hits.Load())
	}

	for _, blocked := range []string{
		"http://169.254.169.254/latest/meta-data",
		"http://[::1]:8080/film.mkv",
		"http://[::ffff:127.0.0.1]:8080/film.mkv",
		"http://[::ffff:169.254.169.254]/latest/meta-data",
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, err := c.Open(ctx, blocked)
		cancel()
		if !errors.Is(err, ErrRefused) {
			t.Fatalf("Open(%q) = %v, want ErrRefused", blocked, err)
		}
	}

	// Redirect from an allowed server to link-local metadata must still be refused at dial time.
	redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
	}))
	defer redir.Close()
	cWithLoopback := New()
	cWithLoopback.AllowLoopbackForTest()
	if _, err := cWithLoopback.Open(context.Background(), redir.URL+"/start"); !errors.Is(err, ErrRefused) {
		t.Fatalf("redirect to link-local Open() = %v, want ErrRefused", err)
	}

	// RFC1918 LAN addresses remain allowed.
	for _, lan := range []string{"192.168.1.20:8096", "10.0.0.5:80", "172.16.0.9:443"} {
		if err := c.control("tcp4", lan, nil); err != nil {
			t.Errorf("RFC1918 LAN address %s refused: %v", lan, err)
		}
	}

	// End-to-end check on an actual RFC1918 interface if available, plus self-port refusal.
	if lanIP, ok := firstLANIPv4(); ok {
		ln, err := net.Listen("tcp4", net.JoinHostPort(lanIP.String(), "0"))
		if err == nil {
			defer ln.Close()
			content := bytes.Repeat([]byte("film"), 200)
			srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.ServeContent(w, r, "film.mkv", time.Time{}, bytes.NewReader(content))
			})}
			go srv.Serve(ln)
			defer srv.Close()

			lanPort := ln.Addr().(*net.TCPAddr).Port
			lanURL := "http://" + ln.Addr().String() + "/film.mkv"

			f, err := c.Open(context.Background(), lanURL)
			if err != nil {
				t.Fatalf("RFC1918 LAN Open(%s) failed: %v", lanURL, err)
			}
			f.Close()

			c.ListensOn(lanPort)
			if _, err := c.Open(context.Background(), lanURL); !errors.Is(err, ErrRefused) {
				t.Fatalf("self-port Open(%s) = %v, want ErrRefused", lanURL, err)
			}
		}
	}
}
