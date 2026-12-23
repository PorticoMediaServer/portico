// Package strm reads what a `.strm` file names, for a library the owner switched `.strm`
// files on for. The server, not the app, fetches the target, on the home network or the
// internet; only this server-side reader fetches it, and decoders receive bytes
// through inputbridge, never these URLs. Apps are never given the address.
package strm

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server/internal/dialguard"
)

const PointerLimit = 8 << 10
const ProbeLimit = 16 << 20

const chunkSize = 8 << 20

// ReadTimeout bounds a probe range or an active stream read, never a player pause.
// Tests shorten this fixed production limit.
var ReadTimeout = 30 * time.Second

// These fixed errors are safe for an owner's problem line or a log. Never wrap a
// transport/decoder error: it may include a URL, redirect, token or response text.
var (
	ErrPointer        = errors.New("not a single HTTP or HTTPS URL")
	ErrRefused        = errors.New("refused redirect")
	ErrRedirectInward = fmt.Errorf("%w: internet source redirected to a private network", ErrRefused)
	ErrUnavailable    = errors.New("not reachable")
	ErrRedirects      = errors.New("too many redirects")
	ErrRange          = errors.New("not seekable")
	ErrLimit          = errors.New("target read limit exceeded")
	ErrMedia          = errors.New("not a media file")
)

func Parse(raw []byte) (string, error) {
	if len(raw) > PointerLimit || !utf8.Valid(raw) {
		return "", ErrPointer
	}
	text := strings.TrimSpace(strings.TrimPrefix(string(raw), "\ufeff"))
	if strings.ContainsAny(text, "\r\n\x00") {
		return "", ErrPointer
	}
	u, err := url.Parse(text)
	if err != nil || !allowedURL(u) {
		return "", ErrPointer
	}
	return u.String(), nil
}

// A name and password in the address (a NAS that asks for one) are sent as ffmpeg would.
func allowedURL(u *url.URL) bool {
	return u != nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.Fragment == "" && !strings.Contains(u.Hostname(), "%")
}

// Client has no proxy, cookies or shared credentials.
type Client struct {
	http          *http.Client
	guard         dialguard.Guard
	allowLoopback atomic.Bool
	// isPublic classifies a resolved peer address as public Internet vs private/local;
	// nil uses dialguard.IsPublic. Tests may override it to exercise public->LAN pivots locally.
	isPublic func(netip.AddrPort) bool
}

// ListensOn records the TCP port Portico itself serves on so .strm reads cannot call
// Portico's own API.
func (c *Client) ListensOn(port int) {
	c.guard.ListensOn(port)
	if c.http != nil {
		c.http.CloseIdleConnections()
	}
}

// AllowLoopbackForTest permits loopback destinations for local httptest-based tests while
// still blocking link-local, unspecified, multicast, and self-port addresses.
func (c *Client) AllowLoopbackForTest() { c.allowLoopback.Store(true) }

func (c *Client) addrIsPublic(ap netip.AddrPort) bool {
	if c.isPublic != nil {
		return c.isPublic(ap)
	}
	return dialguard.IsPublic(ap.Addr())
}

func (c *Client) control(network, address string, raw syscall.RawConn) error {
	return c.controlContext(context.Background(), network, address, raw)
}

func (c *Client) controlContext(ctx context.Context, network, address string, raw syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	if chain := dialguard.ChainFrom(ctx); chain != nil && chain.IsPublic() {
		if !c.addrIsPublic(ap) {
			return dialguard.ErrRedirectInward
		}
	}
	if c.allowLoopback.Load() && ap.Addr().Unmap().IsLoopback() {
		if port := c.guard.OwnPort(); port != 0 && int(ap.Port()) == port {
			return &dialguard.RefusedError{What: "Portico's own address"}
		}
		return nil
	}
	return c.guard.Control(network, address, raw)
}

func New() *Client {
	c := &Client{}
	c.http = &http.Client{Transport: c.transport(false), CheckRedirect: c.checkRedirect}
	return c
}

// transport makes connections checked against the address guard as each is opened. keep holds
// one open between requests. That is done for one File's requests alone, never for a client
// they share, and only until they first reach the public internet: the guard refuses the way
// back to a home address as a connection is opened, and never sees one that is used again.
func (c *Client) transport(keep bool) *http.Transport {
	var tr *http.Transport
	dialContext := func(ctx context.Context, network, address string) (net.Conn, error) {
		dialer := &net.Dialer{
			Timeout: 10 * time.Second,
			Control: func(netw, addr string, raw syscall.RawConn) error {
				return c.controlContext(ctx, netw, addr, raw)
			},
		}
		conn, err := dialer.DialContext(ctx, network, address)
		if err == nil {
			if chain := dialguard.ChainFrom(ctx); chain != nil {
				if ta, ok := conn.RemoteAddr().(*net.TCPAddr); ok {
					if ip, ok := netip.AddrFromSlice(ta.IP); ok && c.addrIsPublic(netip.AddrPortFrom(ip, uint16(ta.Port))) {
						if !chain.IsPublic() {
							chain.MarkPublic()
							tr.CloseIdleConnections()
						}
					}
				}
			}
		}
		return conn, err
	}
	tr = &http.Transport{Proxy: nil, DialContext: dialContext, DisableKeepAlives: !keep,
		MaxIdleConnsPerHost: 2, IdleConnTimeout: 30 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 15 * time.Second,
		MaxResponseHeaderBytes: 64 << 10, DisableCompression: true}
	return tr
}

func (c *Client) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 5 {
		return ErrRedirects
	}
	// An https address never goes on over plain http, where its name and password,
	// if it has them, would travel in the clear.
	if !allowedURL(req.URL) || via[len(via)-1].URL.Scheme == "https" && req.URL.Scheme != "https" {
		return ErrRefused
	}
	if chain := dialguard.ChainFrom(req.Context()); chain != nil && chain.IsPublic() {
		if ip, err := netip.ParseAddr(req.URL.Hostname()); err == nil {
			port := uint16(80)
			if req.URL.Scheme == "https" {
				port = 443
			}
			if p, err := strconv.Atoi(req.URL.Port()); err == nil && p > 0 && p <= 65535 {
				port = uint16(p)
			}
			if !c.addrIsPublic(netip.AddrPortFrom(ip, port)) {
				return ErrRedirectInward
			}
		}
	}
	req.Header.Del("Referer")
	return nil
}

// File holds one finite target, fetched by checked byte ranges. Size comes from
// validated Content-Range, not Content-Type or Content-Length. A probe still
// decides whether those bytes are media.
type File struct {
	client *Client
	// http keeps a connection to the target between this file's reads: a film is read in
	// thousands of pieces, and a new TLS connection for each is most of what a jump costs.
	http    *http.Client
	ctx     context.Context
	cancel  context.CancelFunc
	address string
	chain   *dialguard.Chain
	size    int64
	etag    string
	mu      sync.Mutex
	budget  int64 // -1 for playback
}

// Target is what a .strm names, as the server reads it: a File, or a Playlist.
type Target interface {
	io.ReaderAt
	io.Closer
	Size() int64
	LimitProbe()
}

func (c *Client) Open(ctx context.Context, address string) (Target, error) {
	u, err := url.Parse(address)
	if err != nil || !allowedURL(u) {
		return nil, ErrPointer
	}
	held, cancel := context.WithCancel(ctx)
	kept := &http.Client{Transport: c.transport(true), CheckRedirect: c.checkRedirect}
	f := &File{client: c, http: kept, ctx: held, cancel: cancel, address: address, chain: dialguard.NewChain(), budget: -1}
	resp, done, err := f.request(0, 0, false)
	if errors.Is(err, ErrRange) {
		// A playlist is often written as it is asked for, with no byte ranges.
		f.Close()
		return c.openPlaylist(ctx, address, f.chain)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	defer done()
	defer resp.Body.Close()
	f.size, err = contentRange(resp.Header.Get("Content-Range"), 0, 0, 0)
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 2))
	if err != nil || readErr != nil || len(raw) != 1 {
		f.Close()
		return nil, ErrRange
	}
	if tag := resp.Header.Get("ETag"); tag != "" && !strings.HasPrefix(tag, "W/") {
		f.etag = tag
	}
	prefix := make([]byte, min(f.size, 512))
	if _, err := f.ReadAt(prefix, 0); err != nil {
		f.Close()
		return nil, ErrUnavailable
	}
	prefix = bytes.TrimSpace(bytes.TrimPrefix(prefix, []byte("\xef\xbb\xbf")))
	if bytes.HasPrefix(prefix, []byte("#EXTM3U")) {
		f.Close()
		return c.openPlaylist(ctx, address, f.chain)
	}
	if bytes.HasPrefix(prefix, []byte("<MPD")) || bytes.HasPrefix(prefix, []byte("<?xml")) && bytes.Contains(prefix, []byte("<MPD")) {
		f.Close()
		return nil, ErrRange
	}
	return f, nil
}

func (f *File) Size() int64 { return f.size }

// Version names the target's present content by the validator its server gives it, and is
// empty when it gives none.
func (f *File) Version() string {
	if f.etag == "" {
		return ""
	}
	return strconv.FormatInt(f.size, 10) + " " + f.etag
}

func (f *File) Close() error {
	f.cancel()
	f.http.CloseIdleConnections()
	return nil
}
func (f *File) LimitProbe() { f.mu.Lock(); f.budget = ProbeLimit - 1 - min(f.size, 512); f.mu.Unlock() }

func (f *File) request(start, end int64, streaming bool) (*http.Response, context.CancelFunc, error) {
	var ctx context.Context
	var cancel context.CancelFunc
	if streaming {
		ctx, cancel = context.WithCancel(f.ctx)
	} else {
		ctx, cancel = context.WithTimeout(f.ctx, ReadTimeout)
	}
	reqCtx := dialguard.WithChain(ctx, f.chain, f.client.addrIsPublic)
	req, err := http.NewRequestWithContext(reqCtx, "GET", f.address, nil)
	if err != nil {
		cancel()
		return nil, nil, ErrPointer
	}
	req.Header.Set("Range", "bytes="+strconv.FormatInt(start, 10)+"-"+strconv.FormatInt(end, 10))
	if f.etag != "" {
		req.Header.Set("If-Match", f.etag)
	}
	resp, err := f.client.do(f.http, req)
	if err != nil {
		cancel()
		return nil, nil, err
	}
	if resp.StatusCode != http.StatusPartialContent || resp.Header.Get("Content-Encoding") != "" {
		resp.Body.Close()
		cancel()
		if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent && resp.StatusCode != http.StatusRequestedRangeNotSatisfiable {
			return nil, nil, ErrUnavailable
		}
		return nil, nil, ErrRange
	}
	if f.size > 0 {
		if _, err = contentRange(resp.Header.Get("Content-Range"), start, end, f.size); err != nil {
			resp.Body.Close()
			cancel()
			return nil, nil, ErrRange
		}
		if f.etag != "" && resp.Header.Get("ETag") != f.etag {
			resp.Body.Close()
			cancel()
			return nil, nil, ErrUnavailable
		}
	}
	return resp, cancel, nil
}

// do sends a request and answers a failure with one of the fixed errors.
func (c *Client) do(client *http.Client, req *http.Request) (*http.Response, error) {
	if dialguard.ChainFrom(req.Context()) == nil {
		req = req.WithContext(dialguard.WithChain(req.Context(), dialguard.NewChain(), c.addrIsPublic))
	}
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, dialguard.ErrRedirectInward) || errors.Is(err, ErrRedirectInward) {
			return nil, ErrRedirectInward
		}
		if errors.Is(err, dialguard.ErrForbidden) {
			return nil, ErrRefused
		}
		for _, safe := range []error{ErrRefused, ErrRedirects} {
			if errors.Is(err, safe) {
				return nil, safe
			}
		}
		return nil, ErrUnavailable
	}
	return resp, nil
}

func contentRange(value string, start, end, size int64) (int64, error) {
	prefix := "bytes " + strconv.FormatInt(start, 10) + "-" + strconv.FormatInt(end, 10) + "/"
	text, ok := strings.CutPrefix(value, prefix)
	total, err := strconv.ParseInt(text, 10, 64)
	if !ok || err != nil || total <= end || size > 0 && total != size {
		return 0, ErrRange
	}
	return total, nil
}

func (f *File) ReadAt(p []byte, off int64) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if off < 0 {
		return 0, ErrRange
	}
	if off >= f.size {
		return 0, io.EOF
	}
	want := min(int64(len(p)), f.size-off)
	f.mu.Lock()
	if f.budget >= 0 {
		if want > f.budget {
			f.mu.Unlock()
			return 0, ErrLimit
		}
		f.budget -= want
	}
	f.mu.Unlock()
	resp, done, err := f.request(off, off+want-1, false)
	if err != nil {
		return 0, err
	}
	defer done()
	defer resp.Body.Close()
	n, err := io.ReadFull(resp.Body, p[:want])
	if err != nil {
		return n, ErrUnavailable
	}
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

// Stream times only active reads from the source: a paused player does not
// spend its timeout. The remote reader requests the next bounded chunk at EOF.
func (f *File) Stream(off int64) (io.ReadCloser, error) {
	if off < 0 || off >= f.size {
		return io.NopCloser(bytes.NewReader(nil)), nil
	}
	end := off + min(int64(chunkSize), f.size-off) - 1
	resp, cancel, err := f.request(off, end, true)
	if err != nil {
		return nil, err
	}
	return &body{Reader: io.LimitReader(resp.Body, end-off+1), remaining: end - off + 1, cancel: cancel, close: func() error { cancel(); return resp.Body.Close() }}, nil
}

type body struct {
	cancel    context.CancelFunc
	remaining int64
	io.Reader
	close func() error
}

func (b *body) Read(p []byte) (int, error) {
	timer := time.AfterFunc(ReadTimeout, b.cancel)
	defer timer.Stop()
	n, err := b.Reader.Read(p)
	b.remaining -= int64(n)
	if err != nil && (err != io.EOF || b.remaining > 0) {
		err = ErrUnavailable
	}
	return n, err
}

func (b *body) Close() error { return b.close() }

// Pointer reads only the small regular file already opened by its library source.
func Pointer(file io.ReaderAt, size int64) (string, error) {
	if size <= 0 || size > PointerLimit {
		return "", ErrPointer
	}
	raw := make([]byte, size)
	n, err := file.ReadAt(raw, 0)
	if err != nil && !(err == io.EOF && n == len(raw)) {
		return "", ErrUnavailable
	}
	return Parse(raw)
}
