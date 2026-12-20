package live

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os/exec"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Aggressive rewind-segment pruning (MaxBytes) must never abort active ReadFrom readers with
// ENOENT: readers transparently jump to the oldest surviving segment.
func TestRewindPruneTOCTOUDoesNotAbortReadFrom(t *testing.T) {
	pkt := make([]byte, packet*64)
	for i := 0; i < len(pkt); i += packet {
		pkt[i] = 0x47
	}
	src := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		for r.Context().Err() == nil {
			if _, err := w.Write(pkt); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
			time.Sleep(2 * time.Millisecond)
		}
	}))
	t.Cleanup(src.Close)

	tuners := NewTuners(t.TempDir()+"/live", src.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now,
		func() Tuning {
			return Tuning{
				Stretch:  20 * time.Millisecond,
				MaxBytes: int64(len(pkt) * 3), // tiny budget forces constant segment rotation & prune
				Buffer:   0,
				Retry:    time.Second,
			}
		})
	t.Cleanup(tuners.Close)

	use := &Use{Name: "PruneStress"}
	in, err := tuners.Tune(1, 1, 1, src.URL+"/stream.ts", use)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Leave(use)

	// Force rapid segment rotation by shrinking segmentDuration temporarily if needed,
	// and also drive newSegment rotation concurrently while readers open oldest segments.
	var wg sync.WaitGroup
	readCtx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer cancel()

	errCh := make(chan error, 8)
	for i := range 4 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for readCtx.Err() == nil {
				subCtx, subCancel := context.WithTimeout(readCtx, 80*time.Millisecond)
				var received atomic.Int64
				w := writerFunc(func(p []byte) (int, error) {
					received.Add(int64(len(p)))
					return len(p), nil
				})
				at := time.Time{}
				if idx%2 == 0 {
					at = time.Unix(1, 0) // always ask for oldest segment to maximize prune race
				}
				err := in.ReadFrom(subCtx, at, w, nil)
				subCancel()
				if err != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
					errCh <- fmt.Errorf("reader %d aborted unexpectedly: %w", idx, err)
					return
				}
			}
		}(i)
	}

	// Also stress segment rotation directly via newSegment (without holding in.mu; newSegment locks it).
	wg.Add(1)
	go func() {
		defer wg.Done()
		for readCtx.Err() == nil {
			time.Sleep(8 * time.Millisecond)
			if in.Stopped() != nil {
				return
			}
			if f, err := in.newSegment(time.Now()); err == nil && f != nil {
				_, _ = f.Write(pkt)
				_ = f.Close()
			}
		}
	}()

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

// On a 1-tuner HDHomeRun-like server that rejects concurrent connections with HTTP 503
// (X-HDHomeRun-Error: 805 All Tuners In Use) and takes ~30ms to release a closing stream,
// evicting an idle lingering tuner and tuning a new channel must succeed 100% of the time.
func TestIdleTunerEvictionSucceedsOnOneTunerDevice(t *testing.T) {
	var active atomic.Int32
	pkt := make([]byte, packet*16)
	for i := 0; i < len(pkt); i += packet {
		pkt[i] = 0x47
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if active.Add(1) > 1 {
			active.Add(-1)
			w.Header().Set("X-HDHomeRun-Error", "805 All Tuners In Use")
			http.Error(w, "All Tuners In Use", http.StatusServiceUnavailable)
			return
		}
		defer func() {
			// Simulate HDHomeRun brief delay before hardware tuner slot becomes free.
			time.Sleep(30 * time.Millisecond)
			active.Add(-1)
		}()
		w.Header().Set("Content-Type", "video/mp2t")
		flusher, _ := w.(http.Flusher)
		for r.Context().Err() == nil {
			if _, err := w.Write(pkt); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
			time.Sleep(5 * time.Millisecond)
		}
	}))
	t.Cleanup(srv.Close)

	tuners := NewTuners(t.TempDir()+"/live", srv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now,
		func() Tuning {
			return Tuning{Stretch: time.Minute, Buffer: 0, Retry: 2 * time.Second}
		})
	t.Cleanup(tuners.Close)

	for step := range 6 {
		chID := int64(step + 1)
		use := &Use{Name: fmt.Sprintf("Zap-%d", step)}
		in, err := tuners.Tune(chID, 99, 1, fmt.Sprintf("%s/auto/v%d", srv.URL, chID), use)
		if err != nil {
			t.Fatalf("zap %d Tune failed: %v", step, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		out := &firstBytes{want: packet * 4, done: cancel}
		_ = in.Read(ctx, time.Time{}, out)
		cancel()
		if out.Len() < packet*4 {
			t.Fatalf("zap %d read only %d bytes (stopped=%v)", step, out.Len(), in.Stopped())
		}
		// Leave the channel so it lingers idle on the 1-tuner source before next zap.
		in.Leave(use)
	}
}

// In tryMuxSeparateAudio, if one rendition returns a permanent error while the other rendition
// keeps pumping >64 KiB (past the OS pipe buffer), muxCancel must abort the surviving rendition
// promptly instead of deadlocking.
func TestSeparateAudioHLSMuxTerminatesOnRenditionError(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	// Make a large video segment (>128 KiB, exceeding 64 KiB Linux pipe buffer).
	bigSeg := bytes.Repeat([]byte{0x47, 0x40, 0x00, 0x10}, 1024*48) // ~192 KiB
	var audioPlaylistHits, audioSegHits, videoSegHits atomic.Int32
	videoEntered := make(chan struct{})
	var videoEnteredOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/video.m3u8":
			fmt.Fprint(w, "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:1\n"+
				"#EXTINF:1.0,\nv1.ts\n#EXTINF:1.0,\nv2.ts\n#EXTINF:1.0,\nv3.ts\n")
		case "/v1.ts", "/v2.ts", "/v3.ts":
			videoSegHits.Add(1)
			videoEnteredOnce.Do(func() { close(videoEntered) })
			w.Write(bigSeg)
		case "/audio.m3u8":
			// First fetch succeeds so tryMuxSeparateAudio starts FFmpeg + pipes;
			// subsequent playlist poll or segment fetch fails permanently to exercise
			// pipe-deadlock cancellation.
			if audioPlaylistHits.Add(1) == 1 {
				fmt.Fprint(w, "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:1.0,\na1.ts\n")
				return
			}
			http.Error(w, "forbidden", http.StatusForbidden)
		case "/a1.ts":
			audioSegHits.Add(1)
			select {
			case <-videoEntered:
			case <-r.Context().Done():
			}
			http.Error(w, "forbidden", http.StatusForbidden)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	tuners := NewTuners(t.TempDir()+"/live", srv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now,
		func() Tuning { return Tuning{Stretch: time.Minute, Retry: 500 * time.Millisecond} })
	t.Cleanup(tuners.Close)
	in := &Input{
		t:   tuners,
		dir: t.TempDir(),
	}
	in.changed = sync.NewCond(&in.mu)
	vURL, _ := url.Parse(srv.URL + "/video.m3u8")
	aURL, _ := url.Parse(srv.URL + "/audio.m3u8")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	type res struct {
		err   error
		muxed bool
	}
	done := make(chan res, 1)
	go func() {
		sw := &segmentWriter{in: in}
		err, muxed := in.tryMuxSeparateAudio(ctx, vURL, aURL, sw)
		done <- res{err: err, muxed: muxed}
	}()

	select {
	case got := <-done:
		if ctx.Err() != nil {
			t.Fatalf("tryMuxSeparateAudio only exited on outer context timeout: err=%v", got.err)
		}
		if audioSegHits.Load() < 1 || videoSegHits.Load() < 1 {
			t.Fatalf("expected both renditions to enter followMediaPlaylist (videoSeg=%d audioSeg=%d)",
				videoSegHits.Load(), audioSegHits.Load())
		}
	case <-time.After(4 * time.Second):
		t.Fatal("tryMuxSeparateAudio deadlocked when one rendition failed while the other filled the pipe")
	}
}

// Public-origin HTTP redirects and HLS sub-URIs (variant, audio media, EXT-X-KEY, EXT-X-MAP,
// segment) pointing to non-public addresses must be refused with ErrRedirectInward, while
// LAN-to-LAN requests continue working.
func TestPublicOriginRefusesInwardRedirectAndHLSSubURIs(t *testing.T) {
	var privateHits atomic.Int32
	privateSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		privateHits.Add(1)
		w.Write([]byte("secret-lan-data"))
	}))
	t.Cleanup(privateSrv.Close)

	// Parse private server's address; treat privateSrv as private and publicSrv as public via
	// our test seam by listening on 127.0.0.1 vs 127.0.0.2 (both loopback on Linux!).
	privAddr := netip.MustParseAddr("127.0.0.1")
	pubAddr := netip.MustParseAddr("127.0.0.2")

	prevPublic := isPublicIP
	isPublicIP = func(addr netip.Addr) bool {
		if addr.Unmap() == pubAddr {
			return true
		}
		if addr.Unmap() == privAddr {
			return false
		}
		return defaultIsPublicAddr(addr)
	}
	t.Cleanup(func() { isPublicIP = prevPublic })

	var publicHandler http.HandlerFunc
	pubLn, err := net.Listen("tcp4", pubAddr.String()+":0")
	if err != nil {
		t.Skipf("cannot bind %s: %v", pubAddr, err)
	}
	pubSrv := &httptest.Server{
		Listener: pubLn,
		Config:   &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { publicHandler(w, r) })},
	}
	pubSrv.Start()
	t.Cleanup(pubSrv.Close)

	// Build a client using localityDialContext + checkRedirect (without blocking 127.0.0.2/127.0.0.1
	// via dialguard, so we isolate the public->private locality boundary directly).
	tr := &http.Transport{
		Proxy:       nil,
		DialContext: localityDialContext(5*time.Second, 5*time.Second, nil),
	}
	client := &http.Client{
		Transport:     tr,
		CheckRedirect: checkRedirect,
	}

	// 1. Direct HTTP redirect from public origin (127.0.0.2) -> private target (127.0.0.1).
	publicHandler = func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, privateSrv.URL+"/admin", http.StatusFound)
	}
	reqCtx, _ := withLocalityChain(context.Background(), nil)
	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, pubSrv.URL+"/redirect", nil)
	resp, err := client.Do(req)
	if err == nil {
		resp.Body.Close()
		t.Fatal("public->private HTTP redirect succeeded")
	}
	if !errors.Is(err, ErrRedirectInward) {
		t.Fatalf("public->private redirect err = %v, want ErrRedirectInward", err)
	}
	if privateHits.Load() != 0 {
		t.Fatalf("private server was hit %d times on HTTP redirect", privateHits.Load())
	}

	// 2. Public-origin HLS playlists pointing sub-URIs inward: variant, segment, KEY, MAP, AUDIO.
	hlsCases := []struct {
		name     string
		playlist string
		noFFmpeg bool
	}{
		{
			name:     "master variant inward",
			playlist: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n" + privateSrv.URL + "/priv.m3u8\n",
		},
		{
			name:     "media segment inward",
			playlist: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n" + privateSrv.URL + "/seg.ts\n",
		},
		{
			name:     "EXT-X-KEY inward",
			playlist: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI=\"" + privateSrv.URL + "/key.bin\"\n#EXTINF:2.0,\nseg.ts\n",
		},
		{
			name:     "EXT-X-MAP inward",
			playlist: "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI=\"" + privateSrv.URL + "/init.mp4\"\n#EXTINF:2.0,\nseg.ts\n",
		},
		{
			name: "EXT-X-MEDIA audio inward",
			playlist: "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"en\",DEFAULT=YES,URI=\"" + privateSrv.URL + "/aud.m3u8\"\n" +
				"#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO=\"a\"\n" + pubSrv.URL + "/vid.m3u8\n",
		},
		{
			name: "EXT-X-MEDIA audio inward without ffmpeg",
			playlist: "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"en\",DEFAULT=YES,URI=\"" + privateSrv.URL + "/aud.m3u8\"\n" +
				"#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO=\"a\"\n" + pubSrv.URL + "/vid.m3u8\n",
			noFFmpeg: true,
		},
	}

	for _, tc := range hlsCases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.noFFmpeg {
				t.Setenv("PATH", t.TempDir())
			}
			privateHits.Store(0)
			publicHandler = func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/index.m3u8":
					w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
					io.WriteString(w, tc.playlist)
				case "/vid.m3u8":
					io.WriteString(w, "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg.ts\n")
				default:
					w.Write([]byte{0x47, 0x40, 0x00, 0x10})
				}
			}
			tuners := NewTuners(t.TempDir()+"/live", client, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now,
				func() Tuning { return DefaultTuning })
			t.Cleanup(tuners.Close)
			in := &Input{
				t:   tuners,
				dir: t.TempDir(),
			}
			in.changed = sync.NewCond(&in.mu)
			chainCtx, _ := withLocalityChain(context.Background(), nil)
			ctx, cancel := context.WithTimeout(chainCtx, 3*time.Second)
			defer cancel()
			// First request the public playlist so the shared chain records public origin.
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, pubSrv.URL+"/index.m3u8", nil)
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("fetch public playlist: %v", err)
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()

			sw := &segmentWriter{in: in}
			err = in.followHLS(ctx, resp.Request.URL, bytes.NewReader(body), sw)
			if !errors.Is(err, ErrRedirectInward) {
				t.Fatalf("%s: followHLS got err=%v, want ErrRedirectInward", tc.name, err)
			}
			if privateHits.Load() != 0 {
				t.Fatalf("%s: private server was hit %d times", tc.name, privateHits.Load())
			}
		})
	}

	// 3. Verify defaultIsPublicAddr classifies cloud metadata, RFC1918, CGNAT, and NAT64 as non-public.
	for _, s := range []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.5",
		"100.64.0.1", "100.100.100.200", "169.254.169.254",
		"::1", "fc00::1", "fd00:ec2::254", "fe80::1",
		"64:ff9b::192.168.1.5", "2002:c0a8:0105::1",
	} {
		if defaultIsPublicAddr(netip.MustParseAddr(s)) {
			t.Errorf("defaultIsPublicAddr(%s) = true, want false", s)
		}
	}
	if !defaultIsPublicAddr(netip.MustParseAddr("93.184.216.34")) {
		t.Error("defaultIsPublicAddr(93.184.216.34) = false, want true")
	}

	// 4. LAN->LAN redirect (private -> private) remains permitted.
	privateHits.Store(0)
	lanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, privateSrv.URL+"/ok", http.StatusFound)
	}))
	t.Cleanup(lanSrv.Close)
	lanCtx, _ := withLocalityChain(context.Background(), nil)
	lanReq, _ := http.NewRequestWithContext(lanCtx, http.MethodGet, lanSrv.URL+"/go", nil)
	lanResp, err := client.Do(lanReq)
	if err != nil {
		t.Fatalf("LAN->LAN redirect failed: %v", err)
	}
	lanResp.Body.Close()
	if privateHits.Load() != 1 {
		t.Fatalf("LAN->LAN redirect did not reach target: hits=%d", privateHits.Load())
	}
}

// DecodeLocatorHeaders must be deterministic across duplicate/alias keys, preserve pipes inside
// the URL itself (including EncodeLocatorHeaders round-trip), and keep valid headers even when
// an unrelated query parameter has malformed percent-encoding.
func TestDecodeLocatorHeadersDeterminismPipeURLAndMalformedParam(t *testing.T) {
	// 1. Determinism on duplicate/alias keys across 100 runs.
	dup := "https://tv.example/ch.m3u8|User-Agent=First&user-agent=Second&Referer=https://r1.example/&Referrer=https://r2.example/"
	wantURL, wantHdr := DecodeLocatorHeaders(dup)
	if wantURL != "https://tv.example/ch.m3u8" {
		t.Fatalf("url = %q", wantURL)
	}
	if wantHdr.UserAgent != "First" || wantHdr.Referer != "https://r1.example/" {
		t.Fatalf("unexpected left-to-right deterministic result: %+v", wantHdr)
	}
	for range 100 {
		u, h := DecodeLocatorHeaders(dup)
		if u != wantURL || h != wantHdr {
			t.Fatalf("non-deterministic DecodeLocatorHeaders: got (%q, %+v), want (%q, %+v)", u, h, wantURL, wantHdr)
		}
	}

	// 2. Pipe-in-URL round-trip with EncodeLocatorHeaders and bare pipe-in-URL without headers.
	pipeURL := "https://tv.example/live?token=a|b|c"
	hdr := StreamHeaders{UserAgent: "PorticoTest/1.0", Referer: "https://ref.example/play"}
	encoded := EncodeLocatorHeaders(pipeURL, hdr)
	gotURL, gotHdr := DecodeLocatorHeaders(encoded)
	if gotURL != pipeURL || gotHdr != hdr {
		t.Fatalf("pipe-in-URL round-trip failed: got (%q, %+v), want (%q, %+v)", gotURL, gotHdr, pipeURL, hdr)
	}
	bareURL, bareHdr := DecodeLocatorHeaders(pipeURL)
	if bareURL != pipeURL || bareHdr != (StreamHeaders{}) {
		t.Fatalf("bare pipe-in-URL was corrupted: got (%q, %+v)", bareURL, bareHdr)
	}

	// 3. Malformed %ZZ unrelated parameter must not discard valid User-Agent / Referer headers.
	partial := "https://tv.example/stream.ts|bad=%ZZ&User-Agent=ValidPlayer&other=%2&Referer=https://ok.example/"
	pURL, pHdr := DecodeLocatorHeaders(partial)
	if pURL != "https://tv.example/stream.ts" || pHdr.UserAgent != "ValidPlayer" || pHdr.Referer != "https://ok.example/" {
		t.Fatalf("malformed param dropped valid headers: got (%q, %+v)", pURL, pHdr)
	}
}
