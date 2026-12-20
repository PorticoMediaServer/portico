package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/console"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/downloads"
	"github.com/PorticoMediaServer/portico/server-next/internal/live"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/playqueue"
	"github.com/PorticoMediaServer/portico/server-next/internal/reading"
)

// Playback returns the service that runs viewing sessions, for the program to wire the media
// engine into and to save progress with when it shuts down.
func (s *Server) Playback() *playback.Service { return s.playback }

// ServeMediaWith gives the server the media engine's byte server. Call it before serving.
func (s *Server) ServeMediaWith(serve func(w http.ResponseWriter, r *http.Request, grant, file string)) {
	s.media = serve
}

func (s *Server) playbackRoutes() {
	// Media addresses carry their own permission, the grant, so players that cannot send
	// headers can fetch them. The engine answers them, bytes and refusals alike; a book's
	// address is answered by the reading service.
	media := &Route{Pattern: "GET /v1/media/{grant}/{file...}", Access: Public, Scope: ScopeOpen, ResponseContentType: "application/octet-stream"}
	s.routes = append(s.routes, media)
	s.mux.HandleFunc(media.Pattern, func(w http.ResponseWriter, r *http.Request) {
		if reading.IsGrant(r.PathValue("grant")) {
			s.reading.ServeMedia(w, r, r.PathValue("grant"), r.PathValue("file"))
			return
		}
		if grant := r.PathValue("grant"); strings.HasPrefix(grant, downloads.GrantPrefix) {
			s.serveDownload(w, r, grant, r.PathValue("file"))
			return
		}
		if s.media == nil {
			s.writeError(w, r, ErrNotFound())
			return
		}
		grant := r.PathValue("grant")
		playbackGrant := grant
		if grant == "subtitles" {
			playbackGrant, _, _ = strings.Cut(r.PathValue("file"), "/")
			if !s.playback.SubtitleMediaVisible(r.Context(), playbackGrant) {
				if _, ok := s.lookupMediaGrant(playbackGrant); !ok {
					s.writeError(w, r, ErrNotFound())
					return
				}
			}
		}
		counted := &countingWriter{ResponseWriter: w}
		var outWriter http.ResponseWriter = counted
		if info, ok := s.lookupMediaGrant(playbackGrant); ok {
			if err := s.authorizeMediaGrant(r, info); err != nil {
				s.writeError(w, r, err)
				return
			}
			outWriter = s.newPolicyGuardedWriter(counted, r, info)
		} else if userID := s.playback.GrantUser(playbackGrant); userID != 0 {
			if err := s.playbackAccountOpen(r, userID); err != nil {
				s.writeError(w, r, err)
				return
			}
			if err := s.refuseNonOwnerAway(r, userID); err != nil {
				s.writeError(w, r, err)
				return
			}
		}
		s.media(outWriter, r, grant, r.PathValue("file"))
		if counted.n > 0 {
			s.playback.RecordMediaBytes(grant, counted.n)
		}
		// What was sent counts towards the day's data sent, at home or away.
		if split, away, ok := s.playback.StreamFacts(grant); ok && s.totals != nil {
			metric := console.MetricBytesHome
			if away {
				metric = console.MetricBytesAway
			}
			s.totals.Add(metric+split, counted.n)
		}
	})
	// Read-only playback inspection works with ScopeRead; remote session control and stop work
	// with ScopePlayback. Device capabilities and starting/reporting a device's own stream stay
	// ScopeSession because they are bound to a signed-in device.
	Handle(s, "GET /v1/items/{id}/playback-options", WithProfile, s.playbackOptions)
	Handle(s, "GET /v1/playback/sessions", WithProfile, s.accountPlayback)
	Handle(s, "PATCH /v1/playback/sessions/{id}", WithProfile, s.changePlayback)
	Handle(s, "DELETE /v1/playback/sessions/{id}", WithProfile, s.stopPlayback)
	start := Handle(s, "POST /v1/playback/sessions", WithProfile, s.startPlayback)
	start.Statuses = []int{http.StatusCreated, http.StatusAccepted}
	for _, route := range []*Route{
		Handle(s, "GET /v1/devices/{id}/capabilities", SignedIn, s.getCapabilities),
		Handle(s, "PUT /v1/devices/{id}/capabilities", SignedIn, s.putCapabilities),
		Handle(s, "GET /v1/devices/{id}/playback-failures", SignedIn, s.getDevicePlaybackFailures),
		Handle(s, "DELETE /v1/devices/{id}/playback-failures", SignedIn, s.clearDevicePlaybackFailures),
		start,
		Handle(s, "GET /v1/playback/sessions/{id}", WithProfile, s.getPlayback),
		Handle(s, "PUT /v1/playback/sessions/{id}/progress", WithProfile, s.reportPlayback),
	} {
		route.Scope = ScopeSession
	}
	Handle(s, "GET /v1/admin/playback/stream-limits", Owner, s.getStreamLimits)
	Handle(s, "PATCH /v1/admin/playback/stream-limits", Owner, s.patchStreamLimits)
}

// countingWriter counts the bytes of a reply.
type countingWriter struct {
	http.ResponseWriter
	n int64
}

func (c *countingWriter) Write(b []byte) (int, error) {
	n, err := c.ResponseWriter.Write(b)
	c.n += int64(n)
	return n, err
}

// Flush passes a flush through, for a stream that is written as it is made.
func (c *countingWriter) Flush() {
	if f, ok := c.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// ReadFrom keeps the file copy the server makes without passing through this process's
// memory (sendfile) when a file is sent as it is.
func (c *countingWriter) ReadFrom(r io.Reader) (int64, error) {
	if from, ok := c.ResponseWriter.(io.ReaderFrom); ok {
		n, err := from.ReadFrom(r)
		c.n += n
		return n, err
	}
	return io.Copy(struct{ io.Writer }{c}, r)
}

// Unwrap lets http.ResponseController reach the connection beneath.
func (c *countingWriter) Unwrap() http.ResponseWriter { return c.ResponseWriter }

// The refusals of playback. Each says what happened in plain words and whether trying again
// can help.
func playbackError(err error) error {
	mapped := mapPlaybackError(err)
	if mapped == nil || errors.Is(mapped, context.Canceled) {
		return mapped
	}
	var apiErr *Error
	if errors.As(mapped, &apiErr) {
		if apiErr.Status >= 500 {
			slog.Warn("playback api error", "status", apiErr.Status, "code", apiErr.Code, "error", err)
		} else if apiErr.Status >= 400 {
			slog.Info("playback api error", "status", apiErr.Status, "code", apiErr.Code)
		}
	} else {
		slog.Warn("playback api error", "status", http.StatusInternalServerError, "error", mapped)
	}
	return mapped
}

func mapPlaybackError(err error) error {
	var invalid *playback.Invalid
	var limit *playback.LimitReached
	var prob *playback.ProblemError
	switch {
	case err == nil:
		return nil
	case errors.Is(err, db.ErrNotFound):
		return ErrNotFound()
	case errors.As(err, &invalid):
		return ErrField(invalid.Field, invalid.Message)
	case errors.Is(err, playback.ErrEnded):
		return refusal(http.StatusGone, "session_ended", "This playback has ended.", false)
	case errors.Is(err, playback.ErrKeyReused):
		return errKeyReused()
	case errors.As(err, &limit) && limit.Scope == "account":
		return ErrConflict("stream_limit_reached", "This account is already playing as many streams as it is allowed.")
	case errors.As(err, &limit):
		return ErrConflict("server_stream_limit_reached", "This server is already playing as many streams as its owner allows.")
	case errors.As(err, &prob):
		e := refusal(prob.Status, prob.APICode, prob.Message, prob.Retryable)
		if prob.Retryable && prob.Status == http.StatusServiceUnavailable {
			e.RetryAfterMs = 5000
		}
		return e
	case errors.Is(err, playback.ErrConversionStorageFull):
		p := playback.NewProblem(playback.CodeConversionStorageFull, err)
		e := refusal(p.Status, p.APICode, p.Message, p.Retryable)
		e.RetryAfterMs = 5000
		return e
	case errors.Is(err, playback.ErrDolbyVisionReshapingUnavailable):
		p := playback.NewProblem(playback.CodeDolbyVisionReshapingUnavailable, err)
		return refusal(p.Status, p.APICode, p.Message, p.Retryable)
	case errors.Is(err, playback.ErrSourceCodecNotDecodable):
		p := playback.NewProblem(playback.CodeSourceCodecNotDecodable, err)
		return refusal(p.Status, p.APICode, p.Message, p.Retryable)
	case errors.Is(err, playback.ErrAccountUnavailable):
		p := playback.NewProblem(playback.CodeAccountUnavailable, err)
		return refusal(p.Status, p.APICode, p.Message, p.Retryable)
	case errors.Is(err, playback.ErrUnsupported):
		return refusal(http.StatusUnprocessableEntity, "unsupported_media", "This title can't be played on this device.", false)
	case errors.Is(err, playback.ErrConversionOff):
		return refusal(http.StatusForbidden, "conversion_off", "This title needs converting, and converting is turned off on this server.", false)
	case errors.Is(err, playback.ErrTooSlow):
		return refusal(http.StatusUnprocessableEntity, "connection_too_slow",
			"Your connection to this server is too slow for this quality. Choose a lower quality or Automatic.", false)
	case errors.Is(err, playback.ErrUploadFull):
		e := refusal(http.StatusServiceUnavailable, "upload_full", "This server's internet connection is full right now. Try again in a few minutes.", true)
		e.RetryAfterMs = 2 * 60 * 1000
		return e
	case errors.Is(err, playback.ErrUpdateRequired):
		return refusal(http.StatusBadRequest, "client_update_required", "Update the app to play on this server.", false)
	case errors.Is(err, playback.ErrDisc):
		return notYet("disc_playback_unavailable", "Discs can't be played on this server.")
	case errors.Is(err, playback.ErrConversionBroken):
		return refusal(http.StatusInternalServerError, "conversion_unavailable", playback.ConversionBroken, false)
	case errors.Is(err, playback.ErrSourceUnavailable):
		e := refusal(http.StatusServiceUnavailable, "source_unavailable", "The file for this title can't be reached right now.", true)
		e.RetryAfterMs = 5000
		return e
	case errors.Is(err, playback.ErrBusy):
		return ErrTooMany("conversion_capacity", "This server is converting as many streams as it is allowed. Playback starts by itself when one is free.", 0)
	}
	return err
}

func (s *Server) playbackCaller(r *http.Request) playback.Caller {
	c := CallerFrom(r.Context())
	// The app's language is the first one its request accepts ("fr-CA,fr;q=0.9" is fr-CA).
	language, _, _ := strings.Cut(r.Header.Get("Accept-Language"), ",")
	language, _, _ = strings.Cut(language, ";")
	return playback.Caller{Viewer: db.Viewer{UserID: c.UserID, ProfileID: c.ProfileID}, SignInID: c.SessionID,
		AtHome: s.fromHome(r), Language: strings.TrimSpace(language), RelayMaxKbps: s.relayMaxKbps(r)}
}

// deviceID is the device a capabilities route is about: one of the caller's own by id, or
// "current" for the one asking.
func (s *Server) deviceID(r *http.Request) (string, error) {
	id := r.PathValue("id")
	if id != "current" {
		return id, nil
	}
	device, err := s.db.SessionDevice(r.Context(), CallerFrom(r.Context()).SessionID)
	return device.PublicID, playbackError(err)
}

func (s *Server) getCapabilities(r *http.Request, _ None) (CapabilityDocument, error) {
	id, err := s.deviceID(r)
	if err != nil {
		return CapabilityDocument{}, err
	}
	document, _, err := s.db.DeviceCapabilities(r.Context(), CallerFrom(r.Context()).UserID, id)
	return CapabilityDocument{raw: json.RawMessage(document)}, playbackError(err)
}

func (s *Server) putCapabilities(r *http.Request, req CapabilityDocument) (None, error) {
	id, err := s.deviceID(r)
	if err != nil {
		return None{}, err
	}
	var object map[string]json.RawMessage
	if json.Unmarshal(req.raw, &object) != nil || len(object) == 0 {
		return None{}, ErrInvalid("Send the device's capability document.")
	}
	if err := s.playback.CheckCapabilities(req.raw); err != nil {
		// Only a document that is not one is refused, and the error names the part at
		// fault. One of a version this server does not know is kept, and the device plays
		// from the baseline meanwhile.
		return None{}, ErrInvalid(err.Error())
	}
	if err := s.db.PutDeviceCapabilities(r.Context(), CallerFrom(r.Context()).UserID, id, string(req.raw), s.now()); err != nil {
		return None{}, playbackError(err)
	}
	if rev := playback.CapabilityRevision(req.raw); rev != "" {
		setResponseHeader(r, "X-Capability-Revision", rev)
	}
	return None{}, nil
}

func (s *Server) getDevicePlaybackFailures(r *http.Request, _ None) (DevicePlaybackFailures, error) {
	id, err := s.deviceID(r)
	if err != nil {
		return DevicePlaybackFailures{}, err
	}
	userID := CallerFrom(r.Context()).UserID
	docRevision := ""
	if doc, _, err := s.db.DeviceCapabilities(r.Context(), userID, id); err == nil {
		docRevision = playback.CapabilityRevision([]byte(doc))
	} else if !errors.Is(err, db.ErrNotFound) {
		return DevicePlaybackFailures{}, playbackError(err)
	}
	demotions, err := s.db.DeviceCodecDemotionsForUser(r.Context(), userID, id, docRevision, s.now())
	if err != nil {
		return DevicePlaybackFailures{}, playbackError(err)
	}
	out := DevicePlaybackFailures{DocRevision: docRevision, CodecDemotions: make([]DeviceCodecDemotion, 0, len(demotions))}
	for _, d := range demotions {
		out.CodecDemotions = append(out.CodecDemotions, DeviceCodecDemotion{
			Player:    d.Player,
			Kind:      d.Kind,
			Codec:     d.Codec,
			Cause:     d.Cause,
			Strikes:   d.Strikes,
			FailedAt:  d.FailedAt.UTC(),
			ExpiresAt: d.ExpiresAt.UTC(),
		})
	}
	return out, nil
}

func (s *Server) clearDevicePlaybackFailures(r *http.Request, _ None) (None, error) {
	id, err := s.deviceID(r)
	if err != nil {
		return None{}, err
	}
	return None{}, playbackError(s.db.ClearDeviceRouteFailures(r.Context(), CallerFrom(r.Context()).UserID, id))
}

// What the media engine cannot do yet. Each is refused by name, so an app can say so
// instead of showing a stream that never starts.
func notYet(code, message string) *Error {
	return refusal(http.StatusNotImplemented, code, message, false)
}

func subtitleAsk(pick *SubtitlePick) (track *string, delivery string, err error) {
	if pick == nil {
		return nil, "", nil
	}
	switch pick.Delivery {
	case "", "auto", "sidecar", "embeddedClient", "burn":
	default:
		return nil, "", ErrField("subtitles.delivery", "The delivery is auto, sidecar, embeddedClient or burn.")
	}
	off := ""
	if pick.TrackID == nil {
		return &off, pick.Delivery, nil
	}
	return pick.TrackID, pick.Delivery, nil
}

// playbackOptions previews a start. The query can name a version, tracks and a quality to
// see how they would be delivered: versionId, audioId, subtitleId ("none" for off), quality
// (a mode) with qualityId or the max… numbers, and network.
func (s *Server) playbackOptions(r *http.Request, _ None) (PlaybackOptions, error) {
	q := r.URL.Query()
	number := func(name string) int { n, _ := strconv.Atoi(q.Get(name)); return max(n, 0) }
	ask := playback.Ask{VersionID: q.Get("versionId"), Network: q.Get("network")}
	if q.Has("audioId") {
		id := q.Get("audioId")
		ask.Audio = &id
	}
	if q.Has("subtitleId") {
		id := q.Get("subtitleId")
		if id == "none" {
			id = ""
		}
		ask.Subtitle = &id
	}
	if q.Has("quality") {
		ask.Quality = &playback.Quality{Mode: q.Get("quality"), ID: q.Get("qualityId"), MaxVideoBitrateKbps: number("maxVideoBitrateKbps"),
			MaxHeight: number("maxHeight"), MaxAudioBitrateKbps: number("maxAudioBitrateKbps")}
	}
	options, err := s.playback.Options(r.Context(), s.playbackCaller(r), r.PathValue("id"), ask)
	if err != nil {
		return PlaybackOptions{}, playbackError(err)
	}
	return optionsOut(options), nil
}

func (s *Server) playbackAccountOpen(r *http.Request, userID int64) error {
	if err := s.db.AccountOpen(r.Context(), userID, s.fromHome(r), s.now()); err != nil {
		if errors.Is(err, db.ErrAccountUnavailable) {
			return refusal(http.StatusForbidden, "account_unavailable", "This account is turned off.", false)
		}
		return err
	}
	return nil
}

// startPlayback answers 201 with the session, 200 for a start that was sent before, or 202
// with retryAfterMs while the stream gets ready: the app then sends the same request again.
func (s *Server) startPlayback(r *http.Request, req PlaybackStart) (PlaybackSession, error) {
	if err := s.playbackAccountOpen(r, CallerFrom(r.Context()).UserID); err != nil {
		return PlaybackSession{}, err
	}
	key, err := idempotencyKey(r)
	if err != nil {
		return PlaybackSession{}, err
	}
	if key == "" {
		key = db.NewID("once") // a start sent without a key is never taken for a repeat
	}
	hash := requestHashFor(r, req) // of the request as sent: joining a channel fills in its title below
	var channel *playback.LibraryChannelLink
	if req.Channel != "" {
		if req.ItemID != "" || req.Queue != nil {
			return PlaybackSession{}, ErrField("channel", "Say which title, queue entry or channel to play: one of them.")
		}
		if lv, err := s.db.ViewerLive(r.Context(), viewer(r)); err != nil {
			return PlaybackSession{}, err
		} else if ch, err := s.db.LiveChannelByID(r.Context(), viewer(r), req.Channel); err == nil && ch.Kind == db.ChannelFromSource {
			if allowed, err := s.sourceProgrammeAllowed(r.Context(), viewer(r), lv, ch); err != nil {
				return PlaybackSession{}, err
			} else if !allowed {
				return PlaybackSession{}, ErrNotFound()
			}
			return s.watchSourceChannel(r, ch, req.Network)
		}
		tuned, err := s.tuneChannel(r.Context(), viewer(r), req.Channel)
		if err != nil {
			return PlaybackSession{}, err
		}
		req.ItemID = tuned.ItemID
		offset := tuned.Offset.Milliseconds()
		req.StartPositionMs = &offset
		channel = &playback.LibraryChannelLink{ID: req.Channel, StartsAt: tuned.StartsAt.UTC(), EndsAt: tuned.EndsAt.UTC()}
		if tuned.Logo != nil {
			logo := playback.LibraryChannelPlaybackLogo{URL: "/v1/images/" + tuned.LogoHash, Corner: tuned.Logo.Corner, Size: tuned.Logo.Size}
			if logo.Corner == "" {
				logo.Corner = "topRight"
			}
			if logo.Size == "" {
				logo.Size = "medium"
			}
			channel.Logo = &logo
		}
		// The channel's quality choice: Original only never converts, and Limited bitrate is a
		// ceiling playback holds over whatever quality is in force, now and at every change.
		switch tuned.Quality.Mode {
		case "original":
			req.Quality = &playback.Quality{Mode: playback.QualityOriginal}
		case "limited":
			channel.MaxKbps = tuned.Quality.MaxKbps
		}
	}
	if (req.ItemID == "") == (req.Queue == nil) {
		return PlaybackSession{}, ErrField("itemId", "Say which title to play, or which queue entry.")
	}
	if c := CallerFrom(r.Context()); req.Queue != nil && c.Role == roleCast {
		// A Cast receiver plays only its own queue.
		if own, err := s.ownQueue(r.Context(), c, req.Queue.QueueID); err != nil {
			return PlaybackSession{}, err
		} else if !own {
			return PlaybackSession{}, refusal(http.StatusForbidden, "playback_only", "This sign-in can only play what it was sent.", false)
		}
	}
	if req.Queue != nil {
		// The queue moves to the entry being started, and the entry says which title it is.
		var err error
		if req.ItemID, err = s.queues.Begin(r.Context(), s.playbackCaller(r), req.Queue.QueueID, playqueue.ParseEntryID(req.Queue.EntryID)); err != nil {
			return PlaybackSession{}, queueError(err)
		}
	}
	in := playback.StartInput{Caller: s.playbackCaller(r), Key: key, Hash: hash, ItemID: req.ItemID, Queue: req.Queue, Channel: channel,
		PositionMs: req.StartPositionMs, FromStart: req.StartFrom == "beginning" || req.StartFrom == "startOver",
		Paused: req.State == playback.StatePaused,
		Ask:    playback.Ask{VersionID: req.VersionID, Quality: req.Quality, Network: req.Network}}
	if channel != nil {
		in.Ask.MaxKbps = channel.MaxKbps
	}
	if req.Audio != nil {
		in.Ask.Audio = &req.Audio.TrackID
	}
	if in.Ask.Subtitle, in.Ask.SubtitleDelivery, err = subtitleAsk(req.Subtitles); err != nil {
		return PlaybackSession{}, err
	}
	if len(req.DiscTitle) > 0 && string(req.DiscTitle) != "null" {
		// A disc plays its main feature (scanning rule 40); no other title of it can be chosen.
		return PlaybackSession{}, notYet("disc_playback_unavailable", "A disc plays its main feature; another title of it can't be chosen.")
	}
	if c := CallerFrom(r.Context()); c.Role == roleCast {
		in.Moving = s.castMoving(c.SessionID, req.ItemID)
	}
	if req.RequestID != "" {
		// Playback moving here from another device: what that device plays still runs until
		// this one plays, and the two are one stream meanwhile.
		asked, err := s.receivers.Get(in.Caller.SignInID, req.RequestID)
		if err != nil || asked.To.SignInID != in.Caller.SignInID || !asked.Open() || asked.Play == nil || asked.Play.ItemID != req.ItemID {
			return PlaybackSession{}, ErrField("requestId", "This is not an open request to play this title here.")
		}
		in.Moving = asked.Moving
	}
	if err := s.checkRelayStreamLimit(r, in.Caller.SignInID, in.Moving); err != nil {
		return PlaybackSession{}, err
	}
	session, ready, created, err := s.playback.Start(r.Context(), in)
	if err != nil {
		return PlaybackSession{}, playbackError(err)
	}
	s.noteRelayStreamStarted(r, session.ID, in.Caller.SignInID)
	if in.Caller.SignInID != 0 && s.viewings != nil {
		s.viewings.StopDevice(in.Caller.Viewer.UserID, in.Caller.SignInID) // a device plays one stream: a title replaces its channel
	}
	if req.RequestID != "" && !s.receivers.Started(in.Caller.SignInID, req.RequestID, session.ID) {
		// The move ended while this device was starting: it is undone, as a failed move is.
		s.playback.Stop(r.Context(), session.ID, in.Caller.Viewer.UserID, 0, nil)
		return PlaybackSession{}, ErrConflict("move_over", "This move was cancelled or ran out of time.")
	}
	if c := CallerFrom(r.Context()); c.Role == roleCast {
		s.castStarted(c.SessionID, req.ItemID, session.ID)
	}
	out := s.sessionOut(session)
	switch {
	case !ready:
		out.status, out.RetryAfterMs = http.StatusAccepted, playback.RetryAfter.Milliseconds()
	case created:
		out.status = http.StatusCreated
	}
	return out, nil
}

func (s *Server) getPlayback(r *http.Request, _ None) (PlaybackSession, error) {
	if live.IsLive(r.PathValue("id")) {
		return s.liveSession(r, nil)
	}
	c := s.playbackCaller(r)
	session, err := s.playback.Get(r.PathValue("id"), c.Viewer, c.SignInID)
	return s.sessionOut(session), playbackError(err)
}

func (s *Server) changePlayback(r *http.Request, req PlaybackChange) (PlaybackSession, error) {
	if err := s.playbackAccountOpen(r, CallerFrom(r.Context()).UserID); err != nil {
		return PlaybackSession{}, err
	}
	if req.State != "" && req.State != playback.StatePlaying && req.State != playback.StatePaused {
		return PlaybackSession{}, ErrField("state", "The state is playing or paused.")
	}
	if live.IsLive(r.PathValue("id")) {
		if req.Failure != nil {
			return s.liveFailure(r, req.Failure)
		}
		paused := req.State == playback.StatePaused
		return s.liveSession(r, &paused)
	}
	if req.Skip != "" && req.Skip != "next" && req.Skip != "previous" {
		return PlaybackSession{}, ErrField("skip", "Skip to next or previous.")
	}
	c := s.playbackCaller(r)
	if _, err := s.playback.Get(r.PathValue("id"), c.Viewer, c.SignInID); errors.Is(err, db.ErrNotFound) {
		// Not this device's own: another of the account's devices, if it allowed this one.
		return s.remoteChange(r, r.PathValue("id"), req)
	}
	change := playback.Change{State: req.State, Replan: req.Replan, PositionMs: req.PositionMs, Failure: req.Failure,
		Ask: playback.Ask{VersionID: req.VersionID, Quality: req.Quality, SubtitleOffsetMs: req.SubtitleOffsetMs}}
	if req.Audio != nil {
		change.Ask.Audio = &req.Audio.TrackID
	}
	var err error
	if change.Ask.Subtitle, change.Ask.SubtitleDelivery, err = subtitleAsk(req.Subtitles); err != nil {
		return PlaybackSession{}, err
	}
	if req.Seek != nil {
		position := max(req.Seek.PositionMs, 0)
		// On a Library Channel a viewer can go back as far as the programme's start, never
		// ahead of live: a seek past live goes to live.
		c := s.playbackCaller(r)
		if session, err := s.playback.Get(r.PathValue("id"), c.Viewer, c.SignInID); err == nil && session.Channel != nil {
			position = min(position, s.now().Sub(session.Channel.StartsAt).Milliseconds())
		}
		change.SeekMs, change.SeekID = &position, req.Seek.ID
	}
	if req.Skip != "" {
		return PlaybackSession{}, ErrField("skip", "Move along this device's own queue with POST /v1/queues/{id}/advance.")
	}
	session, err := s.playback.Change(r.Context(), r.PathValue("id"), s.playbackCaller(r), change)
	return s.sessionOut(session), playbackError(err)
}

// reportPlayback takes a device's latest position and answers how long the session now
// lives and when to report next. A session that is over answers 410; one this server does
// not know (it restarted) answers 404, and the app starts again where it was.
func (s *Server) reportPlayback(r *http.Request, req PlaybackProgress) (PlaybackLease, error) {
	// Viewing hours that have ended, or a home-only account now away, stop playback here: the
	// report is refused with the reason, the app stops and says why, and the session, its
	// position kept, ends when its lease runs out. The sign-in is kept.
	if err := s.playbackAccountOpen(r, CallerFrom(r.Context()).UserID); err != nil {
		return PlaybackLease{}, err
	}
	if live.IsLive(r.PathValue("id")) {
		if req.State == playback.StateError {
			session, err := s.liveSession(r, nil)
			return session.Lease, err
		}
		paused := req.State == playback.StatePaused
		session, err := s.liveSession(r, &paused)
		return session.Lease, err
	}
	c := s.playbackCaller(r)
	session, err := s.playback.Report(r.Context(), r.PathValue("id"), c.Viewer, c.SignInID,
		playback.Report{State: req.State, PositionMs: req.PositionMs, PlayedMs: req.PlayClockMs})
	if err != nil {
		return PlaybackLease{}, playbackError(err)
	}
	if req.State == playback.StatePlaying && CallerFrom(r.Context()).Role == roleCast {
		s.castPlaying(r.Context(), c.SignInID, c.Viewer.UserID, r.PathValue("id"))
	}
	return PlaybackLease{ExpiresAt: session.LeaseUntil.UTC(), ReportEveryMs: session.ReportEvery().Milliseconds(),
		Generation: session.Generation}, nil
}

// stopPlayback is safe to repeat: stopping a session that is unknown or already over succeeds.
func (s *Server) stopPlayback(r *http.Request, req PlaybackStop) (None, error) {
	c := CallerFrom(r.Context())
	if live.IsLive(r.PathValue("id")) {
		s.viewings.Stop(r.PathValue("id"), c.UserID)
		return None{}, nil
	}
	if err := s.saveFinalPlayback(r, req); err != nil {
		return None{}, err
	}
	position := req.PositionMs
	if req.ProgressToken != "" {
		position = nil // already saved at its observed time, not the stop request's arrival
	}
	s.playback.Stop(r.Context(), r.PathValue("id"), c.UserID, c.SessionID, position)
	s.noteRelayStreamStopped(r.PathValue("id"))
	return None{}, nil
}

// accountPlayback lists what the account is playing on every device, so a person at their
// stream limit can see it and stop one.
func (s *Server) accountPlayback(r *http.Request, _ None) (AccountPlayback, error) {
	c := s.playbackCaller(r)
	sessions, err := s.streamsSeenBy(r.Context(), c.Viewer, false)
	if err != nil {
		return AccountPlayback{}, err
	}
	out := AccountPlayback{Items: make([]AccountStream, 0, len(sessions))}
	for _, v := range sessions {
		stream := AccountStream{ID: v.ID, DeviceID: v.Device.PublicID, DeviceName: v.Device.Name, Kind: sessionKind(v.Item.Kind),
			State: v.State, PositionMs: v.PositionMs, StartedAt: v.StartedAt.UTC(), Current: c.SignInID != 0 && v.SignInID == c.SignInID}
		if v.Visible {
			stream.ItemID, stream.Title, stream.DurationMs = v.Item.PublicID, v.Title, v.Item.DurationMS
			stream.VersionID, stream.AudioTrackID, stream.Subtitle = v.VersionID, v.Plan.AudioTrackID, v.Plan.Subtitle
		}
		if stream.Next, err = s.nextUp(r.Context(), c.Viewer, v.Session); err != nil {
			return AccountPlayback{}, err
		}
		out.Items = append(out.Items, stream)
	}
	// The account's live channels being watched count as active streams too: listed here
	// alongside VOD streams (including at stream-limit checks) and stopped the same way.
	channels, err := s.accountLiveStreams(r, c)
	if err != nil {
		return AccountPlayback{}, err
	}
	out.Items = append(out.Items, channels...)
	if c.SignInID != 0 {
		out.Limit, err = s.playback.AccountLimit(r.Context(), c.SignInID)
	} else {
		out.Limit, err = s.playback.AccountLimitForUser(r.Context(), c.Viewer.UserID)
	}
	return out, err
}

// streamOut is one of the account's sessions as any of its devices sees it: the title only if
// the asking profile may see it.
func streamOut(v playback.Session, titles map[int64]string, signInID int64) AccountStream {
	stream := AccountStream{ID: v.ID, DeviceID: v.Device.PublicID, DeviceName: v.Device.Name, Kind: sessionKind(v.Item.Kind),
		State: v.State, PositionMs: v.PositionMs, StartedAt: v.StartedAt.UTC(), Current: v.SignInID == signInID}
	if title, ok := titles[v.Item.ID]; ok {
		stream.ItemID, stream.Title, stream.DurationMs = v.Item.PublicID, title, v.Item.DurationMS
		stream.VersionID, stream.AudioTrackID, stream.Subtitle = v.VersionID, v.Plan.AudioTrackID, v.Plan.Subtitle
	}
	return stream
}

func (s *Server) getStreamLimits(r *http.Request, _ None) (StreamLimits, error) {
	limits, err := s.playback.Limits(r.Context())
	return StreamLimits(limits), err
}

// SeenStream is a stream as one caller may see it. Visible is false, and Title empty, for a
// title the caller's profile may not see: the stream is listed (the account's stream limit
// counts it) but what it plays is absent.
type SeenStream struct {
	playback.Session
	Visible bool
	Title   string
}

// streamsSeenBy is the one rule for the streams a caller may see: the account's own, each
// title only if the viewer's profile may see it; or, with everyone (an owner or administrator
// allowed to see the whole server, as on Now Playing), every stream with its title. The
// account's streams list, the compatible routes' sessions and the assistant's now_playing all
// use it.
func (s *Server) streamsSeenBy(ctx context.Context, viewer db.Viewer, everyone bool) ([]SeenStream, error) {
	if everyone {
		all := s.playback.All()
		ids := make([]int64, len(all))
		for n, v := range all {
			ids[n] = v.Item.ID
		}
		titles, err := s.adminVisibleAccountTitles(ctx, viewer, ids)
		out := make([]SeenStream, len(all))
		for n, v := range all {
			title, ok := titles[v.Item.ID]
			out[n] = SeenStream{v, ok, title}
		}
		return out, err
	}
	sessions := s.playback.AccountSessions(viewer.UserID)
	ids := make([]int64, len(sessions))
	for n, v := range sessions {
		ids[n] = v.Item.ID
	}
	titles, err := s.db.VisibleTitles(ctx, viewer, ids)
	out := make([]SeenStream, len(sessions))
	for n, v := range sessions {
		title, ok := titles[v.Item.ID]
		out[n] = SeenStream{v, ok, title}
	}
	return out, err
}
