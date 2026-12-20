package remote

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
	"weak"
)

var (
	webdavTransportsMu sync.Mutex
	webdavTransports   []weak.Pointer[http.Transport]
)

func trackWebDAVTransport(t *http.Transport) {
	webdavTransportsMu.Lock()
	defer webdavTransportsMu.Unlock()
	kept := webdavTransports[:0]
	for _, p := range webdavTransports {
		if p.Value() != nil {
			kept = append(kept, p)
		}
	}
	webdavTransports = append(kept, weak.Make(t))
}

func closeIdleWebDAVTransports() {
	webdavTransportsMu.Lock()
	kept := webdavTransports[:0]
	live := make([]*http.Transport, 0, len(webdavTransports))
	for _, p := range webdavTransports {
		if t := p.Value(); t != nil {
			kept = append(kept, p)
			live = append(live, t)
		}
	}
	webdavTransports = kept
	webdavTransportsMu.Unlock()
	for _, t := range live {
		t.CloseIdleConnections()
	}
}

// ErrSignIn says the source refused its user name and password, or its key: its page says
// "Needs its sign-in again".
var ErrSignIn = errors.New("the remote source refused its sign-in")

// ErrNoRanges says the source answers a request for part of a file with the whole file, so
// Portico cannot read it the way it reads remote files.
var ErrNoRanges = errors.New("the remote source cannot send part of a file")

// WebDAV is a folder on a WebDAV server: a NAS, a debrid service, rclone serving a remote.
type WebDAV struct {
	base           *url.URL // the address the owner gave, its path ending in a slash
	user, password string
	client         *http.Client
}

// NewWebDAV reaches the WebDAV address with a user name and password, either of which may
// be empty. Over http:// the password travels as it is typed, which is what a WebDAV
// server on a home network expects; the owner chooses the address.
func NewWebDAV(address, user, password string) (*WebDAV, error) {
	base, err := url.Parse(strings.TrimSpace(address))
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Host == "" || base.User != nil || base.RawQuery != "" || base.Fragment != "" {
		return nil, errors.New("a WebDAV address starts with http:// or https:// and has no user name, query or # in it")
	}
	if kind, _ := textKind(base.Hostname()); kind == linkLocalAddress {
		return nil, ErrAddressRefused
	}
	if !strings.HasSuffix(base.Path, "/") {
		base.Path += "/"
	}
	base.RawPath = ""
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = 30 * time.Second
	// What a name resolves to is checked as it is dialed, every time, for the request dialing.
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		dialer := net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second, Control: dialControl(ctx)}
		return dialer.DialContext(ctx, network, address)
	}
	trackWebDAVTransport(transport)
	client := &http.Client{Transport: transport, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		// A debrid service sends a file's bytes from another host. The password never goes
		// to it (Go drops it when the host changes), and never over http after https.
		if len(via) >= 10 {
			return errors.New("too many redirects")
		}
		if req.URL.Scheme != "https" && via[0].URL.Scheme == "https" {
			return errors.New("the WebDAV server redirected from https to http")
		}
		from := make([]*url.URL, len(via))
		for i, v := range via {
			from[i] = v.URL
		}
		return checkRedirect(req.URL, from, req.Context())
	}}
	return &WebDAV{base: base, user: user, password: password, client: client}, nil
}

// Close closes idle HTTP connections held by this WebDAV client.
func (w *WebDAV) Close() error {
	w.client.CloseIdleConnections()
	return nil
}

// at is the address of a path within the source. A path is relative to the address the
// owner gave and cannot climb out of it.
func (w *WebDAV) at(p string, dir bool) (*url.URL, error) {
	p = strings.Trim(p, "/")
	if p != "" && (path.Clean(p) != p || p == ".." || strings.HasPrefix(p, "../") || strings.ContainsRune(p, 0)) {
		return nil, fmt.Errorf("%q is not a path inside the source", p)
	}
	u := *w.base
	u.Path += p
	if dir && p != "" {
		u.Path += "/"
	}
	return &u, nil
}

func (w *WebDAV) request(ctx context.Context, method string, u *url.URL, body string, header http.Header) (*http.Response, error) {
	req, err := http.NewRequestWithContext(withChain(ctx), method, u.String(), strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	for k, v := range header {
		req.Header[k] = v
	}
	if w.user != "" || w.password != "" {
		req.SetBasicAuth(w.user, w.password)
	}
	resp, err := w.client.Do(req)
	if err != nil {
		return nil, err
	}
	if err := statusError(resp); err != nil {
		resp.Body.Close()
		return nil, err
	}
	return resp, nil
}

// statusError turns an answer that is not a success into an error the rest of the server
// acts on: a slow-down, a refused sign-in, or a plain failure.
func statusError(resp *http.Response) error {
	switch code := resp.StatusCode; {
	case code < 300:
		return nil
	case code == http.StatusTooManyRequests || code == http.StatusServiceUnavailable && resp.Header.Get("Retry-After") != "":
		return &SlowDown{After: retryAfter(resp.Header.Get("Retry-After"))}
	case code == http.StatusUnauthorized || code == http.StatusForbidden:
		return ErrSignIn
	case code == http.StatusPreconditionFailed:
		// Only reads of an open file are conditional: the file is not the one opened.
		return ErrChanged
	case code == http.StatusRequestedRangeNotSatisfiable && strings.TrimSpace(resp.Header.Get("Content-Range")) == "bytes */0":
		// The first byte of an empty file: there is none to send.
		return errEmpty
	default:
		return fmt.Errorf("the remote source answered %s", resp.Status)
	}
}

// retryAfter reads a Retry-After header, in seconds or as a date, or 0 when it names no time.
func retryAfter(v string) time.Duration {
	if s, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && s > 0 {
		return time.Duration(s) * time.Second
	}
	if at, err := http.ParseTime(v); err == nil {
		return max(time.Until(at), 0)
	}
	return 0
}

const propfind = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop>` +
	`<d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>`

// maxListing bounds one folder's listing: about 100,000 files.
const maxListing = 64 << 20

type multistatus struct {
	Responses []struct {
		Href      string `xml:"DAV: href"`
		Propstats []struct {
			Status string `xml:"DAV: status"`
			Prop   struct {
				Collection *struct{} `xml:"DAV: resourcetype>collection"`
				Length     string    `xml:"DAV: getcontentlength"`
				Modified   string    `xml:"DAV: getlastmodified"`
			} `xml:"DAV: prop"`
		} `xml:"DAV: propstat"`
	} `xml:"DAV: response"`
}

// List asks for one folder with one PROPFIND of depth 1.
func (w *WebDAV) List(ctx context.Context, dir string) ([]Entry, error) {
	u, err := w.at(dir, true)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	resp, err := w.request(ctx, "PROPFIND", u, propfind, http.Header{"Depth": {"1"}, "Content-Type": {"application/xml; charset=utf-8"}})
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusMultiStatus {
		return nil, fmt.Errorf("the WebDAV server answered a folder listing with %s", resp.Status)
	}
	limited := &io.LimitedReader{R: resp.Body, N: maxListing + 1}
	var listing multistatus
	if err := xml.NewDecoder(limited).Decode(&listing); err != nil || limited.N <= 0 {
		if limited.N <= 0 {
			return nil, fmt.Errorf("%w: a folder holds more than Portico lists at once; choose folders inside it", ErrNeedsAttention)
		}
		return nil, errors.New("the WebDAV server's folder listing could not be read")
	}
	folder := strings.TrimSuffix(u.Path, "/")
	out := make([]Entry, 0, len(listing.Responses))
	for _, r := range listing.Responses {
		href, err := url.Parse(r.Href)
		if err != nil {
			return nil, errors.New("the WebDAV server's folder listing could not be read")
		}
		// An href is a path on the server, or a whole address on it. It is split before it is
		// decoded, so an encoded slash stays inside the name, where SafeName drops it.
		escaped := strings.TrimSuffix(href.EscapedPath(), "/")
		rawParent, rawName := path.Split(escaped)
		parent, err1 := url.PathUnescape(strings.TrimSuffix(rawParent, "/"))
		name, err2 := url.PathUnescape(rawName)
		if err1 != nil || err2 != nil {
			return nil, errors.New("the WebDAV server's folder listing could not be read")
		}
		if parent+"/"+name == folder || parent == "" && name == folder {
			continue
		}
		if parent != folder {
			// Not something in this folder: the listing is not the one asked for.
			return nil, errors.New("the WebDAV server listed something outside the folder")
		}
		if !SafeName(name) {
			continue
		}
		entry, found := Entry{Name: name}, false
		for _, p := range r.Propstats {
			if !strings.Contains(p.Status, " 200") {
				continue
			}
			found = true
			entry.Dir = entry.Dir || p.Prop.Collection != nil
			if n, err := strconv.ParseInt(strings.TrimSpace(p.Prop.Length), 10, 64); err == nil && n >= 0 {
				entry.Size = n
			}
			if t, err := http.ParseTime(strings.TrimSpace(p.Prop.Modified)); err == nil {
				entry.ModifiedNS = t.UnixNano()
			}
		}
		if found {
			out = append(out, entry)
		}
	}
	return out, nil
}

// Open learns the file's size by asking for its first byte, which also shows the server
// sends parts of files.
func (w *WebDAV) Open(ctx context.Context, p string) (File, error) {
	u, err := w.at(p, false)
	if err != nil {
		return nil, err
	}
	resp, err := w.request(ctx, http.MethodGet, u, "", http.Header{"Range": {"bytes=0-0"}})
	if errors.Is(err, errEmpty) {
		// An empty file (a download that failed, say) is read as one, not as a server that
		// cannot send parts of files. Some servers answer its first byte with 416.
		return &davFile{w: w, u: u, ctx: ctx}, nil
	}
	if err != nil {
		return nil, err
	}
	resp.Body.Close()
	if resp.StatusCode == http.StatusOK && resp.ContentLength == 0 {
		// Go's servers (rclone among them) answer a range of an empty file with all of it.
		return &davFile{w: w, u: u, ctx: ctx}, nil
	}
	size, ok := rangeTotal(resp)
	if !ok {
		return nil, ErrNoRanges
	}
	f := &davFile{w: w, u: u, size: size, ctx: ctx, modified: resp.Header.Get("Last-Modified")}
	if etag := resp.Header.Get("ETag"); etag != "" && !strings.HasPrefix(etag, "W/") {
		f.etag = etag
	}
	return f, nil
}

// ErrChanged says a file was replaced at the source since it was opened: what is read now
// would not be the file whose first parts were read before.
var ErrChanged = errors.New("the file changed at the remote source")

// errEmpty says the file asked for has no bytes at all.
var errEmpty = errors.New("the file is empty")

// rangeTotal reads the whole size from a 206 answer's Content-Range.
func rangeTotal(resp *http.Response) (int64, bool) {
	if resp.StatusCode != http.StatusPartialContent {
		return 0, false
	}
	_, total, ok := strings.Cut(resp.Header.Get("Content-Range"), "/")
	n, err := strconv.ParseInt(total, 10, 64)
	return n, ok && err == nil && n >= 0
}

// davFile is an open file. Like a throttled file it lives as long as the work that opened
// it, so its reads end with that work.
//
// Every read is tied to the version of the file that was opened: a server's strong ETag is
// sent as If-Match, or else its Last-Modified as If-Unmodified-Since, and the answer's own
// marker and size are checked too, for a server that ignores the condition. A server that
// gives neither marker is held to the size alone, so a file replaced by one of exactly the
// same size cannot be told apart there.
type davFile struct {
	w              *WebDAV
	u              *url.URL
	size           int64
	ctx            context.Context
	etag, modified string // as the server gave them when the file was opened; "" for none
}

func (f *davFile) Size() int64  { return f.size }
func (f *davFile) Close() error { return nil }

// ReadAt is one ranged GET.
func (f *davFile) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		return 0, errors.New("negative offset")
	}
	if off >= f.size || len(p) == 0 {
		return 0, io.EOF
	}
	want := min(int64(len(p)), f.size-off)
	body, err := f.get(off, want)
	if err != nil {
		return 0, err
	}
	defer body.Close()
	n, err := io.ReadFull(body, p[:want])
	if err == nil && want < int64(len(p)) {
		err = io.EOF
	}
	return n, err
}

// Stream is one GET for everything from off.
func (f *davFile) Stream(off int64) (io.ReadCloser, error) {
	if off < 0 {
		return nil, errors.New("negative offset")
	}
	if off >= f.size {
		return io.NopCloser(strings.NewReader("")), nil
	}
	return f.get(off, 0)
}

// get opens length bytes from off, or everything from off when length is 0. It is one
// request; the caller reads and closes the body.
func (f *davFile) get(off, length int64) (io.ReadCloser, error) {
	spec := fmt.Sprintf("bytes=%d-", off)
	if length > 0 {
		spec += strconv.FormatInt(off+length-1, 10)
	}
	header := http.Header{"Range": {spec}}
	switch {
	case f.etag != "":
		header.Set("If-Match", f.etag)
	case f.modified != "":
		header.Set("If-Unmodified-Since", f.modified)
	}
	ctx, cancel := context.WithCancel(f.ctx)
	resp, err := f.w.request(ctx, http.MethodGet, f.u, "", header)
	if err != nil {
		cancel()
		return nil, err
	}
	if resp.StatusCode != http.StatusPartialContent || !strings.HasPrefix(resp.Header.Get("Content-Range"), fmt.Sprintf("bytes %d-", off)) {
		resp.Body.Close()
		cancel()
		return nil, ErrNoRanges
	}
	total, _ := rangeTotal(resp)
	if total != f.size || f.etag != "" && resp.Header.Get("ETag") != f.etag ||
		f.etag == "" && f.modified != "" && resp.Header.Get("Last-Modified") != f.modified {
		resp.Body.Close()
		cancel()
		return nil, ErrChanged
	}
	return &stallLimited{body: resp.Body, cancel: cancel}, nil
}

// ReadStall is how long one read of a file's bytes may wait for the server to send more
// before the request is dropped. Without it a server that stops mid-file holds a scan for as
// long as the scan lives. A player that pauses is not waiting inside a read, so it is not cut.
var ReadStall = 2 * time.Minute

// ErrStalled says the server stopped sending a file's bytes.
var ErrStalled = errors.New("the remote source stopped sending the file")

type stallLimited struct {
	body   io.ReadCloser
	cancel context.CancelFunc
}

func (s *stallLimited) Read(p []byte) (int, error) {
	timer := time.AfterFunc(ReadStall, s.cancel)
	n, err := s.body.Read(p)
	if !timer.Stop() && err != nil {
		err = ErrStalled
	}
	return n, err
}

func (s *stallLimited) Close() error {
	s.cancel()
	return s.body.Close()
}
