// Package updates checks for newer Portico releases on the configured channel (stable or
// nightly) and can cryptographically verify and apply in-place server updates on supported
// installations.
package updates

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/dialguard"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
)

const (
	// DefaultAddress is GitHub's latest stable release endpoint.
	DefaultAddress = "https://api.github.com/repos/PorticoMediaServer/portico/releases/latest"
	// DefaultNightlyAddress lists recent GitHub releases so nightly/prerelease builds are found.
	DefaultNightlyAddress = "https://api.github.com/repos/PorticoMediaServer/portico/releases?per_page=20"
)

const (
	checkEvery      = 24 * time.Hour
	firstCheckAfter = time.Hour
	idlePollEvery   = 5 * time.Minute
	maxFeedBytes    = 2 << 20
)

// Apply phases reported in ApplyStatus.Phase.
const (
	ApplyIdle        = "idle"
	ApplyDownloading = "downloading"
	ApplyVerifying   = "verifying"
	ApplyInstalling  = "installing"
	ApplyRestarting  = "restarting"
	ApplyFailed      = "failed"
)

type releaseAsset struct {
	Name        string `json:"name"`
	DownloadURL string `json:"browser_download_url"`
}

// Release is the newest release as last found.
type Release struct {
	Version     string         `json:"version"`
	Name        string         `json:"name,omitempty"`
	Notes       string         `json:"notes,omitempty"`
	URL         string         `json:"url,omitempty"`
	PublishedAt time.Time      `json:"publishedAt,omitzero"`
	assets      []releaseAsset `json:"-"`
}

// ApplyStatus describes the progress or outcome of an in-place server update.
type ApplyStatus struct {
	// Phase is idle, downloading, verifying, installing, restarting, or failed.
	Phase string `json:"phase"`
	// Progress is download completion from 0 to 100 while downloading.
	Progress int `json:"progress,omitempty"`
	// TargetVersion is the release version being installed or last attempted.
	TargetVersion string `json:"targetVersion,omitempty"`
	// Error explains why the last update attempt failed.
	Error string `json:"error,omitempty"`
}

// State is what the owner's updates page shows.
type State struct {
	Version string `json:"version"`
	// Newest is the newest release found, absent before the first check.
	Newest *Release `json:"newest,omitempty"`
	// Newer says Newest is a later version than this one.
	Newer     bool       `json:"newer"`
	CheckedAt *time.Time `json:"checkedAt,omitempty"`
	// Error says why the last check failed.
	Error string `json:"error,omitempty"`
	// Install is this kind of install: docker, systemd, windows, macos or binary.
	Install string `json:"install"`
	// Channel is the configured update channel: stable or nightly.
	Channel string `json:"channel"`
	// CanSelfUpdate reports whether this installation can verify and install updates in place.
	CanSelfUpdate bool `json:"canSelfUpdate"`
	// Apply reports the current in-place update state.
	Apply ApplyStatus `json:"apply"`
}

// Checker finds newer releases and applies verified updates on supported installs.
type Checker struct {
	Settings   *settings.Settings
	Version    string
	DataDir    string
	Client     *http.Client
	Guard      *dialguard.Guard
	Now        func() time.Time
	PublicKey  ed25519.PublicKey
	IsIdle     func() bool
	OnRestart  func()
	OnShutdown func()
	Log        *slog.Logger

	// Internal hooks for tests.
	firstCheckDelay time.Duration
	checkInterval   time.Duration
	idleInterval    time.Duration
	restartDelay    time.Duration
	installDir      string
	execPath        string
	installKindFn   func() string
	canSelfUpdateFn func() bool
	targetOS        string
	targetArch      string
	applyFn         func(ctx context.Context, artifactPath, stagingDir string) (restartKind, error)

	mu                sync.Mutex
	state             State
	lastStandIn       bool
	autoFailedVersion string
	applyWG           sync.WaitGroup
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
	return newSafeHTTPClient(guard, 30*time.Second, false)
}

func newDownloadClient(guard *dialguard.Guard, httpsOnly bool) *http.Client {
	return newSafeHTTPClient(guard, 0, httpsOnly)
}

func newSafeHTTPClient(guard *dialguard.Guard, timeout time.Duration, httpsOnly bool) *http.Client {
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
		ResponseHeaderTimeout: 30 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if httpsOnly {
				if req.URL.Scheme != "https" {
					return errors.New("unsupported redirect scheme")
				}
				return nil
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

func (c *Checker) channel() string {
	ch := settings.General.Get(c.Settings).UpdateChannel
	if ch == settings.UpdateChannelNightly {
		return settings.UpdateChannelNightly
	}
	return settings.UpdateChannelStable
}

func (c *Checker) currentInstallKind() string {
	if c.installKindFn != nil {
		return c.installKindFn()
	}
	return installKind()
}

func (c *Checker) canSelfUpdate() bool {
	if c.canSelfUpdateFn != nil {
		return c.canSelfUpdateFn()
	}
	kind := c.currentInstallKind()
	if kind == "docker" || kind == "systemd" {
		return false
	}
	if c.installDir != "" {
		return dirWritable(c.installDir)
	}
	execPath := c.execPath
	if execPath == "" {
		var err error
		execPath, err = os.Executable()
		if err != nil {
			return false
		}
	}
	return platformCanSelfUpdate(kind, execPath)
}

func (c *Checker) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// address returns the feed URL to query, "" for Never, and whether it is a test stand-in.
func (c *Checker) address() (string, bool) {
	g := settings.General.Get(c.Settings)
	switch g.UpdateCheck {
	case settings.UpdatesNever:
		return "", false
	case settings.UpdatesOwnAddress:
		return g.UpdateAddress, false
	}
	if origin := os.Getenv("PORTICO_UPDATES_ORIGIN"); origin != "" {
		return origin, true
	}
	if c.channel() == settings.UpdateChannelNightly {
		return DefaultNightlyAddress, false
	}
	return DefaultAddress, false
}

// State is what is known now.
func (c *Checker) State() State {
	c.mu.Lock()
	out := c.state
	if out.Newest != nil {
		cp := *out.Newest
		cp.assets = nil
		out.Newest = &cp
	}
	c.mu.Unlock()
	if out.Apply.Phase == "" {
		out.Apply.Phase = ApplyIdle
	}
	out.Version = c.Version
	out.Install = c.currentInstallKind()
	out.Channel = c.channel()
	out.CanSelfUpdate = c.canSelfUpdate()
	return out
}

// Check looks for the newest release now, unless checking is Never.
func (c *Checker) Check(ctx context.Context) State {
	address, standIn := c.address()
	if address == "" {
		return c.State()
	}
	channel := c.channel()
	release, err := c.fetch(ctx, address, standIn, channel)
	now := c.now().UTC()
	c.mu.Lock()
	c.state.CheckedAt, c.state.Error = &now, ""
	if err != nil {
		c.state.Error = err.Error()
	} else {
		c.state.Newest = &release
		c.state.Newer = newer(release.Version, c.Version)
		c.lastStandIn = standIn
		if c.autoFailedVersion != "" && c.autoFailedVersion != release.Version {
			c.autoFailedVersion = ""
		}
	}
	c.mu.Unlock()
	return c.State()
}

type githubRelease struct {
	Tag        string         `json:"tag_name"`
	Name       string         `json:"name"`
	Body       string         `json:"body"`
	URL        string         `json:"html_url"`
	Published  time.Time      `json:"published_at"`
	Draft      bool           `json:"draft"`
	Prerelease bool           `json:"prerelease"`
	Assets     []releaseAsset `json:"assets"`
}

func (c *Checker) fetch(ctx context.Context, address string, standIn bool, channel string) (Release, error) {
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
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFeedBytes))
	if err != nil {
		return Release{}, errors.New("the update address did not answer with a release")
	}
	return selectRelease(body, channel)
}

func selectRelease(body []byte, channel string) (Release, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return Release{}, errors.New("the update address did not answer with a release")
	}
	var list []githubRelease
	if trimmed[0] == '[' {
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return Release{}, errors.New("the update address did not answer with a release")
		}
	} else {
		var single githubRelease
		if err := json.Unmarshal(trimmed, &single); err != nil || single.Tag == "" {
			return Release{}, errors.New("the update address did not answer with a release")
		}
		list = []githubRelease{single}
	}

	allowPre := channel == settings.UpdateChannelNightly
	var (
		best    githubRelease
		bestVer semver
		found   bool
	)
	for _, rel := range list {
		if rel.Draft || rel.Tag == "" {
			continue
		}
		v, ok := parse(rel.Tag)
		if !ok || isDevBuild(v) || isInternalBuild(v) {
			continue
		}
		if hasUnsealedAsset(rel.Assets) {
			continue
		}
		if !allowPre && (rel.Prerelease || len(v.pre) > 0) {
			continue
		}
		if !found || compareSemver(v, bestVer) > 0 {
			best, bestVer, found = rel, v, true
		}
	}
	if !found {
		return Release{}, errors.New("the update address did not answer with a release")
	}
	notes := best.Body
	if len(notes) > 20_000 {
		notes = notes[:20_000]
	}
	assets := make([]releaseAsset, len(best.Assets))
	copy(assets, best.Assets)
	return Release{
		Version:     best.Tag,
		Name:        best.Name,
		Notes:       notes,
		URL:         best.URL,
		PublishedAt: best.Published,
		assets:      assets,
	}, nil
}

func hasUnsealedAsset(assets []releaseAsset) bool {
	for _, a := range assets {
		if strings.Contains(a.Name, "UNSEALED-NOT-FOR-USE") {
			return true
		}
	}
	return false
}

// Run checks once a day until ctx ends, and initiates idle-gated automatic installs
// when enabled in general settings.
func (c *Checker) Run(ctx context.Context) {
	first := c.firstCheckDelay
	if first <= 0 {
		first = firstCheckAfter
	}
	every := c.checkInterval
	if every <= 0 {
		every = checkEvery
	}
	idleEvery := c.idleInterval
	if idleEvery <= 0 {
		idleEvery = idlePollEvery
	}
	checkTimer := time.NewTimer(first)
	defer checkTimer.Stop()
	idleTicker := time.NewTicker(idleEvery)
	defer idleTicker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-checkTimer.C:
			c.Check(ctx)
			c.maybeAutoInstall(ctx)
			checkTimer.Reset(every)
		case <-idleTicker.C:
			c.maybeAutoInstall(ctx)
		}
	}
}

func (c *Checker) isIdle() bool {
	if c.IsIdle == nil {
		return true
	}
	return c.IsIdle()
}

func (c *Checker) maybeAutoInstall(ctx context.Context) {
	g := settings.General.Get(c.Settings)
	if !g.AutoInstall || g.UpdateCheck == settings.UpdatesNever {
		return
	}
	if !c.canSelfUpdate() {
		return
	}
	c.mu.Lock()
	newest := c.state.Newest
	canTry := c.state.Newer && newest != nil &&
		!isApplyRunning(c.state.Apply.Phase) &&
		(c.autoFailedVersion == "" || c.autoFailedVersion != newest.Version)
	c.mu.Unlock()
	if !canTry || !c.isIdle() {
		return
	}
	_, _ = c.startInstall(ctx, true)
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

// isInternalBuild reports whether v is a 0.0.x internal unsealed build.
func isInternalBuild(v semver) bool {
	return v.core[0] == 0 && v.core[1] == 0
}

// compareSemver returns -1, 0, or 1 using SemVer 2.0.0 precedence.
func compareSemver(a, b semver) int {
	for i := range a.core {
		if a.core[i] != b.core[i] {
			if a.core[i] > b.core[i] {
				return 1
			}
			return -1
		}
	}
	if len(a.pre) == 0 && len(b.pre) == 0 {
		return 0
	}
	if len(a.pre) == 0 {
		return 1
	}
	if len(b.pre) == 0 {
		return -1
	}
	limit := min(len(a.pre), len(b.pre))
	for i := range limit {
		if a.pre[i] == b.pre[i] {
			continue
		}
		return comparePrereleaseIdent(a.pre[i], b.pre[i])
	}
	switch {
	case len(a.pre) > len(b.pre):
		return 1
	case len(a.pre) < len(b.pre):
		return -1
	default:
		return 0
	}
}

// newer says release is a later version than current using SemVer 2.0.0 ordering,
// including prerelease identifiers (e.g. v0.1.0-alpha.1 < v0.1.0-alpha.2 < v0.1.0-beta.1 < v0.1.0).
// A development build is never told a release is newer, and 0.0.x internal builds are never offered.
func newer(release, current string) bool {
	r, ok1 := parse(release)
	c, ok2 := parse(current)
	if !ok1 || !ok2 || isDevBuild(c) || isDevBuild(r) || isInternalBuild(r) {
		return false
	}
	return compareSemver(r, c) > 0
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
