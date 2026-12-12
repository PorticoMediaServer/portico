package live

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
)

func TestViewingsConcurrentStartSetPlayRecheckStop(t *testing.T) {
	v := NewViewings(time.Now)
	v.Check = func(_ context.Context, view Viewing) (bool, error) {
		return view.UserID%2 == 1, nil
	}
	tuners := NewTuners(t.TempDir(), StreamClient(), slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now, func() Tuning {
		return DefaultTuning
	})
	defer tuners.Close()

	const workers = 16
	var wg sync.WaitGroup
	for i := range workers {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			userID := int64(id%4 + 1)
			signInID := int64(100 + id)
			use := &Use{UserID: userID, Name: "Device", Away: id%2 == 0}
			in := &Input{ChannelID: int64(id%3 + 1), SourceID: 1, t: tuners, uses: map[*Use]bool{use: true}, started: time.Now()}
			stamp := db.TokenStamp{Boot: 1, Seq: int64(id + 1)}
			snap := v.StartWithAuth(userID, userID*10, signInID, stamp, int64(id), "ch_1", in, use, "")
			if snap.Stamp != stamp || snap.KeyID != int64(id) {
				t.Errorf("StartWithAuth snapshot lost auth fields: %+v", snap)
			}
			_, _ = v.Get(snap.ID, userID)
			_, _ = v.ByGrant(snap.Grant)
			_, _ = v.SetPlay(snap.ID, &Play{Engine: "ffmpeg", Route: "transcode", Container: "hls"})
			_, _ = v.Report(snap.ID, userID, id%2 == 1)
			v.Warn(snap.ID, time.Now().Add(time.Minute), "recording")
			_ = v.All()
			v.Recheck(context.Background())
			v.SignInsChanged(nil, []int64{signInID})
			v.Stop(snap.ID, userID)
		}(i)
	}
	wg.Wait()
}

func TestStreamHeadersSanitizeControlCharsAndEscapeXtreamID(t *testing.T) {
	bad := StreamHeaders{
		UserAgent: "Agent\r\nX-Injected: evil",
		Referer:   "https://ok.example/\x00bad",
	}
	if ValidStreamHeaderValue(bad.UserAgent) || ValidStreamHeaderValue(bad.Referer) {
		t.Fatal("ValidStreamHeaderValue accepted control characters")
	}
	if ValidStreamHeaderValue(strings.Repeat("a", 513)) {
		t.Fatal("ValidStreamHeaderValue accepted >512 byte header value")
	}
	if encoded := EncodeLocatorHeaders("http://example.test/live.ts", bad); encoded != "http://example.test/live.ts" {
		t.Fatalf("EncodeLocatorHeaders kept unsafe headers: %q", encoded)
	}
	base, got := DecodeLocatorHeaders("http://example.test/live.ts|User-Agent=Bad%0d%0aX-Evil%3a1&Referer=https%3A%2F%2Fgood.example%2F")
	if base != "http://example.test/live.ts" || got.UserAgent != "" || got.Referer != "https://good.example/" {
		t.Fatalf("DecodeLocatorHeaders = (%q, %+v), want clean Referer and empty UserAgent", base, got)
	}

	addr, hdrs, err := StreamAddressWithHeaders(
		"xtream",
		LiveSourceConfig{ServerURL: "https://provider.example/base", UserAgent: "Bad\r\nAgent", Referer: "https://ok.example"},
		LiveSignIn{Username: "u", Password: "p"},
		"xtream:../../admin?x=1",
	)
	if err != nil {
		t.Fatalf("StreamAddressWithHeaders error: %v", err)
	}
	if hdrs.UserAgent != "" || hdrs.Referer != "https://ok.example" {
		t.Fatalf("StreamAddressWithHeaders headers = %+v", hdrs)
	}
	if strings.Contains(addr, "/../../") || strings.Contains(addr, "?x=1") {
		t.Fatalf("Xtream stream ID was not path-escaped: %q", addr)
	}
}

func TestServiceListensOnClosesKeepAliveOnBothClients(t *testing.T) {
	lanIP, ok := firstLANIPv4()
	if !ok {
		t.Skip("no RFC1918 LAN interface on this host")
	}
	ln, err := net.Listen("tcp4", net.JoinHostPort(lanIP.String(), "0"))
	if err != nil {
		t.Skipf("cannot bind LAN address %s: %v", lanIP, err)
	}
	defer ln.Close()
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "#EXTM3U\n")
	})}
	go srv.Serve(ln)
	defer srv.Close()

	svc, err := New(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	lanPort := ln.Addr().(*net.TCPAddr).Port
	lanURL := "http://" + ln.Addr().String() + "/stream.ts"

	for name, client := range map[string]*http.Client{"source": svc.Client(), "stream": svc.StreamClient()} {
		resp, err := client.Get(lanURL)
		if err != nil {
			t.Fatalf("%s initial LAN GET failed: %v", name, err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}

	svc.ListensOn(lanPort)
	for name, client := range map[string]*http.Client{"source": svc.Client(), "stream": svc.StreamClient()} {
		resp, err := client.Get(lanURL)
		if err == nil {
			resp.Body.Close()
			t.Fatalf("%s client reached self-port %s via pooled keep-alive connection", name, lanURL)
		}
		if !errors.Is(err, dialguard.ErrForbidden) {
			t.Fatalf("%s client error = %v, want dialguard.ErrForbidden", name, err)
		}
	}
}

func FuzzDecodeLocatorHeaders(f *testing.F) {
	f.Add("http://example.test/ch.ts|User-Agent=VLC&Referer=https://a.test")
	f.Add("http://example.test/ch.ts|User-Agent=Bad%0d%0aX-Injected%3a1")
	f.Add("xtream:12345|Referer=%00foo")
	f.Fuzz(func(t *testing.T, input string) {
		_, h := DecodeLocatorHeaders(input)
		for _, v := range []string{h.UserAgent, h.Referer} {
			if v != "" && !ValidStreamHeaderValue(v) {
				t.Fatalf("unsafe header value returned: %q", v)
			}
		}
		_ = EncodeLocatorHeaders("http://example.test/live.ts", h)
	})
}
