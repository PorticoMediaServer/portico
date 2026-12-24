//go:build !windows && !darwin

package updates

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
)

func platformCanSelfUpdate(kind, execPath string) bool {
	if kind != "binary" {
		return false
	}
	return dirWritable(filepath.Dir(execPath))
}

func (c *Checker) applyPlatform(_ context.Context, artifactPath, stagingDir string) (restartKind, error) {
	installDir, err := c.currentInstallDir()
	if err != nil {
		return restartNone, err
	}
	extracted := filepath.Join(stagingDir, "extracted")
	if err := os.MkdirAll(extracted, 0o700); err != nil {
		return restartNone, err
	}
	if err := extractTarGz(artifactPath, extracted); err != nil {
		return restartNone, fmt.Errorf("extracting server archive: %w", err)
	}
	binPath := filepath.Join(extracted, "portico-server")
	info, err := os.Stat(binPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return restartNone, fmt.Errorf("update archive does not contain a valid portico-server binary")
	}
	if info.Mode()&0o111 == 0 {
		if err := os.Chmod(binPath, info.Mode()|0o755); err != nil {
			return restartNone, fmt.Errorf("marking portico-server executable: %w", err)
		}
	}
	if err := swapInstallDir(installDir, extracted, "portico-server"); err != nil {
		return restartNone, err
	}
	return restartExec, nil
}
