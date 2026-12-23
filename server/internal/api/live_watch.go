package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/live"
	"github.com/PorticoMediaServer/portico/server/internal/playback"
)

// LiveCountdown says a live stream stops at EndsAt so a recording can take its tuner.
type LiveCountdown struct {
	EndsAt time.Time `json:"endsAt"`
	Reason string    `json:"reason"`
}

// LiveWindow is what a live session can play: from its oldest kept moment to live. The app
// pauses and rewinds within it by asking the stream for a moment with at=.
type LiveWindow struct {
	OldestAt time.Time `json:"oldestAt"`
	LiveAt   time.Time `json:"liveAt"`
}

// LiveHLS makes HLS of a live channel for a device that cannot play the source's MPEG-TS as it
// is: the media engine (package mediaengine).
type LiveHLS interface {
	// StartLive decides how the device plays the channel: nil for the source's stream as it
	// is, or the HLS it starts for the device.
	StartLive(ctx context.Context, r live.Conversion) (*live.Play, error)
	// ServeLive answers a request for the HLS's playlist (index.m3u8) or a file it names.
	ServeLive(w http.ResponseWriter, r *http.Request, sessionID, file string)
	StopLive(sessionID string)
	// LiveFailed says the conversion failed for good.
	LiveFailed(sessionID string) bool
}

type liveHLSHolder struct {
	engine LiveHLS
}

// LiveHLSWith gives the server the media engine's live HLS. Safe to call after New starts background loops.
func (s *Server) LiveHLSWith(engine LiveHLS) {
	if engine == nil {
		s.liveHLS.Store(nil)
		return
	}
	s.liveHLS.Store(&liveHLSHolder{engine: engine})
}

func (s *Server) liveHLSEngine() LiveHLS {
	if h := s.liveHLS.Load(); h != nil {
		return h.engine
	}
	return nil
}

func (s *Server) setLiveFloor(viewingID string, started time.Time) {
	s.liveFloorsMu.Lock()
	if s.liveFloors == nil {
		s.liveFloors = map[string]time.Time{}
	}
	s.liveFloors[viewingID] = started
	s.liveFloorsMu.Unlock()
}

func (s *Server) liveFloor(viewingID string) (time.Time, bool) {
	s.liveFloorsMu.Lock()
	started, ok := s.liveFloors[viewingID]
	s.liveFloorsMu.Unlock()
	return started, ok
}

func (s *Server) clearLiveFloor(viewingID string) {
	s.liveFloorsMu.Lock()
	delete(s.liveFloors, viewingID)
	s.liveFloorsMu.Unlock()
}

// clampRokuChannelWindow prevents mediaengine.StartLive from enabling Roku's full-buffer
// ChannelWindow when the shared channel buffer retains historical bytes from a programme
// that the current viewer is not allowed to see, while preserving all codec capabilities.
func clampRokuChannelWindow(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return raw
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return raw
	}
	client, ok := doc["client"].(map[string]any)
	if !ok {
		return raw
	}
	family, _ := client["family"].(string)
	if !strings.EqualFold(strings.TrimSpace(family), "roku") {
		return raw
	}
	client["family"] = "roku-clamped"
	updated, err := json.Marshal(doc)
	if err != nil {
		return raw
	}
	return updated
}

// isRokuCapabilities reports whether raw names a Roku client family (which uses ChannelWindow).
func isRokuCapabilities(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var doc struct {
		Client struct {
			Family string `json:"family"`
		} `json:"client"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(doc.Client.Family), "roku")
}

// liveStreamAllowed re-verifies session revocation, API key revocation, home-only /
// viewing-hours rules, owner-only away policy, active user/profile Live TV access, and
// current programme rating permissions before serving any live stream bytes or HLS files.
func (s *Server) liveStreamAllowed(r *http.Request, v live.Viewing) (liveRewindBounds, time.Time, time.Time, error) {
	if err := s.refuseNonOwnerAway(r, v.UserID); err != nil {
		return liveRewindBounds{}, time.Time{}, time.Time{}, err
	}
	if v.SignInID != 0 && s.db.TokenRefused(v.SignInID, v.Stamp) {
		s.viewings.Stop(v.ID, v.UserID)
		return liveRewindBounds{}, time.Time{}, time.Time{}, ErrUnauthorized()
	}
	if v.KeyID != 0 {
		ok, err := s.db.KeyActive(r.Context(), v.KeyID, s.now())
		if err != nil {
			return liveRewindBounds{}, time.Time{}, time.Time{}, err
		}
		if !ok {
			s.viewings.Stop(v.ID, v.UserID)
			return liveRewindBounds{}, time.Time{}, time.Time{}, ErrUnauthorized()
		}
	}
	if err := s.db.AccountOpen(r.Context(), v.UserID, s.fromHome(r), s.now()); err != nil {
		// A device that drops a request halfway, or a read that failed, says nothing about
		// what the account may watch.
		if accountRefused(err) {
			s.viewings.Stop(v.ID, v.UserID)
		}
		return liveRewindBounds{}, time.Time{}, time.Time{}, err
	}
	view := db.Viewer{UserID: v.UserID, ProfileID: v.ProfileID}
	lv, err := s.db.ViewerLive(r.Context(), view)
	if err != nil {
		return liveRewindBounds{}, time.Time{}, time.Time{}, err
	}
	if !lv.LiveTV {
		s.viewings.Stop(v.ID, v.UserID)
		return liveRewindBounds{}, time.Time{}, time.Time{}, ErrUnauthorized()
	}
	ch, err := s.db.LiveChannelByID(r.Context(), view, v.ChannelID)
	if errors.Is(err, db.ErrNotFound) {
		s.viewings.Stop(v.ID, v.UserID)
		return liveRewindBounds{}, time.Time{}, time.Time{}, ErrNotFound()
	}
	if err != nil {
		return liveRewindBounds{}, time.Time{}, time.Time{}, err
	}
	var oldest, now time.Time
	if v.Input != nil {
		oldest, now = v.Input.Window()
	} else {
		now = s.now()
		oldest = now
	}
	bounds, err := s.liveRewindBounds(r.Context(), view, lv, ch, oldest, now)
	if err != nil {
		return liveRewindBounds{}, time.Time{}, time.Time{}, err
	}
	if !bounds.Allowed {
		s.viewings.Stop(v.ID, v.UserID)
		return liveRewindBounds{}, time.Time{}, time.Time{}, ErrNotFound()
	}
	if v.Play != nil && !bounds.DisallowedEnded.IsZero() {
		if started, ok := s.liveFloor(v.ID); ok && bounds.DisallowedEnded.After(started) {
			s.viewings.Stop(v.ID, v.UserID)
			return liveRewindBounds{}, time.Time{}, time.Time{}, ErrNotFound()
		}
	}
	return bounds, oldest, now, nil
}

// resolveLiveSafeStart finds the earliest readable segment start timestamp >= floor so a
// segment straddling the end of a disallowed programme never leaks pre-floor bytes.
func (s *Server) resolveLiveSafeStart(ctx context.Context, in *live.Input, at, floor, now time.Time) (time.Time, bool) {
	probe := func(target time.Time) (time.Time, bool) {
		pctx, pcancel := context.WithCancel(ctx)
		defer pcancel()
		var got time.Time
		var seen bool
		_ = live.ViewingInput{Input: in}.ReadFrom(pctx, target, io.Discard, func(segStart time.Time) {
			got, seen = segStart, true
			pcancel()
		})
		return got, seen
	}
	target := at
	if target.IsZero() {
		target = now
	}
	if target.Before(floor) {
		target = floor
	}
	got, seen := probe(target)
	if !seen {
		return time.Time{}, false
	}
	if !got.Before(floor) {
		return target, true
	}
	// The segment holding target started before floor. Check whether live already has a
	// segment starting at or after floor; if so, locate the earliest one via binary search.
	liveStart, ok := probe(time.Time{})
	if !ok || liveStart.Before(floor) {
		return time.Time{}, false
	}
	lo, hi := target, liveStart
	for range 12 {
		if hi.Sub(lo) <= 100*time.Millisecond {
			break
		}
		mid := lo.Add(hi.Sub(lo) / 2)
		if seg, ok := probe(mid); ok && !seg.Before(floor) {
			hi = mid
		} else {
			lo = mid
		}
	}
	return hi, true
}

// liveBoundaryWriter re-checks programme rating transitions on an open MPEG-TS stream so
// crossing into a rating-disallowed programme stops delivery immediately without waiting
// for the background recheck ticker.
type liveBoundaryWriter struct {
	http.ResponseWriter
	s      *Server
	r      *http.Request
	v      live.Viewing
	next   time.Time
	cancel context.CancelFunc
	closed bool
}

func (w *liveBoundaryWriter) Write(p []byte) (int, error) {
	if w.closed {
		return 0, context.Canceled
	}
	if !w.next.IsZero() && !w.s.now().Before(w.next) {
		bounds, _, _, err := w.s.liveStreamAllowed(w.r, w.v)
		if err != nil {
			w.closed = true
			w.cancel()
			return 0, context.Canceled
		}
		w.next = bounds.NextDisallowed
	}
	return w.ResponseWriter.Write(p)
}

func (w *liveBoundaryWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// noStoreWriter overrides Cache-Control to private, no-store on restricted live HLS segments.
type noStoreWriter struct {
	http.ResponseWriter
	wroteHeader bool
}

func (w *noStoreWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.wroteHeader = true
		w.ResponseWriter.Header().Set("Cache-Control", "private, no-store")
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *noStoreWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(p)
}

func (w *noStoreWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// liveStreamRoute serves a live session's stream: the source's own MPEG-TS, from the moment
// asked for (at=, RFC 3339) or from live. The address names its session and is its
// permission, like every media address; it ends with the session. A session played as HLS
// is served beneath it: index.m3u8 (at= asks for a moment) and the files it names.
func (s *Server) liveStreamRoute() {
	files := &Route{Pattern: "GET /v1/live/streams/{grant}/{file}", Access: Public, Scope: ScopeOpen, ResponseContentType: "application/octet-stream"}
	s.routes = append(s.routes, files)
	s.mux.HandleFunc(files.Pattern, func(w http.ResponseWriter, r *http.Request) {
		v, ok := s.viewings.ByGrant(r.PathValue("grant"))
		hls := s.liveHLSEngine()
		if !ok || v.Play == nil || hls == nil {
			s.writeError(w, r, ErrNotFound())
			return
		}
		bounds, oldest, now, err := s.liveStreamAllowed(r, v)
		if err != nil {
			s.writeError(w, r, err)
			return
		}
		req := r
		if text := r.URL.Query().Get("at"); text != "" {
			at, err := time.Parse(time.RFC3339Nano, text)
			if err != nil {
				s.writeError(w, r, ErrField("at", "Use a time such as 2026-11-10T20:00:00Z."))
				return
			}
			clamped := at
			if clamped.After(now) {
				clamped = now
			}
			if clamped.Before(bounds.Floor) {
				clamped = bounds.Floor
			}
			if bounds.Floor.After(oldest) && v.Input != nil {
				if safeAt, ok := s.resolveLiveSafeStart(r.Context(), v.Input, clamped, bounds.Floor, now); ok && safeAt.After(clamped) {
					clamped = safeAt
				}
			}
			if !clamped.Equal(at) {
				req = r.Clone(r.Context())
				q := req.URL.Query()
				q.Set("at", clamped.UTC().Format(time.RFC3339Nano))
				req.URL.RawQuery = q.Encode()
			}
		}
		outW := w
		if bounds.Restricted {
			outW = &noStoreWriter{ResponseWriter: w}
		}
		hls.ServeLive(outW, req, v.ID, r.PathValue("file"))
	})
	route := &Route{Pattern: "GET /v1/live/streams/{grant}", Access: Public, Scope: ScopeOpen, ResponseContentType: "application/octet-stream"}
	s.routes = append(s.routes, route)
	s.mux.HandleFunc(route.Pattern, func(w http.ResponseWriter, r *http.Request) {
		v, ok := s.viewings.ByGrant(r.PathValue("grant"))
		if !ok {
			s.writeError(w, r, ErrNotFound())
			return
		}
		allowPauses(w)
		bounds, oldest, now, err := s.liveStreamAllowed(r, v)
		if err != nil {
			s.writeError(w, r, err)
			return
		}
		in := v.Input
		var at time.Time
		if text := r.URL.Query().Get("at"); text != "" {
			var err error
			if at, err = time.Parse(time.RFC3339Nano, text); err != nil {
				s.writeError(w, r, ErrField("at", "Use a time such as 2026-11-10T20:00:00Z."))
				return
			}
			if at.After(now) {
				at = now
			}
			if at.Before(bounds.Floor) {
				at = bounds.Floor
			}
		}
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		if bounds.Floor.After(oldest) {
			safeAt, ok := s.resolveLiveSafeStart(ctx, in, at, bounds.Floor, now)
			if !ok {
				// No segment starting at or after the rating floor exists yet; wait briefly or stop.
				w.Header().Set("Content-Type", "video/mp2t")
				w.Header().Set("Cache-Control", "no-store")
				return
			}
			at = safeAt
		}
		w.Header().Set("Content-Type", "video/mp2t")
		w.Header().Set("Cache-Control", "no-store")
		watchDone := make(chan struct{})
		defer func() {
			cancel()
			<-watchDone
		}()
		go func() {
			defer close(watchDone)
			nextDisallowed := bounds.NextDisallowed
			for {
				var boundary <-chan time.Time
				var timer *time.Timer
				if !nextDisallowed.IsZero() {
					wait := nextDisallowed.Sub(s.now())
					if wait <= 0 {
						if updated, _, _, err := s.liveStreamAllowed(r, v); err != nil {
							cancel()
							return
						} else {
							nextDisallowed = updated.NextDisallowed
							if !nextDisallowed.IsZero() && nextDisallowed.Sub(s.now()) <= 0 {
								nextDisallowed = time.Time{}
							}
							continue
						}
					}
					timer = time.NewTimer(wait)
					boundary = timer.C
				}
				select {
				case <-v.Done():
					if timer != nil {
						timer.Stop()
					}
					cancel()
					return
				case <-boundary:
					if updated, _, _, err := s.liveStreamAllowed(r, v); err != nil {
						cancel()
						return
					} else {
						nextDisallowed = updated.NextDisallowed
					}
				case <-ctx.Done():
					if timer != nil {
						timer.Stop()
					}
					return
				}
			}
		}()
		gw := &liveBoundaryWriter{ResponseWriter: w, s: s, r: r, v: v, next: bounds.NextDisallowed, cancel: cancel}
		live.ViewingInput{Input: in}.ReadFrom(ctx, at, gw, nil)
	})
}

// noTuner names what is using every tuner: the account's own streams and recordings by name,
// anyone else's as another viewer or a recording.
func noTuner(busy *live.NoTuner, userID int64) *Error {
	var names []string
	for _, u := range busy.Using {
		switch {
		case u.UserID == userID && u.Name != "":
			names = append(names, u.Name)
		case u.UserID == userID && !u.Record:
			names = append(names, "Another of your devices")
		case u.Record:
			names = append(names, "A recording")
		default:
			names = append(names, "Another viewer")
		}
	}
	if len(names) == 0 {
		return ErrConflict("no_tuner", "Every tuner is busy. Try again in a moment.")
	}
	return ErrConflict("no_tuner", "Every tuner is busy: "+strings.Join(names, ", ")+".")
}

// watchSourceChannel starts a live session on a source's channel: it joins the channel's
// shared input, or takes a free tuner for it.
func (s *Server) watchSourceChannel(r *http.Request, ch db.LiveChannel, asked string) (PlaybackSession, error) {
	ctx := r.Context()
	c := s.playbackCaller(r)
	// A key or a token without a device has no name to show, and its account's limit is read
	// through a device: such a caller is held to none here, as it cannot play files either.
	device, err := s.db.SessionDevice(ctx, c.SignInID)
	if err != nil && !errors.Is(err, db.ErrNotFound) {
		return PlaybackSession{}, err
	}
	limit := 0
	if err == nil {
		if limit, err = s.playback.AccountLimit(ctx, c.SignInID); err != nil {
			return PlaybackSession{}, err
		}
	}
	limits, err := s.playback.Limits(ctx)
	if err != nil {
		return PlaybackSession{}, err
	}
	// Every stream counts but what this device plays now, which this start replaces. The place
	// is taken in the same step as the count, before the seconds of reaching the source, so
	// two starts at once cannot both take the last one; it is given back if this start fails.
	var held string
	if err := s.playback.AdmitOther(c.Viewer.UserID, c.SignInID, limit, limits.Total, func() {
		held = s.viewings.Hold(c.Viewer.UserID, c.SignInID)
	}); err != nil {
		return PlaybackSession{}, playbackError(err)
	}
	defer s.viewings.Release(held) // nothing once the viewing has started in it
	locator, sourceID, tuners, err := s.db.ChannelLocator(ctx, ch.ID)
	if err != nil {
		return PlaybackSession{}, err
	}
	// A source that signs in keeps no address in its channels: it is made here, in memory.
	src, err := s.db.LiveSourceByID(ctx, sourceID)
	if err != nil {
		return PlaybackSession{}, err
	}
	var cfg live.LiveSourceConfig
	json.Unmarshal([]byte(src.Config), &cfg)
	var signIn live.LiveSignIn
	if src.Kind == "xtream" {
		if signIn, err = s.sources.SignIn(src.PublicID, src.Secret); err != nil {
			return PlaybackSession{}, ErrConflict("source_sign_in", "This channel's source needs its sign-in again.")
		}
	}
	var headers live.StreamHeaders
	if locator, headers, err = live.StreamAddressWithHeaders(src.Kind, cfg, signIn, locator); err != nil {
		return PlaybackSession{}, ErrConflict("source_sign_in", "This channel's source needs its sign-in again.")
	}
	use := &live.Use{UserID: c.Viewer.UserID, Name: device.Name, Away: liveNetwork(asked, c.AtHome) != playback.NetworkLocal}
	// What this device watches live gives its tuner back first, so it can change channel. A
	// key is not one device: its viewings may be of several, and each ends on its own.
	caller := CallerFrom(ctx)
	if !caller.Key {
		s.viewings.StopDevice(c.Viewer.UserID, c.SignInID)
	}
	in, err := s.tuners.TuneWithHeaders(ch.ID, sourceID, tuners, locator, headers, use)
	var busy *live.NoTuner
	if errors.As(err, &busy) {
		return PlaybackSession{}, noTuner(busy, c.Viewer.UserID)
	}
	if errors.Is(err, live.ErrNoTuner) {
		return PlaybackSession{}, ErrConflict("no_tuner", "Every tuner is busy. Try again in a moment.")
	}
	if err != nil {
		return PlaybackSession{}, err
	}
	for _, other := range s.playback.AccountSessions(c.Viewer.UserID) {
		if c.SignInID != 0 && other.SignInID == c.SignInID { // this device stops what it was playing
			s.playback.Stop(ctx, other.ID, c.Viewer.UserID, c.SignInID, nil)
		}
	}
	v := s.viewings.StartWithAuth(c.Viewer.UserID, c.Viewer.ProfileID, c.SignInID, caller.Stamp, caller.KeyID, ch.PublicID, in, use, held)
	s.viewings.SetNetwork(v.ID, liveNetwork(asked, c.AtHome))
	v.Network = liveNetwork(asked, c.AtHome)
	if hls := s.liveHLSEngine(); hls != nil {
		// Re-evaluate the contiguous rating-allowed rewind window before starting HLS so Roku
		// ChannelWindow never exposes historical bytes from a disallowed programme.
		lv, err := s.db.ViewerLive(ctx, c.Viewer)
		if err != nil {
			s.viewings.Stop(v.ID, c.Viewer.UserID)
			return PlaybackSession{}, err
		}
		oldest, now := in.Window()
		bounds, err := s.liveRewindBounds(ctx, c.Viewer, lv, ch, oldest, now)
		if err != nil {
			s.viewings.Stop(v.ID, c.Viewer.UserID)
			return PlaybackSession{}, err
		}
		if !bounds.Allowed {
			s.viewings.Stop(v.ID, c.Viewer.UserID)
			return PlaybackSession{}, ErrNotFound()
		}
		// The same planner as a title's decides how this device plays the channel.
		conversion := live.Conversion{SessionID: v.ID, Input: in, Network: liveNetwork(asked, c.AtHome)}
		if device.PublicID != "" {
			if doc, _, err := s.db.DeviceCapabilities(ctx, c.Viewer.UserID, device.PublicID); err == nil {
				conversion.Capabilities = json.RawMessage(doc)
			} else if !errors.Is(err, db.ErrNotFound) {
				s.viewings.Stop(v.ID, c.Viewer.UserID)
				return PlaybackSession{}, err
			}
		}
		startedFloor := now
		if bounds.Floor.After(oldest) {
			conversion.Capabilities = clampRokuChannelWindow(conversion.Capabilities)
		} else if isRokuCapabilities(conversion.Capabilities) {
			startedFloor = oldest
		}
		prefs, err := s.db.Preferences(ctx, c.Viewer.ProfileID, device.ID)
		if err == nil {
			conversion.Preferences = prefs
		}
		var play *live.Play
		if err == nil {
			play, err = hls.StartLive(ctx, conversion)
		}
		if err != nil {
			// Nothing plays, so the tuner is given back now, not when the lease runs out.
			s.viewings.Stop(v.ID, c.Viewer.UserID)
			return PlaybackSession{}, playbackError(err)
		}
		s.setLiveFloor(v.ID, startedFloor)
		updated, ok := s.viewings.SetPlay(v.ID, play)
		if !ok {
			// The viewing ended while its channel was being measured (the device started
			// again, or the session was stopped): its Ended came before there was anything to
			// stop, so what was just made is stopped here, or it would hold its place against
			// the owner's limit on conversions until a restart.
			s.clearLiveFloor(v.ID)
			if play != nil {
				hls.StopLive(v.ID)
			}
			return PlaybackSession{}, ErrNotFound()
		}
		v = updated
	}
	out := s.liveSessionOut(ctx, v)
	out.status = http.StatusCreated
	return out, nil
}

func (s *Server) liveSessionOut(ctx context.Context, v live.Viewing) PlaybackSession {
	state := playback.StatePlaying
	if v.Paused {
		state = playback.StatePaused
	}
	oldest, now := v.Input.Window()
	view := db.Viewer{UserID: v.UserID, ProfileID: v.ProfileID}
	if lv, err := s.db.ViewerLive(ctx, view); err == nil {
		if ch, err := s.db.LiveChannelByID(ctx, view, v.ChannelID); err == nil {
			if bounds, err := s.liveRewindBounds(ctx, view, lv, ch, oldest, now); err == nil && bounds.Floor.After(oldest) {
				oldest = bounds.Floor
			}
		}
	}
	gen := v.Generation
	if gen <= 0 {
		gen = 1
	}
	out := PlaybackSession{ID: v.ID, Kind: "live", State: state, Channel: &playback.LibraryChannelLink{ID: v.ChannelID},
		Lease:        PlaybackLease{ExpiresAt: v.Lease.UTC(), ReportEveryMs: live.ReportEvery.Milliseconds(), Generation: gen},
		Presentation: Presentation{Generation: gen, Mode: "live", URL: "/v1/live/streams/" + v.Grant, Engine: "native", Route: "original"},
		Live:         &LiveWindow{OldestAt: oldest.UTC(), LiveAt: now.UTC()}}
	if v.Play != nil {
		engine := v.Play.Engine
		if engine == "" || engine == "copy" {
			engine = "native"
		}
		out.Presentation = Presentation{Generation: gen, Mode: "live", URL: "/v1/live/streams/" + v.Grant + "/index.m3u8", Engine: engine,
			Route: v.Play.Route, Container: v.Play.Container}
	}
	if !v.CountdownTo.IsZero() {
		out.Countdown = &LiveCountdown{EndsAt: v.CountdownTo.UTC(), Reason: v.CountdownReason}
	}
	if err := v.Input.Stopped(); err != nil {
		if errors.Is(err, live.ErrNoTuner) {
			out.State, out.End = playback.StateEnded, &SessionEnd{Reason: "no_tuner", Message: "Every tuner is busy. Try again in a moment."}
		} else {
			out.State, out.End = playback.StateEnded, &SessionEnd{Reason: "failed", Message: "The channel stopped."}
		}
	} else if hls := s.liveHLSEngine(); v.Play != nil && hls != nil && hls.LiveFailed(v.ID) {
		end := &SessionEnd{Reason: "failed", Message: "This channel could not be converted for this device."}
		if detailer, ok := hls.(interface {
			LiveFailure(sessionID string) (code, message string, ok bool)
		}); ok {
			if code, msg, has := detailer.LiveFailure(v.ID); has {
				end.Code = code
				if msg != "" {
					end.Message = msg
				}
			}
		}
		out.State, out.End = playback.StateEnded, end
	}
	return out
}

// liveNetwork is the kind of connection a live start is on, as a title's start decides it:
// the server tells home from away, and the app may say it is on a cellular network.
func liveNetwork(asked string, atHome bool) string {
	switch {
	case asked == playback.NetworkCellular:
		return playback.NetworkCellular
	case atHome:
		return playback.NetworkLocal
	}
	return playback.NetworkRemote
}

// liveSession answers the playback routes for a live session.
func (s *Server) liveSession(r *http.Request, paused *bool) (PlaybackSession, error) {
	c := CallerFrom(r.Context())
	userID := c.UserID
	v, ok := s.viewings.Get(r.PathValue("id"), userID)
	if ok {
		if v.ProfileID != c.ProfileID || v.SignInID != c.SessionID {
			return PlaybackSession{}, ErrNotFound()
		}
		lv, err := s.liveViewer(r)
		if err != nil {
			return PlaybackSession{}, err
		}
		ch, err := s.db.LiveChannelByID(r.Context(), viewer(r), v.ChannelID)
		if err != nil {
			return PlaybackSession{}, err
		}
		if !mayWatch(lv, ch) {
			s.viewings.Stop(v.ID, userID)
			return PlaybackSession{}, ErrNotFound()
		}
		if allowed, err := s.sourceProgrammeAllowed(r.Context(), viewer(r), lv, ch); err != nil {
			return PlaybackSession{}, err
		} else if !allowed {
			s.viewings.Stop(v.ID, userID)
			return PlaybackSession{}, ErrNotFound()
		}
	}
	if ok && paused != nil {
		v, ok = s.viewings.Report(v.ID, userID, *paused)
	}
	if !ok {
		if message, stopped := s.viewings.StoppedForViewer(r.PathValue("id"), userID, c.ProfileID, c.SessionID); stopped {
			// Stopped by the owner or an administrator: surface the termination reason to the viewer.
			return PlaybackSession{ID: r.PathValue("id"), Kind: "live", State: playback.StateEnded,
				End: &SessionEnd{Reason: playback.EndTerminated, Message: message}}, nil
		}
		return PlaybackSession{}, ErrNotFound()
	}
	return s.liveSessionOut(r.Context(), v), nil
}
