//go:build darwin

package updates

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func platformCanSelfUpdate(kind, execPath string) bool {
	if kind != "macos" {
		return false
	}
	appDir, ok := macosAppBundle(execPath)
	if !ok {
		return false
	}
	return dirWritable(appDir) && dirWritable(filepath.Dir(appDir))
}

func (c *Checker) applyPlatform(ctx context.Context, artifactPath, stagingDir string) (restartKind, error) {
	execPath, err := c.currentExecPath()
	if err != nil {
		return restartNone, err
	}
	appDir, ok := macosAppBundle(execPath)
	if !ok {
		return restartNone, unsupportedInstallError("macos")
	}
	expandDir := filepath.Join(stagingDir, "expanded")
	if err := expandMacOSPkg(ctx, artifactPath, expandDir); err != nil {
		return restartNone, err
	}
	newApp, err := findExpandedApp(expandDir)
	if err != nil {
		return restartNone, err
	}
	binPath := filepath.Join(newApp, "Contents", "Resources", "server", "portico-server")
	info, err := os.Stat(binPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return restartNone, fmt.Errorf("expanded macOS package is missing portico-server")
	}

	parent := filepath.Dir(appDir)
	stageApp := filepath.Join(parent, ".Portico-Media-Server.app.new")
	backupApp := filepath.Join(parent, ".Portico-Media-Server.app.prev")
	_ = os.RemoveAll(stageApp)
	_ = os.RemoveAll(backupApp)
	if err := os.MkdirAll(stageApp, 0o755); err != nil {
		return restartNone, fmt.Errorf("staging macOS app bundle: %w", err)
	}
	if err := copyTree(newApp, stageApp); err != nil {
		_ = os.RemoveAll(stageApp)
		return restartNone, fmt.Errorf("copying macOS app bundle: %w", err)
	}
	if err := os.Rename(appDir, backupApp); err != nil {
		_ = os.RemoveAll(stageApp)
		return restartNone, fmt.Errorf("backing up macOS app bundle: %w", err)
	}
	if err := os.Rename(stageApp, appDir); err != nil {
		_ = os.Rename(backupApp, appDir)
		_ = os.RemoveAll(stageApp)
		return restartNone, fmt.Errorf("swapping macOS app bundle: %w", err)
	}
	_ = os.RemoveAll(backupApp)
	return restartExec, nil
}

func expandMacOSPkg(ctx context.Context, pkgPath, expandDir string) error {
	cmd := exec.CommandContext(ctx, "pkgutil", "--expand-full", pkgPath, expandDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("expanding macOS installer package: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func findExpandedApp(expandDir string) (string, error) {
	direct := filepath.Join(expandDir, "Applications", "Portico Media Server.app")
	if info, err := os.Stat(direct); err == nil && info.IsDir() {
		return direct, nil
	}
	var found string
	_ = filepath.WalkDir(expandDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() && d.Name() == "Portico Media Server.app" {
			found = path
			return filepath.SkipAll
		}
		return nil
	})
	if found == "" {
		return "", fmt.Errorf("expanded macOS package does not contain Portico Media Server.app")
	}
	return found, nil
}
