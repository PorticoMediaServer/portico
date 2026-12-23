// Package segments runs intro and credits detection and preserves its evidence.
// Background work uses the existing job runner, decoder supervisor and owner hours.
package segments

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/inputbridge"
	"github.com/PorticoMediaServer/portico/server/internal/jobs"
	"github.com/PorticoMediaServer/portico/server/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server/internal/mediaanalysis"
	"github.com/PorticoMediaServer/portico/server/internal/processpool"
	"github.com/PorticoMediaServer/portico/server/internal/remote"
	"github.com/PorticoMediaServer/portico/server/internal/segmentdetect"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
	"io"
	"path"
	"sync"
	"time"
)

const JobKind = "segment_detection"

type Service struct {
	DB           *db.DB
	Settings     *settings.Settings
	Tools        func(context.Context) (*processpool.Supervisor, string, error)
	Remote       func(context.Context, int64) (remote.Storage, time.Duration, error)
	Now          func() time.Time
	readEvidence func(context.Context, db.SegmentEntry, string) (segmentdetect.Evidence, []segmentdetect.Detection, error)

	mu    sync.Mutex
	rests map[string]time.Time // by library, when its unreachable files are worth trying again
}

// readRetries are the pauses before a file whose reading failed is read again.
var readRetries = []time.Duration{2 * time.Second, 10 * time.Second}

type measurement struct {
	Evidence    segmentdetect.Evidence
	Suggestions []segmentdetect.Detection
}

func (s *Service) Mode(lib db.Library) string {
	mode := lib.Options.SegmentDetection
	if mode == "" || mode == "server" {
		mode = settings.Segments.Get(s.Settings).Mode
	}
	return mode
}

// MeasurementMode changes only when the work itself changes, not when the
// owner changes a viewer confidence floor. Existing measurements then queue
// again through the same source/mode comparison, without another revision table.
func (s *Service) MeasurementMode(lib db.Library) string {
	mode := s.Mode(lib)
	c := settings.Segments.Get(s.Settings)
	if mode == "off" || c.IntroWindow == "usual" && c.CreditsWindow == "usual" && c.FilmCreditsWindow == "usual" &&
		c.ShortestEpisodeMinutes == 2 && c.ShortestFilmMinutes == 10 && c.UseChapterNames {
		return mode
	}
	return fmt.Sprintf("%s:%s:%s:%s:%d:%d:%t", mode, c.IntroWindow, c.CreditsWindow, c.FilmCreditsWindow, c.ShortestEpisodeMinutes, c.ShortestFilmMinutes, c.UseChapterNames)
}
func (s *Service) Kind() jobs.Kind {
	return jobs.Kind{Name: JobKind, Access: jobs.Internal, Lane: "heavy-segments", Run: s.run}
}
func (s *Service) library(ctx context.Context, id string) (db.Library, error) {
	libs, err := s.DB.AllLibraries(ctx)
	for _, lib := range libs {
		if lib.PublicID == id {
			return lib, nil
		}
	}
	if err != nil {
		return db.Library{}, err
	}
	return db.Library{}, db.ErrNotFound
}
func (s *Service) wait(ctx context.Context) error {
	for {
		if err := s.Settings.WaitForBackground(ctx, s.Now); err != nil {
			return err
		}
		open, next := settings.General.Get(s.Settings).HeavyWork.Open(s.Now())
		if open {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(min(time.Minute, max(time.Second, next.Sub(s.Now())))):
		}
	}
}

// errNotNow is a file that cannot be opened now. That is usually the drive or the share
// (unplugged, asleep, not mounted yet), not the file, so nothing is kept for it and it stays
// to be measured.
var errNotNow = errors.New("the file cannot be opened now")

const (
	// unreachableInARow files that will not open end a run: the storage is away.
	unreachableInARow = 20
	// restAfterUnreachable is how long a library with files that would not open is left before
	// detection starts there by itself again.
	restAfterUnreachable = 15 * time.Minute
)

// Resting reports whether a library had files that could not be reached a short while ago, so
// that starting detection there again by itself would only fail the same way.
func (s *Service) Resting(library string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.Now().Before(s.rests[library])
}

func (s *Service) rest(library string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.rests == nil {
		s.rests = map[string]time.Time{}
	}
	s.rests[library] = s.Now().Add(restAfterUnreachable)
}

// pass is one run over one library.
type pass struct {
	s         *Service
	lib       db.Library
	mode      string // the detection mode, and as measurements are stored under it
	measured  string
	lastCheck time.Time
	done      int64
	total     int64
	counted   map[string]int64 // by show, the files this run measured and has not compared
	progress  func(done, total int64)
	// unreachable is how many files in a row would not open, and missed whether any did not.
	unreachable int
	missed      bool
}

// libRecheckInterval is how often a run reads its library's settings again.
const libRecheckInterval = 250 * time.Millisecond

// ready waits for the owner's hours and reports whether the library is still measured the way
// this run began.
func (p *pass) ready(ctx context.Context, force bool) (bool, error) {
	if err := p.s.wait(ctx); err != nil {
		return false, err
	}
	if force || time.Since(p.lastCheck) >= libRecheckInterval {
		lib, err := p.s.library(ctx, p.lib.PublicID)
		if err != nil {
			return false, err
		}
		p.lib, p.lastCheck = lib, time.Now()
	}
	return p.s.MeasurementMode(p.lib) == p.measured, nil
}

func (p *pass) advance(n int64) {
	p.done += n
	p.progress(p.done, p.total)
}

// run measures every file of a library that has no measurement, and compares each show's
// episodes with one another as soon as all of its own files are measured. An episode is stored
// as measured until then, so a run cut short is taken up where it stopped, comparisons
// included.
func (s *Service) run(ctx context.Context, work jobs.Work) error {
	lib, err := s.library(ctx, work.Target.Library)
	if err != nil {
		return err
	}
	p := &pass{s: s, lib: lib, mode: s.Mode(lib), measured: s.MeasurementMode(lib), lastCheck: time.Now(), counted: map[string]int64{}, progress: work.Progress}
	if p.mode == "off" {
		return nil
	}
	counts, _, err := s.DB.SegmentCounts(ctx, lib.PublicID, "", p.measured)
	if err != nil {
		return err
	}
	p.total = int64(counts.Pending)
	read := s.readEvidence
	if read == nil {
		read = s.read
	}
	var after int64
	show := ""
	for {
		entries, err := s.DB.SegmentPendingEntries(ctx, lib.PublicID, p.measured, after)
		if err != nil {
			return err
		}
		if len(entries) == 0 {
			break
		}
		for n, e := range entries {
			if e.TopID != show {
				if err := p.compareIfMeasured(ctx, show); err != nil {
					return err
				}
				show = e.TopID
			}
			if same, err := p.ready(ctx, n == 0); err != nil || !same {
				return err
			}
			after = e.MediaID
			if err := p.measure(ctx, e, read); err != nil {
				return err
			}
			if p.unreachable >= unreachableInARow {
				s.rest(lib.PublicID)
				return jobs.DoneWith{Note: "This library's files can't be reached right now. They are tried again later."}
			}
		}
	}
	if p.missed {
		s.rest(lib.PublicID)
	}
	// What is left is what an earlier run measured and did not compare, and shows whose files
	// did not come one after the other.
	shows, err := s.DB.SegmentShowsToCompare(ctx, lib.PublicID, p.measured)
	if err != nil {
		return err
	}
	for _, show := range shows {
		if done, err := p.compare(ctx, show); err != nil || !done {
			return err
		}
	}
	return nil
}

// measure reads one file and stores what it says. About a file that could not be opened nothing
// is stored.
func (p *pass) measure(ctx context.Context, e db.SegmentEntry,
	read func(context.Context, db.SegmentEntry, string) (segmentdetect.Evidence, []segmentdetect.Detection, error)) error {
	state, problem := "complete", ""
	var evidence segmentdetect.Evidence
	var found []segmentdetect.Detection
	if e.StartMS != 0 || e.EndMS != 0 || e.DurationMS <= 0 {
		state, problem = "unsupported", "Intros and credits cannot be measured for this file layout."
	} else {
		var err error
		evidence, found, err = read(ctx, e, p.mode)
		// A failure can be the machine rather than the file (a busy decoder, a port taken
		// for a moment), and a failed file is not measured again: try it again first.
		for _, pause := range readRetries {
			if err == nil || ctx.Err() != nil || errors.Is(err, errNoDecoder) || errors.Is(err, errNotNow) {
				break
			}
			select {
			case <-ctx.Done():
			case <-time.After(pause):
				evidence, found, err = read(ctx, e, p.mode)
			}
		}
		switch {
		case ctx.Err() != nil:
			return ctx.Err()
		case errors.Is(err, errNoDecoder):
			return jobs.DoneWith{Note: "Intro and credits detection needs a working FFmpeg."}
		case errors.Is(err, errNotNow):
			p.missed = true
			p.unreachable++
			return nil
		case err != nil:
			state, problem = "failed", "This file's intro and credits could not be read."
		case e.Kind == "episode":
			state = db.SegmentMeasured
			p.counted[e.TopID]++
		}
		p.unreachable = 0
	}
	raw, _ := json.Marshal(measurement{evidence, found})
	if err := p.s.DB.SaveSegmentAnalysis(ctx, e, p.measured, state, problem, raw, markers(found)); err != nil {
		return err
	}
	p.advance(1)
	return nil
}

// compareIfMeasured compares a show's episodes if none of its files is left to be measured.
func (p *pass) compareIfMeasured(ctx context.Context, show string) error {
	if p.counted[show] == 0 {
		return nil
	}
	counts, _, err := p.s.DB.SegmentCounts(ctx, p.lib.PublicID, show, p.measured)
	if err != nil || counts.Pending > counts.Measured {
		return err
	}
	_, err = p.compare(ctx, show)
	return err
}

// compare goes through every episode of a show, the ones compared before too: a new episode
// can confirm its older neighbours. Only when all of them are done are the new ones stored as
// complete. done is false when the library's settings changed under it.
func (p *pass) compare(ctx context.Context, show string) (done bool, err error) {
	for after := int64(0); ; {
		entries, err := p.s.DB.SegmentEntries(ctx, p.lib.PublicID, show, after, 25)
		if err != nil {
			return false, err
		}
		if len(entries) == 0 {
			break
		}
		for n, e := range entries {
			after = e.MediaID
			if e.Kind != "episode" || e.State != "complete" && e.State != db.SegmentMeasured || e.Mode != p.measured || e.SourceKey != e.Key() {
				continue
			}
			if same, err := p.ready(ctx, n == 0); err != nil || !same {
				return false, err
			}
			if err := p.compareEpisode(ctx, e); err != nil {
				return false, err
			}
		}
	}
	finished, err := p.s.DB.FinishSegmentShow(ctx, show, p.measured)
	if err != nil {
		return false, err
	}
	// Those this run measured are counted already.
	p.advance(max(0, finished-p.counted[show]))
	delete(p.counted, show)
	return true, nil
}

func (p *pass) compareEpisode(ctx context.Context, e db.SegmentEntry) error {
	var self measurement
	if json.Unmarshal(e.Evidence, &self) != nil {
		return nil
	}
	neighbours, err := p.s.DB.SegmentNeighbours(ctx, e, p.measured)
	if err != nil {
		return err
	}
	var evidence []segmentdetect.Evidence
	for _, n := range neighbours {
		if n.Season != e.Season && len(evidence) >= 4 {
			continue
		}
		var measured measurement
		if n.SourceKey == n.Key() && json.Unmarshal(n.Evidence, &measured) == nil {
			evidence = append(evidence, measured.Evidence)
		}
	}
	found := append([]segmentdetect.Detection{}, self.Suggestions...)
	found = append(found, mediaanalysis.CompareSegments(self.Evidence, evidence)...)
	return p.s.DB.SaveSegmentComparison(ctx, e, p.measured, e.Evidence, markers(found))
}

var errNoDecoder = errors.New("no decoder")

// OpenFile opens a version's first file, on a disk the server reads or on a remote source,
// for a decoder to read. A file that changed since the scan read it is db.ErrConflict.
func OpenFile(ctx context.Context, openRemote func(context.Context, int64) (remote.Storage, time.Duration, error), e db.SegmentEntry) (interface {
	io.ReaderAt
	io.Closer
}, error) {
	if e.RemoteID != 0 && openRemote != nil {
		storage, _, err := openRemote(ctx, e.RemoteID)
		if err != nil {
			return nil, err
		}
		file, err := storage.Open(ctx, path.Join(e.Root, e.Relative))
		if err != nil {
			return nil, err
		}
		if file.Size() != e.Size {
			file.Close()
			return nil, db.ErrConflict
		}
		return file, nil
	}
	file, err := libraryfile.Open(e.Path(), []string{e.Root})
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, err
	}
	if info.Size() != e.Size || info.ModTime().UnixNano() != e.ModifiedNS {
		file.Close()
		return nil, db.ErrConflict
	}
	return file, nil
}

func (s *Service) read(ctx context.Context, e db.SegmentEntry, mode string) (segmentdetect.Evidence, []segmentdetect.Detection, error) {
	empty := segmentdetect.Evidence{}
	supervisor, ffmpeg, err := s.Tools(ctx)
	if err != nil {
		return empty, nil, err
	}
	if supervisor == nil || ffmpeg == "" {
		return empty, nil, errNoDecoder
	}
	// A version in several files is measured as one title: each part read as the first is, all
	// of them through one bridge, so every marker is a place on the whole title's clock.
	parts := []db.SegmentEntry{e}
	if e.Parts > 1 {
		if parts, err = s.DB.SegmentParts(ctx, e); err != nil {
			return empty, nil, err
		}
		if len(parts) != e.Parts {
			return empty, nil, db.ErrConflict
		}
	}
	var served []inputbridge.Part
	for _, part := range parts {
		file, err := OpenFile(ctx, s.Remote, part)
		if err != nil {
			return empty, nil, notNow(ctx, err)
		}
		defer file.Close()
		served = append(served, inputbridge.Part{Source: file, Size: part.Size, Duration: float64(part.DurationMS) / 1000})
	}
	chapters, err := s.DB.SegmentChapters(ctx, e.MediaID)
	if err != nil {
		return empty, nil, err
	}
	var names []mediaanalysis.SegmentChapter
	c := settings.Segments.Get(s.Settings)
	for _, c := range chapters {
		names = append(names, mediaanalysis.SegmentChapter{Title: c.Title, StartUS: c.StartMS * 1000, EndUS: c.EndMS * 1000})
	}
	if !c.UseChapterNames {
		names = nil
	}
	decode := mediaanalysis.FileDecode(supervisor, ffmpeg, nil, served[0].Source, e.Size)
	if len(served) > 1 {
		decode = mediaanalysis.PartsDecode(supervisor, ffmpeg, nil, served)
	}
	picture := decoder.PreviewVideoFacts{DynamicRange: e.HDR}
	policy := mediaanalysis.SegmentPlanningOptions{EpisodeMinutes: int64(c.ShortestEpisodeMinutes), FilmMinutes: int64(c.ShortestFilmMinutes),
		IntroWindow: c.IntroWindow, CreditsWindow: c.CreditsWindow, FilmCreditsWindow: c.FilmCreditsWindow}
	evidence, found, err := mediaanalysis.ReadSegments(ctx, decode, fmt.Sprint("segments:", e.MediaID), e.Kind, mode, e.DurationMS*1000, e.Audio, e.Video, picture, names, policy)
	if err == nil {
		return evidence, found, nil
	}
	// Storage that went away while the file was read looks like a file that cannot be decoded:
	// one that will not open any more is not blamed on the file.
	for _, part := range parts {
		file, openErr := OpenFile(ctx, s.Remote, part)
		if openErr != nil {
			return empty, nil, notNow(ctx, openErr)
		}
		file.Close()
	}
	return empty, nil, err
}

// notNow is why a file did not open: its storage, unless it opened as another file than the
// one scanned, which the next scan sees and has measured again.
func notNow(ctx context.Context, err error) error {
	if ctx.Err() != nil || errors.Is(err, db.ErrConflict) {
		return err
	}
	return fmt.Errorf("%w: %w", errNotNow, err)
}

func markers(found []segmentdetect.Detection) []db.SegmentMarker {
	out := make([]db.SegmentMarker, 0, len(found))
	byKind := map[db.MarkerKind]int{}
	for _, d := range found {
		var kind db.MarkerKind
		switch d.Kind {
		case "intro":
			kind = db.MarkerIntro
		case "recap":
			kind = db.MarkerRecap
		case "credits":
			kind = db.MarkerCredits
		case "outro":
			kind = db.MarkerOutro
		default:
			continue
		}
		source := db.MarkerFromAnalysis
		if d.Provenance == segmentdetect.IntroProvenance || d.Provenance == segmentdetect.CreditsProvenance {
			source = db.MarkerConfirmed
		}
		marker := db.SegmentMarker{Kind: kind, Source: source, StartMS: d.StartUS / 1000, EndMS: (d.EndUS + 999) / 1000, Confidence: d.Confidence, Provenance: d.Provenance}
		if index, ok := byKind[kind]; ok {
			if out[index].Source != db.MarkerConfirmed && (source == db.MarkerConfirmed || marker.Confidence > out[index].Confidence) {
				out[index] = marker
			}
		} else {
			byKind[kind] = len(out)
			out = append(out, marker)
		}
	}
	return out
}
