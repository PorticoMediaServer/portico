package streaming

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/childprocess"
	"github.com/PorticoMediaServer/portico/server-next/internal/decoder"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediaexec"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming/vod"
	"github.com/PorticoMediaServer/portico/server-next/internal/subtitles"
	"github.com/PorticoMediaServer/portico/server-next/internal/supervise"
)

func (h *HLS) sessionActiveLocked(id string) bool {
	for key := range h.active {
		if producerSession(key) == id {
			return true
		}
	}
	return false
}

// startRendition uses the same process and restart budgets as video. Only an
// explicitly requested track (or the default fMP4 audio track) is admitted; all
// windows stop with their session.
func (h *HLS) startRendition(ctx context.Context, id string, r AudioRenditionPlan, from int) error {
	return h.startRenditionWindow(ctx, id, r, from, true)
}

// ensureRenditionProducer admits an audio rendition producer at the active
// playback position only when none is already running, without relocating an
// active, relocating, or throttled window. Non-segment artifacts such as
// audio-N-init.mp4 need any active producer to publish them and must never
// drag a seeked rendition producer back to slot 0.
func (h *HLS) ensureRenditionProducer(ctx context.Context, id string, r AudioRenditionPlan) error {
	return h.startRenditionWindow(ctx, id, r, -1, false)
}

func hlsGridIndex(positionSeconds, duration float64) int {
	index := 0
	if positionSeconds > 0 {
		index = int(positionSeconds) / HLSSegmentSeconds
	}
	if count := hlsSegmentCount(duration); count > 0 && index >= count {
		index = count - 1
	}
	if index < 0 || index >= HLSMaxSegments {
		return 0
	}
	return index
}

func (h *HLS) renditionStartIndexLocked(id string, s *stream) int {
	position := s.initialPosition
	if vw := h.windows[id]; vw != nil && vw.start >= 0 {
		if timeline := h.timelines[id]; timeline != nil && vw.start < len(timeline.Boundaries) {
			position = timeline.Boundaries[vw.start]
		} else if timeline == nil {
			position = float64(vw.start * HLSSegmentSeconds)
		}
	}
	return hlsGridIndex(position, s.duration)
}

func (h *HLS) startRenditionWindow(ctx context.Context, id string, r AudioRenditionPlan, from int, relocate bool) error {
	if r.Failure != "" {
		return ErrAudioRenditionUnavailable
	}
	key := renditionKey(id, r.Ordinal)
	h.mu.Lock()
	defer h.mu.Unlock()
	// The stream must still be live and still offer exactly this track.
	s := h.streams[id]
	if s == nil {
		return ErrGrantEnded
	}
	if e := finishedStreamError(s.state); e != nil {
		return e
	}
	if s.plan == nil || r.Ordinal < 0 || r.Ordinal >= len(s.plan.Renditions) || s.plan.Renditions[r.Ordinal] != r {
		return ErrGrantEnded
	}
	if h.moving[id] != nil || h.memoryFull[id] {
		return ErrSegmentPreparing
	}
	if h.cleaning[id] {
		return ErrSegmentPreparing
	}
	if w := h.windows[key]; w != nil {
		if !relocate {
			return nil
		}
		if w.coversDemand(from) {
			return nil
		}
		if w.relocating {
			h.mu.Unlock()
			select {
			case <-w.done:
			case <-ctx.Done():
				h.mu.Lock()
				return ctx.Err()
			}
			err := h.startRenditionWindow(ctx, id, r, from, relocate)
			h.mu.Lock()
			return err
		}
		if !h.restartAllowedLocked(key) {
			return nil
		}
		w.relocating = true
		w.retired = true
		w.cancel()
		h.mu.Unlock()
		select {
		case <-w.done:
		case <-ctx.Done():
			h.mu.Lock()
			return ctx.Err()
		}
		err := h.startRenditionWindow(ctx, id, r, from, relocate)
		h.mu.Lock()
		return err
	}
	if h.windows[key] != nil {
		return nil
	}
	if from < 0 {
		from = h.renditionStartIndexLocked(id, s)
	}
	if !h.roomToProduce() {
		return ErrConversionSpace
	}
	run, cancel := context.WithCancel(h.ctx)
	w := &hlsWindow{
		audioConversion: r.Action == "convert", start: from, served: -1, produced: from - 1, cancel: cancel, done: make(chan struct{}),
	}
	h.active[key] = cancel
	h.windows[key] = w
	h.noteSessionServedLocked(id)
	h.producers.Add(1)
	supervise.Go("playback.hls.audio-rendition", func() {
		defer h.producers.Done()
		defer func() {
			h.mu.Lock()
			if h.windows[key] == w {
				delete(h.active, key)
				delete(h.windows, key)
			}
			close(w.done)
			h.signalLocked(h.streams[id])
			h.mu.Unlock()
		}()
		h.produceRendition(context.WithValue(run, producerWindowKey{}, w), id, r, from, w)
	})
	return nil
}

func (h *HLS) produceRendition(ctx context.Context, id string, r AudioRenditionPlan, from int, w *hlsWindow) {
	failed := func(code string) {
		if code == FailureOutOfSpace && h.retryMemoryOutput(id) {
			return
		}
		// Relocation and shutdown cancel the old window, including its plan
		// load. They must not publish a source failure into the shared plan.
		if ctx.Err() != nil {
			return
		}
		if r.Default {
			h.failedWith(ctx, id, code, "")
		} else {
			h.renditionFailed(ctx, id, r, code)
		}
	}
	plan := h.planCopy(id)
	if plan == nil {
		return
	}
	slotName := func(i int) string { return renditionSegmentFile(r, i) }
	dir, err := h.createStreamingOutput(ctx, id, plan)
	if errors.Is(err, ErrSegmentPreparing) {
		// The stream's folder is busy for a moment (another window is making it, or it is
		// being moved): not a failure of this track. The request waiting asks again.
		return
	}
	if err != nil {
		failed(FailureOutOfSpace)
		return
	}
	input, remoteInput, err := h.openWindowInput(ctx, id, plan, float64(from*HLSSegmentSeconds))
	if err != nil {
		if ctx.Err() == nil {
			failed(FailureSourceUnreadable)
		}
		return
	}
	defer input.Close()
	ctx, releaseInput := input.BorrowContext(ctx)
	defer releaseInput()
	if remoteInput != nil {
		defer remoteInput.Close()
	}
	offset := strconv.Itoa(from * HLSSegmentSeconds)
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-protocol_whitelist", "file,pipe"}
	readerOptions, readerURL, residual := input.Options, input.Argument, int64(0)
	if input.InputAt != nil {
		var at int64
		readerOptions, readerURL, at, err = input.InputAt(ctx, int64(from*HLSSegmentSeconds*1000))
		if err != nil {
			failed(FailureConverter)
			return
		}
		residual = int64(from*HLSSegmentSeconds*1000) - at
	} else {
		args = append(args, "-ss", offset)
	}
	args = append(args, readerOptions...)
	args = append(args, "-i", readerURL, "-ss", strconv.FormatFloat(float64(residual)/1000, 'f', 3, 64), "-map", "0:"+strconv.Itoa(r.StreamIndex), "-vn", "-sn", "-dn")
	audioTarget := decoder.ConversionTarget{
		AudioCodec:         r.Codec,
		AudioChannels:      r.Channels,
		AudioBitrateBPS:    r.BitrateBPS,
		AudioSampleRate:    r.SampleRate,
		AudioChannelLayout: r.ChannelLayout,
		AudioBitDepth:      r.BitDepth,
		Packaging:          renditionPackaging(r),
	}
	graph, err := decoder.BuildConversion(
		decoder.ConversionRequest{
			Target:          &audioTarget,
			Toolchain:       decoder.CurrentToolchain(),
			CopyAudio:       r.Action == "copy",
			ConvertAudio:    r.Action == "convert",
			AudioCodec:      r.Codec,
			AudioChannels:   r.Channels,
			AudioBitrateBPS: r.BitrateBPS,
			Downmix:         r.Downmix == DownmixITULimited,
			AudioSampleRate: r.SampleRate,
		},
	)
	if err != nil {
		failed(FailureConverter)
		return
	}
	args = append(args, graph.Audio...)
	fragmented := renditionPackaging(r) == "fmp4_hls"
	initWindow := fmt.Sprintf("audio-%d-init-%d.mp4", r.Ordinal, from)
	outputDir := dir
	clock := &convertedFragmentClock{}
	if fragmented || input.InputAt != nil {
		outputDir = filepath.Join(dir, fmt.Sprintf("audio-window-%d-%d", r.Ordinal, from))
		_ = os.RemoveAll(outputDir)
		if err := os.MkdirAll(outputDir, 0700); err != nil {
			failed(FailureOutOfSpace)
			return
		}
		defer os.RemoveAll(outputDir)
	}

	if fragmented {
		outputArgs, _, err := decoder.HLSPackagingArgs("fmp4_hls", initWindow)
		if err != nil {
			failed(FailureConverter)
			return
		}
		args = append(args, outputArgs...)
		args = append(args, "-strict", "-2")
	}
	args = append(
		args,
		"-max_muxing_queue_size",
		"1024",
		"-f",
		"hls",
		"-hls_time",
		"6",
		"-hls_list_size",
		"0",
		"-hls_flags",
		"independent_segments+temp_file",
		"-output_ts_offset",
		offset,
		"-muxdelay",
		"0",
		"-muxpreload",
		"0",
		"-start_number",
		strconv.Itoa(from),
		"-hls_segment_filename",
		filepath.Join(outputDir, strings.ReplaceAll(renditionSegmentFile(r, 0), "000000", "%06d")),
		filepath.ToSlash(filepath.Join(outputDir, fmt.Sprintf("audio-%d-window.m3u8", r.Ordinal))),
	)
	run, cancel := context.WithTimeout(ctx, 6*time.Hour)
	started, finished := h.conversionCount()
	defer finished()
	observe := func() {
		if r.Action == "convert" {
			started("software")
		}
	}
	run = childprocess.WithStarted(run, observe)
	defer cancel()
	watchDone := make(chan struct{})
	supervise.Go("playback.hls.watch-audio", func() {
		defer close(watchDone)
		tick := time.NewTicker(firstSegmentPoll)
		defer tick.Stop()
		starting, startedAt := true, time.Now()
		for {
			select {
			case <-run.Done():
				return
			case <-tick.C:
			}
			keep := func() bool {
				ownedIO, err := childprocess.OwnedIOContext(ctx)
				if err != nil {
					return false
				}
				if input.Validate != nil {
					if err := input.Validate(ownedIO); err != nil {
						cancel()
						failed(FailureConverter)
						return false
					}
				}
				h.mu.Lock()
				produced := w.produced
				h.mu.Unlock()
				for produced+1 < hlsSegmentCount(plan.Duration) && segmentReady(filepath.Join(dir, renditionSegmentFile(r, produced+1))) {
					produced++
				}
				if input.InputAt != nil && !fragmented {
					for next := produced + 1; next < hlsWrittenSlots(plan.Duration) && segmentReady(filepath.Join(outputDir, renditionSegmentFile(r, next))); next++ {
						if err := os.Rename(filepath.Join(outputDir, renditionSegmentFile(r, next)), filepath.Join(dir, renditionSegmentFile(r, next))); err != nil {
							cancel()
							failed(FailureConverter)
							return false
						}
						produced = next
					}
				}
				if fragmented {
					var publishErr error
					produced, publishErr = promoteConvertedFragments(outputDir, dir, initWindow, from, &r, clock)
					if publishErr != nil {
						cancel()
						failed(FailureConverter)
						return false
					}
				}
				if err := carryTail(dir, slotName, plan.Duration, false); err != nil {
					cancel()
					failed(FailureConverter)
					return false
				}
				produced = min(produced, hlsSegmentCount(plan.Duration)-1)
				if starting && (produced >= from || time.Since(startedAt) > firstSegmentPollFor) {
					starting = false
					tick.Reset(250 * time.Millisecond)
				}

				h.mu.Lock()
				if produced > w.produced {
					w.produced = produced
					h.signalLocked(h.streams[id])
				}
				served := max(w.served, w.start-1)
				h.mu.Unlock()
				limit := max(12, h.configuration().ThrottleBufferSeconds)
				ahead := (produced - served) * HLSSegmentSeconds
				if produced >= from && ahead >= limit {
					h.mu.Lock()
					w.throttled = true
					h.mu.Unlock()
					cancel()
					return false
				}
				return true
			}()
			if !keep {
				return
			}
		}
	})
	if input.File != nil {
		_, _ = input.File.Seek(0, io.SeekStart)
	}
	tail := &tailWriter{limit: 4096}
	if remoteInput != nil {
		err = remoteInput.Run(run, dir, func(url string) (subtitles.WindowCommand, error) {
			copied := append([]string{}, args...)
			for i := 0; i+1 < len(copied); i++ {
				if copied[i] == "-i" {
					copied[i+1] = url
					break
				}
				if copied[i] == "-protocol_whitelist" && copied[i+1] == "file,pipe" {
					copied[i+1] = "http,tcp"
				}
			}
			return subtitles.WindowCommand{Args: copied, Stderr: tail, Started: observe}, nil
		})
		if err != nil {
			_, _ = tail.Write([]byte(windowConverterDiagnostic(err, "", h.root, h.memoryRoot)))
		}
	} else {
		var progress *vod.ConversionProgressWriter
		if r.Action == "convert" {
			observe, finish := h.observeConversion(id)
			defer finish()
			args = append([]string{"-progress", "pipe:1", "-stats_period", "1", "-nostats"}, args...)
			progress = vod.NewConversionProgressWriter(observe)
		}
		if input.Validate != nil {
			if err = validateOwnedInput(run, input.Validate); err != nil {
				cancel()
				<-watchDone
				failed(FailureConverter)
				return
			}
		}
		for _, extra := range input.Extra {
			_, _ = extra.Seek(0, io.SeekStart)
		}
		var cmd *exec.Cmd
		if cmd, err = mediaexec.CommandContext(run, mediaexec.Job{Executable: h.binary, Args: args, Files: input.ExtraFiles(), InputFD: input.MountFD, InputMount: input.MountPath,
			ReadPaths: input.ReadPaths(), WriteDirs: []string{dir}}); err == nil {
			cmd.WaitDelay = 2 * time.Second
			cmd.Stderr = tail
			if progress != nil {
				cmd.Stdout = progress
			}
			err = childprocess.Run(run, cmd)
		}
	}
	cancel()
	<-watchDone
	if input.Validate != nil {
		if err := validateOwnedInput(ctx, input.Validate); err != nil {
			failed(FailureConverter)
			return
		}
	}
	if err := childprocess.CheckOwnedIO(ctx); err != nil {
		return
	}
	if input.InputAt != nil && !fragmented {
		for next := from; next < hlsWrittenSlots(plan.Duration); next++ {
			source := filepath.Join(outputDir, renditionSegmentFile(r, next))
			if !segmentReady(source) {
				continue
			}
			if err := os.Rename(source, filepath.Join(dir, renditionSegmentFile(r, next))); err != nil {
				failed(FailureConverter)
				return
			}
		}
	}
	if fragmented {
		if _, publishErr := promoteConvertedFragments(outputDir, dir, initWindow, from, &r, clock); publishErr != nil {
			failed(FailureConverter)
			return
		}
	}

	h.mu.Lock()
	throttled, relocating, progressed := w.throttled, w.relocating, w.produced >= from
	h.mu.Unlock()
	if err != nil && !throttled && ctx.Err() == nil {
		count := hlsSegmentCount(plan.Duration)
		if from > 0 && count > 1 && from >= count-1 && !progressed && strings.TrimSpace(tail.String()) == "" {
			h.noteRenditionEnd(id, r, dir, from, count)
			return
		}
		failed(classifyConverterFailure(tail.String()))
	}
	// What a run did is decided from the run itself, never from what the converter printed
	// on the way (a damaged frame): it exited cleanly, its remote source (if any) did not
	// fail under it, and then by what it wrote. A run that wrote through the last listed
	// slot finished the track: that slot is whole without a tail. A run that wrote nothing
	// from its first slot found nothing there: the track ends at that slot (a track shorter
	// than the title). A run that stopped in between (a file cut short, FFmpeg exits 0 then
	// too) is neither, and the next request starts it again from the slot it did not write
	// (playback rule 76a). A run that lost its remote source is started again a few times in
	// a row and then the track fails, as a converter that keeps dying does.
	clean := err == nil && !throttled && !relocating && ctx.Err() == nil
	cutShort := clean && remoteInput != nil && sourceLost(remoteInput)
	count := hlsSegmentCount(plan.Duration)
	reached := from
	for reached < count && segmentReady(filepath.Join(dir, renditionSegmentFile(r, reached))) {
		reached++
	}
	if carryErr := carryTail(dir, slotName, plan.Duration, clean && !cutShort && reached >= count); carryErr != nil && ctx.Err() == nil {
		failed(FailureConverter)
		return
	}
	switch {
	case cutShort && h.renditionCutShort(id, r, progressed) >= converterDeaths:
		failed(FailureSourceUnreadable)
	case clean && !cutShort && reached == from:
		h.noteRenditionEnd(id, r, dir, from, count)
	}
}

// renditionCutShort counts a track's runs in a row that lost their remote source without a
// new slot in between, and says how many there have been.
func (h *HLS) renditionCutShort(id string, r AudioRenditionPlan, progressed bool) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.streams[id]
	if s == nil {
		return 0
	}
	if s.audioCutShort == nil {
		s.audioCutShort = map[int]int{}
	}
	if progressed {
		s.audioCutShort[r.Ordinal] = 0
	}
	s.audioCutShort[r.Ordinal]++
	return s.audioCutShort[r.Ordinal]
}

// noteRenditionEnd is a converter that ran to its end silently, without being stopped:
// what it did not write from its first slot on, the track does not have. That is the end of
// the track, not a failure, so asking for those slots again answers at once instead of
// starting the converter over and over.
func (h *HLS) noteRenditionEnd(id string, r AudioRenditionPlan, dir string, from, count int) {
	end := from
	for end < count && segmentReady(filepath.Join(dir, renditionSegmentFile(r, end))) {
		end++
	}
	if end >= count {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.streams[id]
	if s == nil {
		return
	}
	if s.audioEnds == nil {
		s.audioEnds = map[int]int{}
	}
	if old, ok := s.audioEnds[r.Ordinal]; !ok || end < old {
		s.audioEnds[r.Ordinal] = end
	}
	h.signalLocked(s)
}

// renditionEnded reports whether a track is known to have no media at this slot.
func (h *HLS) renditionEnded(id string, ordinal, index int) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.streams[id]
	if s == nil {
		return false
	}
	end, ok := s.audioEnds[ordinal]
	return ok && index >= end
}

func (h *HLS) renditionFile(ctx context.Context, id, name string, p *DeliveryPlan) (string, error) {
	if !renditionArtifactDeclared(name, p) {
		return "", ErrHLSArtifactNotFound
	}
	path := filepath.Join(h.outputDir(id), name)
	parts := renditionSegmentName.FindStringSubmatch(name)
	if parts == nil {
		if isRenditionInit(name) {
			var ordinal int
			fmt.Sscanf(name, "audio-%d-init.mp4", &ordinal)
			if segmentReady(path) {
				return path, nil
			}
			if err := h.ensureRenditionProducer(ctx, id, p.Renditions[ordinal]); err != nil {
				return "", err
			}
			key := renditionKey(id, ordinal)
			return h.awaitSegment(ctx, key, -1, func(ctx context.Context) (string, error) {
				wait, cancel := context.WithTimeout(ctx, 20*time.Second)
				defer cancel()
				tick := time.NewTicker(100 * time.Millisecond)
				defer tick.Stop()
				for {
					h.mu.Lock()
					s := h.streams[id]
					if s == nil || s.plan == nil || ordinal >= len(s.plan.Renditions) {
						h.mu.Unlock()
						return "", ErrGrantEnded
					}
					state, status, rendition, changed := s.state, s.output, s.plan.Renditions[ordinal], s.changed
					h.mu.Unlock()
					if e := finishedStreamError(state); e != nil {
						return "", e
					}
					if status == "failed" {
						return "", errMediaConversionFailed
					}
					if rendition.Failure != "" {
						return "", ErrAudioRenditionUnavailable
					}
					current := filepath.Join(h.outputDir(id), name)
					if current != path {
						path = current
						if err := h.ensureRenditionProducer(ctx, id, rendition); err != nil {
							return "", err
						}
					}
					if segmentReady(path) {
						return path, nil
					}
					select {
					case <-wait.Done():
						if ctx.Err() != nil {
							return "", ctx.Err()
						}
						return "", ErrSegmentPreparing
					case <-changed:
					case <-tick.C:
					}
					if segmentReady(path) {
						continue
					}
					if err := h.ensureRenditionProducer(ctx, id, rendition); err != nil {
						return "", err
					}
				}
			})
		}
		return path, nil
	}
	ordinal, _ := strconv.Atoi(parts[1])
	index, _ := strconv.Atoi(parts[2])
	key := renditionKey(id, ordinal)
	if gridSlotReady(path, index, p.Duration) {
		h.noteRenditionServed(id, key, index)
		return path, nil
	}
	if h.renditionEnded(id, ordinal, index) {
		return "", ErrGrantEnded
	}
	if err := h.startRendition(ctx, id, p.Renditions[ordinal], index); err != nil {
		return "", err
	}
	return h.awaitSegment(ctx, key, index, func(ctx context.Context) (string, error) {
		wait, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		tick := time.NewTicker(100 * time.Millisecond)
		defer tick.Stop()
		for {
			h.mu.Lock()
			s := h.streams[id]
			if s == nil || s.plan == nil || ordinal >= len(s.plan.Renditions) {
				h.mu.Unlock()
				return "", ErrGrantEnded
			}
			// The stream's plan as it is now: the producer may have replaced it since this
			// request began, and asking again with the old entry would be refused as ended.
			state, rendition, changed := s.state, s.plan.Renditions[ordinal], s.changed
			failure := rendition.Failure
			h.mu.Unlock()
			if e := finishedStreamError(state); e != nil {
				return "", e
			}
			if failure != "" {
				return "", ErrAudioRenditionUnavailable
			}
			if h.renditionEnded(id, ordinal, index) && !gridSlotReady(path, index, p.Duration) {
				return "", ErrGrantEnded
			}
			current := filepath.Join(h.outputDir(id), name)
			if current != path {
				path = current
				if err := h.startRendition(ctx, id, rendition, index); err != nil {
					return "", err
				}
			}
			if gridSlotReady(path, index, p.Duration) {
				h.noteRenditionServed(id, key, index)
				return path, nil
			}
			select {
			case <-wait.Done():
				if ctx.Err() != nil {
					return "", ctx.Err()
				}
				return "", ErrSegmentPreparing
			case <-changed:
				// The window this request waited on may have ended without the slot (a
				// converter that lost its source leaves the last slot held): ask again, but
				// only when no window of this track is running, so a working one is never moved.
				h.mu.Lock()
				running := h.windows[key] != nil
				h.mu.Unlock()
				if !running {
					if err := h.startRendition(ctx, id, rendition, index); err != nil {
						return "", err
					}
				}
			case <-tick.C:
			}
		}
	})
}

// renditionFailed marks one extra audio track of a stream as unavailable. The
// stream itself carries on; only a request for that track is refused.
func (h *HLS) renditionFailed(ctx context.Context, id string, r AudioRenditionPlan, code string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if w, _ := ctx.Value(producerWindowKey{}).(*hlsWindow); w != nil && (w.retired || w.spillCancelled) {
		return
	}
	s := h.streams[id]
	if s == nil || s.state != streamLive || s.plan == nil || r.Ordinal >= len(s.plan.Renditions) ||
		s.plan.Renditions[r.Ordinal].StreamIndex != r.StreamIndex {
		return
	}
	next := *s.plan
	next.Renditions = append([]AudioRenditionPlan{}, s.plan.Renditions...)
	next.Renditions[r.Ordinal].Failure = code
	s.plan = &next
	h.signalLocked(s)
}

func (h *HLS) noteRenditionServed(id, key string, index int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.noteSessionServedLocked(id)
	if w := h.windows[key]; w != nil {
		w.served = max(w.served, index)
	}
}
