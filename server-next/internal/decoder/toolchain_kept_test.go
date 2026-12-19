package decoder

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/decodertest"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
)

// An answer kept for exactly this program and its libraries is used without asking the
// program again; one kept for other files is not.
func TestAKeptToolchainAnswerIsUsedOnlyForTheSameProgram(t *testing.T) {
	ffmpeg, err := exec.LookPath(decodertest.QualifiedFFmpeg(t))
	if err != nil {
		t.Fatal(err)
	}
	files := toolFiles(ffmpeg)
	if files == "" {
		t.Skip("this program's libraries cannot be listed here")
	}
	file := filepath.Join(t.TempDir(), "kept.json")
	keep := func(files string) {
		raw, _ := json.Marshal(keptToolchain{Files: files, Facts: ToolchainFacts{Identity: "kept", Version: "kept",
			Encoders: map[string]bool{"libx264": true}, Muxers: map[string]bool{"hls": true}}})
		if err := os.WriteFile(file, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	keep(files)
	if facts, err := ProbeToolchainKept(context.Background(), ffmpeg, file); err != nil || facts.Version != "kept" {
		t.Fatalf("the kept answer was not used: %q, %v", facts.Version, err)
	}
	// Another program's answer: asking is refused here by an ended context, which shows it was asked.
	keep("other files")
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	if facts, err := ProbeToolchainKept(ended, ffmpeg, file); err == nil {
		t.Fatalf("an answer kept for other files was used: %q", facts.Version)
	}
}

// A pre-upgrade v1 ffmpeg-abilities.json (hashed without environment/inode
// metadata) or a kept file from a different PATH/driver environment must be
// invalidated automatically so CurrentToolchain().Identity stays aligned with
// HardwareDetector's RuntimeIdentity.
func TestKeptToolchainInvalidatesLegacyV1CacheAndEnvironmentDrift(t *testing.T) {
	ffmpeg, err := exec.LookPath(decodertest.QualifiedFFmpeg(t))
	if err != nil {
		t.Fatal(err)
	}
	ffmpeg, err = filepath.Abs(ffmpeg)
	if err != nil {
		t.Fatal(err)
	}
	if toolFiles(ffmpeg) == "" {
		t.Skip("this program's libraries cannot be listed here")
	}

	// Build a legacy v1 file hash (path/size/mtime only, no v2 prefix or env).
	libraries, err := mediaexec.ResolveLibraries(ffmpeg, ffmpeg, nil)
	if err != nil {
		t.Fatal(err)
	}
	legacySum := sha256.New()
	for _, f := range append([]string{ffmpeg}, libraries...) {
		info, err := os.Stat(f)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(legacySum, "%s\x00%d\x00%d\n", f, info.Size(), info.ModTime().UnixNano())
	}
	legacyFiles := hex.EncodeToString(legacySum.Sum(nil))

	file := filepath.Join(t.TempDir(), "ffmpeg-abilities.json")
	stale := keptToolchain{
		Files: legacyFiles,
		Facts: ToolchainFacts{
			Identity: "stale-pre-upgrade-identity",
			Version:  "stale-version",
			Encoders: map[string]bool{"libx264": true},
			Muxers:   map[string]bool{"hls": true},
		},
	}
	raw, _ := json.Marshal(stale)
	if err := os.WriteFile(file, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	facts, err := ProbeToolchainKept(context.Background(), ffmpeg, file)
	if err != nil {
		t.Fatalf("ProbeToolchainKept failed on legacy v1 cache: %v", err)
	}
	liveID, _, err := inventoryIdentity(context.Background(), ffmpeg)
	if err != nil {
		t.Fatal(err)
	}
	if facts.Identity != liveID || facts.Version == "stale-version" {
		t.Fatalf("legacy v1 cache was not invalidated: got identity=%q version=%q, want identity=%q", facts.Identity, facts.Version, liveID)
	}

	// Changing PATH changes the runtime identity on Linux; ProbeToolchainKept
	// must NOT return the cached entry from the prior PATH.
	t.Setenv("PATH", os.Getenv("PATH")+":/portico-kept-env-drift")
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	if drifted, err := ProbeToolchainKept(ended, ffmpeg, file); err == nil {
		t.Fatalf("kept toolchain was reused after PATH changed: identity=%q", drifted.Identity)
	}

	// RefreshToolchainKept must bypass a matching cache and write fresh facts.
	refreshed, err := RefreshToolchainKept(context.Background(), ffmpeg, file)
	if err != nil {
		t.Fatalf("RefreshToolchainKept failed: %v", err)
	}
	wantNewID, _, err := inventoryIdentity(context.Background(), ffmpeg)
	if err != nil {
		t.Fatal(err)
	}
	if refreshed.Identity != wantNewID {
		t.Fatalf("RefreshToolchainKept identity=%q, want %q", refreshed.Identity, wantNewID)
	}
}
