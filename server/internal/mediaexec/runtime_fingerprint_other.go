//go:build !linux

package mediaexec

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"sort"
)

// RuntimeFingerprint hashes the stat metadata of executable and its resolved
// library closure plus the child environment allowlist, without reading file
// contents.
func RuntimeFingerprint(executable string) string {
	if !filepath.IsAbs(executable) || filepath.Clean(executable) != executable {
		return ""
	}
	libraries, err := ResolveLibraries(executable, executable, nil)
	if err != nil {
		return ""
	}
	paths := append([]string{executable}, libraries...)
	sort.Strings(paths)
	sum := sha256.New()
	sum.Write([]byte("v2\x00"))
	last := ""
	for _, file := range paths {
		if file == last {
			continue
		}
		last = file
		info, err := os.Stat(file)
		if err != nil || !info.Mode().IsRegular() {
			return ""
		}
		fmt.Fprintf(sum, "%s\x00%d\x00%d\n", file, info.Size(), info.ModTime().UnixNano())
	}
	for _, entry := range environment() {
		fmt.Fprintf(sum, "%s\x00", entry)
	}
	return hex.EncodeToString(sum.Sum(nil))
}
