package mediaengine

import (
	"container/list"
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

const (
	defaultFactsCacheCap = 2000
	defaultDiscCacheCap  = 200
)

type lruEntry[V any] struct {
	key string
	val V
}

// lruCache is an O(1) bounded LRU cache. Its zero value is ready for use with
// defaultFactsCacheCap entries. Callers hold e.mu.
type lruCache[V any] struct {
	cap   int
	order *list.List
	items map[string]*list.Element
}

func (c *lruCache[V]) init() {
	if c.cap <= 0 {
		c.cap = defaultFactsCacheCap
	}
	if c.order == nil {
		c.order = list.New()
	}
	if c.items == nil {
		c.items = make(map[string]*list.Element)
	}
}

func (c *lruCache[V]) Get(key string) (V, bool) {
	var zero V
	if c.items == nil {
		return zero, false
	}
	el, ok := c.items[key]
	if !ok {
		return zero, false
	}
	c.order.MoveToFront(el)
	return el.Value.(*lruEntry[V]).val, true
}

func (c *lruCache[V]) Peek(key string) (V, bool) {
	var zero V
	if c.items == nil {
		return zero, false
	}
	el, ok := c.items[key]
	if !ok {
		return zero, false
	}
	return el.Value.(*lruEntry[V]).val, true
}

func (c *lruCache[V]) Put(key string, val V) {
	c.init()
	if el, ok := c.items[key]; ok {
		el.Value.(*lruEntry[V]).val = val
		c.order.MoveToFront(el)
		return
	}
	el := c.order.PushFront(&lruEntry[V]{key: key, val: val})
	c.items[key] = el
	for len(c.items) > c.cap {
		oldest := c.order.Back()
		if oldest == nil {
			break
		}
		c.order.Remove(oldest)
		delete(c.items, oldest.Value.(*lruEntry[V]).key)
	}
}

func (c *lruCache[V]) Clear() {
	if c.order != nil {
		c.order.Init()
	}
	clear(c.items)
}

func (c *lruCache[V]) Len() int {
	return len(c.items)
}

// sourceProbeCall deduplicates concurrent cold ffprobe runs for the same file version.
type sourceProbeCall struct {
	done  chan struct{}
	facts mediafacts.Facts
	err   error
}

func sourceKey(remoteID int64, path string, place db.FileOnDisk) string {
	return fmt.Sprint(remoteID, "\x00", path, "\x00", place.Size, "\x00", place.ModifiedNS)
}

func localFileMatches(path string, place db.FileOnDisk) bool {
	info, err := os.Stat(path)
	return err == nil && info.Size() == place.Size && info.ModTime().UnixNano() == place.ModifiedNS
}

// hydrateDBFacts reconstructs mediafacts.Facts from already-probed database rows without
// spawning ffprobe. Full persisted playback facts are lossless for every file type; freshly
// scanned single-track pure-audio files can also hydrate directly from files/media_streams
// for Direct Play and music-engine planning.
func (e *Engine) hydrateDBFacts(ctx context.Context, version db.PlaybackVersion, path string, place db.FileOnDisk, remoteID int64) (mediafacts.Facts, bool, bool) {
	if remoteID == 0 {
		if !place.Read || !localFileMatches(path, place) {
			return mediafacts.Facts{}, false, false
		}
		if place.PlaybackFacts != "" {
			if facts, ok := mediafacts.DecodePlaybackFacts(place.PlaybackFacts, place.Size, place.ModifiedNS); ok {
				return facts, false, true
			}
		}
		if facts, ok := hydrateScannedAudioFacts(version, place); ok {
			return facts, true, true
		}
		return mediafacts.Facts{}, false, false
	}
	if e.db == nil {
		return mediafacts.Facts{}, false, false
	}
	read, container, bitrate, raw, err := e.db.FilePlaybackFacts(ctx, version.FileID)
	if err != nil || !read {
		return mediafacts.Facts{}, false, false
	}
	if raw != "" {
		if facts, ok := mediafacts.DecodePlaybackFacts(raw, place.Size, place.ModifiedNS); ok {
			return facts, false, true
		}
	}
	place.Read, place.Container, place.Bitrate = read, container, bitrate
	if facts, ok := hydrateScannedAudioFacts(version, place); ok {
		return facts, true, true
	}
	return mediafacts.Facts{}, false, false
}

// hydrateScannedAudioFacts builds Facts from scanned files/media_streams rows for a
// single-part, single-track audio file before full playbackFacts have been persisted.
func hydrateScannedAudioFacts(version db.PlaybackVersion, place db.FileOnDisk) (mediafacts.Facts, bool) {
	if !place.Read || place.Container == "" || place.DurationMS <= 0 || len(version.Parts) > 1 {
		return mediafacts.Facts{}, false
	}
	var audio *db.Track
	for i := range version.Tracks {
		t := &version.Tracks[i]
		if t.Sidecar || t.Downloaded != "" {
			continue
		}
		if t.Kind != db.StreamAudio {
			return mediafacts.Facts{}, false
		}
		if audio != nil {
			return mediafacts.Facts{}, false
		}
		audio = t
	}
	if audio == nil || audio.Codec == "" {
		return mediafacts.Facts{}, false
	}
	stream := mediafacts.Stream{
		Index:           audio.Index,
		Type:            "audio",
		Codec:           audio.Codec,
		Language:        audio.Language,
		Title:           audio.Title,
		Channels:        audio.Channels,
		ChannelLayout:   audio.ChannelLayout,
		Default:         audio.Default,
		Forced:          audio.Forced,
		HearingImpaired: audio.HearingImpaired,
		Commentary:      audio.Commentary,
		Detail: mediafacts.StreamDetail{
			Profile:       audio.Profile,
			BitRate:       audio.Bitrate,
			SampleRate:    audio.SampleRate,
			BitsPerSample: audio.BitDepth,
			ObjectAudio:   audio.ObjectAudio,
			StreamBreadth: mediafacts.StreamBreadth{
				AudioVariant: mediafacts.AudioVariant(audio.Codec, audio.Profile, audio.ObjectAudio),
			},
		},
	}
	return mediafacts.Facts{
		Container:  place.Container,
		AudioCodec: audio.Codec,
		Duration:   float64(place.DurationMS) / 1000,
		BitRate:    place.Bitrate,
		Tags:       map[string]string{},
		Streams:    []mediafacts.Stream{stream},
	}, true
}

func (e *Engine) liveProbeSource(ctx context.Context, version db.PlaybackVersion, path string, place db.FileOnDisk, remoteID int64) (mediafacts.Facts, error) {
	key := sourceKey(remoteID, path, place)
	e.mu.Lock()
	if facts, ok := e.facts.Get(key); ok {
		e.mu.Unlock()
		return facts, nil
	}
	if call := e.inflight[key]; call != nil {
		e.mu.Unlock()
		select {
		case <-call.done:
			if call.err != nil {
				return mediafacts.Facts{}, playback.ErrSourceUnavailable
			}
			return call.facts, nil
		case <-ctx.Done():
			return mediafacts.Facts{}, playback.ErrSourceUnavailable
		}
	}
	if e.inflight == nil {
		e.inflight = map[string]*sourceProbeCall{}
	}
	call := &sourceProbeCall{done: make(chan struct{})}
	e.inflight[key] = call
	e.mu.Unlock()

	probeCtx, cancel := context.WithTimeout(e.backgroundContext(), 30*time.Second)
	read := func() (mediafacts.Facts, error) {
		if remoteID != 0 {
			return e.inspectRemote(probeCtx, remoteID, path, place.Size)
		}
		return e.probe.Inspect(probeCtx, path)
	}
	facts, err := read()
	if err != nil && probeCtx.Err() == nil {
		// The reader itself can die (stopped from outside, a helper that crashed). One more
		// try, and only one, tells that from a file that cannot be read.
		facts, err = read()
	}
	cancel()

	e.mu.Lock()
	if err == nil {
		e.facts.Put(key, facts)
	}
	delete(e.inflight, key)
	call.facts, call.err = facts, err
	close(call.done)
	e.mu.Unlock()

	if err != nil {
		return facts, playback.ErrSourceUnavailable
	}
	e.persistProbedFacts(version.FileID, place, facts)
	return facts, nil
}

func (e *Engine) backgroundContext() context.Context {
	if e.ctx != nil {
		return e.ctx
	}
	return context.Background()
}

func (e *Engine) persistProbedFacts(fileID int64, place db.FileOnDisk, facts mediafacts.Facts) {
	if e.db == nil || fileID == 0 {
		return
	}
	encoded, hasEncoded := mediafacts.EncodePlaybackFacts(facts, place.Size, place.ModifiedNS)
	if !place.Read {
		// A scan has listed this file and not yet read it. Store scan facts and full
		// playback facts together asynchronously so playing never waits for SQLite.
		found := scan.FromMedia(facts)
		go func() {
			ctx, cancel := context.WithTimeout(e.backgroundContext(), time.Minute)
			defer cancel()
			if err := e.db.StoreProbes(ctx, []db.Probe{{FileID: fileID, Size: place.Size, ModifiedNS: place.ModifiedNS, Container: found.Container,
				DurationMS: found.DurationMS, Bitrate: found.Bitrate, Streams: found.Streams, Chapters: found.Chapters}}); err != nil {
				slog.Warn("what was measured at play time was not stored", "error", err)
				return
			}
			if hasEncoded {
				_ = e.db.KeepPlaybackFacts(ctx, fileID, place, encoded)
			}
		}()
		return
	}
	if hasEncoded {
		go func() {
			ctx, cancel := context.WithTimeout(e.backgroundContext(), 30*time.Second)
			defer cancel()
			_ = e.db.KeepPlaybackFacts(ctx, fileID, place, encoded)
		}()
	}
}

func (e *Engine) keepPlaybackFacts(fileID int64, place db.FileOnDisk, facts mediafacts.Facts) {
	if e.db == nil || fileID == 0 {
		return
	}
	encoded, ok := mediafacts.EncodePlaybackFacts(facts, place.Size, place.ModifiedNS)
	if !ok {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(e.backgroundContext(), 30*time.Second)
		defer cancel()
		_ = e.db.KeepPlaybackFacts(ctx, fileID, place, encoded)
	}()
}

// refineVideoPlan runs decoded-frame HDR and cadence probes only when the initial plan
// genuinely requires them (transcoding, tone mapping, DV7 remux rewrite, recovering an
// HDR10+/DV7 refusal, or lazy cadence verification on unknown-field-order broadcast files
// and devices that forbid interlaced/VFR), skipping both on playback-options previews.
func (e *Engine) refineVideoPlan(
	ctx context.Context,
	tools *toolset,
	r playback.PlanRequest,
	request *streaming.PlanRequest,
	path string,
	place db.FileOnDisk,
	remoteID int64,
	facts mediafacts.Facts,
	plan streaming.DeliveryPlan,
	planErr error,
) (mediafacts.Facts, streaming.DeliveryPlan, error) {
	if r.Preview {
		return facts, plan, planErr
	}
	video := streaming.SourceFromFacts(request.File).Video
	if video == nil {
		return facts, plan, planErr
	}
	if planErr != nil {
		if !facts.FrameHDRChecked && needsPrePlanFrameHDR(video) {
			facts = e.observeToneMappingSourceFor(ctx, r.Version.FileID, path, place, remoteID, facts)
			request.File.Streams = facts.Streams
			plan, planErr = e.planWithHardware(ctx, tools, *request)
		}
		if planErr != nil {
			return facts, plan, planErr
		}
	}
	updated := false
	if plan.Strategy != streaming.DeliveryOriginal {
		needHDR := !facts.FrameHDRChecked && (plan.ToneMap ||
			(plan.VideoAction == "convert" && needsPrePlanFrameHDR(video)) ||
			(plan.VideoAction == "copy" && video.DolbyVisionProfile == 7 && !video.DolbyVisionMetadataKnown))
		if needHDR {
			facts = e.observeToneMappingSourceFor(ctx, r.Version.FileID, path, place, remoteID, facts)
			request.File.Streams = facts.Streams
			updated = true
		}
	}
	if !facts.FrameCadenceChecked && needsLazyCadenceProbe(path, facts.Container, video, request.Device, plan) {
		facts = e.observeFrameCadenceFor(ctx, r.Version.FileID, path, place, remoteID, facts)
		request.File.Streams = facts.Streams
		updated = true
	}
	if updated {
		plan, planErr = e.planWithHardware(ctx, tools, *request)
	}
	return facts, plan, planErr
}

func isBroadcastContainer(path, container string) bool {
	switch strings.ToLower(strings.TrimSpace(filepath.Ext(path))) {
	case ".ts", ".m2ts", ".mpg", ".mpeg", ".vob":
		return true
	}
	switch strings.ToLower(strings.TrimSpace(container)) {
	case "mpegts", "mpeg", "mpegvideo", "vob":
		return true
	}
	return false
}

func deviceForbidsInterlacedOrVFR(doc *streaming.CapabilityDocument, plan streaming.DeliveryPlan, codec string) (forbidsInterlaced, forbidsVFR bool) {
	if doc == nil {
		return false, false
	}
	engine := doc.Engines.Native
	if plan.Engine == streaming.EngineMPV && doc.Engines.MPV != nil {
		engine = doc.Engines.MPV
	}
	if engine == nil {
		return false, false
	}
	for _, v := range engine.Video {
		if v.Codec != codec {
			continue
		}
		forbidsInterlaced = !v.Interlaced
		if len(v.FrameRateModes) > 0 {
			forbidsVFR = true
			for _, m := range v.FrameRateModes {
				if strings.EqualFold(m, "variable") || strings.EqualFold(m, "vfr") {
					forbidsVFR = false
					break
				}
			}
		} else if plan.Strategy != streaming.DeliveryOriginal {
			// Copy routes reject VFR unless the device explicitly declares variable support.
			forbidsVFR = true
		}
		return forbidsInterlaced, forbidsVFR
	}
	return false, false
}

func isInterlaceProneCodec(codec string) bool {
	switch strings.ToLower(strings.TrimSpace(codec)) {
	case "mpeg2video", "vc1":
		return true
	}
	return false
}

func needsLazyCadenceProbe(path, container string, video *streaming.SourceVideo, doc *streaming.CapabilityDocument, plan streaming.DeliveryPlan) bool {
	if !needsFrameCadenceInspection(video) {
		return false
	}
	if plan.VideoAction == "convert" {
		return true
	}
	forbidsInterlaced, forbidsVFR := deviceForbidsInterlacedOrVFR(doc, plan, video.Codec)
	if video.InterlaceAnalysis == "" && (isBroadcastContainer(path, container) || isInterlaceProneCodec(video.Codec)) {
		if forbidsInterlaced || isBroadcastContainer(path, container) {
			return true
		}
	}
	suspectedVFR := video.FrameRateMode == "" && video.AverageFrameRate != "" && video.DeclaredFrameRate != "" && video.AverageFrameRate != video.DeclaredFrameRate
	if suspectedVFR && forbidsVFR {
		return true
	}
	return false
}
