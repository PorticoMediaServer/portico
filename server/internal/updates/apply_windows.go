//go:build windows

package updates

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

func platformCanSelfUpdate(kind, execPath string) bool {
	if kind != "windows" {
		return false
	}
	return dirWritable(filepath.Dir(execPath))
}

func (c *Checker) applyPlatform(_ context.Context, artifactPath, stagingDir string) (restartKind, error) {
	installDir, err := c.currentInstallDir()
	if err != nil {
		return restartNone, err
	}
	if isWindowsPortable(installDir) {
		extracted := filepath.Join(stagingDir, "extracted")
		if err := os.MkdirAll(extracted, 0o700); err != nil {
			return restartNone, err
		}
		if err := extractZip(artifactPath, extracted); err != nil {
			return restartNone, fmt.Errorf("extracting portable archive: %w", err)
		}
		if err := swapInstallDir(installDir, extracted, "portico-server.exe"); err != nil {
			return restartNone, err
		}
		return restartExec, nil
	}
	if err := launchWindowsInstaller(artifactPath, installDir); err != nil {
		return restartNone, err
	}
	return restartShutdown, nil
}

// launchWindowsInstaller starts the verified NSIS installer silently in a detached
// process so it outlives this server exiting and swaps the installed files cleanly.
func launchWindowsInstaller(setupExe, installDir string) error {
	cleanDir := filepath.Clean(installDir)
	if strings.ContainsAny(cleanDir, "\"\r\n\x00") {
		return errors.New("install directory contains unsupported characters")
	}
	// NSIS requires /D= to be the final argument with no surrounding quotes, even when
	// the destination path contains spaces.
	cmdLine := syscall.EscapeArg(setupExe) + " /S /D=" + cleanDir
	flags := uint32(windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW)

	cmd := exec.Command(setupExe)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine:       cmdLine,
		CreationFlags: flags | windows.CREATE_BREAKAWAY_FROM_JOB,
	}
	if err := cmd.Start(); err == nil {
		return nil
	}
	fallback := exec.Command(setupExe)
	fallback.SysProcAttr = &syscall.SysProcAttr{
		CmdLine:       cmdLine,
		CreationFlags: flags,
	}
	if err := fallback.Start(); err != nil {
		return fmt.Errorf("starting Windows installer: %w", err)
	}
	return nil
}
