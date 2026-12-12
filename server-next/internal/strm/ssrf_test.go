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
		"http://[fd00:ec2::254]/latest/meta-data",
		"http://100.100.100.200/latest/meta-data",
		"http://[::1]:8080/film.mkv",
		"http://[::ffff:127.0.0.1]:8080/film.mkv",
		"http://[::ffff:169.254.169.254]/latest/meta-data",
		"http://[::ffff:0:169.254.169.254]/latest/meta-data",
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

func TestSTRMBlocksPublicToPrivateRedirectsAndHLSPivots(t *testing.T) {
	var lanHits atomic.Int32
	content := bytes.Repeat([]byte("secret-lan-media"), 64)
	lan := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lanHits.Add(1)
		switch r.URL.Path {
		case "/variant.m3u8":
			w.Write([]byte("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n"))
		case "/seg.ts", "/key.bin", "/init.mp4":
			w.Write([]byte("lan-secret"))
		default:
			http.ServeContent(w, r, "film.mkv", time.Time{}, bytes.NewReader(content))
		}
	}))
	defer lan.Close()

	var pubDestHits atomic.Int32
	pubDest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pubDestHits.Add(1)
		if r.URL.Path == "/to-lan" {
			http.Redirect(w, r, lan.URL+"/film.mkv", http.StatusFound)
			return
		}
		http.ServeContent(w, r, "film.mkv", time.Time{}, bytes.NewReader(content))
	}))
	defer pubDest.Close()

	var pubOriginURL string
	pubOrigin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redir-lan":
			http.Redirect(w, r, lan.URL+"/film.mkv", http.StatusFound)
		case "/redir-pub":
			http.Redirect(w, r, pubDest.URL+"/film.mkv", http.StatusFound)
		case "/master-lan.m3u8":
			w.Write([]byte("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n" + lan.URL + "/variant.m3u8\n"))
		case "/media-lan-sub.m3u8":
			w.Write([]byte("#EXTM3U\n#EXT-X-TARGETDURATION:2\n" +
				`#EXT-X-KEY:METHOD=AES-128,URI="` + lan.URL + `/key.bin"` + "\n" +
				`#EXT-X-MAP:URI="` + lan.URL + `/init.mp4"` + "\n" +
				"#EXTINF:2,\n" + lan.URL + "/seg.ts\n" +
				"#EXTINF:2,\n" + pubDest.URL + "/to-lan\n" +
				"#EXTINF:2,\n" + pubOriginURL + "/ok-seg.ts\n" +
				"#EXT-X-ENDLIST\n"))
		case "/ok-seg.ts":
			w.Write([]byte("public-seg"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer pubOrigin.Close()
	pubOriginURL = pubOrigin.URL

	lanOrigin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redir-lan":
			http.Redirect(w, r, lan.URL+"/film.mkv", http.StatusFound)
		case "/redir-pub-then-lan":
			http.Redirect(w, r, pubDest.URL+"/to-lan", http.StatusFound)
		case "/lan-media.m3u8":
			w.Write([]byte("#EXTM3U\n#EXT-X-TARGETDURATION:2\n" +
				`#EXT-X-KEY:METHOD=AES-128,URI="` + lan.URL + `/key.bin"` + "\n" +
				"#EXTINF:2,\n" + lan.URL + "/seg.ts\n#EXT-X-ENDLIST\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer lanOrigin.Close()

	pubPorts := map[uint16]bool{
		uint16(pubOrigin.Listener.Addr().(*net.TCPAddr).Port): true,
		uint16(pubDest.Listener.Addr().(*net.TCPAddr).Port):   true,
	}
	newTestClient := func() *Client {
		c := New()
		c.AllowLoopbackForTest()
		c.isPublic = func(ap netip.AddrPort) bool { return pubPorts[ap.Port()] }
		return c
	}

	// 1. Public origin -> LAN redirect is refused with ErrRedirectInward (and wraps ErrRefused).
	c := newTestClient()
	if _, err := c.Open(context.Background(), pubOrigin.URL+"/redir-lan"); !errors.Is(err, ErrRedirectInward) || !errors.Is(err, ErrRefused) {
		t.Fatalf("public -> LAN redirect = %v, want ErrRedirectInward", err)
	}
	if lanHits.Load() != 0 {
		t.Fatalf("LAN target received %d hits from public redirect", lanHits.Load())
	}

	// 2. Public origin -> public redirect succeeds.
	f, err := c.Open(context.Background(), pubOrigin.URL+"/redir-pub")
	if err != nil {
		t.Fatalf("public -> public redirect = %v, want nil", err)
	}
	f.Close()
	if pubDestHits.Load() == 0 {
		t.Fatal("public redirect target was never reached")
	}

	// 3. LAN origin -> public -> LAN bounce is refused with ErrRedirectInward.
	if _, err := c.Open(context.Background(), lanOrigin.URL+"/redir-pub-then-lan"); !errors.Is(err, ErrRedirectInward) {
		t.Fatalf("LAN -> public -> LAN redirect = %v, want ErrRedirectInward", err)
	}
	if lanHits.Load() != 0 {
		t.Fatalf("LAN target received %d hits from LAN->public->LAN bounce", lanHits.Load())
	}

	// 4. Public HLS master playlist naming a LAN variant is refused with ErrRedirectInward.
	if _, err := c.Open(context.Background(), pubOrigin.URL+"/master-lan.m3u8"); !errors.Is(err, ErrRedirectInward) {
		t.Fatalf("public master -> LAN variant = %v, want ErrRedirectInward", err)
	}
	if lanHits.Load() != 0 {
		t.Fatalf("LAN target received %d hits from public master playlist", lanHits.Load())
	}

	// 5. Public HLS media playlist naming LAN #EXT-X-KEY, #EXT-X-MAP, LAN segment, and
	// public->LAN redirecting segment: all 4 inward pieces fail with 502 and 0 LAN hits;
	// the public segment still succeeds.
	target, err := c.Open(context.Background(), pubOrigin.URL+"/media-lan-sub.m3u8")
	if err != nil {
		t.Fatalf("open public media playlist: %v", err)
	}
	defer target.Close()
	pl := target.(*Playlist)
	w := httptest.NewRecorder()
	pl.ServeHLS(w, httptest.NewRequest("GET", "/input/tok.m3u8", nil), "tok", "")
	if w.Code != http.StatusOK {
		t.Fatalf("rewrite playlist answered %d", w.Code)
	}
	for _, piece := range []string{"0.ts", "1.ts", "2.ts", "3.ts"} {
		pw := httptest.NewRecorder()
		pl.ServeHLS(pw, httptest.NewRequest("GET", "/input/tok/"+piece, nil), "tok", piece)
		if pw.Code != http.StatusBadGateway {
			t.Errorf("inward HLS piece %s answered %d, want 502", piece, pw.Code)
		}
	}
	if lanHits.Load() != 0 {
		t.Fatalf("LAN target received %d hits from public HLS sub-URIs", lanHits.Load())
	}
	okW := httptest.NewRecorder()
	pl.ServeHLS(okW, httptest.NewRequest("GET", "/input/tok/4.ts", nil), "tok", "4.ts")
	if okW.Code != http.StatusOK || okW.Body.String() != "public-seg" {
		t.Fatalf("public HLS piece answered %d %q, want 200 public-seg", okW.Code, okW.Body.String())
	}

	// 6. LAN origin -> LAN redirect and LAN HLS playlist continue working normally.
	f2, err := c.Open(context.Background(), lanOrigin.URL+"/redir-lan")
	if err != nil {
		t.Fatalf("LAN -> LAN redirect = %v, want nil", err)
	}
	f2.Close()
	lanPlTarget, err := c.Open(context.Background(), lanOrigin.URL+"/lan-media.m3u8")
	if err != nil {
		t.Fatalf("LAN HLS open = %v, want nil", err)
	}
	defer lanPlTarget.Close()
	lanPl := lanPlTarget.(*Playlist)
	lanPl.ServeHLS(httptest.NewRecorder(), httptest.NewRequest("GET", "/input/l.m3u8", nil), "l", "")
	lpw := httptest.NewRecorder()
	lanPl.ServeHLS(lpw, httptest.NewRequest("GET", "/input/l/0.ts", nil), "l", "0.ts")
	if lpw.Code != http.StatusOK || lpw.Body.String() != "lan-secret" {
		t.Fatalf("LAN HLS key answered %d %q, want 200 lan-secret", lpw.Code, lpw.Body.String())
	}
}
