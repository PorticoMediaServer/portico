// Package libraryfile is the one rule for reading a file from a library: the
// server opens it itself, by the path the scanner recorded for it, and that
// path must be written beneath a folder the owner configured as a library.
//
// Callers pass only a path built from the scanner's own records (library
// folder, folder beneath it, file name), never a path or part of a path that
// came from a request.
//
// Symbolic links are followed wherever they lead, in scanning and here alike,
// so a title that lists also plays. Libraries made of links to other disks and
// to remote mounts are common. The cost: whoever can write into a library
// folder can place a link there and, once a scan has recorded it, have the
// server read any regular file the server's own user can read. The owner
// accepts that, because such a person already controls the library. The one
// exception is the server's own data folder (ServerData): its database, tokens
// and setup code are never read as library files, however they are reached. To go back
// to refusing links that leave the library, this file is the only place to
// change.
//
// Media tools never get this authority. ffmpeg and ffprobe run in their sandbox
// and are handed the one file: as an open descriptor, or bound read-only at its
// real path.
package libraryfile

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// ErrOutside says the path is not a readable file of a library: it is not
// written beneath a library folder, does not exist, or is not a regular file.
var ErrOutside = errors.New("not a file inside a library folder")

// ServerData is the server's own data folder, set once at startup before
// anything is served. A file whose real location is inside it is refused.
var ServerData string

// evalClosest resolves symlinks on the deepest existing prefix of absPath and joins the
// remaining suffix, so containment checks still work for not-yet-created targets.
func evalClosest(absPath string) (string, bool) {
	cur := filepath.Clean(absPath)
	var tail []string
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return resolved, filepath.IsAbs(resolved)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", false
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func canonicalDataDir(base string) (string, bool) {
	if base == "" {
		return "", false
	}
	abs, err := filepath.Abs(base)
	if err != nil {
		return "", false
	}
	if data, err := filepath.EvalSymlinks(abs); err == nil {
		return data, true
	}
	return evalClosest(abs)
}

// DefaultRecordingsDir is the folder name Portico uses for DVR recordings under $HOME.
// On standard Linux package installs the service user's home directory is ServerData
// (/var/lib/portico under ProtectSystem=strict), so <ServerData>/Recorded TV is allowed
// as library media while every other path inside ServerData (databases, keys, tokens,
// backups, setup code) remains strictly refused.
const DefaultRecordingsDir = "Recorded TV"

func isAllowedDataSubdir(relative string) bool {
	return relative == DefaultRecordingsDir ||
		strings.HasPrefix(relative, DefaultRecordingsDir+string(filepath.Separator))
}

func overlapsDataDir(real, data string, directory bool) bool {
	relative, err := filepath.Rel(data, real)
	if err == nil && (relative == "." || filepath.IsLocal(relative)) {
		if isAllowedDataSubdir(relative) {
			return false
		}
		return true
	}
	if directory {
		// A reader allowed to open members of a disc folder must not get
		// authority over server data nested beneath it either.
		relative, err = filepath.Rel(real, data)
		return err == nil && filepath.IsLocal(relative)
	}
	return false
}

// privateWith reports whether a real path (links already followed) overlaps ServerData or
// any extra server data folder passed by the caller.
func privateWith(real string, directory bool, extraData ...string) bool {
	if data, ok := canonicalDataDir(ServerData); ok && overlapsDataDir(real, data, directory) {
		return true
	}
	for _, extra := range extraData {
		if data, ok := canonicalDataDir(extra); ok && overlapsDataDir(real, data, directory) {
			return true
		}
	}
	return false
}

// IsPrivate reports whether a real path (links already followed) is inside ServerData
// (or any extra data directory).
func IsPrivate(real string, extraData ...string) bool {
	return privateWith(real, false, extraData...)
}

// IsPrivateDir reports whether a real directory overlaps ServerData (is inside, equals, or
// encloses ServerData or any extra data directory).
func IsPrivateDir(real string, extraData ...string) bool {
	return privateWith(real, true, extraData...)
}

// Beneath reports whether a path is lexically beneath one of the folders.
func Beneath(path string, folders []string) bool {
	return beneath(path, folders)
}

// beneath reports whether a path is written beneath one of the folders. It
// reads the path's text only; "x/../.." steps are worked out first, so they
// cannot climb out.
func beneath(path string, folders []string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	for _, folder := range folders {
		if !filepath.IsAbs(folder) {
			continue
		}
		relative, err := filepath.Rel(filepath.Clean(folder), filepath.Clean(path))
		if err == nil && relative != "." && filepath.IsLocal(relative) {
			return true
		}
	}
	return false
}

// Resolve returns the real path of a library file, with links followed, for
// handing to a sandboxed tool.
func Resolve(path string, folders []string) (string, error) {
	return ResolveWith(path, folders)
}

// ResolveWith is Resolve checking any additional server data folders alongside ServerData.
func ResolveWith(path string, folders []string, extraData ...string) (string, error) {
	if !beneath(path, folders) {
		return "", ErrOutside
	}
	return ResolveReadPathWith(path, false, extraData...)
}

// ResolveReadPath resolves a file or disc folder already identified from a
// library walk. A directory grants access to its contents.
func ResolveReadPath(path string, directory bool) (string, error) {
	return ResolveReadPathWith(path, directory)
}

// ResolveReadPathWith is ResolveReadPath checking any additional server data folders.
func ResolveReadPathWith(path string, directory bool, extraData ...string) (string, error) {
	real, err := filepath.EvalSymlinks(path)
	if err != nil || !filepath.IsAbs(real) || privateWith(real, directory, extraData...) {
		return "", ErrOutside
	}
	return real, nil
}

// Open opens a library file for reading, following links. It must not really
// be inside the server's data folder, and must be a regular file with something
// in it: an empty file plays nothing, and the files Linux
// makes up under /proc (a process's memory and environment among them) all
// report no size.
func Open(path string, folders []string) (*os.File, error) {
	return OpenWith(path, folders)
}

// OpenWith is Open checking any additional server data folders alongside ServerData.
func OpenWith(path string, folders []string, extraData ...string) (*os.File, error) {
	if !beneath(path, folders) {
		return nil, ErrOutside
	}
	file, err := openRegularChecked(path, true, extraData...)
	if err != nil {
		return nil, ErrOutside
	}
	return file, nil
}

// OpenReadPath opens a regular file already identified by a library walk without following
// into ServerData, verifying after open that the opened descriptor matches the resolved path.
func OpenReadPath(path string, extraData ...string) (*os.File, error) {
	return openRegularChecked(path, false, extraData...)
}

func openRegularChecked(path string, requireNonEmpty bool, extraData ...string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, ErrOutside
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || (requireNonEmpty && info.Size() == 0) {
		file.Close()
		return nil, ErrOutside
	}
	// Where the file really is gets worked out after it is open, and must name
	// the very file that was opened: a link swapped in between the open and
	// the look then matches nothing and is refused, not trusted.
	real, err := filepath.EvalSymlinks(path)
	if err != nil || !filepath.IsAbs(real) || privateWith(real, false, extraData...) {
		file.Close()
		return nil, ErrOutside
	}
	if at, err := os.Stat(real); err != nil || !os.SameFile(info, at) {
		file.Close()
		return nil, ErrOutside
	}
	return file, nil
}

func symlinkLeadsToPrivate(path string, extraData ...string) bool {
	cur := path
	for range 40 {
		target, err := os.Readlink(cur)
		if err != nil {
			break
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(cur), target)
		}
		cur = filepath.Clean(target)
		if resolved, ok := evalClosest(cur); ok {
			if privateWith(resolved, false, extraData...) || privateWith(resolved, true, extraData...) {
				return true
			}
		}
	}
	return false
}

// ResolveDelete verifies that a library file path may be safely unlinked without touching
// ServerData (neither through a directory symlink parent nor a symlink target pointing into
// ServerData). It returns the resolved-parent path to unlink and the regular file's FileInfo.
func ResolveDelete(path string, folders []string, extraData ...string) (string, os.FileInfo, error) {
	if !beneath(path, folders) {
		return "", nil, ErrOutside
	}
	clean := filepath.Clean(path)
	name := filepath.Base(clean)
	if name == "." || name == ".." || name == string(filepath.Separator) {
		return "", nil, ErrOutside
	}
	parentReal, err := filepath.EvalSymlinks(filepath.Dir(clean))
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil, fs.ErrNotExist
		}
		return "", nil, ErrOutside
	}
	if !filepath.IsAbs(parentReal) || privateWith(parentReal, false, extraData...) {
		return "", nil, ErrOutside
	}
	entryPath := filepath.Join(parentReal, name)
	linfo, err := os.Lstat(entryPath)
	if err != nil {
		return "", nil, err
	}
	if linfo.Mode()&fs.ModeSymlink != 0 {
		targetReal, err := filepath.EvalSymlinks(entryPath)
		if err != nil {
			if symlinkLeadsToPrivate(entryPath, extraData...) {
				return "", nil, ErrOutside
			}
			if errors.Is(err, fs.ErrNotExist) {
				return "", nil, fs.ErrNotExist
			}
			return "", nil, ErrOutside
		}
		if !filepath.IsAbs(targetReal) || privateWith(targetReal, false, extraData...) || privateWith(targetReal, true, extraData...) {
			return "", nil, ErrOutside
		}
		tinfo, err := os.Stat(targetReal)
		if err != nil {
			return "", nil, err
		}
		if !tinfo.Mode().IsRegular() {
			return "", nil, ErrOutside
		}
		return entryPath, tinfo, nil
	}
	if !linfo.Mode().IsRegular() || privateWith(entryPath, false, extraData...) {
		return "", nil, ErrOutside
	}
	return entryPath, linfo, nil
}
