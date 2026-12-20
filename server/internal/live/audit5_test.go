package live

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseGuideToleratesRealWorldUglyXMLTV(t *testing.T) {
	// Contains HTML entities (&nbsp;, &mdash;, &apos;), bare &, stray control bytes (\x00, \x07),
	// named time zones, colon/compact offsets, missing stop attributes, negative xmltv_ns,
	// onscreen/SxxExx/thetvdb.com episode numbers, and a bad programme skipped cleanly.
	xmltv := "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<tv>\n" +
		"  <channel id=\"ch1\"><display-name>A&amp;E &nbsp; Network</display-name></channel>\n" +
		"  <programme channel=\"ch1\" start=\"20261202200000 UTC\" stop=\"20261202203000 +00:00\">\n" +
		"    <title>Tom & Jerry &mdash; Bob&apos;s\x00\x07 Show</title>\n" +
		"    <episode-num system=\"xmltv_ns\">-1.-2.</episode-num>\n" +
		"    <episode-num system=\"onscreen\">S02E05</episode-num>\n" +
		"    <episode-num system=\"thetvdb.com\">series/98765</episode-num>\n" +
		"  </programme>\n" +
		"  <programme channel=\"ch1\" start=\"bad-date\" stop=\"20261202210000Z\">\n" +
		"    <title>Broken Programme</title>\n" +
		"  </programme>\n" +
		"  <programme channel=\"ch1\" start=\"20261202210000+0000\">\n" +
		"    <title>Missing Stop Inferred</title>\n" +
		"    <episode-num system=\"SxxExx\">S03E07</episode-num>\n" +
		"  </programme>\n" +
		"  <programme channel=\"ch1\" start=\"20261202220000 EST\">\n" +
		"    <title>Missing Stop At EOF</title>\n" +
		"    <episode-num system=\"onscreen\">4x12</episode-num>\n" +
		"  </programme>\n" +
		"</tv>"

	var report LiveSourceReport
	var progs []Programme
	if err := ParseGuide(strings.NewReader(xmltv), &report, func(GuideChannel) error { return nil }, func(p Programme) error {
		progs = append(progs, p)
		return nil
	}); err != nil {
		t.Fatalf("ParseGuide failed on ugly XMLTV: %v", err)
	}
	if len(progs) != 3 {
		t.Fatalf("got %d programmes, want 3 (report=%+v)", len(progs), report)
	}
	if report.SkippedProgrammes != 1 {
		t.Fatalf("SkippedProgrammes = %d, want 1", report.SkippedProgrammes)
	}
	if !strings.Contains(progs[0].Title, "Tom & Jerry") || !strings.Contains(progs[0].Title, "Bob's") || !strings.Contains(progs[0].Title, "—") {
		t.Fatalf("unexpected decoded title: %q", progs[0].Title)
	}
	if progs[0].Season == nil || *progs[0].Season != 2 || progs[0].Episode == nil || *progs[0].Episode != 5 {
		t.Fatalf("negative xmltv_ns not guarded / onscreen S02E05 not parsed: s=%v e=%v", progs[0].Season, progs[0].Episode)
	}
	if progs[0].SeriesKey != "tvdb:98765" {
		t.Fatalf("thetvdb.com SeriesKey = %q, want tvdb:98765", progs[0].SeriesKey)
	}
	// Missing stop inferred from next programme (21:00 UTC -> 22:00 EST = 03:00 UTC next day = 6h).
	if progs[1].Title != "Missing Stop Inferred" || !progs[1].EndsAt.Equal(progs[2].StartsAt) {
		t.Fatalf("missing stop not inferred from next programme: %+v -> %+v", progs[1], progs[2])
	}
	if progs[1].Season == nil || *progs[1].Season != 3 || progs[1].Episode == nil || *progs[1].Episode != 7 {
		t.Fatalf("SxxExx not parsed: s=%v e=%v", progs[1].Season, progs[1].Episode)
	}
	// Missing stop at EOF gets default 30m duration.
	if progs[2].EndsAt.Sub(progs[2].StartsAt) != 30*time.Minute {
		t.Fatalf("EOF missing stop duration = %v, want 30m", progs[2].EndsAt.Sub(progs[2].StartsAt))
	}
	if progs[2].Season == nil || *progs[2].Season != 4 || progs[2].Episode == nil || *progs[2].Episode != 12 {
		t.Fatalf("4x12 not parsed: s=%v e=%v", progs[2].Season, progs[2].Episode)
	}
}

func TestParseGuideWindows1252DecodesCurlyQuotesAndEuro(t *testing.T) {
	// 0x80 = €, 0x93/0x94 = curly quotes, 0x97 = em-dash in CP1252 (previously C1 control chars rejected by validText).
	raw := []byte("<?xml version=\"1.0\" encoding=\"windows-1252\"?>\n<tv><programme channel=\"c1\" start=\"20261202200000 +0000\" stop=\"20261202210000 +0000\"><title>")
	raw = append(raw, 0x93, 'C', 'a', 'f', 0xE9, 0x94, ' ', 0x97, ' ', 0x80, '5')
	raw = append(raw, []byte("</title></programme></tv>")...)
	var report LiveSourceReport
	var got []Programme
	if err := ParseGuide(bytes.NewReader(raw), &report, func(GuideChannel) error { return nil }, func(p Programme) error {
		got = append(got, p)
		return nil
	}); err != nil {
		t.Fatalf("CP1252 guide failed: %v", err)
	}
	if len(got) != 1 || got[0].Title != "\u201cCafé\u201d \u2014 \u20ac5" {
		t.Fatalf("CP1252 decoded title = %+v", got)
	}
}

func TestParsePlaylistUglyFeedsAndOptions(t *testing.T) {
	// Includes x-tvg-url, tvg-shift, #EXTGRP, #EXTVLCOPT UA/Referer, user:pass@host stream URL,
	// CP1252 non-UTF8 channel name, duplicate backup stream with distinct URL, and exact duplicate.
	var buf bytes.Buffer
	buf.WriteString("#EXTM3U x-tvg-url=\"https://epg.example/guide.xml.gz\" tvg-shift=\"+2\"\n")
	buf.WriteString("#EXTINF:-1 tvg-id=\"espn.us\",ESPN\n")
	buf.WriteString("#EXTGRP:Sports\n")
	buf.WriteString("#EXTVLCOPT:http-user-agent=CustomPlayer/1.0\n")
	buf.WriteString("#EXTVLCOPT:http-referrer=https://ref.example/\n")
	buf.WriteString("http://user:pass@streams.example/espn-primary.ts\n")
	buf.WriteString("#EXTINF:-1 tvg-id=\"espn.us\",ESPN\n")
	buf.WriteString("#EXTGRP:Sports\n")
	buf.WriteString("http://streams.example/espn-backup.ts\n")
	buf.WriteString("#EXTINF:-1 tvg-id=\"espn.us\",ESPN\n")
	buf.WriteString("http://streams.example/espn-backup.ts\n")
	buf.WriteString("#EXTINF:-1 group-title=\"Euro\",Caf")
	buf.WriteByte(0xE9) // Latin-1/CP1252 é
	buf.WriteString(" ")
	buf.WriteByte(0x80) // CP1252 €
	buf.WriteString("\nhttp://streams.example/cafe.ts\n")

	var report LiveSourceReport
	var channels []LiveSentChannel
	meta, err := ParsePlaylistWithOptions(&buf, &report, nil, func(c LiveSentChannel) error {
		channels = append(channels, c)
		return nil
	})
	if err != nil {
		t.Fatalf("ParsePlaylistWithOptions failed: %v", err)
	}
	if meta.GuideURL != "https://epg.example/guide.xml.gz" || meta.TvgShift != 2*time.Hour {
		t.Fatalf("unexpected playlist meta: %+v", meta)
	}
	if len(channels) != 3 {
		t.Fatalf("got %d channels (want primary, backup, cafe), report=%+v", len(channels), report)
	}
	if channels[0].Group != "Sports" {
		t.Fatalf("#EXTGRP not applied: %+v", channels[0])
	}
	base, hdrs := DecodeLocatorHeaders(channels[0].Locator)
	if base != "http://user:pass@streams.example/espn-primary.ts" || hdrs.UserAgent != "CustomPlayer/1.0" || hdrs.Referer != "https://ref.example/" {
		t.Fatalf("locator/headers = %q %+v", base, hdrs)
	}
	if channels[2].Name != "Café €" {
		t.Fatalf("CP1252 playlist name = %q", channels[2].Name)
	}
}

func TestDecodeUploadSupportsBase64GzipXML(t *testing.T) {
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write([]byte("<tv></tv>"))
	zw.Close()
	b64 := base64.StdEncoding.EncodeToString(gz.Bytes())
	decoded := DecodeUpload(b64)
	r, err := maybeGunzip(bytes.NewReader(decoded), 1024)
	if err != nil {
		t.Fatalf("maybeGunzip failed: %v", err)
	}
	defer r.Close()
	got, _ := io.ReadAll(r)
	if string(got) != "<tv></tv>" {
		t.Fatalf("decoded gzip upload = %q", string(got))
	}
}

func TestXtreamCategoriesUserInfoAndErrorDistinction(t *testing.T) {
	var mode atomic.Int32 // 0 = healthy, 1 = expired, 2 = truncated streams
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("action") {
		case "":
			if mode.Load() == 1 {
				fmt.Fprint(w, `{"user_info":{"auth":1,"status":"Expired","exp_date":"1700000000","max_connections":"4"}}`)
				return
			}
			fmt.Fprint(w, `{"user_info":{"auth":1,"status":"Active","exp_date":"4102444800","max_connections":"4"}}`)
		case "get_live_categories":
			fmt.Fprint(w, `[{"category_id":"42","category_name":"US Sports"}]`)
		case "get_live_streams":
			if mode.Load() == 2 {
				fmt.Fprint(w, `[{"stream_id":1,"name":"Cut Short"`) // truncated JSON
				return
			}
			fmt.Fprint(w, `[{"stream_id":101,"name":"Sports 1","num":10,"epg_channel_id":"sp1","category_id":"42"}]`)
		}
	}))
	defer srv.Close()

	svc, err := New(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc.AllowLoopbackForTest()

	var report LiveSourceReport
	pulled, err := svc.pull(context.Background(), "xtream", LiveSourceConfig{ServerURL: srv.URL}, LiveSignIn{Username: "u", Password: "p"}, nil, &report)
	if err != nil {
		t.Fatalf("healthy xtream pull failed: %v", err)
	}
	if pulled.Tuners != 4 || len(pulled.Channels) != 1 || pulled.Channels[0].Group != "US Sports" {
		t.Fatalf("xtream pull = %+v", pulled)
	}

	mode.Store(1)
	cfg := LiveSourceConfig{ServerURL: srv.URL}
	cred := LiveSignIn{Username: "u", Password: "p"}
	if _, err := svc.pull(context.Background(), "xtream", cfg, cred, nil, &LiveSourceReport{}); !errors.Is(err, ErrSignIn) {
		t.Fatalf("expired xtream returned %v, want ErrSignIn", err)
	}

	mode.Store(2)
	if _, err := svc.pull(context.Background(), "xtream", cfg, cred, nil, &LiveSourceReport{}); err == nil || errors.Is(err, ErrSignIn) {
		t.Fatalf("truncated xtream returned %v, want non-ErrSignIn parse error", err)
	}
}

func TestStreamClientRefusesHTTPSDowngrade(t *testing.T) {
	err := checkRedirect(
		&http.Request{URL: &url.URL{Scheme: "http", Host: "example.com"}},
		[]*http.Request{{URL: &url.URL{Scheme: "https", Host: "example.com"}}},
	)
	if err == nil {
		t.Fatal("checkRedirect allowed HTTPS->HTTP downgrade")
	}
	via5 := make([]*http.Request, 5)
	for i := range via5 {
		via5[i] = &http.Request{URL: &url.URL{Scheme: "https", Host: "example.com"}}
	}
	if err := checkRedirect(&http.Request{URL: &url.URL{Scheme: "https", Host: "example.com"}}, via5); err == nil {
		t.Fatal("checkRedirect allowed >5 redirects")
	}
}

func TestTunerIdleTimeoutFailFast503AndSyncAlignment(t *testing.T) {
	// 1. Stalled stream aborts on ReadTimeout and reconnects.
	var attempts atomic.Int32
	var gotUA, gotRef atomic.Value
	stalled := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUA.Store(r.Header.Get("User-Agent"))
		gotRef.Store(r.Header.Get("Referer"))
		n := attempts.Add(1)
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		if n == 1 {
			// Stall silently until watchdog cancels the request.
			<-r.Context().Done()
			return
		}
		// Second attempt sends leading garbage + aligned MPEG-TS packets.
		garbage := bytes.Repeat([]byte{0xAA}, 37)
		var ts bytes.Buffer
		ts.Write(garbage)
		for i := 0; i < 4; i++ {
			pkt := make([]byte, packet)
			pkt[0], pkt[1] = 0x47, byte(i+1)
			ts.Write(pkt)
		}
		w.Write(ts.Bytes())
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer stalled.Close()

	tuners := NewTuners(t.TempDir()+"/live", stalled.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now,
		func() Tuning { return Tuning{Stretch: time.Minute, Retry: 5 * time.Second, ReadTimeout: 150 * time.Millisecond} })
	defer tuners.Close()

	in, err := tuners.TuneWithHeaders(1, 1, 1, stalled.URL, StreamHeaders{UserAgent: "MyAgent", Referer: "https://ref.test"}, &Use{Name: "Test"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out := &firstBytes{want: 2 * packet, done: cancel}
	in.Read(ctx, time.Unix(1, 0), out)
	got := out.Bytes()
	if len(got) < 2*packet || got[0] != 0x47 || got[1] != 1 || got[packet] != 0x47 || got[packet+1] != 2 {
		t.Fatalf("MPEG-TS sync alignment failed after stall reconnect: len=%d first=%x,%x second=%x,%x", len(got), got[0], got[1], got[packet], got[packet+1])
	}
	if attempts.Load() < 2 {
		t.Fatalf("expected reconnect after stall, attempts=%d", attempts.Load())
	}
	if gotUA.Load() != "MyAgent" || gotRef.Load() != "https://ref.test" {
		t.Fatalf("headers not propagated: ua=%v ref=%v", gotUA.Load(), gotRef.Load())
	}

	// 2. Permanent 403 fails fast in 1 request.
	var hits403 atomic.Int32
	srv403 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits403.Add(1)
		w.WriteHeader(http.StatusForbidden)
	}))
	defer srv403.Close()
	in403, err := tuners.Tune(2, 2, 1, srv403.URL, &Use{Name: "Test"})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-in403.done:
	case <-time.After(3 * time.Second):
		t.Fatal("403 did not fail fast")
	}
	if hits403.Load() != 1 {
		t.Fatalf("403 retried %d times, want 1", hits403.Load())
	}

	// 3. Upstream HTTP 503 "All Tuners In Use" fails fast with ErrNoTuner.
	srv503 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-HDHomeRun-Error", "805 All Tuners In Use")
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv503.Close()
	in503, err := tuners.Tune(3, 3, 1, srv503.URL, &Use{Name: "Test"})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-in503.done:
	case <-time.After(3 * time.Second):
		t.Fatal("503 All Tuners In Use did not fail fast")
	}
	if !errors.Is(in503.Stopped(), ErrNoTuner) {
		t.Fatalf("503 stopped err = %v, want ErrNoTuner", in503.Stopped())
	}
}

func TestHLSAES128FMP4AndAudioRenditionParsing(t *testing.T) {
	// Test AES-128 decryption end-to-end with leading whitespace before #EXTM3U.
	key := []byte("0123456789abcdef")
	plain := make([]byte, 2*packet)
	plain[0], plain[1] = 0x47, 0x55
	plain[packet], plain[packet+1] = 0x47, 0x66
	block, _ := aes.NewCipher(key)
	padLen := aes.BlockSize - (len(plain) % aes.BlockSize)
	padded := append(append([]byte(nil), plain...), bytes.Repeat([]byte{byte(padLen)}, padLen)...)
	var iv [16]byte
	binary.BigEndian.PutUint64(iv[8:], 10) // media sequence 10
	encrypted := make([]byte, len(padded))
	cipher.NewCBCEncrypter(block, iv[:]).CryptBlocks(encrypted, padded)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/live.m3u8":
			// Leading whitespace & newline before #EXTM3U
			fmt.Fprint(w, "\n  #EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-KEY:METHOD=AES-128,URI=\"/enc.key\"\n#EXTINF:1.0,\nseg10.ts\n#EXT-X-ENDLIST\n")
		case "/enc.key":
			w.Write(key)
		case "/seg10.ts":
			w.Write(encrypted)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	tuners := NewTuners(t.TempDir()+"/live", srv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now,
		func() Tuning { return Tuning{Stretch: time.Minute, Retry: time.Second} })
	defer tuners.Close()
	in, err := tuners.Tune(10, 10, 1, srv.URL+"/live.m3u8", &Use{Name: "AES"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out := &firstBytes{want: 2 * packet, done: cancel}
	in.Read(ctx, time.Unix(1, 0), out)
	if !bytes.Equal(out.Bytes()[:2*packet], plain) {
		t.Fatalf("AES-128 decrypted output did not match plaintext")
	}

	// Test #EXT-X-MAP (fMP4) parsing and #EXT-X-MEDIA:TYPE=AUDIO selection.
	base, _ := url.Parse("https://cdn.example/master.m3u8")
	master := `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Spanish",URI="audio-es.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio-en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3000000,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"
video.m3u8
`
	parsed := parseHLS([]byte(master), base)
	if parsed.variant == nil || parsed.variant.String() != "https://cdn.example/video.m3u8" {
		t.Fatalf("variant = %v", parsed.variant)
	}
	if parsed.audioVariant == nil || parsed.audioVariant.String() != "https://cdn.example/audio-en.m3u8" {
		t.Fatalf("audioVariant = %v, want audio-en.m3u8", parsed.audioVariant)
	}

	fmp4 := `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXTINF:4.0,
seg1.m4s
`
	fmp4List := parseHLS([]byte(fmp4), base)
	if fmp4List.unreadable != "" || len(fmp4List.pieces) != 1 || fmp4List.pieces[0].initMap == nil ||
		fmp4List.pieces[0].initMap.uri.String() != "https://cdn.example/init.mp4" ||
		fmp4List.pieces[0].initMap.byteRange != "0-719" {
		t.Fatalf("fMP4 #EXT-X-MAP parsed = %+v", fmp4List)
	}
}

func TestViewingsOnSourceDeterministicAndGrouped(t *testing.T) {
	now := time.Date(2026, 12, 2, 20, 0, 0, 0, time.UTC)
	v := NewViewings(func() time.Time { return now })
	inCh1 := &Input{ChannelID: 1, SourceID: 7}
	inCh2 := &Input{ChannelID: 2, SourceID: 7}
	v1 := v.Start(1, 1, 1, "c1", inCh1, &Use{Name: "A"}, "")
	now = now.Add(time.Second)
	v2 := v.Start(2, 2, 2, "c2", inCh2, &Use{Name: "B"}, "")
	now = now.Add(time.Second)
	v3 := v.Start(3, 3, 3, "c1", inCh1, &Use{Name: "C"}, "")

	got := v.OnSource(7, 99)
	if len(got) != 3 || got[0] != v1.ID || got[1] != v2.ID || got[2] != v3.ID {
		t.Fatalf("OnSource order = %v, want [%s %s %s]", got, v1.ID, v2.ID, v3.ID)
	}
	inputs := v.InputsOnSource(7, 99)
	if len(inputs) != 2 || inputs[0].ChannelID != 1 || len(inputs[0].Viewings) != 2 || inputs[1].ChannelID != 2 || len(inputs[1].Viewings) != 1 {
		t.Fatalf("InputsOnSource = %+v", inputs)
	}
}
