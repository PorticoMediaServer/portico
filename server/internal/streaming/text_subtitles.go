package streaming

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/childprocess"
	"github.com/PorticoMediaServer/portico/server/internal/mediaexec"
	"github.com/PorticoMediaServer/portico/server/internal/subtitles"
)

const (
	subtitleCacheDirName    = ".subtitle-cache"
	subtitleCacheMaxBytes   = 256 << 20
	subtitleCacheMaxEntries = 512
)

// A text subtitle is served beside a stream as WebVTT: whole, for an app that
// draws subtitles itself, and in one-minute pieces for the playlist of a player
// that follows HLS. It is read the first time somebody asks for it (a file
// beside the video is parsed; a track inside the video is taken out with ffmpeg
// first) and kept in memory until the stream ends. Nothing is written to disk.

// textCues is one subtitle's cues once read.
type textCues struct {
	once     sync.Once
	document []byte
	err      error
}

// TextURL is the address of a stream's text subtitle as one WebVTT file.
func TextURL(grant, resource string, revision int64) string {
	return subtitles.MediaBaseURL(grant, resource, revision) + ".vtt"
}

// serveText answers /v1/media/subtitles/{grant}/{resource}/{revision}.vtt,
// with ?segment=N for one minute of it. Anything it does not know is the same
// hidden 404 as any other media address.
func (s *Streams) serveText(w http.ResponseWriter, r *http.Request, file string) {
	parts := strings.Split(file, "/")
	if len(parts) != 3 || !strings.HasSuffix(parts[2], ".vtt") {
		mediaError(w, ErrHLSArtifactNotFound)
		return
	}
	st, err := s.grant(parts[0])
	if err != nil {
		mediaError(w, err)
		return
	}
	revision, _ := strconv.ParseInt(strings.TrimSuffix(parts[2], ".vtt"), 10, 64)
	segment := -1
	if raw := r.URL.Query().Get("segment"); raw != "" {
		if segment, err = strconv.Atoi(raw); err != nil || segment < 0 {
			mediaError(w, ErrHLSArtifactNotFound)
			return
		}
	}
	s.hls.mu.Lock()
	var track *TextRenditionPlan
	for i := range st.text {
		if st.text[i].Resource == parts[1] && st.text[i].Revision == revision {
			track = &st.text[i]
		}
	}
	var cues *textCues
	if track != nil {
		if st.cues == nil {
			st.cues = map[string]*textCues{}
		}
		if cues = st.cues[track.Resource]; cues == nil {
			cues = &textCues{}
			st.cues[track.Resource] = cues
		}
	}
	s.hls.mu.Unlock()
	if track == nil {
		mediaError(w, ErrHLSArtifactNotFound)
		return
	}
	cues.once.Do(func() {
		// The first reader's request does not own the work: others wait on it too.
		// It ends when the stream does, so a track is not taken out of a large
		// file for a viewer who has gone.
		ctx, cancel := s.subtitleContext(st)
		defer cancel()
		cues.document, cues.err = s.readText(ctx, st, *track)
		if cues.err != nil && temporarySubtitleError(st, cues.err) {
			// A slow disk or a source out of reach for a moment is not a track that does not
			// exist: whoever asks next reads it again.
			s.hls.mu.Lock()
			if st.cues[track.Resource] == cues {
				delete(st.cues, track.Resource)
			}
			s.hls.mu.Unlock()
		}
	})
	if cues.err != nil {
		if temporarySubtitleError(st, cues.err) {
			mediaError(w, ErrSegmentPreparing)
			return
		}
		mediaError(w, ErrHLSArtifactNotFound)
		return
	}
	body, err := subtitles.ManifestWebVTT(bytes.NewReader(cues.document), track.OffsetUS, segment)
	if err != nil {
		mediaError(w, ErrHLSArtifactNotFound)
		return
	}
	w.Header().Set("Content-Type", "text/vtt; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	_, _ = w.Write(body)
}

// temporarySubtitleError says reading a subtitle failed for a reason that may pass. A track
// in a form that cannot be read, or larger than is read, fails the same way every time.
func temporarySubtitleError(st *stream, err error) bool {
	var refused *exec.ExitError
	switch {
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, ErrSourceUnavailable):
		return true
	case errors.As(err, &refused):
		// A tool reading a remote file fails like this when the file stops arriving.
		_, remote := st.source.(windowSource)
		return remote || converterStoppedOutside(err)
	}
	var network net.Error
	return errors.As(err, &network) || errors.Is(err, io.ErrUnexpectedEOF)
}

// readText reads one text subtitle into cues.
func (s *Streams) readText(ctx context.Context, st *stream, track TextRenditionPlan) ([]byte, error) {
	var raw []byte
	var err error
	format := track.Format
	if track.Path != "" {
		source := track.Source
		if source == nil {
			source = libraryFile{path: track.Path, size: track.Size, modified: track.Modified, roots: s.libraries}
		}
		raw, err = readSmallSource(ctx, source)
	} else {
		// ffmpeg writes every text track as SRT, and as ASS where that is what it is.
		if format != "ass" && format != "ssa" {
			format = "srt"
		}
		raw, err = s.extractText(ctx, st, track.Track, format)
	}
	if err != nil {
		return nil, err
	}
	return subtitles.TextDocumentWithLanguage(raw, format, int64(st.duration*1e6), track.Language)
}

func readSmallSource(ctx context.Context, source Source) ([]byte, error) {
	file, _, _, err := source.Open(ctx)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, subtitles.MaxInputBytes+1))
	if err == nil && len(raw) > subtitles.MaxInputBytes {
		err = subtitles.ErrCapacity
	}
	return raw, err
}

// extractText takes one subtitle track out of the stream's file as SRT or ASS.
func (s *Streams) extractText(ctx context.Context, st *stream, track int, format string) ([]byte, error) {
	return s.extractTrack(ctx, st.source, track, subtitles.MaxInputBytes, "-f", format)
}

// SubtitleTrack takes one subtitle track out of a library file for burning into
// a picture: untouched, as a Matroska subtitle file (BurnSubtitle format "mks"),
// or with asASS as an ASS script, which is how a text track is drawn. It reads
// the whole file once.
func (s *Streams) SubtitleTrack(ctx context.Context, source Source, track int, asASS bool) ([]byte, error) {
	format := "mks"
	if asASS {
		format = "ass"
	}
	if remote, ok := source.(remoteFile); ok {
		return s.remoteSubtitleOriginal(ctx, remote, track, format)
	}
	if asASS {
		return s.extractTrack(ctx, source, track, subtitles.BinaryLimitBytes(), "-f", "ass")
	}
	return s.extractTrack(ctx, source, track, subtitles.BinaryLimitBytes(), "-c:s", "copy", "-f", "matroska")
}

// SubtitleFile reads a bounded subtitle file from its inventoried source.
func (s *Streams) SubtitleFile(ctx context.Context, source Source) ([]byte, error) {
	return readPictureSource(ctx, source)
}

// LibrarySource confines an inventoried file to the server's library folders.
func (s *Streams) LibrarySource(path string, size int64, modified time.Time) Source {
	return libraryFile{path: path, size: size, modified: modified, roots: s.libraries}
}

// extractTrack runs ffmpeg in its sandbox, which is handed the open file and
// nothing else, to write one track to a pipe. Extracted tracks are cached on
// disk in a bounded cache keyed by source identity (file path/id, size, mtime),
// stream index, and output format so multi-GB remuxes are not re-demuxed on
// every playback start.
func isTextSubtitleFormat(format string) bool {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "ass", "ssa", "srt", "vtt", "webvtt":
		return true
	default:
		return false
	}
}

func isTextSubtitleOutput(output []string) bool {
	for i := 0; i < len(output); i++ {
		if output[i] == "-f" && i+1 < len(output) {
			return isTextSubtitleFormat(output[i+1])
		}
	}
	return false
}

// stripSubtitleNULBytes removes embedded NUL bytes (for example trailing NULs
// from Matroska CodecPrivate headers written into ASS/SSA outputs) that cause
// libass ass_read_memory to stop parsing before [Events]. UTF-16 payloads with
// a BOM are left intact until decoded.
func stripSubtitleNULBytes(data []byte) []byte {
	if len(data) == 0 || bytes.IndexByte(data, 0) < 0 {
		return data
	}
	if len(data) >= 2 && ((data[0] == 0xff && data[1] == 0xfe) || (data[0] == 0xfe && data[1] == 0xff)) {
		return data
	}
	return bytes.ReplaceAll(data, []byte{0}, nil)
}

func (s *Streams) extractTrack(ctx context.Context, source Source, track, limit int, output ...string) ([]byte, error) {
	if s.hls.binary == "" {
		return nil, ErrNoConverter
	}
	textOutput := isTextSubtitleOutput(output)
	cacheKey := s.subtitleCacheKey(source, track, output)
	if cacheKey != "" {
		if cached, ok := s.readSubtitleCache(cacheKey, limit); ok {
			if textOutput {
				if cleaned := stripSubtitleNULBytes(cached); len(cleaned) != len(cached) {
					if len(cleaned) > 0 {
						s.writeSubtitleCache(cacheKey, cleaned)
					}
					return cleaned, nil
				}
			}
			return cached, nil
		}
	}
	input, err := converterInput(ctx, source)
	if err != nil {
		return nil, err
	}
	defer input.Close()
	ctx, release := input.BorrowContext(ctx)
	defer release()
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,pipe"}
	args = append(args, input.Options...)
	args = append(args, "-i", input.Argument, "-map", "0:"+strconv.Itoa(track))
	args = append(append(args, output...), "pipe:1")
	cmd, err := mediaexec.CommandContext(ctx, mediaexec.Job{Executable: s.hls.binary, Args: args, Files: input.ExtraFiles(),
		InputFD: input.MountFD, InputMount: input.MountPath, ReadPaths: input.ReadPaths()})
	if err != nil {
		return nil, err
	}
	cmd.WaitDelay = time.Second
	var out bytes.Buffer
	cmd.Stdout = &limitedWriter{buffer: &out, limit: limit}
	if err := childprocess.Run(ctx, cmd); err != nil {
		return nil, err
	}
	data := out.Bytes()
	if textOutput {
		data = stripSubtitleNULBytes(data)
	}
	if cacheKey != "" && len(data) > 0 {
		s.writeSubtitleCache(cacheKey, data)
	}
	return data, nil
}

func (s *Streams) subtitleCacheDir() string {
	if s == nil || s.hls == nil || s.hls.root == "" {
		return ""
	}
	clean := filepath.Clean(s.hls.root)
	parent := filepath.Dir(clean)
	if parent == "" || parent == "." || parent == clean {
		return ""
	}
	return filepath.Join(parent, subtitleCacheDirName)
}

func (s *Streams) subtitleCacheKey(source Source, track int, output []string) string {
	if s.subtitleCacheDir() == "" {
		return ""
	}
	var id string
	var size int64
	var modified time.Time
	switch src := source.(type) {
	case libraryFile:
		id, size, modified = src.path, src.size, src.modified
		if id != "" && (size <= 0 || modified.IsZero()) {
			if info, err := os.Stat(id); err == nil {
				size, modified = info.Size(), info.ModTime()
			}
		}
	case remoteFile:
		id, size, modified = src.path, src.size, src.modified
	default:
		return ""
	}
	if id == "" || size <= 0 {
		return ""
	}
	h := sha256.New()
	h.Write([]byte(id))
	h.Write([]byte{0})
	h.Write([]byte(strconv.FormatInt(size, 10)))
	h.Write([]byte{0})
	h.Write([]byte(strconv.FormatInt(modified.UnixNano(), 10)))
	h.Write([]byte{0})
	h.Write([]byte(strconv.Itoa(track)))
	for _, arg := range output {
		h.Write([]byte{0})
		h.Write([]byte(arg))
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (s *Streams) readSubtitleCache(key string, limit int) ([]byte, bool) {
	dir := s.subtitleCacheDir()
	if dir == "" || key == "" {
		return nil, false
	}
	path := filepath.Join(dir, key+".sub")
	file, err := os.Open(path)
	if err != nil {
		return nil, false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > int64(limit) {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(file, int64(limit)+1))
	if err != nil || len(data) == 0 || len(data) > limit {
		return nil, false
	}
	now := time.Now()
	_ = os.Chtimes(path, now, now)
	return data, true
}

func (s *Streams) writeSubtitleCache(key string, data []byte) {
	dir := s.subtitleCacheDir()
	if dir == "" || key == "" || len(data) == 0 || int64(len(data)) > subtitleCacheMaxBytes {
		return
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return
	}
	tmp, err := os.CreateTemp(dir, ".sub-*")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		_ = os.Remove(tmpName)
		return
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	target := filepath.Join(dir, key+".sub")
	if err := os.Rename(tmpName, target); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	s.pruneSubtitleCache(dir)
}

func (s *Streams) pruneSubtitleCache(dir string) {
	s.subtitleCacheMu.Lock()
	defer s.subtitleCacheMu.Unlock()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type item struct {
		path string
		size int64
		mod  time.Time
	}
	var items []item
	var total int64
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sub") {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		items = append(items, item{path: filepath.Join(dir, entry.Name()), size: info.Size(), mod: info.ModTime()})
		total += info.Size()
	}
	if len(items) <= subtitleCacheMaxEntries && total <= subtitleCacheMaxBytes {
		return
	}
	sort.Slice(items, func(i, j int) bool { return items[i].mod.Before(items[j].mod) })
	for _, it := range items {
		if len(items) <= subtitleCacheMaxEntries && total <= subtitleCacheMaxBytes {
			break
		}
		if os.Remove(it.path) == nil {
			total -= it.size
			items = items[1:]
		}
	}
}
