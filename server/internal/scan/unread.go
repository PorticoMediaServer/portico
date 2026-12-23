package scan

import (
	"errors"
	"io"
	"io/fs"
	"path"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/libraryfile"
)

// A file with nothing to say and a file that could not be read are different answers. The
// first is stored for good. The second is a share that dropped out, a remote source that took
// too long or a permission not yet given, and it would be wrong for as long as the file stays
// unchanged: a song with no album, a film without its .nfo. So a file that could not be read
// is stored with that as its problem, and every later scan takes it for a changed one until
// its reading succeeds.

// errListOnly is a source that lists files and does not read them, by its owner's choice.
var errListOnly = errors.New("this storage's files are listed and not read")

// errTooLarge is a small file that is not one.
var errTooLarge = errors.New("file is larger than a sidecar may be")

// unreadable notes a file that is there and could not be read this time, and reports whether
// err says so. It does not for a file that is absent, or that is never to be read.
func (r *run) unreadable(rel string, err error) bool {
	if err == nil || r.ctx.Err() != nil || errors.Is(err, fs.ErrNotExist) || errors.Is(err, errListOnly) ||
		errors.Is(err, errTooLarge) || errors.Is(err, libraryfile.ErrOutside) {
		return false
	}
	dir := path.Dir(rel)
	if dir == "." {
		dir = ""
	}
	r.unreadMu.Lock()
	r.unread = append(r.unread, db.FileRef{Dir: dir, Name: path.Base(rel)})
	r.unreadMu.Unlock()
	return true
}

// small reads a whole small file. One that is there and cannot be read is read again by the
// next scan.
func (r *run) small(rel string, limit int64) ([]byte, error) {
	raw, err := readSmall(r.ctx, r.src, rel, limit)
	r.unreadable(rel, err)
	return raw, err
}

// watched is an open file that remembers the first read its storage failed. What reads tags
// and books takes a failed read for the end of what there is.
type watched struct {
	File
	failed error
}

func (w *watched) ReadAt(p []byte, off int64) (int, error) {
	n, err := w.File.ReadAt(p, off)
	if err != nil && w.failed == nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		w.failed = err
	}
	return n, err
}
