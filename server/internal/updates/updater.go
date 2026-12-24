package updates

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/dialguard"
)

const (
	maxManifestBytes = 2 << 20   // 2 MiB cap for release-manifest.json
	maxSigBytes      = 4 << 10   // 4 KiB cap for release-manifest.sig (expected 64 bytes)
	maxArtifactBytes = 512 << 20 // 512 MiB cap for a server release archive or installer
	downloadTimeout  = 15 * time.Minute
	defaultGraceWait = 250 * time.Millisecond
)

var (
	// ErrUnsupportedInstall is returned when this installation type cannot self-update in place.
	ErrUnsupportedInstall = errors.New("this installation cannot self-update")
	// ErrNoUpdateAvailable is returned when no newer release has been found to install.
	ErrNoUpdateAvailable = errors.New("no newer release is available to install")
	// ErrUpdateInProgress is returned when an update is already downloading, verifying, or installing.
	ErrUpdateInProgress = errors.New("an update is already in progress")
)

type restartKind int

const (
	restartNone restartKind = iota
	restartExec
	restartShutdown
)

type releaseManifest struct {
	Schema       int                   `json:"schema"`
	SourceCommit string                `json:"sourceCommit"`
	Files        []releaseManifestFile `json:"files"`
	ServerBuilds []releaseServerBuild  `json:"serverBuilds"`
}

type releaseManifestFile struct {
	Path   string `json:"path"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

type releaseServerBuild struct {
	Target            string `json:"target"`
	ArtifactSHA256    string `json:"artifactSha256"`
	BuildID           string `json:"buildId"`
	Sealed            bool   `json:"sealed"`
	DevelopmentEngine bool   `json:"developmentEngine"`
}

func isApplyRunning(phase string) bool {
	switch phase {
	case ApplyDownloading, ApplyVerifying, ApplyInstalling, ApplyRestarting:
		return true
	default:
		return false
	}
}

// StartInstall validates that this installation can self-update to the last discovered newer
// release and starts the asynchronous download, Ed25519 verification, SHA-256 check, and
// atomic installation.
func (c *Checker) StartInstall(ctx context.Context) (State, error) {
	return c.startInstall(ctx, false)
}

func (c *Checker) startInstall(ctx context.Context, auto bool) (State, error) {
	kind := c.currentInstallKind()
	if !c.canSelfUpdate() {
		return c.State(), unsupportedInstallError(kind)
	}
	c.mu.Lock()
	if isApplyRunning(c.state.Apply.Phase) {
		c.mu.Unlock()
		return c.State(), ErrUpdateInProgress
	}
	if !c.state.Newer || c.state.Newest == nil {
		c.mu.Unlock()
		return c.State(), ErrNoUpdateAvailable
	}
	target := *c.state.Newest
	target.assets = append([]releaseAsset(nil), c.state.Newest.assets...)
	standIn := c.lastStandIn
	if !auto {
		c.autoFailedVersion = ""
	}
	c.state.Apply = ApplyStatus{
		Phase:         ApplyDownloading,
		Progress:      0,
		TargetVersion: target.Version,
	}
	c.applyWG.Add(1)
	c.mu.Unlock()

	go func() {
		defer c.applyWG.Done()
		c.runInstall(ctx, target, standIn, auto)
	}()
	return c.State(), nil
}

// WaitApply blocks until any running in-place update goroutine finishes.
func (c *Checker) WaitApply() {
	c.applyWG.Wait()
}

func unsupportedInstallError(kind string) error {
	switch kind {
	case "docker":
		return fmt.Errorf("%w: update Docker installations by pulling the :latest or :nightly image tag", ErrUnsupportedInstall)
	case "systemd":
		return fmt.Errorf("%w: update system package installations using your OS package manager", ErrUnsupportedInstall)
	case "macos":
		return fmt.Errorf("%w: this macOS app bundle is not writable by the current user; install the signed .pkg package manually", ErrUnsupportedInstall)
	default:
		return fmt.Errorf("%w: the installation folder is not writable by the Portico process", ErrUnsupportedInstall)
	}
}

func (c *Checker) setApply(fn func(*ApplyStatus)) {
	c.mu.Lock()
	fn(&c.state.Apply)
	c.mu.Unlock()
}

func (c *Checker) failApply(targetVersion string, auto bool, err error) {
	if c.Log != nil {
		c.Log.Warn("server update failed", "target", targetVersion, "auto", auto, "error", err)
	}
	c.mu.Lock()
	c.state.Apply = ApplyStatus{
		Phase:         ApplyFailed,
		TargetVersion: targetVersion,
		Error:         err.Error(),
	}
	if auto {
		c.autoFailedVersion = targetVersion
	}
	c.mu.Unlock()
}

func (c *Checker) runInstall(ctx context.Context, target Release, standIn bool, auto bool) {
	ctx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()

	goos, goarch := c.currentTarget()
	kind := c.currentInstallKind()
	installDir, err := c.currentInstallDir()
	if err != nil {
		c.failApply(target.Version, auto, err)
		return
	}
	assetName, err := targetAssetName(goos, goarch, kind, isWindowsPortable(installDir))
	if err != nil {
		c.failApply(target.Version, auto, err)
		return
	}

	client := c.downloadHTTPClient(standIn)
	expectedFile, err := c.verifyManifest(ctx, client, target, standIn, goos+"-"+goarch, assetName)
	if err != nil {
		c.failApply(target.Version, auto, err)
		return
	}

	assetURL, ok := findAssetURL(target.assets, assetName)
	if !ok {
		c.failApply(target.Version, auto, fmt.Errorf("release is missing %s", assetName))
		return
	}

	stagingDir, err := c.makeStagingDir()
	if err != nil {
		c.failApply(target.Version, auto, fmt.Errorf("preparing update staging folder: %w", err))
		return
	}
	keepStaging := false
	defer func() {
		if !keepStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	artifactPath := filepath.Join(stagingDir, assetName)
	if err := c.downloadAndVerify(ctx, client, assetURL, expectedFile, standIn, artifactPath); err != nil {
		c.failApply(target.Version, auto, err)
		return
	}

	// For automatic updates, re-check that no playback, live TV viewing, or DVR recording
	// began while the package was downloading.
	if auto && !c.isIdle() {
		c.setApply(func(a *ApplyStatus) {
			*a = ApplyStatus{Phase: ApplyIdle}
		})
		return
	}

	c.setApply(func(a *ApplyStatus) {
		a.Phase = ApplyInstalling
		a.Progress = 100
	})

	var restart restartKind
	if c.applyFn != nil {
		restart, err = c.applyFn(ctx, artifactPath, stagingDir)
	} else {
		restart, err = c.applyPlatform(ctx, artifactPath, stagingDir)
	}
	if err != nil {
		c.failApply(target.Version, auto, err)
		return
	}
	if restart == restartShutdown {
		// Windows Setup.exe executes from the staging directory after this process exits.
		keepStaging = true
	}

	c.setApply(func(a *ApplyStatus) {
		a.Phase = ApplyRestarting
		a.Progress = 100
	})

	grace := c.restartDelay
	if grace == 0 {
		grace = defaultGraceWait
	}
	if grace > 0 {
		timer := time.NewTimer(grace)
		select {
		case <-ctx.Done():
			timer.Stop()
		case <-timer.C:
		}
	}

	switch restart {
	case restartExec:
		if c.OnRestart != nil {
			c.OnRestart()
		}
	case restartShutdown:
		if c.OnShutdown != nil {
			c.OnShutdown()
		} else if c.OnRestart != nil {
			c.OnRestart()
		}
	}
}

func (c *Checker) currentTarget() (string, string) {
	goos, goarch := runtime.GOOS, runtime.GOARCH
	if c.targetOS != "" {
		goos = c.targetOS
	}
	if c.targetArch != "" {
		goarch = c.targetArch
	}
	return goos, goarch
}

func (c *Checker) currentExecPath() (string, error) {
	if c.execPath != "" {
		return c.execPath, nil
	}
	self, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("locating server executable: %w", err)
	}
	return strings.TrimSuffix(self, " (deleted)"), nil
}

func (c *Checker) currentInstallDir() (string, error) {
	if c.installDir != "" {
		return c.installDir, nil
	}
	self, err := c.currentExecPath()
	if err != nil {
		return "", err
	}
	return filepath.Dir(self), nil
}

func (c *Checker) releaseKey() ed25519.PublicKey {
	if len(c.PublicKey) == ed25519.PublicKeySize {
		return c.PublicKey
	}
	return defaultReleasePublicKey()
}

func (c *Checker) downloadHTTPClient(standIn bool) *http.Client {
	if c.Client != nil {
		return c.Client
	}
	if standIn {
		return &http.Client{}
	}
	return newDownloadClient(c.Guard, true)
}

func checkAssetURL(rawURL string, standIn bool) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Hostname() == "" || u.Opaque != "" {
		return errors.New("release asset URL is invalid")
	}
	if standIn {
		if u.Scheme != "http" && u.Scheme != "https" {
			return errors.New("release asset URL must use http or https")
		}
		return nil
	}
	if u.Scheme != "https" {
		return errors.New("release asset URL must use https")
	}
	return nil
}

func findAssetURL(assets []releaseAsset, name string) (string, bool) {
	for _, a := range assets {
		if a.Name == name && a.DownloadURL != "" {
			return a.DownloadURL, true
		}
	}
	return "", false
}

func (c *Checker) fetchBounded(ctx context.Context, client *http.Client, rawURL string, standIn bool, limit int64) ([]byte, error) {
	if err := checkAssetURL(rawURL, standIn); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, errors.New("could not prepare release download request")
	}
	req.Header.Set("User-Agent", "Portico/"+c.Version)
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, dialguard.ErrForbidden) {
			return nil, errors.New("release download address is not allowed")
		}
		return nil, errors.New("release download failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("release download answered %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, errors.New("reading release metadata failed")
	}
	if int64(len(data)) > limit {
		return nil, errors.New("release metadata exceeds size limit")
	}
	return data, nil
}

func (c *Checker) verifyManifest(ctx context.Context, client *http.Client, target Release, standIn bool, buildTarget, assetName string) (releaseManifestFile, error) {
	manifestURL, ok := findAssetURL(target.assets, "release-manifest.json")
	if !ok {
		return releaseManifestFile{}, errors.New("release is missing release-manifest.json")
	}
	sigURL, ok := findAssetURL(target.assets, "release-manifest.sig")
	if !ok {
		return releaseManifestFile{}, errors.New("release is missing release-manifest.sig")
	}

	manifestBytes, err := c.fetchBounded(ctx, client, manifestURL, standIn, maxManifestBytes)
	if err != nil {
		return releaseManifestFile{}, fmt.Errorf("downloading release manifest: %w", err)
	}
	sigBytes, err := c.fetchBounded(ctx, client, sigURL, standIn, maxSigBytes)
	if err != nil {
		return releaseManifestFile{}, fmt.Errorf("downloading release signature: %w", err)
	}

	pubKey := c.releaseKey()
	if len(pubKey) != ed25519.PublicKeySize {
		return releaseManifestFile{}, errors.New("release signing key is not configured")
	}
	if len(sigBytes) != ed25519.SignatureSize || !ed25519.Verify(pubKey, manifestBytes, sigBytes) {
		return releaseManifestFile{}, errors.New("release signature verification failed")
	}

	var manifest releaseManifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return releaseManifestFile{}, errors.New("release manifest is malformed")
	}
	if manifest.Schema != 1 {
		return releaseManifestFile{}, fmt.Errorf("unsupported release manifest schema %d", manifest.Schema)
	}

	var buildFound bool
	for _, b := range manifest.ServerBuilds {
		if b.Target != buildTarget {
			continue
		}
		if !b.Sealed || b.DevelopmentEngine {
			return releaseManifestFile{}, errors.New("refusing to install an unsealed or development server build")
		}
		buildFound = true
		break
	}
	if !buildFound {
		return releaseManifestFile{}, fmt.Errorf("release manifest does not list a sealed server build for %s", buildTarget)
	}

	for _, f := range manifest.Files {
		if f.Path != assetName {
			continue
		}
		if f.Bytes <= 0 || f.Bytes > maxArtifactBytes {
			return releaseManifestFile{}, errors.New("release artifact size in manifest is invalid")
		}
		if len(f.SHA256) != 64 {
			return releaseManifestFile{}, errors.New("release artifact digest in manifest is invalid")
		}
		if _, err := hex.DecodeString(f.SHA256); err != nil {
			return releaseManifestFile{}, errors.New("release artifact digest in manifest is invalid")
		}
		return f, nil
	}
	return releaseManifestFile{}, fmt.Errorf("release manifest does not list %s", assetName)
}

func (c *Checker) downloadAndVerify(ctx context.Context, client *http.Client, rawURL string, expected releaseManifestFile, standIn bool, destPath string) error {
	if err := checkAssetURL(rawURL, standIn); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return errors.New("could not prepare artifact download request")
	}
	req.Header.Set("User-Agent", "Portico/"+c.Version)
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, dialguard.ErrForbidden) {
			return errors.New("artifact download address is not allowed")
		}
		return errors.New("artifact download failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("artifact download answered %d", resp.StatusCode)
	}

	f, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("creating update file: %w", err)
	}
	defer f.Close()

	hasher := sha256.New()
	writer := io.MultiWriter(f, hasher)
	limit := min(expected.Bytes, maxArtifactBytes) + 1
	reader := io.LimitReader(resp.Body, limit)

	buf := make([]byte, 64<<10)
	var written int64
	lastPct := -1
	for {
		n, readErr := reader.Read(buf)
		if n > 0 {
			if _, werr := writer.Write(buf[:n]); werr != nil {
				return fmt.Errorf("writing update file: %w", werr)
			}
			written += int64(n)
			if written > expected.Bytes {
				return errors.New("downloaded artifact exceeds expected manifest size")
			}
			pct := int((written * 100) / expected.Bytes)
			if pct > 100 {
				pct = 100
			}
			if pct != lastPct {
				lastPct = pct
				c.setApply(func(a *ApplyStatus) {
					a.Progress = pct
				})
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return fmt.Errorf("downloading artifact: %w", readErr)
		}
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("closing update file: %w", err)
	}

	c.setApply(func(a *ApplyStatus) {
		a.Phase = ApplyVerifying
		a.Progress = 100
	})

	if written != expected.Bytes {
		return fmt.Errorf("downloaded artifact size mismatch: got %d bytes, expected %d", written, expected.Bytes)
	}
	actualHex := strings.ToLower(hex.EncodeToString(hasher.Sum(nil)))
	expectedHex := strings.ToLower(expected.SHA256)
	if subtle.ConstantTimeCompare([]byte(actualHex), []byte(expectedHex)) != 1 {
		return errors.New("downloaded artifact SHA-256 verification failed")
	}
	return nil
}

func (c *Checker) makeStagingDir() (string, error) {
	base := os.TempDir()
	if c.DataDir != "" {
		base = filepath.Join(c.DataDir, "cache", "updates")
		if err := os.MkdirAll(base, 0o700); err != nil {
			return "", err
		}
		// Clean stale staging folders older than 24h from earlier interrupted or Windows updates.
		cleanStaleStagingDirs(base, c.now().Add(-24*time.Hour))
	}
	dir, err := os.MkdirTemp(base, "portico-update-*")
	if err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o700); err != nil && runtime.GOOS != "windows" {
		_ = os.RemoveAll(dir)
		return "", err
	}
	return dir, nil
}

func cleanStaleStagingDirs(base string, before time.Time) {
	entries, err := os.ReadDir(base)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "portico-update-") {
			continue
		}
		info, err := e.Info()
		if err != nil || info.ModTime().After(before) {
			continue
		}
		_ = os.RemoveAll(filepath.Join(base, e.Name()))
	}
}

func targetAssetName(goos, goarch, kind string, portable bool) (string, error) {
	switch {
	case goos == "linux" && goarch == "amd64" && kind == "binary":
		return "portico-media-server-linux-x64.tar.gz", nil
	case goos == "linux" && goarch == "arm64" && kind == "binary":
		return "portico-media-server-linux-arm64.tar.gz", nil
	case goos == "windows" && goarch == "amd64" && kind == "windows":
		if portable {
			return "Portico-Media-Server-Windows-x64-Portable.zip", nil
		}
		return "Portico-Media-Server-Windows-x64-Setup.exe", nil
	case goos == "darwin" && goarch == "arm64" && kind == "macos":
		return "Portico-Media-Server-macOS-arm64.pkg", nil
	default:
		return "", fmt.Errorf("%w: no self-update package for %s/%s (%s)", ErrUnsupportedInstall, goos, goarch, kind)
	}
}

func isWindowsPortable(installDir string) bool {
	if installDir == "" {
		return false
	}
	if _, err := os.Stat(filepath.Join(installDir, "Uninstall.exe")); err == nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(installDir, "start-portico.cmd")); err == nil {
		return true
	}
	return false
}

// macosAppBundle returns the enclosing .app bundle path when execPath points to
// <bundle>.app/Contents/Resources/server/portico-server.
func macosAppBundle(execPath string) (string, bool) {
	cleaned := filepath.Clean(execPath)
	parts := strings.Split(filepath.ToSlash(cleaned), "/")
	if len(parts) < 5 {
		return "", false
	}
	n := len(parts)
	if parts[n-1] != "portico-server" || parts[n-2] != "server" || parts[n-3] != "Resources" || parts[n-4] != "Contents" {
		return "", false
	}
	appDir := filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(cleaned))))
	if !strings.HasSuffix(appDir, ".app") {
		return "", false
	}
	return appDir, true
}

func dirWritable(dir string) bool {
	if dir == "" {
		return false
	}
	f, err := os.CreateTemp(dir, ".portico-write-check-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}
