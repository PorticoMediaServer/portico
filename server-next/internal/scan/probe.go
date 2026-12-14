package scan

import (
	"context"
	"errors"
	"io"
	"path"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/strm"
)

// Prober reads the inside of one media file: what a file is, how long it is and its tracks.
// It decodes nothing. Local headerless MP3s may be frame-counted for their true length.
type Prober interface {
	Probe(ctx context.Context, path string) (Facts, error)
}

// ReaderProber does the same for a file that is not on a disk here, given a way to read
// ranges of it and its size. It asks for the parts that hold the file's facts, never the
// whole file.
type ReaderProber interface {
	ProbeReader(ctx context.Context, file io.ReaderAt, size int64) (Facts, error)
}

// Facts is what a file was found to hold.
type Facts struct {
	Packets    *db.Packets
	Container  string
	DurationMS int64
	Bitrate    int64
	// Title is the title written inside the file, if it has one that reads like a title. It
	// is used only where nothing better names the title: see db.Probe.
	Title    string
	Streams  []db.Stream
	Chapters []db.Marker // StartMS, EndMS and Title; the rest is filled in when stored
}

// What a Prober says about a file it cannot give facts for. Any other error means the file
// could not be looked at just now: it keeps the title its name gave it and is tried again.
var (
	ErrDamaged     = errors.New("the file is damaged")
	ErrUnsupported = errors.New("the file is of a kind that is not supported")
	ErrEncrypted   = errors.New("the disc is copy-protected")
	// ErrNoDiscReader: the file stands for a film disc and this server's media tools have no
	// disc reader. The disc is listed with that reason and tried again by every scan, so it
	// is read as soon as the server has one.
	ErrNoDiscReader = errors.New("this server's media tools can't read discs")
	ErrNotMedia     = errors.New("the file is not a media file")
)

// What has been read is written when there are probeCommitBatch files of it or
// probeCommitEvery has passed, whichever is first. Reading a film takes far longer than the
// time, so the number only matters where reading is quick (a music library's tags): there a
// hundred to a write is a fifth of the waits for the disk that twenty were, and one write
// still holds the database for about as long as a scan's batch of files does.
const (
	probeCommitBatch = 100
	probeCommitEvery = 500 * time.Millisecond
)

type probeJob struct {
	file  db.UnprobedFile
	src   Source
	local string
	skip  bool
}

// probe reads every media file of the library that has not been read, a few at a time. Where
// the library's scan depth and a remote source's preset differ, the lower wins: a library on
// File list only, or a source on Just list the files, has nothing read. Results stream into
// smaller periodic commits so a slow file never stalls workers or drops completed probes.
func (r *run) probe() error {
	// How many files there are to read is counted once, here: it includes what an earlier
	// scan left unread, which the walk of this one did not see as new.
	unread, err := r.s.DB.UnprobedFolderCount(r.ctx, r.lib.ID, r.s.OnlyPathID)
	if err != nil {
		return err
	}
	r.stats.Unread = unread
	if r.s.Progress != nil {
		r.s.Progress(r.stats)
	}
	pctx, cancel := context.WithCancel(r.ctx)
	defer cancel()

	// Up to four files are read at once: each read is a confined tool at low priority, so
	// it gives way to playback, and one at a time would make a large library's first
	// scan take several times as long.
	// The progress names the oldest file still being read: the one a scan that sits on
	// one file is sitting on.
	workers := max(1, min(4, runtime.NumCPU()))
	jobs := make(chan probeJob, workers*2)
	results := make(chan *db.Probe, workers*2)
	var reading sync.Mutex
	var underWay []string // in the order they were taken up
	taken := func(rel string, starts bool) {
		reading.Lock()
		defer reading.Unlock()
		if starts {
			underWay = append(underWay, rel)
		} else if at := slices.Index(underWay, rel); at >= 0 {
			underWay = slices.Delete(underWay, at, at+1)
		}
		if len(underWay) > 0 && r.stats.Current != underWay[0] {
			r.stats.Current = underWay[0]
			if r.s.Progress != nil {
				r.s.Progress(r.stats)
			}
		}
	}

	var feedErr error
	go func() {
		defer close(jobs)
		var after int64
		for {
			files, err := r.s.DB.UnprobedFolderFiles(pctx, r.lib.ID, r.s.OnlyPathID, after, r.batch)
			if err != nil {
				feedErr = err
				return
			}
			if len(files) == 0 {
				return
			}
			for _, file := range files {
				after = file.ID
				src := r.source(file.PathID)
				local := src.LocalPath(file.Rel)
				skip := false
				if remote, ok := src.(Remote); local == "" && (r.s.ReaderProber == nil || ok && !remote.readsFiles()) || local != "" && r.s.Prober == nil {
					skip = true
				}
				select {
				case jobs <- probeJob{file: file, src: src, local: local, skip: skip}:
				case <-pctx.Done():
					return
				}
			}
		}
	}()

	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for job := range jobs {
				if job.skip {
					results <- nil
					continue
				}
				taken(job.file.Rel, true)
				probe := r.probeFile(pctx, job.file, job.src, job.local)
				taken(job.file.Rel, false)
				results <- probe
			}
		}()
	}
	go func() {
		wg.Wait()
		close(results)
	}()

	var (
		pending   = make([]db.Probe, 0, probeCommitBatch)
		completed int
		commitErr error
	)
	flush := func() {
		if commitErr != nil || (len(pending) == 0 && completed == 0) {
			return
		}
		if pctx.Err() != nil {
			pending = pending[:0]
			completed = 0
			return
		}
		if len(pending) > 0 {
			if err := r.s.DB.StoreProbes(pctx, pending); err != nil {
				commitErr = err
				cancel()
				return
			}
		}
		probed := 0
		for i := range pending {
			if pending[i].Problem == db.ProblemNone {
				probed++
			}
		}
		reading.Lock()
		r.stats.Probed += probed
		r.stats.Unread = max(r.stats.Unread-completed, 0)
		if r.s.Progress != nil {
			r.s.Progress(r.stats)
		}
		reading.Unlock()
		pending = pending[:0]
		completed = 0
	}

	ticker := time.NewTicker(probeCommitEvery)
	defer ticker.Stop()
	for {
		select {
		case probe, ok := <-results:
			if !ok {
				flush()
				if commitErr != nil {
					return commitErr
				}
				if feedErr != nil {
					return feedErr
				}
				if err := r.ctx.Err(); err != nil {
					return err
				}
				reading.Lock()
				r.stats.Unread = 0
				reading.Unlock()
				return nil
			}
			if commitErr != nil {
				continue // drain workers before returning
			}
			completed++
			if probe != nil {
				pending = append(pending, *probe)
			}
			if len(pending) >= probeCommitBatch {
				flush()
			}
		case <-ticker.C:
			flush()
		}
	}
}

// probeFile reads one file. It returns nothing for a file that could not be looked at just
// now, which is tried again on the next scan.
func (r *run) probeFile(ctx context.Context, file db.UnprobedFile, src Source, local string) *db.Probe {
	if ctx.Err() != nil {
		return nil
	}
	probe := &db.Probe{FileID: file.ID, Size: file.Size, ModifiedNS: file.ModifiedNS}
	var facts Facts
	var err error
	if strings.EqualFold(path.Ext(file.Rel), ".strm") {
		facts, err = r.probeSTRM(ctx, src, file.Rel)
	} else if local != "" {
		if p, ok := r.s.Prober.(interface {
			ProbeAudioPackets(context.Context, string) (Facts, error)
		}); ok && r.lib.Kind == db.LibraryAudiobooks {
			facts, err = p.ProbeAudioPackets(ctx, local)
		} else {
			facts, err = r.s.Prober.Probe(ctx, local)
		}
	} else {
		// Not on a disk here: the file is opened through its source, which reads only the
		// ranges the prober asks for, each one a request within the source's limits.
		local = path.Join(file.Root, file.Rel)
		var opened File
		if opened, err = src.Open(ctx, file.Rel); err == nil {
			if p, ok := r.s.ReaderProber.(interface {
				ProbeAudioPacketsReader(context.Context, io.ReaderAt, int64) (Facts, error)
			}); ok && r.lib.Kind == db.LibraryAudiobooks && r.lib.Options.Depth == db.DepthComplete {
				facts, err = p.ProbeAudioPacketsReader(ctx, opened, opened.Size())
			} else {
				facts, err = r.s.ReaderProber.ProbeReader(ctx, opened, opened.Size())
			}
			opened.Close()
		}
	}
	switch {
	case errors.Is(err, strm.ErrRefused):
		probe.Problem = db.ProblemSTRMRefused
	case errors.Is(err, strm.ErrRedirects):
		probe.Problem = db.ProblemSTRMRedirects
	case errors.Is(err, strm.ErrRange):
		probe.Problem = db.ProblemSTRMRange
	case errors.Is(err, strm.ErrPointer):
		probe.Problem = db.ProblemSTRMPointer
	case errors.Is(err, strm.ErrUnavailable):
		probe.Problem = db.ProblemSTRMUnavailable
	case errors.Is(err, strm.ErrLimit):
		probe.Problem = db.ProblemUnsupported
	case errors.Is(err, strm.ErrMedia):
		probe.Problem = db.ProblemNotMedia
	case err == nil:
		probe.Container, probe.DurationMS, probe.Bitrate = facts.Container, facts.DurationMS, facts.Bitrate
		probe.Streams, probe.Chapters, probe.Title = facts.Streams, facts.Chapters, facts.Title
		probe.Packets = facts.Packets
	case errors.Is(err, ErrDamaged):
		probe.Problem = db.ProblemDamaged
	case errors.Is(err, ErrUnsupported):
		probe.Problem = db.ProblemUnsupported
	case errors.Is(err, ErrEncrypted):
		probe.Problem = db.ProblemEncryptedDisc
	case errors.Is(err, ErrNoDiscReader):
		probe.Problem = db.ProblemNoDiscReader
	case errors.Is(err, ErrNotMedia):
		probe.Problem = db.ProblemNotMedia
	default:
		r.s.log().Warn("file not read", "file", local, "error", err)
		return nil
	}
	return probe
}

// A target is read only for a new/changed pointer (or Scan all files). The
// existing four probe workers also bound all outside STRM work to four reads.
func (r *run) probeSTRM(parent context.Context, src Source, rel string) (Facts, error) {
	if !r.lib.Options.STRM {
		return Facts{}, strm.ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(parent, strm.ReadTimeout)
	defer cancel()
	pointer, err := src.Open(ctx, rel)
	if err != nil {
		return Facts{}, strm.ErrUnavailable
	}
	address, err := strm.Pointer(pointer, pointer.Size())
	pointer.Close()
	if err != nil {
		return Facts{}, err
	}
	client := r.s.STRM
	if client == nil {
		client = strm.New()
	}
	target, err := client.Open(ctx, address)
	if err != nil {
		return Facts{}, err
	}
	defer target.Close()
	target.LimitProbe()
	prober := r.s.ReaderProber
	if prober == nil {
		prober = RemoteProber{}
	}
	facts, err := prober.ProbeReader(ctx, target, target.Size())
	// Decoder errors may include response bytes. Keep only a fixed public reason.
	if err != nil {
		return Facts{}, strm.ErrMedia
	}
	facts.Title = "" // the pointer's filename and its sidecars name the title
	return facts, nil
}
