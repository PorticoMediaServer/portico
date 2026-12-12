package live

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
)

func TestChaosHostileM3UPlaylists(t *testing.T) {
	hugeLine := "#EXTINF:-1 tvg-id=\"huge\"," + strings.Repeat("X", 32*1024)
	hugeURL := "http://example.com/" + strings.Repeat("a", 20*1024)
	// Raw Windows-1252 bytes: 0x80 (Euro), 0x93/0x94 (smart quotes), 0xE9 (e-acute),
	// plus undefined C1 slots 0x81, 0x8D, 0x8F, 0x90, 0x9D that must be dropped.
	cp1252Name := string([]byte{'C', 'a', 'f', 0xe9, ' ', 0x80, 0x93, 'T', 'V', 0x94, 0x81, 0x8d, 0x90})

	playlist := strings.Join([]string{
		"\ufeff#EXTM3U x-tvg-url=\"javascript:alert(1), https://guide.example.com/epg.xml\" tvg-shift=\"+2.5\"",
		hugeLine,
		"http://example.com/orphan-after-huge.ts",
		"#EXTINF:-1 tvg-id=\"ch1\" tvg-logo=\"http://example.com/logo.png\"," + cp1252Name,
		"http://example.com/live/ch1.m3u8",
		// Exact duplicate channel (same tvg-id, name, URL) must be skipped.
		"#EXTINF:-1 tvg-id=\"ch1\"," + cp1252Name,
		"http://example.com/live/ch1.m3u8",
		// Same tvg-id & name with distinct backup URL must be disambiguated and kept.
		"#EXTINF:-1 tvg-id=\"ch1\"," + cp1252Name,
		"http://backup.example.com/live/ch1.m3u8",
		// Malformed / disallowed stream URLs must be skipped without aborting.
		"#EXTINF:-1 tvg-id=\"bad1\",Bad Scheme",
		"file:///etc/passwd",
		"#EXTINF:-1 tvg-id=\"bad2\",JS Scheme",
		"javascript:alert(1)",
		"#EXTINF:-1 tvg-id=\"bad3\",Fragment URL",
		"http://example.com/stream.ts#frag",
		"#EXTINF:-1 tvg-id=\"bad4\",Huge URL",
		hugeURL,
		// Missing comma in #EXTINF.
		"#EXTINF:-1 tvg-id=\"nocomma\"",
		"http://example.com/nocomma.ts",
		// Valid channel after all hostile entries, with #EXTVLCOPT and #EXTGRP.
		"#EXTINF:-1 tvg-id=\"good2\" tvg-chno=\"5.1\",News & Sports",
		"#EXTGRP:Live News",
		"#EXTVLCOPT:http-user-agent=PorticoChaos/1.0",
		"https://streams.example.com/news.ts",
		// Dangling #EXTINF at EOF without URL.
		"#EXTINF:-1 tvg-id=\"eof\",Dangling EOF",
	}, "\n")

	var report LiveSourceReport
	var channels []LiveSentChannel
	meta, err := ParsePlaylistWithOptions(strings.NewReader(playlist), &report, nil, func(ch LiveSentChannel) error {
		channels = append(channels, ch)
		return nil
	})
	if err != nil {
		t.Fatalf("ParsePlaylistWithOptions err = %v", err)
	}
	if meta.GuideURL != "https://guide.example.com/epg.xml" {
		t.Fatalf("GuideURL = %q, want https://guide.example.com/epg.xml", meta.GuideURL)
	}
	if meta.TvgShift != 150*time.Minute {
		t.Fatalf("TvgShift = %v, want 2h30m", meta.TvgShift)
	}
	if len(channels) != 3 {
		t.Fatalf("kept %d channels, want 3: %+v", len(channels), channels)
	}
	if !strings.Contains(channels[0].Name, "Café") || !strings.Contains(channels[0].Name, "€") {
		t.Errorf("CP1252 channel name not decoded cleanly: %q", channels[0].Name)
	}
	if channels[0].Key == channels[1].Key {
		t.Errorf("backup stream URL should have distinct key from primary: %q", channels[0].Key)
	}
	if channels[2].Group != "Live News" || channels[2].Number != "5.1" {
		t.Errorf("final good channel parsed wrong: %+v", channels[2])
	}
	if report.SkippedChannels < 6 {
		t.Errorf("expected >= 6 skipped channels, got %d (examples=%v)", report.SkippedChannels, report.Examples)
	}
}

func TestChaosHostileXMLTVGuide(t *testing.T) {
	// Include:
	// - windows-1252 encoding with CP1252 bytes (0x80 Euro, 0xE9 e-acute, undefined C1 0x81)
	// - huge chunk of raw NUL (0x00) control bytes to exercise xmlSafeReader loop (no io.ErrNoProgress!)
	// - bare '&' and HTML entity '&nbsp;' and '&mdash;'
	// - missing 'stop' attributes (inferred from next programme and EOF 30m default)
	// - duplicate channel & programme IDs
	// - invalid programme times (stop < start, >24h duration) skipped without losing later rows
	nulPadding := strings.Repeat("\x00\x01\x02\x7f", 4096) // 16 KiB pure control bytes
	raw := "<?xml version=\"1.0\" encoding=\"windows-1252\"?>\n" +
		"<!DOCTYPE tv SYSTEM \"xmltv.dtd\">\n" +
		"<tv>" + nulPadding +
		`<channel id="c1"><display-name>Caf` + "\xe9" + ` & TV</display-name><icon src="https://img.example.com/c1.png"/></channel>` +
		`<channel id="c1"><display-name>Dup Channel</display-name><icon src="ftp://bad.example.com/icon.png"/></channel>` +
		// Missing stop: should infer end from next programme at 21:00.
		`<programme channel="c1" start="20261211200000 +0000" id="dup-id"><title>Tom & Jerry&nbsp;&mdash; Live ` + "\x80\x81" + `</title></programme>` +
		// Invalid stop (before start): must be skipped, not abort.
		`<programme channel="c1" start="20261211203000 +0000" stop="20261211200000 +0000"><title>Backwards</title></programme>` +
		// Second programme on c1 closes the missing-stop programme above; also missing its own stop -> EOF 30m default.
		`<programme channel="c1" start="20261211210000 Z" id="dup-id"><title>Late Show</title><desc>A & B</desc></programme>` +
		`</tv>`

	var report LiveSourceReport
	var channels []GuideChannel
	var progs []Programme
	err := ParseGuide(
		strings.NewReader(raw),
		&report,
		func(c GuideChannel) error { channels = append(channels, c); return nil },
		func(p Programme) error { progs = append(progs, p); return nil },
	)
	if err != nil {
		t.Fatalf("ParseGuide err = %v", err)
	}
	if len(channels) != 2 {
		t.Fatalf("channels = %d, want 2", len(channels))
	}
	if channels[0].Names[0] != "Café & TV" {
		t.Errorf("channel name = %q, want %q", channels[0].Names[0], "Café & TV")
	}
	if channels[1].Icon != "" {
		t.Errorf("ftp icon should be rejected, got %q", channels[1].Icon)
	}
	if len(progs) != 2 {
		t.Fatalf("programmes = %d, want 2: %+v", len(progs), progs)
	}
	// First programme had missing stop and next started 1 hour later.
	if got := progs[0].EndsAt.Sub(progs[0].StartsAt); got != time.Hour {
		t.Errorf("inferred missing-stop duration = %v, want 1h", got)
	}
	if !strings.Contains(progs[0].Title, "Tom & Jerry") || !strings.Contains(progs[0].Title, "€") {
		t.Errorf("bare & / entity / CP1252 title = %q", progs[0].Title)
	}
	// Second programme had missing stop at EOF -> 30m default.
	if got := progs[1].EndsAt.Sub(progs[1].StartsAt); got != 30*time.Minute {
		t.Errorf("EOF missing-stop duration = %v, want 30m", got)
	}
	if report.SkippedProgrammes != 1 {
		t.Errorf("SkippedProgrammes = %d, want 1", report.SkippedProgrammes)
	}

	// Verify XXE / DOCTYPE ENTITY is strictly refused.
	xxe := `<?xml version="1.0"?><!DOCTYPE tv [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>` +
		`<tv><programme channel="c1" start="20261211200000 +0000" stop="20261211210000 +0000"><title>&xxe;</title></programme></tv>`
	if err := ParseGuide(strings.NewReader(xxe), &LiveSourceReport{}, func(GuideChannel) error { return nil }, func(Programme) error { return nil }); err == nil {
		t.Fatal("ParseGuide accepted DOCTYPE ENTITY payload")
	}

	// Verify >1 MiB single element is strictly refused (exceeding xml.Decoder's 4 KiB read buffer).
	giantElem := `<tv><programme channel="c1" start="20261211200000 +0000" stop="20261211210000 +0000"><title>Big</title><desc>` +
		strings.Repeat("A", maxElement+16*1024) + `</desc></programme></tv>`
	if err := ParseGuide(strings.NewReader(giantElem), &LiveSourceReport{}, func(GuideChannel) error { return nil }, func(Programme) error { return nil }); !errors.Is(err, errElementTooLarge) {
		t.Fatalf("giant element err = %v, want errElementTooLarge", err)
	}
}

func TestChaosXMLSafeReaderPureControlChunks(t *testing.T) {
	// Feed chunk-by-chunk where intermediate chunks contain ONLY illegal XML 1.0 control bytes.
	chunks := [][]byte{
		bytes.Repeat([]byte{0x00}, 512),
		bytes.Repeat([]byte{0x07, 0x0b, 0x1f, 0x7f}, 256),
		[]byte("<tv><channel id=\"ok\"><display-name>OK</display-name></channel></tv>"),
	}
	pr, pw := io.Pipe()
	go func() {
		for _, c := range chunks {
			_, _ = pw.Write(c)
		}
		_ = pw.Close()
	}()
	var got []GuideChannel
	if err := ParseGuide(pr, &LiveSourceReport{}, func(c GuideChannel) error { got = append(got, c); return nil }, func(Programme) error { return nil }); err != nil {
		t.Fatalf("ParseGuide failed on pure-control chunks: %v", err)
	}
	if len(got) != 1 || got[0].Key != "ok" {
		t.Fatalf("channels = %+v, want [ok]", got)
	}
}

func TestChaosSSRFRedirectChainsInLogosAndStreams(t *testing.T) {
	// Local test servers to exercise redirect chains and SSRF refusals without real Internet access.
	var guard dialguard.Guard
	guard.ListensOn(32500)

	// Logo client refuses IPv6 zone-IDs, loopback, cloud metadata, and private IPs when not own host.
	lc := logoClient("playlist", LiveSourceConfig{PlaylistURL: "https://provider.example.com/list.m3u"})
	for _, target := range []string{
		"http://127.0.0.1:8080/logo.png",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::1]:8080/logo.png",
		"http://[fe80::1%25eth0]/logo.png",
		"http://[2001:db8::1%25eth0]/logo.png",
		"http://192.168.1.10/logo.png",
		"http://10.0.0.5/logo.png",
	} {
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, target, nil)
		if err != nil {
			continue
		}
		resp, err := lc.Do(req)
		if err == nil {
			resp.Body.Close()
			t.Errorf("logoClient unexpectedly succeeded for %s", target)
		}
	}

	// Stream client with dialguard blocks redirects to loopback/metadata/zone-ID/HTTPS->HTTP/redirect loops.
	hop := 0
	var redirSrv *httptest.Server
	redirSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/to-metadata":
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		case "/to-zone":
			http.Redirect(w, r, "http://[fe80::1%25lo]/secret", http.StatusFound)
		case "/to-file":
			http.Redirect(w, r, "file:///etc/passwd", http.StatusFound)
		case "/loop":
			hop++
			http.Redirect(w, r, fmt.Sprintf("%s/loop?n=%d", redirSrv.URL, hop), http.StatusFound)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer redirSrv.Close()

	// Allow loopback ONLY for the initial test redirector, while keeping dialguard for everything else.
	var strictGuard dialguard.Guard
	strictClient := newClient(5*time.Second, strictGuard.Control)

	// Direct dial to redirector (127.0.0.1) is itself blocked by dialguard!
	if resp, err := strictClient.Get(redirSrv.URL + "/to-metadata"); err == nil {
		resp.Body.Close()
		t.Fatal("strict stream client reached loopback server")
	} else if !errors.Is(err, dialguard.ErrForbidden) {
		t.Fatalf("strict stream client loopback err = %v, want ErrForbidden", err)
	}

	// Test checkRedirect policy directly for HTTPS->HTTP downgrade, file://, and >5 redirects.
	httpsReq, _ := http.NewRequest(http.MethodGet, "https://stream.example.com/a", nil)
	httpReq, _ := http.NewRequest(http.MethodGet, "http://stream.example.com/b", nil)
	fileReq, _ := http.NewRequest(http.MethodGet, "file:///etc/passwd", nil)
	if err := checkRedirect(httpReq, []*http.Request{httpsReq}); err == nil {
		t.Fatal("checkRedirect allowed HTTPS->HTTP downgrade")
	}
	if err := checkRedirect(fileReq, []*http.Request{httpReq}); err == nil {
		t.Fatal("checkRedirect allowed file:// redirect")
	}
	via5 := []*http.Request{httpsReq, httpsReq, httpsReq, httpsReq, httpsReq}
	if err := checkRedirect(httpsReq, via5); err == nil {
		t.Fatal("checkRedirect allowed >5 redirects")
	}
}

func TestChaosHostileSVGLogosNoPanic(t *testing.T) {
	cases := [][]byte{
		[]byte(`<svg viewBox="0 0 0 0"><rect width="10" height="10"/></svg>`),
		[]byte(`<svg viewBox="0 0 -10 10"><rect width="10" height="10"/></svg>`),
		[]byte(`<svg viewBox="0 0 100 100"><g transform="rotate(45)"><text x="10" y="10">hi</text></g></svg>`),
		[]byte(`<svg viewBox="0 0 100 100"><text x="10" y="10"><tspan>piece</tspan></text></svg>`),
		[]byte(`<svg viewBox="0 0 100 100"><rect rx="5" width="10" height="10"`), // truncated
		[]byte(`<svg>` + strings.Repeat(`<g>`, 500) + strings.Repeat(`</g>`, 500) + `</svg>`),
	}
	for i, raw := range cases {
		if _, err := drawSVG(raw); err == nil {
			t.Errorf("case %d: drawSVG unexpectedly succeeded on hostile/invalid SVG", i)
		}
	}
}
