//go:build linux

package mediaexec

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestRuntimeIdentityRevalidatesSameSizeLibraryEdit(t *testing.T) {
	tool := copyCacheELF(t)
	extra := filepath.Join(t.TempDir(), "explicit-runtime-input")
	if err := os.WriteFile(extra, []byte("before"), 0600); err != nil {
		t.Fatal(err)
	}
	configured.Lock()
	prior := configured.libraries
	configured.libraries = []string{extra}
	configured.Unlock()
	t.Cleanup(func() { configured.Lock(); configured.libraries = prior; configured.Unlock() })
	before, complete, err := RuntimeIdentity(context.Background(), tool)
	if err != nil || !complete {
		t.Fatal(before, complete, err)
	}
	info, err := os.Stat(extra)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(extra, []byte("after!"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(extra, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	after, complete, err := RuntimeIdentity(context.Background(), tool)
	if err != nil || !complete || before == after {
		t.Fatal("runtime library generation was reused", before, after, complete, err)
	}
}

func TestRuntimeIdentityScriptsDoNotGrantCacheableClosure(t *testing.T) {
	tool := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(tool, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	identity, complete, err := RuntimeIdentity(context.Background(), tool)
	if err != nil || complete || identity == "" {
		t.Fatal(identity, complete, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	identity, complete, err = RuntimeIdentity(ctx, tool)
	if !errors.Is(err, context.Canceled) || complete || identity != "" {
		t.Fatal(identity, complete, err)
	}
}

func TestRuntimeFingerprintTracksEnvironmentAndMetadataChanges(t *testing.T) {
	tool := copyCacheELF(t)
	first := RuntimeFingerprint(tool)
	if first == "" {
		t.Fatal("expected non-empty runtime fingerprint for native ELF")
	}
	if again := RuntimeFingerprint(tool); again != first {
		t.Fatalf("fingerprint changed without mutations: %q vs %q", first, again)
	}

	t.Run("PATH change invalidates fingerprint", func(t *testing.T) {
		t.Setenv("PATH", os.Getenv("PATH")+":/portico-fingerprint-test")
		if got := RuntimeFingerprint(tool); got == "" || got == first {
			t.Fatalf("PATH change did not alter fingerprint: before=%q after=%q", first, got)
		}
	})

	t.Run("LIBVA_DRIVER_NAME change invalidates fingerprint", func(t *testing.T) {
		t.Setenv("LIBVA_DRIVER_NAME", "iHD-fingerprint-test")
		if got := RuntimeFingerprint(tool); got == "" || got == first {
			t.Fatalf("LIBVA_DRIVER_NAME change did not alter fingerprint: before=%q after=%q", first, got)
		}
	})

	t.Run("replacement preserving mtime invalidates via inode/ctime", func(t *testing.T) {
		info, err := os.Stat(tool)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(tool)
		if err != nil {
			t.Fatal(err)
		}
		replacement := tool + ".new"
		if err := os.WriteFile(replacement, raw, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(replacement, info.ModTime(), info.ModTime()); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(replacement, tool); err != nil {
			t.Fatal(err)
		}
		if got := RuntimeFingerprint(tool); got == "" || got == first {
			t.Fatalf("same-mtime inode replacement did not alter fingerprint: before=%q after=%q", first, got)
		}
	})
}
