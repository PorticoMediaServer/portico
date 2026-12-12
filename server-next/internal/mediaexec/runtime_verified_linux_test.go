//go:build linux

package mediaexec

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestVerifiedRuntimeIdentityReusesUnchangedAndInvalidatesImmediately(t *testing.T) {
	src, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(t.TempDir(), "tool")
	if err := os.WriteFile(bin, raw, 0o755); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	if _, ok := VerifiedRuntimeIdentity(ctx, bin); ok {
		t.Fatal("cold binary should miss before initial RuntimeIdentity hash")
	}
	first, cacheable, err := RuntimeIdentity(ctx, bin)
	if err != nil || first == "" || !cacheable {
		t.Fatalf("RuntimeIdentity: %q, cacheable=%v, %v", first, cacheable, err)
	}
	verified, ok := VerifiedRuntimeIdentity(ctx, bin)
	if !ok || verified != first {
		t.Fatalf("VerifiedRuntimeIdentity = (%q, %v), want (%q, true)", verified, ok, first)
	}

	// Updating file metadata invalidates immediately without waiting for any recheck window.
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(bin, future, future); err != nil {
		t.Fatal(err)
	}
	if _, ok := VerifiedRuntimeIdentity(ctx, bin); ok {
		t.Fatal("VerifiedRuntimeIdentity returned stale entry after Chtimes")
	}

	// Re-hash after metadata change: generation is part of the identity, so a fresh digest is produced.
	second, _, err := RuntimeIdentity(ctx, bin)
	if err != nil || second == "" || second == first {
		t.Fatalf("re-hashed RuntimeIdentity = %q, %v; want new digest distinct from %q", second, err, first)
	}
	if got, ok := VerifiedRuntimeIdentity(ctx, bin); !ok || got != second {
		t.Fatalf("VerifiedRuntimeIdentity after refresh = (%q, %v), want (%q, true)", got, ok, second)
	}
	replacement := bin + ".new"
	if err := os.WriteFile(replacement, append(raw, 0x00), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, bin); err != nil {
		t.Fatal(err)
	}
	if _, ok := VerifiedRuntimeIdentity(ctx, bin); ok {
		t.Fatal("VerifiedRuntimeIdentity returned stale entry after binary replacement")
	}
	third, _, err := RuntimeIdentity(ctx, bin)
	if err != nil || third == "" || third == second {
		t.Fatalf("replaced RuntimeIdentity = %q (%v), want new digest distinct from %q", third, err, second)
	}
}
