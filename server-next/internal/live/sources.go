package live

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/artwork"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
	"github.com/PorticoMediaServer/portico/server-next/internal/secrets"
	"github.com/PorticoMediaServer/portico/server-next/internal/settings"
)

// LiveSourceConfig is a source's settings, stored as JSON. The sign-in is never in it.
type LiveSourceConfig struct {
	// PlaylistURL is a playlist's address; Uploaded says the owner sent the playlist itself.
	PlaylistURL string `json:"playlistUrl,omitempty"`
	Uploaded    bool   `json:"uploaded,omitempty"`
	// GuideURL is listings by address; GuideUploaded says the owner sent the guide itself.
	GuideURL      string `json:"guideUrl,omitempty"`
	GuideUploaded bool   `json:"guideUploaded,omitempty"`
	// ServerURL is an Xtream provider's address, TunerURL an HDHomeRun's.
	ServerURL string `json:"serverUrl,omitempty"`
	TunerURL  string `json:"tunerUrl,omitempty"`
	// GuideSource chooses another saved source for listings; empty uses this source or the automatic guide.
	GuideSource string `json:"guideSource,omitempty"`
	// RefreshHours is how often the guide is refreshed: 6 unless set, 1 to 168.
	RefreshHours int `json:"refreshHours,omitempty"`
	// Groups and Channels are what comes in: none named is everything.
	Groups   []string `json:"groups,omitempty"`
	Channels []string `json:"channels,omitempty"`
	// Numbering is source (as the source sends them) or sequential from FirstNumber.
	Numbering   string `json:"numbering,omitempty"`
	FirstNumber int    `json:"firstNumber,omitempty"`
	// UserAgent and Referer are optional per-source HTTP headers sent when fetching streams.
	UserAgent string `json:"userAgent,omitempty"`
	Referer   string `json:"referer,omitempty"`
	// TunerCountManual records that the owner manually set tunerCount, so HDHomeRun/Xtream
	// refreshes preserve their chosen cap instead of overwriting it.
	TunerCountManual bool `json:"tunerCountManual,omitempty"`
}

// LiveSignIn is an Xtream sign-in. It is stored sealed and never shown again.
type LiveSignIn struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// Source states, in the words a source's row shows.
const (
	StateNew      = "new" // waiting for its first refresh
	StateUpToDate = "up_to_date"
	StateTrouble  = "trouble"     // the last refresh failed; the guide shown is older
	StateBroken   = "not_working" // no refresh has ever worked
	StateSignIn   = "needs_sign_in"
)

// Limits on what is read from a source.
const (
	maxPlaylistBytes = 256 << 20
	maxListBytes     = 32 << 20 // a provider's or tuner's channel list, read whole: 50,000 channels is about 25 MB
	maxGuideBytes    = 2 << 30
	retryAfter       = 30 * time.Minute
)

// Service refreshes sources in the background and answers previews.
type Service struct {
	pictures      *artwork.Store
	Settings      *settings.Settings
	db            *db.DB
	log           *slog.Logger
	now           func() time.Time
	dir           string // where uploaded playlists and guides are kept
	client        *http.Client
	streamClient  *http.Client
	guard         dialguard.Guard
	allowLoopback atomic.Bool
	box           *secrets.Box
	wake          chan struct{}
	mu            sync.Mutex
	tried         map[int64]time.Time // when each source was last tried, so a failing one waits
	running       map[int64]chan struct{}

	logoFailures map[string]map[string]time.Time // source public id -> URL -> last failure; memory only
}

// New makes the service. dataDir is the folder beside the database: sign-ins are sealed with
// the key file kept there, so a copy of the database alone opens none of them.
func New(d *db.DB, log *slog.Logger, now func() time.Time, dataDir string) (*Service, error) {
	box, err := secrets.Open(dataDir)
	if err != nil {
		return nil, err
	}
	s := &Service{pictures: artwork.New(dataDir), db: d, log: log, now: now, dir: filepath.Join(dataDir, "live"), box: box,
		wake: make(chan struct{}, 1), tried: map[int64]time.Time{}, running: map[int64]chan struct{}{}}
	s.client = newClient(10*time.Minute, s.control)
	s.streamClient = streamClientWith(s.control)
	return s, nil
}

// ListensOn records the port Portico itself serves on so Live TV source fetches cannot call
// Portico's own API. Idle keep-alive connections are closed so existing pooled sockets cannot
// bypass the updated dial-time guard.
func (s *Service) ListensOn(port int) {
	s.guard.ListensOn(port)
	if s.client != nil {
		s.client.CloseIdleConnections()
	}
	if s.streamClient != nil {
		s.streamClient.CloseIdleConnections()
	}
}

// AllowLoopbackForTest permits loopback destinations for local httptest-based tests while
// still blocking link-local, unspecified, multicast, and self-port addresses.
func (s *Service) AllowLoopbackForTest() { s.allowLoopback.Store(true) }

func (s *Service) control(network, address string, c syscall.RawConn) error {
	if s.allowLoopback.Load() {
		if ap, err := netip.ParseAddrPort(address); err == nil && ap.Addr().Unmap().IsLoopback() {
			if port := s.guard.OwnPort(); port != 0 && int(ap.Port()) == port {
				return &dialguard.RefusedError{What: "Portico's own address"}
			}
			return nil
		}
	}
	return s.guard.Control(network, address, c)
}

// Client is the HTTP client sources are read with; tuners read streams with it too.
func (s *Service) Client() *http.Client { return s.client }

// StreamClient returns a stream HTTP client protected by this service's dial guard.
func (s *Service) StreamClient() *http.Client { return s.streamClient }

// SetClient replaces the HTTP client, for tests that answer from fake servers.
func (s *Service) SetClient(c *http.Client) { s.client = c }

// checkRedirect enforces the outbound redirect policy shared by source fetches, logos,
// and live streams: at most 5 redirects, only http/https schemes, no HTTPS->HTTP
// downgrade (so credentials embedded in Xtream/IPTV URLs never travel in cleartext),
// and no public->private/local SSRF pivot (ErrRedirectInward).
func checkRedirect(r *http.Request, via []*http.Request) error {
	switch {
	case len(via) >= 5:
		return errors.New("too many redirects")
	case r.URL.Scheme != "http" && r.URL.Scheme != "https", via[0].URL.Scheme == "https" && r.URL.Scheme == "http":
		return errors.New("a redirect to a less safe address")
	}
	if viaWentPublic(r.Context(), via) {
		if err := checkHostPublic(r.Context(), r.URL.Hostname(), chainFromContext(r.Context()) == nil); err != nil {
			return err
		}
	}
	return nil
}

// newClient reads what sources send. A redirect may not leave http and https, nor go from
// https to plain http, where an address carrying a sign-in would travel in clear.
// Every TCP dial passes through control (dialguard), blocking loopback, link-local,
// unspecified, multicast, and Portico's own port while permitting RFC1918 LAN devices.
func newClient(timeout time.Duration, control func(network, address string, c syscall.RawConn) error) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = localityDialContext(10*time.Second, 30*time.Second, control)
	return &http.Client{Timeout: timeout, Transport: transport, CheckRedirect: checkRedirect}
}

// Seal seals a source's sign-in for storing, bound to that source, so it can be opened only
// for it. Nothing ever shows it to an app or writes it to the log.
func (s *Service) Seal(sourceID string, in LiveSignIn) []byte {
	raw, _ := json.Marshal(in)
	return s.box.Seal("live-source:"+sourceID, raw)
}

// SignIn opens a source's sign-in, to read the source or to tune one of its channels.
func (s *Service) SignIn(sourceID string, sealed []byte) (LiveSignIn, error) {
	var in LiveSignIn
	raw, err := s.box.Open("live-source:"+sourceID, sealed)
	if err != nil {
		return in, ErrSignIn
	}
	return in, json.Unmarshal(raw, &in)
}

// StreamHeaders carries optional per-source or per-channel HTTP headers for live streams.
type StreamHeaders struct {
	UserAgent string
	Referer   string
}

// ValidStreamHeaderValue reports whether v is safe to place in an outbound HTTP header value
// (no CR/LF or ASCII control characters, at most 512 bytes).
func ValidStreamHeaderValue(v string) bool {
	if len(v) > 512 {
		return false
	}
	for i := 0; i < len(v); i++ {
		if v[i] < 0x20 || v[i] == 0x7f {
			return false
		}
	}
	return true
}

func cleanStreamHeader(v string) string {
	v = strings.TrimSpace(v)
	if !ValidStreamHeaderValue(v) {
		return ""
	}
	return v
}

// EncodeLocatorHeaders attaches optional per-channel HTTP headers (from #EXTVLCOPT or
// Kodi-style pipe options) to a stream locator without altering plain URLs.
func EncodeLocatorHeaders(rawURL string, h StreamHeaders) string {
	h.UserAgent = cleanStreamHeader(h.UserAgent)
	h.Referer = cleanStreamHeader(h.Referer)
	if h.UserAgent == "" && h.Referer == "" {
		return rawURL
	}
	v := url.Values{}
	if h.UserAgent != "" {
		v.Set("User-Agent", h.UserAgent)
	}
	if h.Referer != "" {
		v.Set("Referer", h.Referer)
	}
	return rawURL + "|" + v.Encode()
}

// DecodeLocatorHeaders splits optional pipe-delimited HTTP headers from a stream locator.
// It splits on the final pipe so URLs containing '|' stay intact, parses options left-to-right
// deterministically, and skips malformed query parameters without dropping valid headers.
func DecodeLocatorHeaders(locator string) (string, StreamHeaders) {
	idx := strings.LastIndexByte(locator, '|')
	if idx < 0 {
		return locator, StreamHeaders{}
	}
	base, rawOpts := locator[:idx], locator[idx+1:]
	var h StreamHeaders
	sawHeaderKey := false
	for _, part := range strings.Split(rawOpts, "&") {
		if part == "" {
			continue
		}
		rawKey, rawVal, hasEq := strings.Cut(part, "=")
		if !hasEq {
			continue
		}
		key, err := url.QueryUnescape(rawKey)
		if err != nil {
			continue
		}
		key = strings.ToLower(strings.TrimSpace(key))
		if key != "user-agent" && key != "referer" && key != "referrer" {
			continue
		}
		sawHeaderKey = true
		val, err := url.QueryUnescape(rawVal)
		if err != nil {
			continue
		}
		cleaned := cleanStreamHeader(val)
		switch key {
		case "user-agent":
			if cleaned != "" && h.UserAgent == "" {
				h.UserAgent = cleaned
			}
		case "referer", "referrer":
			if cleaned != "" && h.Referer == "" {
				h.Referer = cleaned
			}
		}
	}
	if !sawHeaderKey {
		return locator, StreamHeaders{}
	}
	return strings.TrimSpace(base), h
}

// StreamAddress is where a channel's stream is read from. A source that signs in keeps no
// address in its channels, only the stream's id ("xtream:<id>"); the address, with the
// sign-in in it as the provider wants, is made here in memory each time a channel is tuned.
func StreamAddress(kind string, cfg LiveSourceConfig, signIn LiveSignIn, locator string) (string, error) {
	addr, _, err := StreamAddressWithHeaders(kind, cfg, signIn, locator)
	return addr, err
}

// StreamAddressWithHeaders resolves the stream URL and effective HTTP headers (per-channel
// headers falling back to source-level config headers).
func StreamAddressWithHeaders(kind string, cfg LiveSourceConfig, signIn LiveSignIn, locator string) (string, StreamHeaders, error) {
	base, chHeaders := DecodeLocatorHeaders(locator)
	h := StreamHeaders{
		UserAgent: chHeaders.UserAgent,
		Referer:   chHeaders.Referer,
	}
	if h.UserAgent == "" {
		h.UserAgent = cleanStreamHeader(cfg.UserAgent)
	}
	if h.Referer == "" {
		h.Referer = cleanStreamHeader(cfg.Referer)
	}
	id, ok := strings.CutPrefix(base, "xtream:")
	if kind != "xtream" || !ok {
		return base, h, nil
	}
	u, err := url.Parse(cfg.ServerURL)
	if err != nil || signIn.Username == "" {
		return "", StreamHeaders{}, ErrSignIn
	}
	u.Path = strings.TrimSuffix(u.Path, "/") + "/live/" + url.PathEscape(signIn.Username) + "/" + url.PathEscape(signIn.Password) + "/" + url.PathEscape(id) + ".ts"
	return u.String(), h, nil
}

// SameServer says whether two addresses reach the same scheme, host and port: a stored
// sign-in is sent only there.
func SameServer(a, b string) bool {
	ua, errA := url.Parse(a)
	ub, errB := url.Parse(b)
	return errA == nil && errB == nil && ua.Scheme == ub.Scheme && ua.Host == ub.Host
}

// Masked shows an address with its query values hidden: a provider's playlist address often
// carries the sign-in there.
func Masked(address string) string {
	u, err := url.Parse(address)
	if err != nil || u.RawQuery == "" {
		return address
	}
	q := u.Query()
	for k := range q {
		q.Set(k, "…")
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// streamKey names a channel sent without a guide id by a hash of its name and its stream's
// host and path, which may hold a sign-in and so never appear themselves.
func streamKey(name string) string {
	sum := sha256.Sum256([]byte(name))
	return "stream:" + hex.EncodeToString(sum[:8])
}

// UploadPath is where a source's uploaded playlist or guide is kept.
func (s *Service) UploadPath(sourceID, what string) string {
	return filepath.Join(s.dir, sourceID+"-"+what)
}

// DecodeUpload turns an uploaded playlist or guide payload into raw bytes. It accepts
// plain text, raw gzip bytes, data:...;base64,... URIs, or raw base64-encoded gzip (H4sI...).
func DecodeUpload(text string) []byte {
	trimmed := strings.TrimSpace(text)
	if strings.HasPrefix(trimmed, "data:") {
		if meta, body, ok := strings.Cut(trimmed, ","); ok && strings.Contains(strings.ToLower(meta), ";base64") {
			if decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(body)); err == nil {
				return decoded
			}
		}
	}
	// Base64 of gzip magic bytes (0x1f 0x8b 0x08) always starts with "H4sI".
	if strings.HasPrefix(trimmed, "H4sI") {
		if decoded, err := base64.StdEncoding.DecodeString(trimmed); err == nil && len(decoded) >= 2 && decoded[0] == 0x1f && decoded[1] == 0x8b {
			return decoded
		}
	}
	return []byte(text)
}

// maybeGunzip wraps r with a gzip.Reader when the first two bytes are the gzip magic
// header (0x1f 0x8b), enforcing limit on uncompressed bytes.
func maybeGunzip(r io.Reader, limit int64) (io.ReadCloser, error) {
	br := bufio.NewReader(r)
	if magic, _ := br.Peek(2); len(magic) == 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		z, err := gzip.NewReader(br)
		if err != nil {
			return nil, fmt.Errorf("the file could not be unpacked")
		}
		return struct {
			io.Reader
			io.Closer
		}{io.LimitReader(z, limit), z}, nil
	}
	return io.NopCloser(io.LimitReader(br, limit)), nil
}

// SaveUpload keeps an uploaded playlist or guide for a source, replacing any before.
func (s *Service) SaveUpload(sourceID, what, text string) error {
	return s.SaveUploadBytes(sourceID, what, DecodeUpload(text))
}

// SaveUploadBytes keeps raw uploaded playlist or guide bytes (plain or gzipped).
func (s *Service) SaveUploadBytes(sourceID, what string, data []byte) error {
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	tmp := s.UploadPath(sourceID, what) + ".new"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.UploadPath(sourceID, what))
}

// RemoveUploads deletes a removed source's uploaded files.
func (s *Service) RemoveUploads(sourceID string) {
	s.mu.Lock()
	delete(s.logoFailures, sourceID)
	s.mu.Unlock()
	for _, what := range []string{"playlist", "guide"} {
		os.Remove(s.UploadPath(sourceID, what))
	}
}

// ErrSignIn: the provider refused the sign-in.
var ErrSignIn = errors.New("the provider refused the sign-in")

// fetch reads an address the owner gave, up to limit bytes, unpacking a gzip file.
func (s *Service) fetch(ctx context.Context, address string, limit int64) (io.ReadCloser, error) {
	if !validLocator(address) {
		return nil, fmt.Errorf("use an http or https address")
	}
	fetchCtx, _ := withLocalityChain(ctx, nil)
	req, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", Document.Get(s.Settings).IdentifyAs())
	resp, err := s.client.Do(req)
	if err != nil {
		if errors.Is(err, ErrRedirectInward) {
			return nil, ErrRedirectInward
		}
		return nil, fmt.Errorf("the address could not be reached")
	}
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		resp.Body.Close()
		return nil, ErrSignIn
	case resp.StatusCode != http.StatusOK:
		resp.Body.Close()
		return nil, fmt.Errorf("the address answered %d", resp.StatusCode)
	}
	body := bufio.NewReader(io.LimitReader(resp.Body, limit))
	var r io.Reader = body
	if magic, _ := body.Peek(2); len(magic) == 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		z, err := gzip.NewReader(body)
		if err != nil {
			resp.Body.Close()
			return nil, fmt.Errorf("the file could not be unpacked")
		}
		r = io.LimitReader(z, limit)
	}
	return struct {
		io.Reader
		io.Closer
	}{r, resp.Body}, nil
}

func joinPath(base, path string, q url.Values) string {
	u, _ := url.Parse(base)
	u.Path = strings.TrimSuffix(u.Path, "/") + path
	if q != nil {
		u.RawQuery = q.Encode()
	}
	return u.String()
}

// Pulled is what a source sends: its channels, how many it delivers at once (0 when the
// source does not say), where its guide is, and any playlist-level tvg-shift.
type Pulled struct {
	Channels []LiveSentChannel
	Tuners   int
	guideURL string
	tvgShift time.Duration
}

// flexString decodes a JSON string or JSON number (or null) into a trimmed string.
type flexString string

func (f *flexString) UnmarshalJSON(b []byte) error {
	b = bytes.TrimSpace(b)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		*f = ""
		return nil
	}
	if b[0] == '"' {
		var s string
		if err := json.Unmarshal(b, &s); err != nil {
			return err
		}
		*f = flexString(strings.TrimSpace(s))
		return nil
	}
	*f = flexString(strings.TrimSpace(string(b)))
	return nil
}

// xtreamUserInfo queries /player_api.php (no action) to verify account status/expiry and
// discover max_connections. Minimal mocks that return a JSON array or 404 are tolerated.
func (s *Service) xtreamUserInfo(ctx context.Context, serverURL string, signIn LiveSignIn) (maxConn int, err error) {
	q := url.Values{"username": {signIn.Username}, "password": {signIn.Password}}
	body, fetchErr := s.fetch(ctx, joinPath(serverURL, "/player_api.php", q), 1<<20)
	if fetchErr != nil {
		if errors.Is(fetchErr, ErrSignIn) {
			return 0, ErrSignIn
		}
		return 0, nil
	}
	defer body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(body, 1<<20))
	if readErr != nil {
		return 0, nil
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return 0, nil
	}
	var payload struct {
		UserInfo *struct {
			Auth           flexString `json:"auth"`
			Status         string     `json:"status"`
			ExpDate        flexString `json:"exp_date"`
			MaxConnections flexString `json:"max_connections"`
		} `json:"user_info"`
	}
	if json.Unmarshal(trimmed, &payload) != nil || payload.UserInfo == nil {
		return 0, nil
	}
	ui := payload.UserInfo
	if ui.Auth == "0" || strings.EqualFold(string(ui.Auth), "false") {
		return 0, ErrSignIn
	}
	switch strings.ToLower(strings.TrimSpace(ui.Status)) {
	case "expired", "banned", "disabled":
		return 0, fmt.Errorf("%w (%s)", ErrSignIn, strings.ToLower(strings.TrimSpace(ui.Status)))
	}
	if ui.ExpDate != "" {
		if exp, err := strconv.ParseInt(string(ui.ExpDate), 10, 64); err == nil && exp > 0 {
			now := time.Now()
			if s.now != nil {
				now = s.now()
			}
			if time.Unix(exp, 0).Before(now) {
				return 0, fmt.Errorf("%w (expired)", ErrSignIn)
			}
		}
	}
	if n, err := strconv.Atoi(string(ui.MaxConnections)); err == nil && n >= 1 && n <= 256 {
		return n, nil
	}
	return 0, nil
}

// xtreamCategories fetches action=get_live_categories to map category_id -> category_name.
func (s *Service) xtreamCategories(ctx context.Context, serverURL string, signIn LiveSignIn) map[string]string {
	out := map[string]string{}
	q := url.Values{"username": {signIn.Username}, "password": {signIn.Password}, "action": {"get_live_categories"}}
	body, err := s.fetch(ctx, joinPath(serverURL, "/player_api.php", q), 16<<20)
	if err != nil {
		return out
	}
	defer body.Close()
	dec := json.NewDecoder(body)
	tok, err := dec.Token()
	if err != nil || tok != json.Delim('[') {
		return out
	}
	for dec.More() {
		var cat struct {
			ID   flexString `json:"category_id"`
			Name string     `json:"category_name"`
		}
		if err := dec.Decode(&cat); err != nil {
			break
		}
		id := string(cat.ID)
		name := cleanText(cat.Name)
		if id != "" && validText(name, 120) {
			out[id] = name
		}
	}
	return out
}

// pull reads a source's channels. upload is the playlist the owner sent, when there is one.
func (s *Service) pull(ctx context.Context, kind string, cfg LiveSourceConfig, signIn LiveSignIn, upload io.Reader, report *LiveSourceReport) (Pulled, error) {
	var out Pulled
	add := func(c LiveSentChannel) error { out.Channels = append(out.Channels, c); return nil }
	out.guideURL = cfg.GuideURL
	var include func(LiveSentChannel) bool
	if len(cfg.Channels) > 0 || len(cfg.Groups) > 0 {
		include = func(c LiveSentChannel) bool { return brought(cfg, c) }
	}
	switch kind {
	case "playlist":
		var r io.Reader = upload
		if r == nil {
			body, err := s.fetch(ctx, cfg.PlaylistURL, maxPlaylistBytes)
			if err != nil {
				return out, err
			}
			defer body.Close()
			r = body
		} else {
			unpacked, err := maybeGunzip(r, maxPlaylistBytes)
			if err != nil {
				return out, err
			}
			defer unpacked.Close()
			r = unpacked
		}
		meta, err := ParsePlaylistWithOptions(r, report, include, add)
		if err != nil {
			return out, err
		}
		if out.guideURL == "" && meta.GuideURL != "" {
			out.guideURL = meta.GuideURL
		}
		out.tvgShift = meta.TvgShift
		return out, nil
	case "xtream":
		if !validLocator(cfg.ServerURL) {
			return out, fmt.Errorf("use an http or https address for the server")
		}
		if maxConn, err := s.xtreamUserInfo(ctx, cfg.ServerURL, signIn); err != nil {
			return out, err
		} else if maxConn > 0 {
			out.Tuners = maxConn
		}
		categories := s.xtreamCategories(ctx, cfg.ServerURL, signIn)
		q := url.Values{"username": {signIn.Username}, "password": {signIn.Password}, "action": {"get_live_streams"}}
		body, err := s.fetch(ctx, joinPath(cfg.ServerURL, "/player_api.php", q), maxPlaylistBytes)
		if err != nil {
			return out, err
		}
		defer body.Close()
		dec := json.NewDecoder(body)
		dec.UseNumber()
		firstTok, err := dec.Token()
		if err != nil {
			return out, fmt.Errorf("the provider's channel list could not be read")
		}
		if firstTok == json.Delim('{') {
			return out, ErrSignIn // a refused sign-in answers an object (e.g. user_info.auth=0) instead of a list
		}
		if firstTok != json.Delim('[') {
			return out, fmt.Errorf("the provider's channel list could not be read")
		}
		for dec.More() {
			var st struct {
				ID         flexString `json:"stream_id"`
				Name       string     `json:"name"`
				Number     flexString `json:"num"`
				EPG        string     `json:"epg_channel_id"`
				Icon       string     `json:"stream_icon"`
				Category   string     `json:"category_name"`
				CategoryID flexString `json:"category_id"`
			}
			if err := dec.Decode(&st); err != nil {
				return out, fmt.Errorf("the provider's channel list could not be read")
			}
			id, err := strconv.ParseInt(string(st.ID), 10, 64)
			name := cleanText(st.Name)
			if err != nil || id <= 0 || !validText(name, 256) {
				report.SkippedChannels++
				report.note("A channel's id or name could not be read.")
				continue
			}
			group := cleanText(st.Category)
			if group == "" && st.CategoryID != "" {
				group = categories[string(st.CategoryID)]
			}
			if !validText(group, 120) {
				group = ""
			}
			stream := "xtream:" + strconv.FormatInt(id, 10)
			c := LiveSentChannel{Key: stream, Name: name, Number: string(st.Number), GuideKey: cleanText(st.EPG), Locator: stream, Group: group}
			if validLocator(st.Icon) {
				c.Logo = st.Icon
			}
			report.group(c.Group)
			if include != nil && !include(c) {
				continue
			}
			if len(out.Channels) >= MaxChannels {
				report.SkippedChannels++
				continue
			}
			out.Channels = append(out.Channels, c)
		}
		if _, err := dec.Token(); err != nil {
			return out, fmt.Errorf("the provider's channel list was cut short")
		}
		if out.guideURL == "" {
			out.guideURL = joinPath(cfg.ServerURL, "/xmltv.php", url.Values{"username": {signIn.Username}, "password": {signIn.Password}})
		}
		return out, nil
	case "hdhomerun":
		if !validLocator(cfg.TunerURL) {
			return out, fmt.Errorf("use the tuner's http address")
		}
		body, err := s.fetch(ctx, joinPath(cfg.TunerURL, "/discover.json", nil), 64<<10)
		if err != nil {
			return out, err
		}
		var info struct {
			TunerCount int `json:"TunerCount"`
		}
		err = json.NewDecoder(body).Decode(&info)
		body.Close()
		if err != nil || info.TunerCount < 0 || info.TunerCount > 256 {
			return out, fmt.Errorf("this is not an HDHomeRun tuner")
		}
		out.Tuners = info.TunerCount
		if body, err = s.fetch(ctx, joinPath(cfg.TunerURL, "/lineup.json", nil), maxListBytes); err != nil {
			return out, err
		}
		defer body.Close()
		var rows []struct {
			Number string `json:"GuideNumber"`
			Name   string `json:"GuideName"`
			URL    string `json:"URL"`
			DRM    int    `json:"DRM"`
		}
		if err := json.NewDecoder(body).Decode(&rows); err != nil {
			return out, fmt.Errorf("the tuner's channel list could not be read")
		}
		for _, r := range rows {
			if r.DRM != 0 || !validText(r.Number, 32) || !validText(r.Name, 256) || !validLocator(r.URL) {
				report.SkippedChannels++
				report.note("A channel is protected, or its number, name or address could not be read.")
				continue
			}
			out.Channels = append(out.Channels, LiveSentChannel{Key: "hdhr:" + r.Number, Name: r.Name, Number: r.Number, Locator: r.URL})
		}
		return out, nil
	case "guide":
		return out, nil
	}
	return out, fmt.Errorf("unknown kind of source")
}

func brought(cfg LiveSourceConfig, c LiveSentChannel) bool {
	if len(cfg.Channels) > 0 {
		for _, k := range cfg.Channels {
			if k == c.Key {
				return true
			}
		}
		return false
	}
	if len(cfg.Groups) > 0 {
		for _, g := range cfg.Groups {
			if g == c.Group {
				return true
			}
		}
		return false
	}
	return true
}

func norm(s string) string { return strings.ToLower(strings.Join(strings.Fields(s), " ")) }
