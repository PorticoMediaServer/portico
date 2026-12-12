// Package scan turns the folders of a library into titles. It lists every folder, compares
// what is there with what the last scan stored, and hands the differences to the database in
// small batches: new files become titles under the names they have, a file at a new place
// with the same size and modified time is the same file, and a file a complete listing no
// longer has is marked missing. Reading the inside of files is a second pass. It runs no SQL.
package scan

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/remote"
)

// Entry is one name in a folder listing.
type Entry struct {
	Name       string
	Dir        bool
	Size       int64
	ModifiedNS int64
	// FolderID is, for a folder, a name for the folder itself however it was reached (through
	// a link or not), or "" when that cannot be told. A scan reads each folder once, so a
	// link back to a folder above it cannot send the scan round in circles.
	FolderID string
}

// Source is the tree of files one library folder points at. A local folder is one; remote
// storage is another. Paths are relative to the folder, with forward slashes; "" is the folder.
type Source interface {
	// List returns everything in a folder, or an error: never part of a listing. A scan marks
	// files missing only from a listing that was returned whole.
	List(ctx context.Context, rel string) ([]Entry, error)
	// Exists reports whether a file is there now.
	Exists(ctx context.Context, rel string) (bool, error)
	// Open opens a file for reading small parts of it: tags, a sidecar, an ignore file.
	Open(ctx context.Context, rel string) (File, error)
	// LocalPath is the file's path on this machine, or "" for storage that is not a disk here.
	LocalPath(rel string) string
}

// File is an open file.
type File interface {
	io.ReaderAt
	io.Closer
	Size() int64
}

// Local is a folder on a disk the server can read. DataDir, when set, is checked alongside
// libraryfile.ServerData so symlinks resolving into server data are never followed.
type Local struct {
	Root    string
	DataDir string
}

func (l Local) LocalPath(rel string) string { return filepath.Join(l.Root, filepath.FromSlash(rel)) }

func isLinkLoop(err error) bool {
	return err != nil && (isSymlinkLoop(err) || strings.Contains(err.Error(), "too many links"))
}

func (l Local) allowedPath(rel string) (string, bool) {
	full := l.LocalPath(rel)
	if rel == "" {
		return full, true
	}
	return full, libraryfile.Beneath(full, []string{l.Root})
}

func (l Local) List(ctx context.Context, rel string) ([]Entry, error) {
	dir, ok := l.allowedPath(rel)
	if !ok {
		return nil, libraryfile.ErrOutside
	}
	dirReal, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(dirReal) || libraryfile.IsPrivate(dirReal, l.DataDir) {
		return nil, libraryfile.ErrOutside
	}
	if rel == "" {
		// A root that is a file, or a link to nowhere, is not a listing of nothing.
		info, err := os.Stat(dirReal)
		if err != nil {
			return nil, err
		}
		if !info.IsDir() {
			return nil, errors.New("not a folder")
		}
	}
	listed, err := os.ReadDir(dirReal)
	if err != nil {
		return nil, err
	}
	out := make([]Entry, 0, len(listed))
	for _, e := range listed {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		full := filepath.Join(dirReal, e.Name())
		info, err := e.Info()
		isSymlink := err == nil && info.Mode()&fs.ModeSymlink != 0
		if isSymlink {
			real, rerr := filepath.EvalSymlinks(full)
			if rerr != nil {
				if errors.Is(rerr, fs.ErrNotExist) || isLinkLoop(rerr) || errors.Is(rerr, fs.ErrPermission) {
					continue
				}
				return nil, rerr
			}
			if !filepath.IsAbs(real) || libraryfile.IsPrivate(real, l.DataDir) {
				continue
			}
			info, err = os.Stat(real)
			if err == nil && info.IsDir() && libraryfile.IsPrivateDir(real, l.DataDir) {
				continue
			}
		} else if err == nil && libraryfile.IsPrivate(full, l.DataDir) {
			continue
		}
		if err != nil {
			// Gone between the listing and the look, or a broken/looping/unreadable link: not there.
			// Anything else (EIO, ESTALE, ENOTCONN, EHOSTDOWN) fails the listing so nothing
			// is marked missing from a partial view of a failing mount.
			if errors.Is(err, fs.ErrNotExist) || isLinkLoop(err) || (isSymlink && errors.Is(err, fs.ErrPermission)) {
				continue
			}
			return nil, err
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			continue
		}
		entry := Entry{Name: e.Name(), Dir: info.IsDir(), Size: info.Size(), ModifiedNS: info.ModTime().UnixNano()}
		if entry.Dir {
			entry.FolderID = folderID(info)
		}
		out = append(out, entry)
	}
	return out, nil
}

// FolderID names a folder itself, however it was reached, or is "" when it cannot be told.
func (l Local) FolderID(rel string) string {
	full, ok := l.allowedPath(rel)
	if !ok {
		return ""
	}
	real, err := filepath.EvalSymlinks(full)
	if err != nil || !filepath.IsAbs(real) || libraryfile.IsPrivate(real, l.DataDir) {
		return ""
	}
	info, err := os.Stat(real)
	if err != nil {
		return ""
	}
	return folderID(info)
}

// ModTime returns the folder's modification time in nanoseconds, or 0 if it cannot be read.
func (l Local) ModTime(rel string) int64 {
	full, ok := l.allowedPath(rel)
	if !ok {
		return 0
	}
	real, err := filepath.EvalSymlinks(full)
	if err != nil || !filepath.IsAbs(real) || libraryfile.IsPrivate(real, l.DataDir) {
		return 0
	}
	info, err := os.Stat(real)
	if err != nil {
		return 0
	}
	return info.ModTime().UnixNano()
}

func (l Local) Exists(ctx context.Context, rel string) (bool, error) {
	full, ok := l.allowedPath(rel)
	if !ok {
		return false, nil
	}
	real, err := filepath.EvalSymlinks(full)
	if errors.Is(err, fs.ErrNotExist) || isLinkLoop(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !filepath.IsAbs(real) || libraryfile.IsPrivate(real, l.DataDir) {
		return false, nil
	}
	return true, nil
}

type localFile struct {
	*os.File
	size int64
}

func (f localFile) Size() int64 { return f.size }

func (l Local) Open(ctx context.Context, rel string) (File, error) {
	f, err := libraryfile.OpenWith(l.LocalPath(rel), []string{l.Root}, l.DataDir)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	return localFile{f, info.Size()}, nil
}

// readSmall reads a whole small file, or fails if it is larger than limit.
func readSmall(ctx context.Context, src Source, rel string, limit int64) ([]byte, error) {
	f, err := src.Open(ctx, rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if f.Size() < 0 || f.Size() > limit {
		return nil, errors.New("file is larger than a sidecar may be")
	}
	raw := make([]byte, f.Size())
	n, err := f.ReadAt(raw, 0)
	if err != nil && !(errors.Is(err, io.EOF) && int64(n) == f.Size()) {
		return nil, err
	}
	return raw, nil
}

// Remote is a folder on remote storage: Root is the folder's path within the source. Every
// request it makes goes through the source's throttle, which Storage already carries.
type Remote struct {
	Storage remote.Storage
	Root    string
}

// readsFiles says whether a scan reads inside the folder's files. A source on Just list the
// files says no.
func (r Remote) readsFiles() bool {
	choice, ok := r.Storage.(interface{ ReadsFiles() bool })
	return !ok || choice.ReadsFiles()
}

// LocalPath is always "": remote storage is never mounted.
func (Remote) LocalPath(string) string { return "" }

func (r Remote) at(rel string) string { return path.Join(r.Root, rel) }

func (r Remote) List(ctx context.Context, rel string) ([]Entry, error) {
	listed, err := r.Storage.List(ctx, r.at(rel))
	if err != nil {
		return nil, err
	}
	out := make([]Entry, len(listed))
	for i, e := range listed {
		out[i] = Entry{Name: e.Name, Dir: e.Dir, Size: e.Size, ModifiedNS: e.ModifiedNS}
	}
	return out, nil
}

// Exists lists the file's folder, which is the one question every kind of storage answers.
func (r Remote) Exists(ctx context.Context, rel string) (bool, error) {
	listed, err := r.Storage.List(ctx, r.at(path.Dir(rel)))
	if err != nil {
		return false, err
	}
	for _, e := range listed {
		if e.Name == path.Base(rel) {
			return true, nil
		}
	}
	return false, nil
}

// Open is a scan read: a list-only preset leaves tags, sidecars and file facts unread.
func (r Remote) Open(ctx context.Context, rel string) (File, error) {
	if !r.readsFiles() {
		return nil, fs.ErrPermission
	}
	return r.Storage.Open(ctx, r.at(rel))
}

// unreachable is a folder whose source could not be opened. It lists as an error, so the
// folder is reported unavailable and nothing in it is marked missing.
type unreachable struct{ err error }

func (u unreachable) List(context.Context, string) ([]Entry, error) { return nil, u.err }
func (u unreachable) Exists(context.Context, string) (bool, error)  { return false, u.err }
func (u unreachable) Open(context.Context, string) (File, error)    { return nil, u.err }
func (unreachable) LocalPath(string) string                         { return "" }
