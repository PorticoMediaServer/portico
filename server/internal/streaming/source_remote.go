package streaming

import (
	"context"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/childprocess"
	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/inputbridge"
	"github.com/PorticoMediaServer/portico/server/internal/mediaexec"
	"github.com/PorticoMediaServer/portico/server/internal/processpool"
	"github.com/PorticoMediaServer/portico/server/internal/remote"
	"github.com/PorticoMediaServer/portico/server/internal/subtitles"
)

// RemoteFile is a file on a remote source as the scanner recorded it: its path within the
// source (the library folder's path there, then the file's place beneath it, never text from
// a request), size and modified time. storage is the source behind its throttle, the same
// one its scans use, so playing and scanning share the source's limits.
func RemoteFile(storage remote.Storage, path string, size int64, modified time.Time) Source {
	return remoteFile{storage: storage, path: path, size: size, modified: modified}
}

// STRMFile uses the same relay and isolated converter bridge as remote storage.
// open rechecks the library switch and pointer before each acquisition.
func STRMFile(open func(context.Context) (remote.File, error)) Source {
	return remoteFile{acquire: open}
}

// SourceVersion tells one content of an address outside the library from the next, or is
// empty when the source is not one or the server behind it does not say.
func SourceVersion(ctx context.Context, source Source) string {
	remote, ok := source.(remoteFile)
	if !ok || remote.acquire == nil {
		return ""
	}
	file, err := remote.acquire(ctx)
	if err != nil {
		return ""
	}
	defer file.Close()
	return fileVersion(file)
}

func fileVersion(file remote.File) string {
	if known, ok := file.(interface{ Version() string }); ok {
		return known.Version()
	}
	return ""
}

type remoteFile struct {
	acquire  func(context.Context) (remote.File, error)
	storage  remote.Storage
	path     string
	size     int64
	modified time.Time
}

func (f remoteFile) open(ctx context.Context) (remote.File, error) {
	if f.acquire != nil {
		return f.acquire(ctx)
	}
	file, err := f.storage.Open(ctx, f.path)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrSourceUnavailable
	}
	if f.size > 0 && file.Size() != f.size {
		file.Close()
		return nil, ErrSourceChanged
	}
	return file, nil
}

// Open gives the player the file: each place it starts reading from is one request for the
// rest of the file, read for as long as the player reads.
func (f remoteFile) Open(ctx context.Context) (io.ReadSeekCloser, int64, time.Time, error) {
	file, err := f.open(ctx)
	if err != nil {
		return nil, 0, time.Time{}, err
	}
	return &remoteReader{file: file}, file.Size(), f.modified, nil
}

// remoteReader reads a remote file from where it was last sought to.
type remoteReader struct {
	file remote.File
	pos  int64
	body io.ReadCloser
}

func (r *remoteReader) Read(p []byte) (int, error) {
	if r.pos >= r.file.Size() {
		return 0, io.EOF
	}
	if r.body == nil {
		body, err := remote.StreamFrom(r.file, r.pos)
		if err != nil {
			return 0, changed(err)
		}
		r.body = body
	}
	n, err := r.body.Read(p)
	r.pos += int64(n)
	if errors.Is(err, io.EOF) && r.pos < r.file.Size() {
		// The source stopped sending early: the next read asks again from here.
		r.body.Close()
		r.body, err = nil, nil
	}
	return n, err
}

func (r *remoteReader) Seek(offset int64, whence int) (int64, error) {
	switch whence {
	case io.SeekCurrent:
		offset += r.pos
	case io.SeekEnd:
		offset += r.file.Size()
	}
	if offset < 0 {
		return 0, errors.New("seek before the start of the file")
	}
	if offset != r.pos && r.body != nil {
		r.body.Close()
		r.body = nil
	}
	r.pos = offset
	return offset, nil
}

func (r *remoteReader) Close() error {
	if r.body != nil {
		r.body.Close()
	}
	return r.file.Close()
}

// changed says a file replaced at its source since the stream opened it in the stream's own
// words: the plan made from the file's facts no longer describes it.
func changed(err error) error {
	if errors.Is(err, remote.ErrChanged) {
		return ErrSourceChanged
	}
	return err
}

// windowSource is a source the converter cannot be handed as a file. It is served to the
// converter on a private loopback address instead (package inputbridge), which the decoder's
// isolated bridge lets the converter reach and nothing else.
type windowSource interface {
	openWindow(ctx context.Context, ffmpeg, ffprobe string, processes *processpool.Supervisor) (*PlaybackInput, subtitles.WindowInput, error)
}

func (f remoteFile) openWindow(ctx context.Context, ffmpeg, ffprobe string, processes *processpool.Supervisor) (*PlaybackInput, subtitles.WindowInput, error) {
	return f.openBridge(ctx, ffmpeg, ffprobe, processes)
}

func (f remoteFile) openBridge(ctx context.Context, ffmpeg, ffprobe string, processes *processpool.Supervisor) (*PlaybackInput, *bridgeWindow, error) {
	libraries, err := mediaexec.ResolveLibraries(ffmpeg, ffprobe, nil)
	if err != nil {
		return nil, nil, err
	}
	file, err := f.open(ctx)
	if err != nil {
		return nil, nil, err
	}
	if _, ok := file.(inputbridge.Playlist); ok {
		// An HLS .strm: the bridge serves the playlist, every address in it its own.
		bridge, err := inputbridge.Open(ctx, file, 0)
		if err != nil {
			file.Close()
			return nil, nil, ErrSourceUnavailable
		}
		options := []string{"-protocol_whitelist", mediaexec.HLSInputProtocols, "-format_whitelist", mediaexec.HLSInputFormats}
		window := &bridgeWindow{bridge: bridge, ffmpeg: ffmpeg, ffprobe: ffprobe, processes: processes, libraries: libraries}
		return &PlaybackInput{ReleaseSource: file.Close, Options: options}, window, nil
	}
	reader := &sequentialReaderAt{file: file}
	bridge, err := inputbridge.Open(ctx, reader, file.Size())
	if err != nil {
		reader.Close()
		return nil, nil, ErrSourceUnavailable
	}
	// The remote server chooses the bytes. Held to single-file formats, they cannot be a
	// playlist that sends the converter to another address.
	options := []string{"-format_whitelist", mediaexec.LocalInputFormats}
	window := &bridgeWindow{bridge: bridge, readers: []*sequentialReaderAt{reader}, ffmpeg: ffmpeg, ffprobe: ffprobe, processes: processes, libraries: libraries}
	return &PlaybackInput{ReleaseSource: reader.Close, Options: options}, window, nil
}

// sequentialReaderAt keeps one request open for a converter reading straight through the
// file, and starts a new one only where it jumps.
type sequentialReaderAt struct {
	mu   sync.Mutex
	file remote.File
	body io.ReadCloser
	pos  int64
	// broken says the last read failed: a converter that then exits has lost its source,
	// not reached the end of the file.
	broken bool
}

// lostSource says the reading ended in a failure no later read made good.
func (r *sequentialReaderAt) lostSource() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.broken
}

func (r *sequentialReaderAt) ReadAt(p []byte, off int64) (n int, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	defer func() { r.broken = err != nil && !errors.Is(err, io.EOF) }()
	size := r.file.Size()
	if off >= size {
		return 0, io.EOF
	}
	want := int(min(int64(len(p)), size-off))
	for n < want {
		if at := off + int64(n); r.body == nil || at != r.pos {
			if r.body != nil {
				r.body.Close()
			}
			body, err := remote.StreamFrom(r.file, at)
			if err != nil {
				r.body = nil
				return n, changed(err)
			}
			r.body, r.pos = body, at
		}
		read, err := io.ReadFull(r.body, p[n:want])
		n += read
		r.pos += int64(read)
		if err == nil {
			break
		}
		r.body.Close()
		r.body = nil
		if !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return n, err
		}
		if read == 0 {
			return n, io.ErrUnexpectedEOF
		}
		// One answer ended and there is more of the file: a source may send it in pieces.
	}
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

func (r *sequentialReaderAt) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.body != nil {
		r.body.Close()
		r.body = nil
	}
	return r.file.Close()
}

// bridgeWindow runs the converter and its index probe on the decoder's isolated bridge: in
// their own network namespace, able to reach only the bridge's address, writing only into
// the session's folder. Each run reserves the bridge's port until the tool has really exited.
type bridgeWindow struct {
	bridge          *inputbridge.Bridge
	readers         []*sequentialReaderAt
	ffmpeg, ffprobe string
	processes       *processpool.Supervisor
	libraries       []string
}

func (w *bridgeWindow) Probe(ctx context.Context, args []string) ([]byte, error) {
	reservation, err := w.bridge.Reserve()
	if err != nil {
		return nil, err
	}
	return decoder.RunProbeQuery(ctx, w.processes, "playback:probe:"+token(), w.ffprobe, w.bridge.URL(), reservation, args, w.libraries...)
}

// Run starts the converter and returns once it has exited.
func (w *bridgeWindow) Run(ctx context.Context, dir string, build func(string) (subtitles.WindowCommand, error)) error {
	spec, err := build(w.bridge.URL())
	if err != nil {
		return err
	}
	reservation, err := w.bridge.Reserve()
	if err != nil {
		return err
	}
	if spec.Started != nil {
		ctx = childprocess.WithStarted(ctx, spec.Started)
	}
	return decoder.RunHLSWindow(ctx, w.processes, token(), w.ffmpeg, w.bridge.URL(), dir, reservation, spec.Args, spec.Hardware, spec.Stdout, spec.Stderr, w.libraries...)
}

func (w *bridgeWindow) Close() error { return w.bridge.Close() }

// indexed is the file a window reads, for reading its keyframe table without a tool.
func (w *bridgeWindow) indexed() (io.ReaderAt, int64) {
	if len(w.readers) != 1 {
		return nil, 0
	}
	return w.readers[0], w.readers[0].file.Size()
}

// version tells one content of an address outside the library from the next, or is empty
// when the server behind it does not say.
func (w *bridgeWindow) version() string {
	if len(w.readers) != 1 {
		return ""
	}
	return fileVersion(w.readers[0].file)
}

// lostSource says the converter's last read of a remote file failed.
func (w *bridgeWindow) lostSource() bool {
	for _, reader := range w.readers {
		if reader.lostSource() {
			return true
		}
	}
	return false
}

// sourceLost says a run's remote input ended in a failure: its converter exiting cleanly
// then is not the end of the title. A local file's end is the file's.
func sourceLost(input subtitles.WindowInput) bool {
	lost, ok := input.(interface{ lostSource() bool })
	return ok && lost.lostSource()
}
