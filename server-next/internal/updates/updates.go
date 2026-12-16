// Package updates tells the owner when a newer Portico is out, and how to update this kind of
// install. It never installs anything. It looks once a day (Settings › General: Automatically,
// Never, or at the owner's own address) and when the owner asks.
package updates

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
	"github.com/PorticoMediaServer/portico/server-next/internal/settings"
)

// DefaultAddress is where releases are published: the project's latest release on GitHub.
const DefaultAddress = "https://api.github.com/repos/PorticoMediaServer/portico/releases/latest"

const (
	checkEvery = 24 * time.Hour
	// firstCheckAfter keeps the first check away from the start.
	firstCheckAfter = time.Hour
)

// Release is the newest release as last found.
type Release struct {
	Version     string    `json:"version"`
	Name        string    `json:"name,omitempty"`
	Notes       string    `json:"notes,omitempty"`
	URL         string    `json:"url,omitempty"`
	PublishedAt time.Time `json:"publishedAt,omitzero"`
}

// State is what the owner's page shows.
type State struct {
	Version string `json:"version"`
	// Newest is the newest release found, absent before the first check.
	Newest *Release `json:"newest,omitempty"`
	// Newer says Newest is a later version than this one.
	Newer     bool       `json:"newer"`
	CheckedAt *time.Time `json:"checkedAt,omitempty"`
	// Error says why the last check failed.
	Error string `json:"error,omitempty"`
	// Install is this kind of install, for the page to say how to update it: docker,
	// systemd, windows, macos or binary.
	Install string `json:"install"`
}

// Checker finds the newest release.
type Checker struct {
	Settings *settings.Settings
	Version  string
	Client   *http.Client
	Guard    *dialguard.Guard
	Now      func() time.Time

	mu    sync.Mutex
	state State
}

// ListensOn records Portico's own TCP listen port so custom update checks never call Portico itself.
func (c *Checker) ListensOn(port int) {
	if c == nil {
		return
	}
	if c.Guard != nil {
		c.Guard.ListensOn(port)
	}
	if c.Client != nil {
		c.Client.CloseIdleConnections()
	}
}

// NewSafeClient returns an HTTP client for update checks that enforces dial-time
// SSRF protection: loopback, unspecified, link-local/metadata, cloud metadata
// (including AWS IPv6 and Alibaba), multicast/broadcast, private RFC1918/ULA/CGNAT
// addresses (including IPv6-transition-embedded IPv4 encodings), and Portico's own
// port are all refused, including across redirects, and environment proxies are disabled.
func NewSafeClient(guard *dialguard.Guard) *http.Client {
	if guard == nil {
		guard = &dialguard.Guard{}
	}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
			Control: func(_, address string, _ syscall.RawConn) error {
				return checkUpdateDial(guard, address)
			},
		}).DialContext,
		ForceAttemptHTTP2: true,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   30 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if req.URL.Scheme != "https" && req.URL.Scheme != "http" {
				return errors.New("unsupported redirect scheme")
			}
			return nil
		},
	}
}

func checkUpdateDial(guard *dialguard.Guard, address string) error {
	return guard.CheckPublicDial(address)
}

// address is where to look, "" for Never, and whether it came from the test stand-in env var.
func (c *Checker) address() (string, bool) {
	g := settings.General.Get(c.Settings)
	switch g.UpdateCheck {
	case settings.UpdatesNever:
		return "", false
	case settings.UpdatesOwnAddress:
		return g.UpdateAddress, false
	}
	if origin := os.Getenv("PORTICO_UPDATES_ORIGIN"); origin != "" {
		return origin, true // a stand-in, for testing a server without reaching the real one
	}
	return DefaultAddress, false
}

// State is what is known now.
func (c *Checker) State() State {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := c.state
	out.Version, out.Install = c.Version, installKind()
	return out
}

// Check looks for the newest release now, unless checking is Never.
func (c *Checker) Check(ctx context.Context) State {
	address, standIn := c.address()
	if address == "" {
		return c.State()
	}
	release, err := c.fetch(ctx, address, standIn)
	now := c.Now().UTC()
	c.mu.Lock()
	c.state.CheckedAt, c.state.Error = &now, ""
	if err != nil {
		c.state.Error = err.Error()
	} else {
		c.state.Newest, c.state.Newer = &release, newer(release.Version, c.Version)
	}
	c.mu.Unlock()
	return c.State()
}

func (c *Checker) fetch(ctx context.Context, address string, standIn bool) (Release, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return Release{}, errors.New("the update address is not one Portico can read")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Portico/"+c.Version)
	client := c.Client
	if client == nil {
		if standIn {
			client = http.DefaultClient
		} else {
			client = NewSafeClient(c.Guard)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, dialguard.ErrForbidden) {
			return Release{}, errors.New("the update address is not allowed")
		}
		return Release{}, errors.New("the update address could not be reached")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Release{}, fmt.Errorf("the update address answered %d", resp.StatusCode)
	}
	var published struct {
		Tag       string    `json:"tag_name"`
		Name      string    `json:"name"`
		Body      string    `json:"body"`
		URL       string    `json:"html_url"`
		Published time.Time `json:"published_at"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&published); err != nil || published.Tag == "" {
		return Release{}, errors.New("the update address did not answer with a release")
	}
	notes := published.Body
	if len(notes) > 20_000 {
		notes = notes[:20_000]
	}
	return Release{Version: published.Tag, Name: published.Name, Notes: notes, URL: published.URL, PublishedAt: published.Published}, nil
}

// Run checks once a day until ctx ends.
func (c *Checker) Run(ctx context.Context) {
	timer := time.NewTimer(firstCheckAfter)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			c.Check(ctx)
			timer.Reset(checkEvery)
		}
	}
}

type semver struct {
	core [3]int
	pre  []string
}

// isDevBuild reports whether v is a development or proof build rather than a real
// release. Default buildinfo.Version ("0.0.0-dev"), proof builds ("0.0.0"), and
// any "-dev" prerelease are treated as dev builds.
func isDevBuild(v semver) bool {
	if v.core == [3]int{0, 0, 0} {
		return true
	}
	return len(v.pre) > 0 && strings.EqualFold(v.pre[0], "dev")
}

// newer says release is a later version than current using SemVer 2.0.0 ordering,
// including prerelease identifiers (e.g. v0.1.0-alpha.1 < v0.1.0-alpha.2 < v0.1.0-beta.1 < v0.1.0).
// A build that is not a release (a development build) is never told a release is newer.
func newer(release, current string) bool {
	r, ok1 := parse(release)
	c, ok2 := parse(current)
	if !ok1 || !ok2 || isDevBuild(c) || isDevBuild(r) {
		return false
	}
	for i := range r.core {
		if r.core[i] != c.core[i] {
			return r.core[i] > c.core[i]
		}
	}
	if len(r.pre) == 0 && len(c.pre) == 0 {
		return false
	}
	if len(r.pre) == 0 {
		return true
	}
	if len(c.pre) == 0 {
		return false
	}
	limit := min(len(r.pre), len(c.pre))
	for i := range limit {
		if r.pre[i] == c.pre[i] {
			continue
		}
		return comparePrereleaseIdent(r.pre[i], c.pre[i]) > 0
	}
	return len(r.pre) > len(c.pre)
}

func isASCIIUint(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func comparePrereleaseIdent(a, b string) int {
	aNum, bNum := isASCIIUint(a), isASCIIUint(b)
	switch {
	case aNum && bNum:
		// Compare arbitrary-length unsigned integers without overflow.
		aTrim := strings.TrimLeft(a, "0")
		bTrim := strings.TrimLeft(b, "0")
		if len(aTrim) != len(bTrim) {
			if len(aTrim) > len(bTrim) {
				return 1
			}
			return -1
		}
		return strings.Compare(aTrim, bTrim)
	case aNum && !bNum:
		return -1
	case !aNum && bNum:
		return 1
	default:
		return strings.Compare(a, b)
	}
}

func parse(version string) (semver, bool) {
	var out semver
	version = strings.TrimPrefix(strings.TrimSpace(version), "v")
	// Build metadata (+...) does not affect version precedence.
	version, _, _ = strings.Cut(version, "+")
	coreStr, preStr, hasPre := strings.Cut(version, "-")
	parts := strings.Split(coreStr, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		if !isASCIIUint(p) {
			return out, false
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return out, false
		}
		out.core[i] = n
	}
	if hasPre {
		if preStr == "" {
			return out, false
		}
		idents := strings.Split(preStr, ".")
		for _, id := range idents {
			if id == "" {
				return out, false
			}
		}
		out.pre = idents
	}
	return out, true
}

var fileExists = func(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// installKind says how this server was installed, for how to update it.
func installKind() string {
	switch {
	case runtime.GOOS == "windows":
		return "windows"
	case runtime.GOOS == "darwin":
		return "macos"
	}
	if os.Getenv("PORTICO_CONTAINER") == "1" || os.Getenv("container") != "" || fileExists("/.dockerenv") || fileExists("/run/.containerenv") {
		return "docker"
	}
	if os.Getenv("INVOCATION_ID") != "" {
		return "systemd"
	}
	return "binary"
}
