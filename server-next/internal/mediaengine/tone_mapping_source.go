package mediaengine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/inputbridge"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediatools"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

const (
	frameProbeNegativeTTL = 5 * time.Minute
	maxFrameProbeNegCache = 2048
)

var frameProbeNow = time.Now

type frameProbeFlight struct {
	done chan struct{}
	ok   bool
}

type frameProbeTracker struct {
	mu       sync.Mutex
	inflight map[string]*frameProbeFlight
	failed   map[string]time.Time
}

var frameProbes = &frameProbeTracker{
	inflight: map[string]*frameProbeFlight{},
	failed:   map[string]time.Time{},
}

func (t *frameProbeTracker) key(e *Engine, kind, source string) string {
	return fmt.Sprintf("%p:%s:%s", e, kind, source)
}

func (t *frameProbeTracker) begin(e *Engine, kind, source string) (call *frameProbeFlight, leader bool, negCached bool) {
	k := t.key(e, kind, source)
	now := frameProbeNow()
	t.mu.Lock()
	defer t.mu.Unlock()
	if until, ok := t.failed[k]; ok {
		if now.Before(until) {
			return nil, false, true
		}
		delete(t.failed, k)
	}
	if existing := t.inflight[k]; existing != nil {
		return existing, false, false
	}
	call = &frameProbeFlight{done: make(chan struct{})}
	t.inflight[k] = call
	return call, true, false
}

func (t *frameProbeTracker) finish(e *Engine, kind, source string, call *frameProbeFlight, succeeded, cancelled bool) {
	k := t.key(e, kind, source)
	now := frameProbeNow()
	t.mu.Lock()
	if t.inflight[k] == call {
		delete(t.inflight, k)
	}
	if succeeded {
		delete(t.failed, k)
	} else if !cancelled {
		if len(t.failed) >= maxFrameProbeNegCache {
			for fk, until := range t.failed {
				if !now.Before(until) {
					delete(t.failed, fk)
				}
			}
			if len(t.failed) >= maxFrameProbeNegCache {
				clear(t.failed)
			}
		}
		t.failed[k] = now.Add(frameProbeNegativeTTL)
	}
	call.ok = succeeded
	close(call.done)
	t.mu.Unlock()
}

func (t *frameProbeTracker) clearFor(e *Engine) {
	prefix := fmt.Sprintf("%p:", e)
	t.mu.Lock()
	for k := range t.failed {
		if len(k) >= len(prefix) && k[:len(prefix)] == prefix {
			delete(t.failed, k)
		}
	}
	t.mu.Unlock()
}

func isProbeCanceled(ctx context.Context, err error) bool {
	return errors.Is(err, context.Canceled) || (ctx != nil && errors.Is(ctx.Err(), context.Canceled))
}

// needsPrePlanFrameHDR reports whether frame-level HDR inspection must run
// before Direct Play/Remux planning: Dolby Vision Profile 7 needs observed
// RPU/BL/EL presence before profile 7 -> 8.1 remux rewrite can activate, and
// HDR10 streams carry SMPTE2094-40 (HDR10+) metadata on decoded frames.
func needsPrePlanFrameHDR(video *streaming.SourceVideo) bool {
	if video == nil {
		return false
	}
	if video.DolbyVisionProfile == 7 && !video.DolbyVisionMetadataKnown {
		return true
	}
	if video.DynamicRange == mediafacts.RangeHDR10 && !video.HDR10Plus {
		return true
	}
	return false
}

// needsFrameCadenceInspection reports whether decoded-frame cadence inspection
// should run before planning to detect PAFF/MBAFF interlacing or VFR.
func needsFrameCadenceInspection(video *streaming.SourceVideo) bool {
	if video == nil {
		return false
	}
	if video.InterlaceAnalysis == "" {
		return true
	}
	if video.FrameRateMode == "" && video.AverageFrameRate != "" && video.DeclaredFrameRate != "" && video.AverageFrameRate != video.DeclaredFrameRate {
		return true
	}
	return false
}

// HEVC/AV1/VP9 mastering, HDR10+, and Dolby Vision RPU/EL metadata can live on
// decoded frames, absent from the header probe. Concurrent Plays share one
// in-flight probe; failures stay in an in-memory negative cache for 5 minutes
// without marking FrameHDRChecked or persisting to SQLite.
func (e *Engine) observeToneMappingSource(ctx context.Context, path string, place db.FileOnDisk, remoteID int64, facts mediafacts.Facts) mediafacts.Facts {
	return e.observeToneMappingSourceFor(ctx, 0, path, place, remoteID, facts)
}

func (e *Engine) observeToneMappingSourceFor(ctx context.Context, fileID int64, path string, place db.FileOnDisk, remoteID int64, facts mediafacts.Facts) mediafacts.Facts {
	video := streaming.SourceFromFacts(streaming.FileFacts{Streams: facts.Streams}).Video
	if video == nil {
		return facts
	}
	needMastering := video.MasterDisplay == ""
	needDV := video.DolbyVisionProfile > 0 && !video.DolbyVisionMetadataKnown
	needHDR10Plus := video.DynamicRange == mediafacts.RangeHDR10 && !video.HDR10Plus
	if !needMastering && !needDV && !needHDR10Plus {
		return facts
	}
	stream := -1
	for i, s := range facts.Streams {
		if s.Index == video.Index && s.Type == "video" && mediafacts.NeedsFrameHDR(s) {
			stream = i
			break
		}
	}
	if stream < 0 {
		return facts
	}
	key := sourceKey(remoteID, path, place)
	e.mu.Lock()
	if known, ok := e.facts.Get(key); ok {
		if known.FrameHDRChecked {
			e.mu.Unlock()
			return known
		}
		facts = known
	}
	e.mu.Unlock()

	call, leader, negCached := frameProbes.begin(e, "hdr", key)
	if negCached {
		return facts
	}
	if !leader {
		select {
		case <-call.done:
			if call.ok {
				e.mu.Lock()
				if known, ok := e.facts.Get(key); ok {
					facts = known
				}
				e.mu.Unlock()
			}
			return facts
		case <-ctx.Done():
			return facts
		}
	}

	succeeded := false
	var probeErr error
	defer func() {
		frameProbes.finish(e, "hdr", key, call, succeeded, !succeeded && isProbeCanceled(ctx, probeErr))
	}()

	raw, err := e.runFrameProbe(ctx, "playback-hdr:"+key, place, remoteID,
		decoder.AnalysisProbeSpec{Kind: decoder.ProbeFrameHDR, StreamIndex: &video.Index})
	if err != nil {
		probeErr = err
		return facts
	}
	// Re-read cached facts under lock so a concurrent cadence check on the same
	// key is preserved when writing back HDR side data.
	e.mu.Lock()
	merged := facts
	if known, ok := e.facts.Get(key); ok {
		merged = known
	}
	merged.Streams = append([]mediafacts.Stream(nil), merged.Streams...)
	if stream >= len(merged.Streams) {
		e.mu.Unlock()
		return facts
	}
	if err := mediafacts.ApplyFrameHDR(raw, &merged.Streams[stream].Detail); err != nil {
		probeErr = err
		e.mu.Unlock()
		return facts
	}
	merged.FrameHDRChecked = true
	e.facts.Put(key, merged)
	e.mu.Unlock()
	succeeded = true
	e.keepPlaybackFacts(fileID, place, merged)
	return merged
}

// observeFrameCadence reads bounded windows of decoded frame timestamps and
// interlace flags to detect PAFF/MBAFF interlacing and VFR before planning.
func (e *Engine) observeFrameCadence(ctx context.Context, path string, place db.FileOnDisk, remoteID int64, facts mediafacts.Facts) mediafacts.Facts {
	return e.observeFrameCadenceFor(ctx, 0, path, place, remoteID, facts)
}

func (e *Engine) observeFrameCadenceFor(ctx context.Context, fileID int64, path string, place db.FileOnDisk, remoteID int64, facts mediafacts.Facts) mediafacts.Facts {
	video := streaming.SourceFromFacts(streaming.FileFacts{Streams: facts.Streams}).Video
	if !needsFrameCadenceInspection(video) {
		return facts
	}
	stream := -1
	for i, s := range facts.Streams {
		if s.Index == video.Index && s.Type == "video" {
			stream = i
			break
		}
	}
	if stream < 0 {
		return facts
	}
	key := sourceKey(remoteID, path, place)
	e.mu.Lock()
	if known, ok := e.facts.Get(key); ok {
		if known.FrameCadenceChecked {
			e.mu.Unlock()
			return known
		}
		facts = known
	}
	e.mu.Unlock()

	call, leader, negCached := frameProbes.begin(e, "cadence", key)
	if negCached {
		return facts
	}
	if !leader {
		select {
		case <-call.done:
			if call.ok {
				e.mu.Lock()
				if known, ok := e.facts.Get(key); ok {
					facts = known
				}
				e.mu.Unlock()
			}
			return facts
		case <-ctx.Done():
			return facts
		}
	}

	succeeded := false
	var probeErr error
	defer func() {
		frameProbes.finish(e, "cadence", key, call, succeeded, !succeeded && isProbeCanceled(ctx, probeErr))
	}()

	raw, err := e.runFrameProbe(ctx, "playback-cadence:"+key, place, remoteID,
		decoder.AnalysisProbeSpec{Kind: decoder.ProbeFrameCadence, StreamIndex: &video.Index, Duration: facts.Duration})
	if err != nil {
		probeErr = err
		return facts
	}
	e.mu.Lock()
	merged := facts
	if known, ok := e.facts.Get(key); ok {
		merged = known
	}
	merged.Streams = append([]mediafacts.Stream(nil), merged.Streams...)
	if stream >= len(merged.Streams) {
		e.mu.Unlock()
		return facts
	}
	if err := mediafacts.ApplyFrameCadence(raw, &merged.Streams[stream].Detail); err != nil {
		probeErr = err
		e.mu.Unlock()
		return facts
	}
	merged.FrameCadenceChecked = true
	e.facts.Put(key, merged)
	e.mu.Unlock()
	succeeded = true
	e.keepPlaybackFacts(fileID, place, merged)
	return merged
}

func (e *Engine) runFrameProbe(ctx context.Context, probeKey string, place db.FileOnDisk, remoteID int64, spec decoder.AnalysisProbeSpec) ([]byte, error) {
	file, closeFile, err := e.toneMappingInput(ctx, place, remoteID)
	if err != nil {
		return nil, err
	}
	defer closeFile()
	bridge, err := inputbridge.Open(ctx, file, place.Size)
	if err != nil {
		return nil, err
	}
	defer bridge.Close()
	reservation, err := bridge.Reserve()
	if err != nil {
		return nil, err
	}
	defer reservation.Close()
	binary := e.probe.Binary
	if binary == "" {
		_, binary = mediatools.ResolvePair()
	}
	binary, err = exec.LookPath(binary)
	if err != nil {
		return nil, err
	}
	return decoder.RunAnalysisProbe(ctx, e.processes, probeKey, binary, bridge.URL(), reservation, spec)
}

func (e *Engine) toneMappingInput(ctx context.Context, place db.FileOnDisk, remoteID int64) (io.ReaderAt, func(), error) {
	if remoteID != 0 {
		storage, _, err := e.remote(ctx, remoteID)
		if err != nil {
			return nil, nil, err
		}
		file, err := storage.Open(ctx, place.Path)
		if err != nil {
			return nil, nil, err
		}
		if file.Size() != place.Size {
			file.Close()
			return nil, nil, streaming.ErrSourceChanged
		}
		return file, func() { file.Close() }, nil
	}
	file, err := libraryfile.Open(place.Path, e.folders())
	if err != nil {
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil || info.Size() != place.Size || info.ModTime().UnixNano() != place.ModifiedNS {
		file.Close()
		return nil, nil, streaming.ErrSourceChanged
	}
	return file, func() { file.Close() }, nil
}
