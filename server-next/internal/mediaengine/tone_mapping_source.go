package mediaengine

import (
	"context"
	"io"
	"os/exec"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/inputbridge"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediatools"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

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
// decoded frames, absent from the header probe. A completed or failed attempt
// shares the existing file-version facts cache, so an unreadable first frame
// delays only the first Play of that version.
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
	// Publish the attempt before reading. Another Play can use the processor
	// immediately; success below replaces this with the measured metadata.
	facts.FrameHDRChecked = true
	e.facts.Put(key, facts)
	e.mu.Unlock()
	file, closeFile, err := e.toneMappingInput(ctx, place, remoteID)
	if err != nil {
		return facts
	}
	defer closeFile()
	bridge, err := inputbridge.Open(ctx, file, place.Size)
	if err != nil {
		return facts
	}
	defer bridge.Close()
	reservation, err := bridge.Reserve()
	if err != nil {
		return facts
	}
	defer reservation.Close()
	binary := e.probe.Binary
	if binary == "" {
		_, binary = mediatools.ResolvePair()
	}
	binary, err = exec.LookPath(binary)
	if err != nil {
		return facts
	}
	raw, err := decoder.RunAnalysisProbe(ctx, e.processes, "playback-hdr:"+key, binary, bridge.URL(), reservation,
		decoder.AnalysisProbeSpec{Kind: decoder.ProbeFrameHDR, StreamIndex: &video.Index})
	if err != nil {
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
	if stream < len(merged.Streams) && mediafacts.ApplyFrameHDR(raw, &merged.Streams[stream].Detail) != nil {
		e.mu.Unlock()
		return facts
	}
	merged.FrameHDRChecked = true
	e.facts.Put(key, merged)
	e.mu.Unlock()
	e.keepPlaybackFacts(fileID, place, merged)
	return merged
}

// observeFrameCadence reads a bounded window of decoded frame timestamps and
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
	facts.FrameCadenceChecked = true
	e.facts.Put(key, facts)
	e.mu.Unlock()
	file, closeFile, err := e.toneMappingInput(ctx, place, remoteID)
	if err != nil {
		return facts
	}
	defer closeFile()
	bridge, err := inputbridge.Open(ctx, file, place.Size)
	if err != nil {
		return facts
	}
	defer bridge.Close()
	reservation, err := bridge.Reserve()
	if err != nil {
		return facts
	}
	defer reservation.Close()
	binary := e.probe.Binary
	if binary == "" {
		_, binary = mediatools.ResolvePair()
	}
	binary, err = exec.LookPath(binary)
	if err != nil {
		return facts
	}
	raw, err := decoder.RunAnalysisProbe(ctx, e.processes, "playback-cadence:"+key, binary, bridge.URL(), reservation,
		decoder.AnalysisProbeSpec{Kind: decoder.ProbeFrameCadence, StreamIndex: &video.Index})
	if err != nil {
		return facts
	}
	e.mu.Lock()
	merged := facts
	if known, ok := e.facts.Get(key); ok {
		merged = known
	}
	merged.Streams = append([]mediafacts.Stream(nil), merged.Streams...)
	if stream < len(merged.Streams) && mediafacts.ApplyFrameCadence(raw, &merged.Streams[stream].Detail) != nil {
		e.mu.Unlock()
		return facts
	}
	merged.FrameCadenceChecked = true
	e.facts.Put(key, merged)
	e.mu.Unlock()
	e.keepPlaybackFacts(fileID, place, merged)
	return merged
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
