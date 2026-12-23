// Package prepare makes the smaller copies people download: one file of a version at a
// quality, made once and shared by everyone who asks for it. Downloads is its first caller;
// nothing else makes copies of its own.
//
// A copy is a prepared_media row and a file in the prepared folder named by the row's public
// id. Asking makes the row, waiting; the copies wait their turn and the owner says how many are
// made at once. Each one is converted by the sandboxed encoder at background priority, so it
// runs behind people who are watching. A copy cut short by a restart is made again from the
// start. What is running, and how far it has got, lives in memory.
package prepare

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/diskspace"
	"github.com/PorticoMediaServer/portico/server/internal/inputbridge"
	"github.com/PorticoMediaServer/portico/server/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server/internal/mediatools"
	"github.com/PorticoMediaServer/portico/server/internal/processpool"
	"github.com/PorticoMediaServer/portico/server/internal/remote"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
)

var (
	// ErrNoConverter says this server cannot make copies: it has no working ffmpeg.
	ErrNoConverter = errors.New("this server can't make smaller copies")
	// ErrCannot says this version cannot be made at that quality.
	ErrCannot = errors.New("this title can't be prepared at that quality")
)

// Options say where the service works and what it reads.
type Options struct {
	DB *db.DB
	// Folder holds the copies. Settings holds the owner's settings.
	Folder   string
	Settings *settings.Settings
	// FFmpeg is the encoder; empty finds the bundled or installed one.
	FFmpeg string
	// FFprobe reads what the scan did not record; empty finds the one beside the encoder.
	FFprobe string
	// Remote opens a remote source by id, for a version kept on remote storage.
	Remote func(ctx context.Context, sourceID int64) (remote.Storage, time.Duration, error)
	Log    *slog.Logger
	Now    func() time.Time
}

// Service makes and keeps the copies.
type Service struct {
	Options
	processes *processpool.Supervisor
	wake      chan struct{}

	mu sync.Mutex
	// running is every copy being made now, by row id.
	running map[int64]*making
	reading map[int64]int
	// pinned holds copies currently being claimed by a download create/retry/sync before its
	// download_items row commits, so Tidy, Release, and CachedCopies leave them untouched.
	pinned map[int64]int
	// usable says the encoder was found; found once.
	usable *bool
	// warnedFull is when the log last said copies wait for disk room.
	warnedFull time.Time
}

// making is one copy being made.
type making struct {
	done, total int64
	stop        context.CancelFunc
	finished    chan struct{}
}

// New makes the service. Run must be called for copies to be made.
func New(o Options) (*Service, error) {
	if o.FFmpeg == "" {
		o.FFmpeg = mediatools.Resolve("ffmpeg")
	}
	if o.FFprobe == "" {
		o.FFprobe = mediatools.Resolve("ffprobe")
	}
	if o.Log == nil {
		o.Log = slog.Default()
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if err := os.MkdirAll(o.Folder, 0o700); err != nil {
		return nil, err
	}
	s := &Service{Options: o, processes: &processpool.Supervisor{}, wake: make(chan struct{}, 1), running: map[int64]*making{}}
	Document.Watch(o.Settings, func(Settings) { s.kick() })
	settings.Streaming.Watch(o.Settings, func(settings.StreamingSettings) { s.kick() })
	return s, nil
}

// Wake looks for copies to make now: a request was resumed or retried.
func (s *Service) Wake() { s.kick() }

func (s *Service) kick() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Converts says whether this server can make copies at all.
func (s *Service) Converts() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.convertsLocked()
}

func (s *Service) convertsLocked() bool {
	if s.usable == nil {
		path, err := exec.LookPath(s.FFmpeg)
		usable := err == nil
		if usable {
			s.FFmpeg = path
		}
		s.usable = &usable
	}
	return *s.usable
}

func (s *Service) busyLocked(id int64) bool {
	return s.reading[id] > 0 || s.pinned[id] > 0 || s.running[id] != nil
}

func (s *Service) pinLocked(id int64) func() {
	if s.pinned == nil {
		s.pinned = map[int64]int{}
	}
	s.pinned[id]++
	var once sync.Once
	return func() {
		once.Do(func() {
			s.mu.Lock()
			s.pinned[id]--
			if s.pinned[id] <= 0 {
				delete(s.pinned, id)
			}
			s.mu.Unlock()
		})
	}
}

// Want returns the copy of a version at a recipe, asking for it to be made if nobody has.
// Asking again for one that exists keeps it longer. A new copy is refused when this server
// cannot convert or the owner's download space has no room for it.
func (s *Service) Want(ctx context.Context, v db.Version, kind db.ItemKind, recipe string) (db.Prepared, error) {
	p, release, err := s.WantPinned(ctx, v, kind, recipe)
	if release != nil {
		release()
	}
	return p, err
}

// WantPinned behaves like Want and holds an in-memory pin on the returned copy until the
// returned release function is called, preventing Tidy, Release, or CachedCopies from
// removing it before the caller links it to a download_items row.
func (s *Service) WantPinned(ctx context.Context, v db.Version, kind db.ItemKind, recipe string) (db.Prepared, func(), error) {
	mediaID := v.MediaID()
	if !slices.Contains(Recipes(v, kind, Document.Get(s.Settings).HighestQuality), recipe) || len(v.Parts) == 0 {
		return db.Prepared{}, nil, ErrCannot
	}
	s.mu.Lock()
	if p, err := s.DB.FindPrepared(ctx, mediaID, recipe); err == nil {
		if err := s.DB.UsePrepared(ctx, p.ID, s.Now()); err != nil {
			s.mu.Unlock()
			return db.Prepared{}, nil, err
		}
		release := s.pinLocked(p.ID)
		s.mu.Unlock()
		return p, release, nil
	} else if !errors.Is(err, db.ErrNotFound) {
		s.mu.Unlock()
		return db.Prepared{}, nil, err
	}
	if !s.convertsLocked() {
		s.mu.Unlock()
		return db.Prepared{}, nil, ErrNoConverter
	}
	p, err := s.DB.WantPrepared(ctx, mediaID, recipe, EstimatedSize(v, recipe), s.Now())
	if err != nil {
		s.mu.Unlock()
		return db.Prepared{}, nil, err
	}
	release := s.pinLocked(p.ID)
	s.mu.Unlock()
	s.kick()
	return p, release, nil
}

// Progress says how far a copy being made has got, in bytes written of about how many.
func (s *Service) Progress(id int64) (done, total int64, running bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := s.running[id]
	if m == nil {
		return 0, 0, false
	}
	return m.done, m.total, true
}

// Stop ends the making of a copy nobody wants made now. It waits for its turn again.
func (s *Service) Stop(id int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if m := s.running[id]; m != nil {
		m.stop()
	}
}

// Files are the files of a ready copy, one for each part of its version, in order.
func (s *Service) Files(p db.Prepared) []string {
	hashes := strings.Fields(p.ContentHash)
	if len(hashes) <= 1 {
		return []string{filepath.Join(s.Folder, p.PublicID+"."+p.Container)}
	}
	out := make([]string, len(hashes))
	for n := range hashes {
		out[n] = filepath.Join(s.Folder, fmt.Sprintf("%s-%d.%s", p.PublicID, n+1, p.Container))
	}
	return out
}

// Run makes the copies that wait, as many at once as the owner allows, until ctx ends.
func (s *Service) Run(ctx context.Context) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		s.fill(ctx)
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
		case <-tick.C:
		}
	}
}

func (s *Service) fill(ctx context.Context) {
	limit := s.processes.Stats().BackgroundCapacity
	if owner := settings.Streaming.Get(s.Settings).BackgroundConversionsAtOnce; owner > 0 {
		limit = min(limit, owner)
	}
	for ctx.Err() == nil {
		s.mu.Lock()
		busy := slices.Collect(maps.Keys(s.running))
		s.mu.Unlock()
		if limit > 0 && len(busy) >= limit {
			return
		}
		p, err := s.DB.NextPrepared(ctx, busy)
		if err != nil {
			if !errors.Is(err, db.ErrNotFound) && ctx.Err() == nil {
				s.Log.Error("reading the copies waiting to be made failed", "error", err)
			}
			return
		}
		if !s.diskRoom(ctx, p) {
			return // tried again at the next tick
		}
		work, stop := context.WithCancel(ctx)
		s.mu.Lock()
		// A cleanup may have removed the row while this tick waited for the lock.
		if current, err := s.DB.PreparedByID(ctx, p.ID); err != nil || current.PublicID != p.PublicID ||
			current.State != db.PreparedWaiting && current.State != db.PreparedPreparing || s.running[p.ID] != nil {
			s.mu.Unlock()
			stop()
			continue
		}
		finished := make(chan struct{})
		s.running[p.ID] = &making{stop: stop, finished: finished}
		s.mu.Unlock()
		go func() {
			defer s.kick()
			defer stop()
			s.make(work, p)
			s.mu.Lock()
			delete(s.running, p.ID)
			close(finished)
			s.mu.Unlock()
		}()
	}
}

// freeSpace answers how much room is left where the copies are written; tests replace it.
var freeSpace = diskspace.Free

// diskRoom says whether the disk holding the copies (and the database beside them) has room
// for this copy and diskspace.ProducerFloor more. Whatever the owner's download space, even
// none, a copy never fills that disk: without room it waits, and the log says so at most
// once an hour. A disk that cannot be measured is not taken for a full one.
func (s *Service) diskRoom(ctx context.Context, p db.Prepared) bool {
	free, err := freeSpace(s.Folder)
	if err != nil || free >= diskspace.ProducerFloor+p.Size {
		return true
	}
	s.mu.Lock()
	warn := s.Now().Sub(s.warnedFull) > time.Hour
	if warn {
		s.warnedFull = s.Now()
	}
	s.mu.Unlock()
	if warn {
		s.Log.Warn("copies for downloads wait: the disk holding them is nearly full", "folder", s.Folder, "freeBytes", free,
			"copyBytes", p.Size)
	}
	return false
}

// make makes one copy and records how it went. A copy stopped because the server is stopping,
// or because nobody wants it now, is left to be made again later.
func (s *Service) make(ctx context.Context, p db.Prepared) {
	if err := s.DB.SetPreparedState(ctx, p.ID, p.PublicID, db.PreparedPreparing, ""); err != nil {
		return
	}
	container, size, hash, err := s.convert(ctx, p)
	write := context.WithoutCancel(ctx)
	switch {
	case ctx.Err() != nil:
		s.DB.SetPreparedState(write, p.ID, p.PublicID, db.PreparedWaiting, "")
	case err != nil:
		s.Log.Warn("a copy for downloading could not be made", "copy", p.PublicID, "error", err)
		s.DB.SetPreparedState(write, p.ID, p.PublicID, db.PreparedFailed, reason(err))
	default:
		if err := s.DB.FinishPrepared(write, p.ID, p.PublicID, container, size, hash, s.Now()); err != nil {
			s.Log.Error("a finished copy could not be recorded", "copy", p.PublicID, "error", err)
		}
	}
}

// reason is why a copy failed, as a person reads it.
func reason(err error) string {
	switch {
	case errors.Is(err, ErrCannot):
		return "This title can't be made smaller at this quality."
	case errors.Is(err, errSource):
		return "The file for this title can't be reached right now."
	}
	return "The server couldn't convert this title."
}

// ErrSource says a library file cannot be opened now: gone, moved or unreachable.
var ErrSource = errors.New("the file for this title can't be reached right now")

var errSource = ErrSource

// convert makes the file of each part of the version, then puts them in place.
func (s *Service) convert(ctx context.Context, p db.Prepared) (container string, size int64, hash string, err error) {
	v, kind, err := s.DB.PreparedVersion(ctx, p.MediaID)
	if err != nil {
		return "", 0, "", errSource
	}
	total := EstimatedSize(v, p.Recipe)
	s.mu.Lock()
	if m := s.running[p.ID]; m != nil {
		m.total = total
	}
	s.mu.Unlock()
	var hashes, temps []string
	defer func() {
		for _, t := range temps {
			os.Remove(t)
		}
	}()
	var written int64
	for n, part := range v.Parts {
		recipe, ext, ok := recipeFor(p.Recipe, kind, v, part)
		if !ok {
			return "", 0, "", ErrCannot
		}
		container = ext
		temp := filepath.Join(s.Folder, fmt.Sprintf("%s-%d.part", p.PublicID, n+1))
		temps = append(temps, temp)
		sum, n, err := s.convertPart(ctx, p, part, recipe, temp, written)
		if err != nil {
			return "", 0, "", err
		}
		written += n
		hashes = append(hashes, sum)
	}
	ready := db.Prepared{PublicID: p.PublicID, Container: container, ContentHash: strings.Join(hashes, " ")}
	for n, final := range s.Files(ready) {
		if err := os.Rename(temps[n], final); err != nil {
			return "", 0, "", err
		}
	}
	if !Music(kind) {
		// What the subtitles take counts in the copy's size, against the owner's space.
		for n, part := range v.Parts {
			written += s.writeSubtitles(ctx, p, part, n+1)
		}
	}
	return container, written, ready.ContentHash, nil
}

// convertPart converts one part into a file and returns its SHA-256 and size. before is what
// earlier parts wrote, for the progress.
func (s *Service) convertPart(ctx context.Context, p db.Prepared, part db.Part, recipe decoder.PreparedRecipe, temp string,
	before int64) (string, int64, error) {
	source, size, _, err := s.OpenFile(ctx, part.FileID)
	if err != nil {
		return "", 0, err
	}
	defer source.Close()
	if recipe.Source.DolbyVision {
		facts, err := inputbridge.Inspect(ctx, s.processes, s.FFprobe, source, size)
		if err != nil {
			return "", 0, fmt.Errorf("the film's Dolby Vision profile could not be read: %w", err)
		}
		if recipe.Source.DynamicRange, err = dolbyVisionBase(facts); err != nil {
			return "", 0, err
		}
	}
	bridge, err := inputbridge.Open(ctx, source, size)
	if err != nil {
		return "", 0, errSource
	}
	defer bridge.Close()
	reservation, err := bridge.Reserve()
	if err != nil {
		return "", 0, err
	}
	out, err := os.OpenFile(temp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return "", 0, err
	}
	defer out.Close()
	// The encoder's sandbox holds this while it runs, so it is known to have ended.
	held, err := os.Open(temp)
	if err != nil {
		return "", 0, err
	}
	defer held.Close()
	sum := sha256.New()
	counter := &counting{w: io.MultiWriter(out, sum), add: func(n int64) {
		s.mu.Lock()
		if m := s.running[p.ID]; m != nil {
			m.done = before + n
		}
		s.mu.Unlock()
	}}
	err = decoder.RunPreparedEncode(ctx, s.processes, p.PublicID+":"+strconv.FormatInt(part.FileID, 10), s.FFmpeg, bridge.URL(), reservation,
		held, recipe, counter)
	if err == nil {
		err = out.Sync()
	}
	if err == nil && counter.n == 0 {
		err = errors.New("the encoder wrote nothing")
	}
	if want := partLength(part, recipe); err == nil && want > 0 {
		var facts mediafacts.Facts
		facts, err = inputbridge.Inspect(ctx, s.processes, s.FFprobe, held, counter.n)
		if got := time.Duration(facts.Duration * float64(time.Second)); err == nil && tooShort(got, want) {
			err = fmt.Errorf("the copy ends after %s of %s: the file for this title may be cut short", got.Round(time.Second), want.Round(time.Second))
		}
	}
	return hex.EncodeToString(sum.Sum(nil)), counter.n, err
}

// Source is a library file opened for reading anywhere in it.
type Source interface {
	io.ReaderAt
	io.Closer
}

// OpenFile opens a library file by the scanner's record of it, never by anything a request
// said: on a disk here through libraryfile, or on remote storage through its source. A file
// that changed size since the scan is refused. It returns the size and the modified time the
// scanner recorded.
func (s *Service) OpenFile(ctx context.Context, fileID int64) (Source, int64, time.Time, error) {
	place, err := s.DB.FileOnDisk(ctx, fileID)
	if err == nil {
		folders, err := s.DB.LibraryFolders(ctx)
		if err != nil {
			return nil, 0, time.Time{}, err
		}
		file, err := libraryfile.Open(place.Path, folders)
		if err != nil {
			return nil, 0, time.Time{}, errSource
		}
		if info, err := file.Stat(); err != nil || info.Size() != place.Size {
			file.Close()
			return nil, 0, time.Time{}, errSource
		}
		return file, place.Size, time.Unix(0, place.ModifiedNS), nil
	}
	if !errors.Is(err, db.ErrNotFound) || s.Remote == nil {
		return nil, 0, time.Time{}, errSource
	}
	sourceID, place, err := s.DB.RemoteFileOf(ctx, fileID)
	if err != nil {
		return nil, 0, time.Time{}, errSource
	}
	storage, _, err := s.Remote(ctx, sourceID)
	if err != nil {
		return nil, 0, time.Time{}, errSource
	}
	file, err := storage.Open(ctx, place.Path)
	if err != nil || file.Size() != place.Size {
		if file != nil {
			file.Close()
		}
		return nil, 0, time.Time{}, errSource
	}
	return file, place.Size, time.Unix(0, place.ModifiedNS), nil
}

type counting struct {
	w   io.Writer
	n   int64
	add func(int64)
}

func (c *counting) Write(b []byte) (int, error) {
	n, err := c.w.Write(b)
	c.n += int64(n)
	c.add(c.n)
	return n, err
}

// Every prepared download copy is temporary. It is deleted
// once no download's title waits for it, every device that asked having said it has the file,
// or once it has been ready for copyLife and was not fetched in the last copyFetched. A
// download that still waited for it then reads as expired, with Try again.
const (
	copyLife    = 48 * time.Hour
	copyFetched = time.Hour
)

// Tidy removes the copies that can go, never one being fetched now, and any file in the
// prepared folder that no copy names. Copies already on people's devices are not touched.
func (s *Service) Tidy(ctx context.Context) error {
	now := s.Now()
	ready, used := now.Add(-copyLife), now.Add(-copyFetched)
	for after := int64(0); ctx.Err() == nil; {
		done, err := s.DB.FinishedPrepared(ctx, ready, used, after, 100)
		if err != nil {
			return err
		}
		if len(done) == 0 {
			break
		}
		after = done[len(done)-1].ID
		var candidates []db.Prepared
		s.mu.Lock()
		for _, p := range done {
			if !s.busyLocked(p.ID) {
				candidates = append(candidates, p)
			}
		}
		// The rows go first, while no read, claim, or worker can start on them: a file left
		// behind is swept below, a row left without its file would be handed out.
		removed, err := s.DB.RemoveFinishedPrepared(ctx, candidates, ready, used)
		s.mu.Unlock()
		if err != nil {
			return err
		}
		if len(removed) > 0 {
			files, err := s.copyFiles()
			if err != nil {
				return err
			}
			for _, p := range removed {
				// The copy's files and the subtitles written beside it.
				for _, file := range files[p.PublicID] {
					os.Remove(file)
				}
			}
		}
	}
	names, err := s.DB.PreparedNames(ctx)
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(s.Folder)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		// A file made in the last hour may belong to a copy asked for since the names were read.
		if info, err := entry.Info(); err != nil || s.Now().Sub(info.ModTime()) < time.Hour {
			continue
		}
		id, _, _ := strings.Cut(entry.Name(), ".")
		id, _, _ = strings.Cut(id, "-")
		if !names[id] {
			os.Remove(filepath.Join(s.Folder, entry.Name()))
		}
	}
	return nil
}
