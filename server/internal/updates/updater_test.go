package updates

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
)

func TestEmbeddedReleasePublicKeyMatchesTrustFile(t *testing.T) {
	want, err := os.ReadFile(filepath.Join("..", "..", "..", "trust", "release-public-key.bin"))
	if err != nil {
		t.Fatalf("reading trust/release-public-key.bin: %v", err)
	}
	got := defaultReleasePublicKey()
	if len(got) != ed25519.PublicKeySize {
		t.Fatalf("embedded key length = %d, want %d", len(got), ed25519.PublicKeySize)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("embedded release-public-key.bin differs from trust/release-public-key.bin")
	}
}

func openTestSettings(t *testing.T) *settings.Settings {
	t.Helper()
	d, err := db.Open(context.Background(), filepath.Join(t.TempDir(), "main.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	st, _, err := settings.Open(context.Background(), d)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func TestChannelSelectionStableVsNightly(t *testing.T) {
	releasesJSON := `[
		{"tag_name":"v0.2.0-nightly.10","name":"Draft Nightly","draft":true,"prerelease":true},
		{"tag_name":"v0.0.9","name":"Internal 0.0.9","draft":false,"prerelease":false},
		{"tag_name":"v0.2.0-dev","name":"Dev build","draft":false,"prerelease":true},
		{"tag_name":"v0.1.5-nightly.1","name":"Unsealed nightly","draft":false,"prerelease":true,"assets":[{"name":"portico-media-server-linux-x64-UNSEALED-NOT-FOR-USE.tar.gz"}]},
		{"tag_name":"v0.1.0","name":"Portico 0.1.0","draft":false,"prerelease":false},
		{"tag_name":"v0.1.1-nightly.2","name":"Portico 0.1.1-nightly.2","draft":false,"prerelease":true},
		{"tag_name":"v0.1.1-nightly.10","name":"Portico 0.1.1-nightly.10","draft":false,"prerelease":true},
		{"tag_name":"v0.1.1-beta.1","name":"Portico 0.1.1-beta.1","draft":false,"prerelease":true}
	]`

	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(releasesJSON))
	}))
	defer feed.Close()

	st := openTestSettings(t)
	t.Setenv("PORTICO_UPDATES_ORIGIN", feed.URL)
	c := &Checker{Settings: st, Version: "v0.1.0", Now: time.Now}

	// Default stable channel skips prereleases, drafts, dev builds, unsealed, and 0.0.x.
	got := c.Check(context.Background())
	if got.Error != "" {
		t.Fatalf("stable check error: %s", got.Error)
	}
	if got.Channel != settings.UpdateChannelStable {
		t.Fatalf("expected stable channel, got %q", got.Channel)
	}
	if got.Newest == nil || got.Newest.Version != "v0.1.0" || got.Newer {
		t.Fatalf("stable expected v0.1.0 (newer=false), got newest=%+v newer=%v", got.Newest, got.Newer)
	}

	// Nightly channel picks highest SemVer prerelease (v0.1.1-nightly.10 > nightly.2 > beta.1),
	// still skipping drafts, 0.0.x, dev, and unsealed releases.
	if _, err := st.Write(context.Background(), 0, "general", json.RawMessage(`{"updateChannel":"nightly"}`), -1, time.Now()); err != nil {
		t.Fatal(err)
	}
	got = c.Check(context.Background())
	if got.Error != "" {
		t.Fatalf("nightly check error: %s", got.Error)
	}
	if got.Channel != settings.UpdateChannelNightly {
		t.Fatalf("expected nightly channel, got %q", got.Channel)
	}
	if got.Newest == nil || got.Newest.Version != "v0.1.1-nightly.10" || !got.Newer {
		t.Fatalf("nightly expected v0.1.1-nightly.10 (newer=true), got newest=%+v newer=%v", got.Newest, got.Newer)
	}

	// When a higher stable release (v0.2.0) exists, nightly channel also picks it.
	higherStable := `[
		{"tag_name":"v0.1.1-nightly.10","draft":false,"prerelease":true},
		{"tag_name":"v0.2.0","draft":false,"prerelease":false}
	]`
	rel, err := selectRelease([]byte(higherStable), settings.UpdateChannelNightly)
	if err != nil || rel.Version != "v0.2.0" {
		t.Fatalf("nightly should pick higher stable v0.2.0, got %+v err=%v", rel, err)
	}
}

func makeTarGzBytes(t *testing.T, files map[string]struct {
	body []byte
	mode int64
	link string
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, spec := range files {
		if spec.link != "" {
			if err := tw.WriteHeader(&tar.Header{
				Name:     name,
				Typeflag: tar.TypeSymlink,
				Linkname: spec.link,
				Mode:     0o777,
			}); err != nil {
				t.Fatal(err)
			}
			continue
		}
		mode := spec.mode
		if mode == 0 {
			mode = 0o644
		}
		if err := tw.WriteHeader(&tar.Header{
			Name:     name,
			Typeflag: tar.TypeReg,
			Mode:     mode,
			Size:     int64(len(spec.body)),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(spec.body); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

type signedReleaseFixture struct {
	pub           ed25519.PublicKey
	priv          ed25519.PrivateKey
	manifestBytes []byte
	sigBytes      []byte
	artifactBytes []byte
	assetName     string
	server        *httptest.Server
}

func newSignedReleaseFixture(t *testing.T, opts func(*releaseManifest, *[]byte, *[]byte)) *signedReleaseFixture {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	assetName := "portico-media-server-linux-x64.tar.gz"
	artifact := makeTarGzBytes(t, map[string]struct {
		body []byte
		mode int64
		link string
	}{
		"portico-server": {body: []byte("#!/bin/sh\necho new-version\n"), mode: 0o755},
		"web/index.html": {body: []byte("<html>new</html>"), mode: 0o644},
	})
	sum := sha256.Sum256(artifact)
	manifest := releaseManifest{
		Schema:       1,
		SourceCommit: "abcdef1234567890",
		Files: []releaseManifestFile{
			{Path: assetName, Bytes: int64(len(artifact)), SHA256: hex.EncodeToString(sum[:])},
		},
		ServerBuilds: []releaseServerBuild{
			{Target: "linux-amd64", ArtifactSHA256: hex.EncodeToString(sum[:]), BuildID: "123", Sealed: true, DevelopmentEngine: false},
		},
	}

	var customSig []byte
	if opts != nil {
		opts(&manifest, &artifact, &customSig)
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	sigBytes := customSig
	if sigBytes == nil {
		sigBytes = ed25519.Sign(priv, manifestBytes)
	}

	fx := &signedReleaseFixture{
		pub:           pub,
		priv:          priv,
		manifestBytes: manifestBytes,
		sigBytes:      sigBytes,
		artifactBytes: artifact,
		assetName:     assetName,
	}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/release":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.2.0",
				"name":     "Portico 0.2.0",
				"assets": []map[string]string{
					{"name": "release-manifest.json", "browser_download_url": srv.URL + "/manifest.json"},
					{"name": "release-manifest.sig", "browser_download_url": srv.URL + "/manifest.sig"},
					{"name": assetName, "browser_download_url": srv.URL + "/artifact"},
				},
			})
		case "/manifest.json":
			_, _ = w.Write(fx.manifestBytes)
		case "/manifest.sig":
			_, _ = w.Write(fx.sigBytes)
		case "/artifact":
			_, _ = w.Write(fx.artifactBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	fx.server = srv
	t.Cleanup(srv.Close)
	return fx
}

func TestSignedUpdateVerificationAndAtomicSwap(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux tar.gz binary apply test")
	}
	fx := newSignedReleaseFixture(t, nil)

	installDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(installDir, "portico-server"), []byte("old-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(installDir, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, "web", "index.html"), []byte("<html>old</html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Unrelated user file in installDir must be preserved.
	if err := os.WriteFile(filepath.Join(installDir, "custom.txt"), []byte("keep-me"), 0o644); err != nil {
		t.Fatal(err)
	}

	var restarted atomic.Bool
	t.Setenv("PORTICO_UPDATES_ORIGIN", fx.server.URL+"/release")
	c := &Checker{
		Version:       "v0.1.0",
		DataDir:       t.TempDir(),
		PublicKey:     fx.pub,
		Now:           time.Now,
		restartDelay:  -1,
		installDir:    installDir,
		targetOS:      "linux",
		targetArch:    "amd64",
		installKindFn: func() string { return "binary" },
		OnRestart:     func() { restarted.Store(true) },
	}
	st := c.Check(context.Background())
	if !st.Newer || !st.CanSelfUpdate {
		t.Fatalf("expected newer + canSelfUpdate, got %+v", st)
	}
	started, err := c.StartInstall(context.Background())
	if err != nil {
		t.Fatalf("StartInstall failed: %v", err)
	}
	if started.Apply.Phase != ApplyDownloading || started.Apply.TargetVersion != "v0.2.0" {
		t.Fatalf("unexpected initial apply state: %+v", started.Apply)
	}
	c.WaitApply()

	final := c.State()
	if final.Apply.Phase != ApplyRestarting || final.Apply.Error != "" {
		t.Fatalf("expected restarting without error, got %+v", final.Apply)
	}
	if !restarted.Load() {
		t.Fatal("OnRestart was not called")
	}
	gotBin, err := os.ReadFile(filepath.Join(installDir, "portico-server"))
	if err != nil || !strings.Contains(string(gotBin), "new-version") {
		t.Fatalf("binary was not updated: %q err=%v", gotBin, err)
	}
	gotWeb, err := os.ReadFile(filepath.Join(installDir, "web", "index.html"))
	if err != nil || string(gotWeb) != "<html>new</html>" {
		t.Fatalf("web asset was not updated: %q err=%v", gotWeb, err)
	}
	gotKeep, err := os.ReadFile(filepath.Join(installDir, "custom.txt"))
	if err != nil || string(gotKeep) != "keep-me" {
		t.Fatalf("unrelated file in installDir was disturbed: %q err=%v", gotKeep, err)
	}
}

func TestVerificationRejectsTamperingWrongKeyUnsealedAndBadHash(t *testing.T) {
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)

	cases := []struct {
		name    string
		pubKey  ed25519.PublicKey
		mutate  func(*releaseManifest, *[]byte, *[]byte)
		tamper  bool
		wantErr string
	}{
		{
			name:    "wrong public key",
			pubKey:  otherPub,
			wantErr: "signature verification failed",
		},
		{
			name:    "tampered manifest bytes",
			tamper:  true,
			wantErr: "signature verification failed",
		},
		{
			name: "unsealed server build",
			mutate: func(m *releaseManifest, _ *[]byte, _ *[]byte) {
				m.ServerBuilds[0].Sealed = false
			},
			wantErr: "unsealed or development",
		},
		{
			name: "development engine build",
			mutate: func(m *releaseManifest, _ *[]byte, _ *[]byte) {
				m.ServerBuilds[0].DevelopmentEngine = true
			},
			wantErr: "unsealed or development",
		},
		{
			name: "SHA-256 mismatch",
			mutate: func(_ *releaseManifest, artifact *[]byte, _ *[]byte) {
				cp := append([]byte(nil), (*artifact)...)
				cp[len(cp)-1] ^= 0xff
				*artifact = cp
			},
			wantErr: "SHA-256 verification failed",
		},
		{
			name: "size mismatch (truncated artifact)",
			mutate: func(_ *releaseManifest, artifact *[]byte, _ *[]byte) {
				*artifact = (*artifact)[:len(*artifact)-5]
			},
			wantErr: "size mismatch",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newSignedReleaseFixture(t, tc.mutate)
			if tc.tamper {
				fx.manifestBytes = append(fx.manifestBytes, ' ')
			}
			installDir := t.TempDir()
			if err := os.WriteFile(filepath.Join(installDir, "portico-server"), []byte("original"), 0o755); err != nil {
				t.Fatal(err)
			}
			key := fx.pub
			if tc.pubKey != nil {
				key = tc.pubKey
			}
			var restarted atomic.Bool
			t.Setenv("PORTICO_UPDATES_ORIGIN", fx.server.URL+"/release")
			c := &Checker{
				Version:       "v0.1.0",
				DataDir:       t.TempDir(),
				PublicKey:     key,
				Now:           time.Now,
				restartDelay:  -1,
				installDir:    installDir,
				targetOS:      "linux",
				targetArch:    "amd64",
				installKindFn: func() string { return "binary" },
				OnRestart:     func() { restarted.Store(true) },
			}
			c.Check(context.Background())
			if _, err := c.StartInstall(context.Background()); err != nil {
				t.Fatalf("StartInstall failed unexpectedly: %v", err)
			}
			c.WaitApply()

			got := c.State()
			if got.Apply.Phase != ApplyFailed || !strings.Contains(got.Apply.Error, tc.wantErr) {
				t.Fatalf("expected failure containing %q, got %+v", tc.wantErr, got.Apply)
			}
			if restarted.Load() {
				t.Fatal("OnRestart must never be called after verification failure")
			}
			orig, _ := os.ReadFile(filepath.Join(installDir, "portico-server"))
			if string(orig) != "original" {
				t.Fatalf("original binary was modified after failed verification: %q", orig)
			}
		})
	}
}

func TestArchiveExtractionRejectsTraversalAndEscapingSymlinks(t *testing.T) {
	badTar := makeTarGzBytes(t, map[string]struct {
		body []byte
		mode int64
		link string
	}{
		"../escape.txt": {body: []byte("boom"), mode: 0o644},
	})
	tarPath := filepath.Join(t.TempDir(), "bad.tar.gz")
	if err := os.WriteFile(tarPath, badTar, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := extractTarGz(tarPath, t.TempDir()); err == nil {
		t.Fatal("expected tar path traversal to fail")
	}

	badSymTar := makeTarGzBytes(t, map[string]struct {
		body []byte
		mode int64
		link string
	}{
		"sub/link": {link: "../../etc/passwd"},
	})
	symPath := filepath.Join(t.TempDir(), "sym.tar.gz")
	if err := os.WriteFile(symPath, badSymTar, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := extractTarGz(symPath, t.TempDir()); err == nil {
		t.Fatal("expected escaping symlink in tar to fail")
	}

	// Bad zip with traversal.
	zipPath := filepath.Join(t.TempDir(), "bad.zip")
	zf, err := os.Create(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(zf)
	w, err := zw.Create("../evil.exe")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte("x"))
	_ = zw.Close()
	_ = zf.Close()
	if err := extractZip(zipPath, t.TempDir()); err == nil {
		t.Fatal("expected zip path traversal to fail")
	}
}

func TestSwapInstallDirRollsBackOnFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission rollback test")
	}
	installDir := t.TempDir()
	extracted := t.TempDir()

	if err := os.WriteFile(filepath.Join(installDir, "portico-server"), []byte("old-server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, "aa-first"), []byte("old-first"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Make a conflicting non-empty directory at a path that the new archive replaces with a regular file,
	// OR simulate rename failure by making a non-empty directory where rename cannot overwrite on Unix.
	// Wait: swapInstallDir backs up dst to backupDir first; to trigger a failure mid-swap,
	// place an un-removable root-like obstacle? Instead, test missing required binary first, and
	// trigger a mid-swap rename error by removing write permission on stageNew? No, let's test:
	// 1. Missing required binary leaves installDir untouched.
	if err := os.WriteFile(filepath.Join(extracted, "aa-first"), []byte("new-first"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := swapInstallDir(installDir, extracted, "portico-server"); err == nil {
		t.Fatal("expected error when required binary is missing")
	}
	if raw, _ := os.ReadFile(filepath.Join(installDir, "portico-server")); string(raw) != "old-server" {
		t.Fatalf("installDir modified when binary missing: %q", raw)
	}

	// 2. Simulated failure mid-swap restores already-swapped files from backup.
	if err := os.WriteFile(filepath.Join(extracted, "portico-server"), []byte("new-server"), 0o755); err != nil {
		t.Fatal(err)
	}
	origRename := renameFile
	calls := 0
	renameFile = func(oldpath, newpath string) error {
		calls++
		// Fail installing portico-server after aa-first was already backed up and replaced.
		if strings.HasSuffix(newpath, "portico-server") && !strings.Contains(newpath, ".portico-update-prev") {
			return errors.New("injected rename failure")
		}
		return origRename(oldpath, newpath)
	}
	err := swapInstallDir(installDir, extracted, "portico-server")
	renameFile = origRename
	if err == nil || !strings.Contains(err.Error(), "injected rename failure") {
		t.Fatalf("expected injected rename failure, got %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(installDir, "aa-first")); string(raw) != "old-first" {
		t.Fatalf("aa-first was not rolled back after mid-swap failure: %q", raw)
	}
	if raw, _ := os.ReadFile(filepath.Join(installDir, "portico-server")); string(raw) != "old-server" {
		t.Fatalf("portico-server was not rolled back after mid-swap failure: %q", raw)
	}

	// 3. Successful swap updates all files and cleans up staging/backup dirs.
	if err := swapInstallDir(installDir, extracted, "portico-server"); err != nil {
		t.Fatalf("swapInstallDir failed: %v", err)
	}
	if raw, _ := os.ReadFile(filepath.Join(installDir, "portico-server")); string(raw) != "new-server" {
		t.Fatalf("expected new-server, got %q", raw)
	}
	if raw, _ := os.ReadFile(filepath.Join(installDir, "aa-first")); string(raw) != "new-first" {
		t.Fatalf("expected new-first, got %q", raw)
	}
	for _, leftover := range []string{".portico-update-new", ".portico-update-prev"} {
		if _, err := os.Stat(filepath.Join(installDir, leftover)); !os.IsNotExist(err) {
			t.Errorf("leftover temp dir %s was not cleaned up", leftover)
		}
	}
}

func TestIdleGatedAutoInstallDefersWhileBusy(t *testing.T) {
	fx := newSignedReleaseFixture(t, nil)
	st := openTestSettings(t)
	if _, err := st.Write(context.Background(), 0, "general", json.RawMessage(`{"autoInstall":true}`), -1, time.Now()); err != nil {
		t.Fatal(err)
	}

	var idle atomic.Bool
	idle.Store(false)
	var applied atomic.Bool
	var restarted atomic.Bool

	t.Setenv("PORTICO_UPDATES_ORIGIN", fx.server.URL+"/release")
	c := &Checker{
		Settings:        st,
		Version:         "v0.1.0",
		DataDir:         t.TempDir(),
		PublicKey:       fx.pub,
		Now:             time.Now,
		IsIdle:          func() bool { return idle.Load() },
		firstCheckDelay: 10 * time.Millisecond,
		checkInterval:   time.Hour,
		idleInterval:    15 * time.Millisecond,
		restartDelay:    -1,
		installDir:      t.TempDir(),
		targetOS:        "linux",
		targetArch:      "amd64",
		installKindFn:   func() string { return "binary" },
		canSelfUpdateFn: func() bool { return true },
		applyFn: func(_ context.Context, _ string, _ string) (restartKind, error) {
			applied.Store(true)
			return restartExec, nil
		},
		OnRestart: func() { restarted.Store(true) },
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		c.Run(ctx)
	}()

	// Wait until the initial check completes.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if c.State().CheckedAt != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if c.State().CheckedAt == nil || !c.State().Newer {
		t.Fatalf("expected update check to find v0.2.0, got %+v", c.State())
	}

	// While busy, auto-install must NOT run.
	time.Sleep(80 * time.Millisecond)
	if applied.Load() || restarted.Load() || c.State().Apply.Phase != ApplyIdle {
		t.Fatalf("auto-install ran while server was busy: applied=%v restarted=%v state=%+v", applied.Load(), restarted.Load(), c.State().Apply)
	}

	// Mark server idle: next idle poll must download, verify, apply, and trigger restart.
	idle.Store(true)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && !restarted.Load() {
		time.Sleep(15 * time.Millisecond)
	}
	cancel()
	<-done
	c.WaitApply()

	if !applied.Load() || !restarted.Load() {
		t.Fatalf("expected auto-install to complete once idle: applied=%v restarted=%v state=%+v", applied.Load(), restarted.Load(), c.State().Apply)
	}
}

func TestUnsupportedInstallRefusesSelfUpdate(t *testing.T) {
	for _, kind := range []string{"docker", "systemd"} {
		c := &Checker{
			Version:       "v0.1.0",
			Now:           time.Now,
			installKindFn: func() string { return kind },
		}
		st := c.State()
		if st.CanSelfUpdate {
			t.Errorf("%s must report CanSelfUpdate=false", kind)
		}
		_, err := c.StartInstall(context.Background())
		if !errors.Is(err, ErrUnsupportedInstall) {
			t.Errorf("%s StartInstall err = %v, want ErrUnsupportedInstall", kind, err)
		}
	}
}

func TestTargetAssetNamesAndMacOSBundleDetection(t *testing.T) {
	cases := []struct {
		goos, goarch, kind string
		portable           bool
		want               string
	}{
		{"linux", "amd64", "binary", false, "portico-media-server-linux-x64.tar.gz"},
		{"linux", "arm64", "binary", false, "portico-media-server-linux-arm64.tar.gz"},
		{"windows", "amd64", "windows", false, "Portico-Media-Server-Windows-x64-Setup.exe"},
		{"windows", "amd64", "windows", true, "Portico-Media-Server-Windows-x64-Portable.zip"},
		{"darwin", "arm64", "macos", false, "Portico-Media-Server-macOS-arm64.pkg"},
	}
	for _, tc := range cases {
		got, err := targetAssetName(tc.goos, tc.goarch, tc.kind, tc.portable)
		if err != nil || got != tc.want {
			t.Errorf("targetAssetName(%s,%s,%s,%v) = (%q, %v), want %q", tc.goos, tc.goarch, tc.kind, tc.portable, got, err, tc.want)
		}
	}
	if _, err := targetAssetName("linux", "amd64", "docker", false); !errors.Is(err, ErrUnsupportedInstall) {
		t.Errorf("docker should return ErrUnsupportedInstall, got %v", err)
	}
	if app, ok := macosAppBundle("/Applications/Portico Media Server.app/Contents/Resources/server/portico-server"); !ok || app != "/Applications/Portico Media Server.app" {
		t.Errorf("macosAppBundle failed: app=%q ok=%v", app, ok)
	}
	if _, ok := macosAppBundle("/usr/local/bin/portico-server"); ok {
		t.Error("bare binary should not match macOS .app bundle")
	}
	if err := checkAssetURL("http://github.com/PorticoMediaServer/portico/releases/download/v0.1.0/a", false); err == nil {
		t.Error("non-HTTPS asset URL must be rejected when not stand-in")
	}
	if err := checkAssetURL("https://github.com/PorticoMediaServer/portico/releases/download/v0.1.0/a", false); err != nil {
		t.Errorf("HTTPS asset URL should be accepted: %v", err)
	}
}
