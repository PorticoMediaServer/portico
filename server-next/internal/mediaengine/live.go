package mediaengine

import (
	"context"
	"io"
	"net/http"
	"os"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/live"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

// liveMeasure is how much of a channel is read to measure it: enough for ffprobe to see
// every track of a broadcast, and never longer than liveMeasureFor.
const (
	liveMeasure    = 3 << 20
	liveMeasureFor = 8 * time.Second
)

// measuredInput is what was measured of one channel's input, kept while the input runs.
type measuredInput struct {
	in    *live.Input
	facts mediafacts.Facts
}

// StartLive decides how a device plays a live channel, with the same planner as a title: the
// source's own MPEG-TS when the device's document says it plays that as it is, with the
// source's codecs (nil, nothing started); otherwise HLS made for it, repackaged when the
// codecs fit and converted when not, held to the owner's limits like any conversion.
func (e *Engine) StartLive(ctx context.Context, r live.Conversion) (*live.Play, error) {
	facts, err := e.measureLive(ctx, r.Input)
	if err != nil {
		return nil, err
	}
	tools := e.tools()
	converter, fragmented, err := tools.wait(ctx)
	if err != nil {
		return nil, err
	}
	owner := e.Delivery()
	request := streaming.PlanRequest{
		File: streaming.FileFacts{ID: "live", Container: "mpegts", VideoCodec: facts.VideoCodec, AudioCodec: facts.AudioCodec,
			Width: facts.Width, Height: facts.Height, DetailVersion: mediafacts.StreamDetailVersion, StreamsCurrent: true, Streams: facts.Streams},
		Settings: owner, TranscodingEnabled: owner.ConversionMode != "never", FragmentedOutput: fragmented, NoConverter: !converter,
		Preferences: saved(r.Preferences), Live: true,
	}
	connection(&request.Connection, playback.PlanRequest{Network: r.Network})
	if len(r.Capabilities) > 0 {
		if device, err := streaming.ParseCapabilityDocument(r.Capabilities); err == nil {
			request.Device = &device
		}
	}
	request.Choice.AssetID, request.Choice.QualityID = "live", playback.QualityOriginal
	applyLiveExclusions(&request, facts, r.ExcludedRoutes, r.FailureCode)
	plan, err := e.planWithHardwareClassified(ctx, tools, &request)
	switch {
	case err != nil:
		return nil, classifyPlanError(plan, err)
	case plan.Strategy == streaming.DeliveryOriginal:
		return nil, nil
	}
	for _, st := range facts.Streams {
		if st.Type == "subtitle" && streaming.UsableLiveSubtitleCodec(st.Codec) {
			plan.LiveSubtitles = append(plan.LiveSubtitles, streaming.LiveSubtitleStream{
				Index: st.Index, Codec: st.Codec, Language: st.Language,
			})
		}
	}
	e.mu.Lock()
	oldPlace, current := e.by[r.SessionID], e.current
	e.mu.Unlock()
	// A Roku seeks only inside the playlist it is given (apps/roku PlayerScreen.brs, the live window
	// gate), so it gets the channel's retained stretch from its first playlist. Only when nothing is
	// converted: repackaging the stretch takes seconds, converting it could hold the first picture for
	// minutes (DEFERRED 322). A converted channel starts at the tune point, with rewind from there.
	window := request.Device != nil && request.Device.Client.Family == "roku" && plan.VideoAction == "copy" && plan.AudioAction == "copy"
	err = current.streams.StartLive(ctx, streaming.LiveRequest{SessionID: r.SessionID, Plan: plan, Input: live.ViewingInput{Input: r.Input},
		ChannelWindow: window})
	if err != nil {
		return nil, mapStreamStartError(err)
	}
	e.mu.Lock()
	e.by[r.SessionID] = current
	e.mu.Unlock()
	if oldPlace != nil && oldPlace != current {
		oldPlace.streams.StopLive(r.SessionID)
		e.mu.Lock()
		e.closeIdleLocked()
		e.mu.Unlock()
	}
	engine := plan.Engine
	if engine == "" || engine == "copy" {
		engine = streaming.EngineNative
	}
	return &live.Play{Route: routes[plan.Strategy], Strategy: strategies[plan.Strategy], Engine: engine, Container: plan.OutputContainer}, nil
}

func applyLiveExclusions(request *streaming.PlanRequest, facts mediafacts.Facts, excluded []string, failureCode string) {
	if len(excluded) == 0 {
		return
	}
	request.RouteFailures = map[string]map[streaming.DeliveryStrategy]streaming.RouteRejection{}
	request.Failures = map[string][]streaming.FailureRecord{}
	add := func(strategy streaming.DeliveryStrategy, cause string) {
		for _, eng := range []string{streaming.EngineNative, streaming.EngineMPV} {
			if request.RouteFailures[eng] == nil {
				request.RouteFailures[eng] = map[streaming.DeliveryStrategy]streaming.RouteRejection{}
			}
			request.RouteFailures[eng][strategy] = streaming.RouteRejection{Code: streaming.RejectClientFailure}
			rec := streaming.FailureRecord{
				Strategy:  strategy,
				Cause:     cause,
				Container: "mpegts",
			}
			if cause == "audio_decode_error" {
				rec.AudioCodec = facts.AudioCodec
			}
			request.Failures[eng] = append(request.Failures[eng], rec)
		}
	}
	for _, item := range excluded {
		switch item {
		case playback.StrategyOriginal:
			cause := "conversion_failed"
			if failureCode == "audio_decode_error" {
				cause = failureCode
			}
			add(streaming.DeliveryOriginal, cause)
		case playback.StrategyRepackaged, string(streaming.DeliveryCopyRemux):
			add(streaming.DeliveryOriginal, "conversion_failed")
			add(streaming.DeliveryCopyRemux, "conversion_failed")
			add(streaming.DeliveryAudioConversion, "conversion_failed")
		case playback.StrategyAudioConverted, string(streaming.DeliveryAudioConversion):
			add(streaming.DeliveryOriginal, "conversion_failed")
			add(streaming.DeliveryCopyRemux, "conversion_failed")
			add(streaming.DeliveryAudioConversion, "conversion_failed")
		case playback.StrategyVideoConverted, string(streaming.DeliveryVideoConversion), playback.RouteConverted:
			add(streaming.DeliveryOriginal, "conversion_failed")
			add(streaming.DeliveryCopyRemux, "conversion_failed")
			add(streaming.DeliveryAudioConversion, "conversion_failed")
			add(streaming.DeliveryVideoConversion, "conversion_failed")
		case playback.StrategySafeFallback:
			add(streaming.DeliveryOriginal, "conversion_failed")
			add(streaming.DeliveryCopyRemux, "conversion_failed")
			add(streaming.DeliveryAudioConversion, "conversion_failed")
			add(streaming.DeliveryVideoConversion, "conversion_failed")
			add(streaming.DeliverySafeFallback, "conversion_failed")
		}
	}
}

// liveIn finds an older place that still holds a viewing's conversion.
func (e *Engine) liveIn(sessionID string, current *place) *place {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, p := range e.retired {
		if p != current {
			if _, ok := p.streams.LiveStatusOf(sessionID); ok {
				return p
			}
		}
	}
	return nil
}

// ServeLive answers one request for a viewing's HLS: its playlist or a file it names.
func (e *Engine) ServeLive(w http.ResponseWriter, r *http.Request, sessionID, file string) {
	e.place(sessionID).streams.ServeLive(w, r, sessionID, file)
}

// StopLive ends a viewing's HLS, if it has one.
func (e *Engine) StopLive(sessionID string) {
	in := e.place(sessionID)
	in.streams.StopLive(sessionID)
	e.leave(sessionID, in)
}

// LiveFailed says a viewing's conversion failed for good.
func (e *Engine) LiveFailed(sessionID string) bool {
	status, ok := e.place(sessionID).streams.LiveStatusOf(sessionID)
	return ok && status.Failure != nil
}

// LiveFailure returns the classified API code and viewer message when a viewing's conversion failed.
func (e *Engine) LiveFailure(sessionID string) (code, message string, ok bool) {
	status, found := e.place(sessionID).streams.LiveStatusOf(sessionID)
	if !found || status.Failure == nil {
		return "", "", false
	}
	cls := streaming.ClassifyFailureCode(status.Failure.Code)
	return cls.APICode, cls.Message, true
}

// measureLive reads the first seconds of a channel's input from live and measures them, once
// for each input: every viewer of the channel shares what was found.
func (e *Engine) measureLive(ctx context.Context, in *live.Input) (mediafacts.Facts, error) {
	e.mu.Lock()
	for _, m := range e.live {
		if m.in == in {
			e.mu.Unlock()
			return m.facts, nil
		}
	}
	e.mu.Unlock()
	file, err := os.CreateTemp(e.folder, ".live-measure-*.ts")
	if err != nil {
		return mediafacts.Facts{}, err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	read, cancel := context.WithTimeout(ctx, liveMeasureFor)
	defer cancel()
	// Most channels describe their tracks in the first second. Keep the old full
	// measurement when that first sample cannot establish the playback facts.
	early, endEarly := context.WithTimeout(read, time.Second)
	var began time.Time
	in.ReadFrom(early, time.Time{}, &capped{w: file, left: 256 << 10, full: endEarly}, func(at time.Time) { began = at })
	endEarly()
	probe, endProbe := context.WithTimeout(read, 2*time.Second)
	facts, err := e.probe.Inspect(probe, file.Name())
	endProbe()
	complete := err == nil && facts.VideoCodec != "" && facts.AudioCodec != ""
	for _, stream := range facts.Streams {
		d := stream.Detail
		switch stream.Type {
		case "video":
			complete = complete && stream.Codec != "" && d.Width > 0 && d.Height > 0 && d.FrameRate > 0 && d.PixelFormat != "" && d.BitDepth > 0
			// These codecs can carry HDR facts in later frames; a header-only
			// observation cannot establish their absence from the short sample.
			complete = complete && d.Profile != "" && d.InterlaceAnalysis != ""
			// MPEG-2 cadence/field coding needs the longer observation. Only
			// progressive H.264 with matching measured/declared rates qualifies.
			complete = complete && stream.Codec == "h264" && d.InterlaceAnalysis == "field_order_progressive"
			complete = complete && d.AverageFrameRate != "" && d.AverageFrameRate == d.DeclaredFrameRate
			complete = complete && !mediafacts.NeedsFrameHDR(stream) && (d.BitDepth <= 8 || stream.ColorTransfer != "")
			if stream.Codec == "h264" {
				complete = complete && d.Profile != "" && d.Level > 0
			}
		case "audio":
			complete = complete && stream.Codec != "" && stream.Channels > 0 && stream.ChannelLayout != "" && d.SampleRate > 0
			if stream.Codec == "aac" {
				complete = complete && d.Profile != ""
			}
		}
	}
	if !complete {
		// Replay the same beginning, rather than appending a duplicate of it or
		// losing the rest of the chunk that reached the early byte limit.
		if err := file.Truncate(0); err != nil {
			return mediafacts.Facts{}, err
		}
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return mediafacts.Facts{}, err
		}
		in.Read(read, began, &capped{w: file, left: liveMeasure, full: cancel})
		cancel()
		file.Close()
		if info, statErr := os.Stat(file.Name()); statErr != nil || info.Size() == 0 {
			// The channel sent nothing in that time, or stopped.
			if ctx.Err() != nil {
				return mediafacts.Facts{}, ctx.Err()
			}
			return mediafacts.Facts{}, playback.ErrSourceUnavailable
		}
		facts, err = e.probe.Inspect(ctx, file.Name())
	}
	if err != nil || facts.VideoCodec == "" && facts.AudioCodec == "" {
		return mediafacts.Facts{}, playback.ErrSourceUnavailable
	}
	e.mu.Lock()
	kept := e.live[:0]
	for _, m := range e.live {
		if m.in.Stopped() == nil {
			kept = append(kept, m)
		}
	}
	e.live = append(kept, measuredInput{in: in, facts: facts})
	e.mu.Unlock()
	return facts, nil
}

// capped writes until it has written left bytes, then ends the reading.
type capped struct {
	w    io.Writer
	left int
	full context.CancelFunc
}

func (c *capped) Write(p []byte) (int, error) {
	if len(p) > c.left {
		p = p[:c.left]
	}
	n, err := c.w.Write(p)
	c.left -= n
	if c.left <= 0 {
		c.full()
	}
	return n, err
}
