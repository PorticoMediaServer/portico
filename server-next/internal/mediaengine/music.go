package mediaengine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/audiofacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/inputbridge"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaanalysis"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

// A song or an audiobook played by an app with a music engine of its own is not sent as an
// HLS stream. The app is given the file itself, or an exact conversion of it, with what to
// trim from each end and where it can seek, which is what lets one song run into the next
// without a gap. That plan needs the file measured exactly, by decoding it once.
//
// The measurement is made the first time a file is planned this way and kept with the file
// (files.audio_exact), so it is made once for each song a listener really plays, and never
// by a scan. An unmeasured song starts the ordinary way immediately while measurement
// continues. Preparing a future track may wait for it; a scan that rereads the file clears it.

// measuredMusic is one file's measurement, done or under way.
type measuredMusic struct {
	done  chan struct{}
	facts audiofacts.Facts
	index *audiofacts.SeekIndex
	err   error
}

// measuredLoudness holds one track slice's background full-resolution ITU-R BS.1770-4
// loudness and Sweet Fade edge envelope JSON summary.
type measuredLoudness struct {
	done    chan struct{}
	summary string
	err     error
}

// loudnessSummary returns the completed loudness_full JSON summary for this file
// slice if ready, and schedules background measurement once if not yet started.
// Playback never blocks waiting for full-track loudness scanning.
func (e *Engine) loudnessSummary(path string, place db.FileOnDisk, startMS, endMS *int64, totalDuration float64) string {
	var startVal, endVal int64
	if startMS != nil {
		startVal = *startMS
	}
	if endMS != nil {
		endVal = *endMS
	}
	key := fmt.Sprint(path, "\x00", place.Size, "\x00", place.ModifiedNS, "\x00", startVal, "\x00", endVal)
	e.mu.Lock()
	entry, _ := e.loudness.Get(key)
	if entry == nil {
		entry = &measuredLoudness{done: make(chan struct{})}
		e.loudness.Put(key, entry)
		go func() {
			defer close(entry.done)
			run, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
			defer cancel()
			entry.summary, entry.err = e.measureLoudnessFull(run, place, startVal, endVal, totalDuration)
		}()
	}
	e.mu.Unlock()
	select {
	case <-entry.done:
		if entry.err == nil {
			return entry.summary
		}
	default:
	}
	return ""
}

var (
	resolvedLibrariesMu sync.Mutex
	resolvedLibraries   = map[string][]string{}
)

func resolveCachedLibraries(binary string) ([]string, error) {
	resolvedLibrariesMu.Lock()
	libs, ok := resolvedLibraries[binary]
	resolvedLibrariesMu.Unlock()
	if ok {
		return libs, nil
	}
	libs, err := mediaexec.ResolveLibraries(binary, binary, nil)
	if err != nil {
		return nil, err
	}
	resolvedLibrariesMu.Lock()
	resolvedLibraries[binary] = libs
	resolvedLibrariesMu.Unlock()
	return libs, nil
}

func (e *Engine) measureLoudnessFull(ctx context.Context, place db.FileOnDisk, startMS, endMS int64, totalDuration float64) (string, error) {
	if e.processes == nil || place.Path == "" {
		return "", fmt.Errorf("loudness measurement unavailable")
	}
	sup, ffmpeg, err := e.AnalysisTools(ctx)
	if err != nil || ffmpeg == "" {
		return "", fmt.Errorf("loudness ffmpeg unavailable: %w", err)
	}
	binary, err := exec.LookPath(ffmpeg)
	if err == nil {
		binary, err = filepath.Abs(binary)
	}
	if err != nil {
		return "", err
	}
	libraries, err := resolveCachedLibraries(binary)
	if err != nil {
		return "", err
	}
	file, err := libraryfile.Open(place.Path, e.folders())
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	bridge, err := inputbridge.Open(ctx, file, info.Size())
	if err != nil {
		return "", err
	}
	defer bridge.Close()
	reservation, err := bridge.Reserve()
	if err != nil {
		return "", err
	}
	maxDurUS := int64(totalDuration * 1e6)
	if maxDurUS <= 0 {
		maxDurUS = 6 * 3600 * 1_000_000 // bounded fallback for unprobed duration
	}
	spec := decoder.AnalysisSpec{Kind: "loudness_full", MaxDurationUS: maxDurUS}
	if startMS > 0 {
		spec.StartUS = startMS * 1000
		if spec.MaxDurationUS <= spec.StartUS {
			spec.MaxDurationUS = spec.StartUS + 3600*1_000_000
		}
	}
	if endMS > startMS {
		spec.RegionUS = (endMS - startMS) * 1000
	}
	var parsed map[string]any
	err = decoder.RunAnalysis(ctx, sup, "loudness:"+place.Path, binary, bridge.URL(), reservation, spec, func(r io.Reader) error {
		var parseErr error
		parsed, parseErr = mediaanalysis.ReadFullLoudness(r)
		return parseErr
	}, libraries...)
	if err != nil {
		return "", err
	}
	raw, err := json.Marshal(parsed)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// peekMeasured returns an already-completed in-memory measurement without starting one.
func (e *Engine) peekMeasured(path string, place db.FileOnDisk) (*measuredMusic, bool) {
	key := fmt.Sprint(path, "\x00", place.Size, "\x00", place.ModifiedNS)
	e.mu.Lock()
	m, _ := e.music.Get(key)
	e.mu.Unlock()
	if m == nil {
		return nil, false
	}
	select {
	case <-m.done:
		return m, m.err == nil
	default:
		return nil, false
	}
}

// measured starts the existing measurement and returns immediately if it is still running.
func (e *Engine) measured(ctx context.Context, fileID int64, path string, place db.FileOnDisk) (*measuredMusic, bool) {
	key := fmt.Sprint(path, "\x00", place.Size, "\x00", place.ModifiedNS)
	e.mu.Lock()
	m, _ := e.music.Get(key)
	if m == nil {
		m = &measuredMusic{done: make(chan struct{})}
		e.music.Put(key, m)
		go func() {
			defer close(m.done)
			// Not this request's: it outlives a plan that stopped waiting.
			run, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
			defer cancel()
			modified := time.Unix(0, place.ModifiedNS)
			if place.AudioExact != "" && json.Unmarshal([]byte(place.AudioExact), &m.facts) == nil && m.facts.SampleRate > 0 {
				// It was measured before. Only the seek index is made now, which is quick.
				m.index, m.err = e.place("").streams.AudioSeekIndex(run, path, place.Size, modified, &m.facts)
				return
			}
			if m.facts, m.index, m.err = e.place("").streams.MeasureAudio(run, path, place.Size, modified); m.err == nil {
				if raw, err := json.Marshal(m.facts); err == nil {
					_ = e.db.KeepAudioExact(run, fileID, place, string(raw))
				}
			}
		}()
	}
	e.mu.Unlock()
	select {
	case <-m.done:
		return m, m.err == nil
	case <-ctx.Done():
		return nil, false
	default:
		return m, false
	}
}

// hasMusicFailure reports whether any remembered failure actually applies to native
// music-engine playback of this audio file, ignoring unrelated video codec demotions
// or failures recorded against other engines.
func hasMusicFailure(failures []db.RouteFailure, audioCodec string) bool {
	for _, f := range failures {
		if f.Player != "" && f.Player != streaming.EngineNative {
			continue
		}
		if !f.DeviceWide {
			return true
		}
		if f.AudioCodec != "" && (audioCodec == "" || f.AudioCodec == audioCodec) {
			return true
		}
	}
	return false
}

// musicPlan is the plan for a song or audiobook on a device whose own music engine plays
// it, or nil when the ordinary plan applies: another kind of title, a device without such
// an engine, a file on remote storage, a file not measured yet, a way of playing this file
// that failed on this device before, or a track the device cannot be given either way.
func (e *Engine) musicPlan(ctx context.Context, r playback.PlanRequest, request streaming.PlanRequest, path string, place db.FileOnDisk,
	remoteID int64, facts mediafacts.Facts, converter bool) *playback.Plan {
	if r.Item.Kind != db.KindTrack && r.Item.Kind != db.KindAudiobook || request.Device == nil || len(request.Device.AudioDecode) == 0 ||
		remoteID != 0 || hasMusicFailure(r.Failures, facts.AudioCodec) {
		return nil
	}
	if r.Preview {
		m, ok := e.peekMeasured(place.Path, place)
		if !ok {
			return nil
		}
		return e.buildMusicPlan(r, request, path, place, facts, converter, m)
	}
	m, ok := e.measured(ctx, r.Version.FileID, place.Path, place)
	if !ok && m != nil && r.PrepareAudio {
		select {
		case <-m.done:
			ok = m.err == nil
		case <-ctx.Done():
		}
	}
	if !ok {
		return nil
	}
	return e.buildMusicPlan(r, request, path, place, facts, converter, m)
}

func (e *Engine) buildMusicPlan(r playback.PlanRequest, request streaming.PlanRequest, path string, place db.FileOnDisk,
	facts mediafacts.Facts, converter bool, m *measuredMusic) *playback.Plan {
	choice := request.Choice
	choice.AudioDecode, choice.Remote = request.Device.DecodeCaps(), r.Network != playback.NetworkLocal
	source := streaming.SourceFromFacts(request.File)
	var sourceStart float64
	var sourceEnd *float64
	var startMS, endMS *int64
	if len(r.Version.Parts) == 1 {
		startMS, endMS = r.Version.Parts[0].StartMS, r.Version.Parts[0].EndMS
		if startMS != nil {
			sourceStart = float64(*startMS) / 1000
		}
		if endMS != nil {
			end := float64(*endMS) / 1000
			sourceEnd = &end
		}
	}
	loudnessJSON := e.loudnessSummary(place.Path, place, startMS, endMS, facts.Duration)
	gain := streaming.AudioGainFrom(facts.Tags, loudnessJSON, nil)
	envelope := streaming.AudioEnvelopeFrom(loudnessJSON)
	plan, err := streaming.PlanAudio(streaming.AudioPlanRequest{StreamID: r.Version.PublicID, Generation: 1, Facts: m.facts, Measured: true,
		Size: place.Size, Source: &source, SourceStart: sourceStart, SourceEnd: sourceEnd, Gain: gain, Envelope: envelope, Choice: &choice,
		Settings: request.Settings, Preferences: request.Preferences,
		// "Never" holds here too: the plan reads only this, not the conversion mode.
		TranscodingEnabled: converter && request.Settings.AudioConversionAllowed(true)})
	if err != nil || plan.Mode != "direct" && plan.Mode != "converted" {
		return nil
	}
	audioCodec := plan.Codec
	if audioCodec == "" {
		audioCodec = facts.AudioCodec
	}
	out := &playback.Plan{Mode: "direct", Player: streaming.EngineNative, Route: playback.RouteOriginal, Strategy: playback.StrategyOriginal,
		AudioCodec: audioCodec, Container: plan.Container, Quality: r.Choice.Quality,
		Audio:  &playback.Decision{Action: "direct"},
		Detail: &planned{audio: plan, index: m.index, path: path, place: place}}
	if plan.Mode == "converted" {
		out.Mode, out.Route, out.Strategy = "stream", playback.RouteConverted, playback.StrategyAudioConverted
		out.Audio = &playback.Decision{Action: "transcode", To: plan.Codec, Channels: plan.Channels}
		if plan.Convert != nil {
			out.BitrateKbps = plan.Convert.BitrateBPS / 1000
		}
	}
	for _, s := range facts.Streams {
		if s.Type == "audio" {
			out.AudioTrackID = trackID(r.Version, facts, s.Index)
			break
		}
	}
	// What the file holds against what plays (music's signal line, "FLAC 24/96").
	if info := plan.PlaybackInfo(); info != nil {
		out.PlaybackInfo, _ = json.Marshal(info)
	}
	// What the app is shown before the stream has an address; the stream's own copy has them.
	out.AudioRender, _ = json.Marshal(plan)
	sum := sha256.Sum256(append(append([]byte("music\x00"), out.AudioRender...), []byte(path)...))
	out.Key = hex.EncodeToString(sum[:8])
	return out
}
