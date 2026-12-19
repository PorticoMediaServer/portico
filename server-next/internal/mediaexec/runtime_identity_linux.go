//go:build linux

package mediaexec

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"syscall"
)

type identityReader struct {
	ctx    context.Context
	reader io.Reader
}

var openRuntimeIdentityFile = os.Open

func (r identityReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}

// RuntimeIdentity binds native ELF code to the exact library closure used by
// software mediaexec jobs. Scripts have an executable identity but no complete
// loader closure, so their inventories must not be memoized by this result.
func RuntimeIdentity(ctx context.Context, executable string) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if !filepath.IsAbs(executable) || filepath.Clean(executable) != executable {
		return "", false, ErrInvalidJob
	}
	file, err := openRuntimeIdentityFile(executable)
	if err != nil {
		return "", false, err
	}
	var magic [4]byte
	_, readErr := io.ReadFull(file, magic[:])
	file.Close()
	native := readErr == nil && string(magic[:]) == "\x7fELF"
	paths := []string{executable}
	extra := append([]string(nil), configuredLibraries()...)
	key := runtimeGenerationKey(executable, extra)
	var watch libraryWatch
	if native {
		libraries, err := ResolveLibraries(executable, executable, extra)
		if err != nil {
			// Keep custom/unmatched tools on fresh ordinary inventories when
			// their loader closure cannot be represented by our sandbox.
			native = false
		} else {
			paths = append(paths, libraries...)
			watch = runtimeGenerationWatch(executable, extra, libraries)
		}
	}
	sort.Strings(paths)
	sum := sha256.New()
	copyBuf := make([]byte, 32<<10)
	last := ""
	var total int64
	for _, path := range paths {
		if path == last {
			continue
		}
		last = path
		if err := ctx.Err(); err != nil {
			return "", false, err
		}
		resolved, err := filepath.EvalSymlinks(path)
		if err != nil {
			return "", false, err
		}
		source, err := openRuntimeIdentityFile(path)
		if err != nil {
			return "", false, err
		}
		before, err := source.Stat()
		if err != nil || !before.Mode().IsRegular() || before.Size() > 2<<30 || total+before.Size() > 4<<30 {
			source.Close()
			return "", false, ErrInvalidJob
		}
		// File generation is part of the identity even for byte-identical
		// replacement. The loader origin and every alias are explicit too.
		entry, err := os.Lstat(path)
		if err != nil {
			source.Close()
			return "", false, err
		}
		fileStat, ok := before.Sys().(*syscall.Stat_t)
		entryStat, entryOK := entry.Sys().(*syscall.Stat_t)
		if !ok || !entryOK {
			source.Close()
			return "", false, ErrInvalidJob
		}
		// Access time changes while hashing; it is not a code generation.
		fmt.Fprintf(sum, "%s\x00%s\x00%d:%d:%d:%d:%v:%v\x00%d:%d:%d:%d:%v:%v\x00", path, resolved,
			fileStat.Dev, fileStat.Ino, fileStat.Mode, before.Size(), fileStat.Mtim, fileStat.Ctim,
			entryStat.Dev, entryStat.Ino, entryStat.Mode, entry.Size(), entryStat.Mtim, entryStat.Ctim)
		count, readErr := io.CopyBuffer(sum, identityReader{ctx, io.LimitReader(source, before.Size()+1)}, copyBuf)
		after, statErr := source.Stat()
		source.Close()
		current, currentErr := os.Stat(path)
		currentEntry, entryErr := os.Lstat(path)
		currentResolved, resolveErr := filepath.EvalSymlinks(path)
		if readErr != nil {
			return "", false, readErr
		}
		if count != before.Size() || !sameLibraryInfo(before, after, statErr) ||
			!sameLibraryInfo(before, current, currentErr) || !sameLibraryInfo(entry, currentEntry, entryErr) || resolveErr != nil || currentResolved != resolved {
			return "", false, ErrInvalidJob
		}
		total += count
	}
	// The child receives only this existing explicit environment allowlist.
	// No LD_PRELOAD/LD_LIBRARY_PATH from the server is inherited.
	for _, entry := range environment() {
		fmt.Fprintf(sum, "%s\x00", entry)
	}
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	identity := hex.EncodeToString(sum.Sum(nil))
	if native && key == runtimeGenerationKey(executable, configuredLibraries()) {
		rememberRuntimeGeneration(ctx, key, identity, watch)
	}
	return identity, native, nil
}

// RuntimeFingerprint hashes the stat/symlink metadata of executable and its
// resolved library closure plus the child environment allowlist, without
// reading file contents. Any change that would alter RuntimeIdentity (including
// PATH, driver environment, extra libraries, symlink targets, inodes, or
// ctimes) changes this fingerprint so on-disk toolchain caches invalidate
// automatically.
func RuntimeFingerprint(executable string) string {
	if !filepath.IsAbs(executable) || filepath.Clean(executable) != executable {
		return ""
	}
	extra := append([]string(nil), configuredLibraries()...)
	libraries, err := ResolveLibraries(executable, executable, extra)
	if err != nil {
		return ""
	}
	paths := append([]string{executable}, libraries...)
	sort.Strings(paths)
	sum := sha256.New()
	sum.Write([]byte("v2\x00"))
	last := ""
	for _, path := range paths {
		if path == last {
			continue
		}
		last = path
		resolved, err := filepath.EvalSymlinks(path)
		if err != nil {
			return ""
		}
		before, err := os.Stat(path)
		if err != nil || !before.Mode().IsRegular() {
			return ""
		}
		entry, err := os.Lstat(path)
		if err != nil {
			return ""
		}
		fileStat, ok := before.Sys().(*syscall.Stat_t)
		entryStat, entryOK := entry.Sys().(*syscall.Stat_t)
		if !ok || !entryOK {
			return ""
		}
		fmt.Fprintf(sum, "%s\x00%s\x00%d:%d:%d:%d:%v:%v\x00%d:%d:%d:%d:%v:%v\x00", path, resolved,
			fileStat.Dev, fileStat.Ino, fileStat.Mode, before.Size(), fileStat.Mtim, fileStat.Ctim,
			entryStat.Dev, entryStat.Ino, entryStat.Mode, entry.Size(), entryStat.Mtim, entryStat.Ctim)
	}
	for _, entry := range environment() {
		fmt.Fprintf(sum, "%s\x00", entry)
	}
	return hex.EncodeToString(sum.Sum(nil))
}
