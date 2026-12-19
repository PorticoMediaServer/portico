package decoder

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
)

// Asking ffmpeg what it can do takes several seconds: seven runs of it in its
// sandbox, and reading every byte of the program and its libraries to name
// exactly what was asked. The answer only changes when the program, one of its
// libraries, or the runtime environment allowlist does, so it is kept in a file
// between starts.
//
// The kept answer is trusted when the program, every library it loads, and the
// child environment match the runtime fingerprint recorded when it was made.
// That is checked from file metadata and environment without opening libraries,
// in a few milliseconds.

// keptToolchain is the file's content.
type keptToolchain struct {
	// Files names the program, its libraries, and the runtime environment as
	// they were: see toolFiles.
	Files string         `json:"files"`
	Facts ToolchainFacts `json:"facts"`
}

// toolFiles names a program, the libraries it loads, and the child runtime
// environment allowlist, or is "" when that cannot be told (then nothing is kept).
func toolFiles(path string) string {
	return mediaexec.RuntimeFingerprint(path)
}

// ProbeToolchainKept is ProbeToolchain that keeps its answer in file between
// starts of the server. A file that is missing, damaged or about another
// runtime fingerprint is ignored and written again. An empty file name keeps
// nothing.
func ProbeToolchainKept(ctx context.Context, ffmpeg, file string) (ToolchainFacts, error) {
	return probeToolchainKept(ctx, ffmpeg, file, false)
}

// RefreshToolchainKept bypasses any cached file entry, probes ffmpeg freshly,
// and rewrites file when the runtime fingerprint stays stable across the probe.
func RefreshToolchainKept(ctx context.Context, ffmpeg, file string) (ToolchainFacts, error) {
	return probeToolchainKept(ctx, ffmpeg, file, true)
}

func probeToolchainKept(ctx context.Context, ffmpeg, file string, force bool) (ToolchainFacts, error) {
	files := ""
	path, err := exec.LookPath(ffmpeg)
	if err == nil && file != "" {
		if path, err = filepath.Abs(path); err == nil {
			files = toolFiles(path)
		}
	}
	if !force && files != "" {
		var kept keptToolchain
		if raw, err := os.ReadFile(file); err == nil && json.Unmarshal(raw, &kept) == nil && kept.Files == files &&
			kept.Facts.Identity != "" && kept.Facts.Version != "" && len(kept.Facts.Encoders) > 0 && len(kept.Facts.Muxers) > 0 {
			kept.Facts.inventoryCacheable = true
			return kept.Facts, nil
		}
	}
	facts, err := ProbeToolchain(ctx, ffmpeg)
	// Kept only if nothing changed while it was being asked.
	if err == nil && files != "" && facts.inventoryCacheable && toolFiles(path) == files {
		if raw, err := json.Marshal(keptToolchain{Files: files, Facts: facts}); err == nil {
			temporary := file + ".new"
			if os.WriteFile(temporary, raw, 0o600) == nil {
				_ = os.Rename(temporary, file)
			}
		}
	}
	return facts, err
}
