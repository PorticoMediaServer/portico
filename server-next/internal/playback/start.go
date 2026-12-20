package playback

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/settings"
)

// StartInput is a request to play a title.
type StartInput struct {
	Caller Caller
	// Key is the request's Idempotency-Key and Hash a digest of its body: the same key with
	// the same body is the same start, however often it is sent.
	Key, Hash string
	ItemID    string
	Queue     *QueueLink
	Ask       Ask
	// PositionMs, when not nil, is where to start. Otherwise the title resumes, or with
	// FromStart begins at the beginning.
	PositionMs *int64
	FromStart  bool
	Paused     bool
	// Moving, when set, is the account's session this start takes over from another device.
	// It ends once the new one plays, and until then the two count as one stream.
	Moving string
	// Prepared, when set, is a stream got ready ahead of time for this start: it becomes the
	// session's stream, so playback carries on without a gap.
	Prepared *Prepared
	// Channel, when set, is the Library Channel this title is on now. Such a session saves no
	// place and no watched mark, and its play is the owner's record only.
	Channel *LibraryChannelLink
}

// LibraryChannelLink is the Library Channel a session joined and the programme it joined.
type LibraryChannelLink struct {
	ID       string    `json:"id"`
	StartsAt time.Time `json:"startsAt"`
	EndsAt   time.Time `json:"endsAt"`
	// MaxKbps is the channel's Limited bitrate, held for every quality change; 0 for none.
	MaxKbps int `json:"maxKbps,omitempty"`
	// Logo is the channel's on-screen logo, drawn by the app over the picture and never
	// burned into it: its address, corner (topRight unless set) and size (medium unless set).
	Logo *LibraryChannelPlaybackLogo `json:"logo,omitempty"`
}

// LibraryChannelPlaybackLogo is a channel's on-screen logo.
type LibraryChannelPlaybackLogo struct {
	URL    string `json:"url"`
	Corner string `json:"corner"`
	Size   string `json:"size"`
}

// Prepared is the next title of a queue planned and its stream started before the current
// one ends. It is not a session yet and does not count as a stream.
type Prepared struct {
	SessionID string
	ItemID    string
	Plan      Plan
	Stream    Stream
	r         resolved
	caller    Caller
	// mu guards Stream, sess and failed: the engine may replace or fail the stream by itself
	// at any time, before the prepared stream has become a session or after.
	mu     sync.Mutex
	sess   *session
	failed bool
}

// Prepare plans a title for the device asking and starts its stream under the id its session
// will have. from names the caller's session that is playing now, which hands its quality on.
// There must be one: a prepared stream is counted by no stream limit, so it is only ever the
// next thing on a device whose stream is counted already. The caller must give the result to
// Start, or to Drop.
func (s *Service) Prepare(ctx context.Context, c Caller, itemID, from string) (*Prepared, error) {
	device, err := s.db.SessionDevice(ctx, c.SignInID)
	if err != nil {
		return nil, err
	}
	sess, err := s.owned(from, c.Viewer, c.SignInID)
	if err != nil {
		return nil, err
	}
	running := s.snapshot(sess)
	if running.State == StateEnded {
		return nil, db.ErrNotFound
	}
	quality := running.Choice.Quality
	ask := Ask{prepareAudio: true, Quality: &quality, Network: running.Network}
	c.AtHome = running.Network == NetworkLocal
	r, err := s.resolve(ctx, c, device, itemID, ask, nil, "", true)
	if err != nil {
		return nil, err
	}
	p := &Prepared{SessionID: db.NewID("pbs"), ItemID: itemID, Plan: r.plan, r: r, caller: c}
	request := StartRequest{SessionID: p.SessionID, Item: r.item, Version: r.version, Plan: r.plan, Replaced: func(stream Stream) {
		p.mu.Lock()
		sess := p.sess
		if sess == nil {
			p.Stream = stream
		}
		p.mu.Unlock()
		if sess != nil {
			s.replaced(sess)(stream)
		}
	}, Failed: func(stream Stream) {
		p.mu.Lock()
		p.failed = true
		sess := p.sess
		p.mu.Unlock()
		if sess != nil {
			s.failed(sess)(stream)
		}
	}}
	s.retryRememberedFailure(ctx, device, r)
	stream, err := s.Streams().Start(ctx, request)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	p.Stream = stream
	p.mu.Unlock()
	return p, nil
}

// Drop stops a prepared stream that will not be played.
func (s *Service) Drop(p *Prepared) {
	if p != nil {
		s.Streams().Stop(p.SessionID)
	}
}

// Start begins playing a title on the device asking, and ends whatever that device was
// playing. ready is false when the stream needs a moment longer: the app sends the same
// request again after RetryAfter and gets the same session. Nothing else is ever "preparing".
func (s *Service) Start(ctx context.Context, in StartInput) (out Session, ready, created bool, err error) {
	out, ready, created, err = s.start(ctx, in)
	return out, ready, created && ready, err
}

func (s *Service) start(ctx context.Context, in StartInput) (out Session, ready, created bool, err error) {
	key := startKey{userID: in.Caller.Viewer.UserID, profileID: in.Caller.Viewer.ProfileID, signInID: in.Caller.SignInID, key: in.Key}
	s.mu.Lock()
	rec := s.starts[key]
	if rec != nil && rec.hash != in.Hash {
		s.mu.Unlock()
		return out, false, false, ErrKeyReused
	}
	if rec == nil {
		created = true
		rec = &startRecord{hash: in.Hash, at: s.now(), done: make(chan struct{})}
		s.starts[key] = rec
		s.mu.Unlock()
		sess, err := s.create(ctx, in, key)
		s.mu.Lock()
		if err != nil {
			delete(s.starts, key) // a refused start can be sent again and judged afresh
		} else {
			rec.sessionID = sess.ID
		}
		close(rec.done)
		s.mu.Unlock()
		if err != nil {
			return out, false, false, err
		}
	} else {
		s.mu.Unlock()
		select {
		case <-rec.done:
		case <-ctx.Done():
			return out, false, false, ctx.Err()
		}
	}
	sess, err := s.owned(rec.sessionID, in.Caller.Viewer, in.Caller.SignInID)
	if err != nil {
		return out, false, false, err
	}
	if !created {
		visible, err := s.db.Visible(ctx, in.Caller.Viewer, sess.Item.ID)
		if err != nil {
			return out, false, false, err
		}
		if !visible {
			return out, false, false, db.ErrNotFound
		}
	}
	// A start that was told "preparing" and is now ready is still that app's first sight of
	// the session.
	s.mu.Lock()
	created = created || !sess.seen
	s.mu.Unlock()
	out, ready, err = s.awaitReady(ctx, sess)
	if ready && err == nil {
		s.mu.Lock()
		sess.seen = true
		s.mu.Unlock()
	} else if err != nil && ctx.Err() == nil {
		s.dropStartKey(sess)
	}
	return out, ready, created, err
}

// CheckCapabilities refuses a capability document this server cannot plan from.
func (s *Service) CheckCapabilities(document json.RawMessage) error {
	return s.Engine().CheckCapabilities(document)
}

// AccountLimit is how many streams the account behind a sign-in may play at once, 0 for no limit.
func (s *Service) AccountLimit(ctx context.Context, signInID int64) (int, error) {
	device, err := s.db.SessionDevice(ctx, signInID)
	if err != nil {
		return 0, err
	}
	limits, err := s.Limits(ctx)
	return limits.forAccount(device.UserPublicID), err
}

// AccountLimitForUser is AccountLimit for a caller without a device sign-in (an API key or personal token).
func (s *Service) AccountLimitForUser(ctx context.Context, userID int64) (int, error) {
	account, err := s.db.Account(ctx, userID)
	if err != nil {
		return 0, err
	}
	limits, err := s.Limits(ctx)
	return limits.forAccount(account.PublicID), err
}

func (s *Service) dropStartKey(sess *session) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sess.hasStartKey {
		if rec := s.starts[sess.startKey]; rec != nil && rec.sessionID == sess.ID {
			delete(s.starts, sess.startKey)
		}
	}
}

func isNonRouteStartError(err error) bool {
	return errors.Is(err, ErrConversionBroken) ||
		errors.Is(err, ErrSourceUnavailable) ||
		errors.Is(err, ErrBusy) ||
		errors.Is(err, ErrConversionOff) ||
		errors.Is(err, ErrDisc) ||
		errors.Is(err, ErrUploadFull)
}

// currentDocRevision returns the device's current capability document revision so a newly
// recorded failure always matches the revision that the immediate replan queries.
func (s *Service) currentDocRevision(ctx context.Context, userID int64, devicePublicID, fallback string) string {
	if doc, _, err := s.db.DeviceCapabilities(ctx, userID, devicePublicID); err == nil {
		return CapabilityRevision([]byte(doc))
	} else if errors.Is(err, db.ErrNotFound) {
		return CapabilityRevision(nil)
	}
	return fallback
}

// awaitReady waits a moment for a new session's stream. On a pre-first-segment media/route
// failure it records the failed strategy and attempts one bounded in-start replan before
// ending the session and dropping its start idempotency record.
func (s *Service) awaitReady(ctx context.Context, sess *session) (Session, bool, error) {
	s.mu.Lock()
	ready, ended, startErr, beforeGen := sess.ready, sess.State == StateEnded, sess.startErr, sess.Generation
	s.mu.Unlock()
	if ended && !ready && startErr != nil {
		s.dropStartKey(sess)
		return Session{}, false, startErr
	}
	if ready || ended {
		return s.snapshot(sess), true, nil
	}
	wait, cancel := context.WithTimeout(ctx, readyWait)
	defer cancel()
	err := s.Streams().Ready(wait, sess.ID)
	switch {
	case err == nil:
		s.mu.Lock()
		sess.ready = true
		s.mu.Unlock()
		return s.snapshot(sess), true, nil
	case errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil:
		return s.snapshot(sess), false, nil
	case ctx.Err() != nil:
		return Session{}, false, ctx.Err()
	}
	if !isNonRouteStartError(err) {
		out, okReady, replanErr := s.replanPreReady(ctx, sess, beforeGen, err)
		if replanErr == nil {
			return out, okReady, nil
		}
		err = replanErr
	}
	msg := ""
	if errors.Is(err, ErrConversionBroken) {
		msg = ConversionBroken
	}
	s.mu.Lock()
	sess.startErr = err
	s.mu.Unlock()
	s.end(ctx, sess.ID, EndFailed, msg)
	s.dropStartKey(sess)
	return Session{}, false, err
}

// replanPreReady performs at most one bounded in-start escalation when a newly started
// stream fails before producing its first segment.
func (s *Service) replanPreReady(ctx context.Context, sess *session, beforeGen int, readyErr error) (Session, bool, error) {
	sess.op.Lock()
	s.mu.Lock()
	if sess.State == StateEnded || sess.ready || sess.startReplanned {
		alreadyReady := sess.ready
		alreadyEnded := sess.State == StateEnded
		movedGeneration := sess.Generation != beforeGen
		snap := sess.Session
		startErr := sess.startErr
		version := sess.version
		docRevision := sess.docRevision
		caller := sess.startCaller
		s.mu.Unlock()
		if alreadyReady {
			sess.op.Unlock()
			return snap, true, nil
		}
		// Another concurrent start poll already replanned onto a newer generation that is still
		// warming up: return 202 instead of killing the freshly replanned session.
		if movedGeneration && !alreadyEnded && startErr == nil {
			sess.op.Unlock()
			return snap, false, nil
		}
		// If the replanned stream itself failed pre-ready, record its strategy so the next start skips it.
		if !movedGeneration && !alreadyEnded && startErr == nil {
			rev := s.currentDocRevision(ctx, caller.Viewer.UserID, snap.Device.PublicID, docRevision)
			rec, _ := failureRecordFor(snap, version, rev, Failure{Code: FailureConversion}, s.now())
			_ = s.db.RecordRouteFailure(ctx, snap.Device.ID, snap.fileID, rec)
		}
		sess.op.Unlock()
		if startErr != nil {
			return Session{}, false, startErr
		}
		return Session{}, false, readyErr
	}
	sess.startReplanned = true
	before := sess.Session
	version := sess.version
	docRevision := sess.docRevision
	caller := sess.startCaller
	position := sess.PositionMs
	s.mu.Unlock()

	now := s.now()
	activeRevision := s.currentDocRevision(ctx, caller.Viewer.UserID, before.Device.PublicID, docRevision)
	rec, _ := failureRecordFor(before, version, activeRevision, Failure{Code: FailureConversion}, now)
	if err := s.db.RecordRouteFailure(ctx, before.Device.ID, before.fileID, rec); err != nil {
		sess.op.Unlock()
		return Session{}, false, readyErr
	}
	a := Ask{VersionID: before.VersionID, Network: before.Network}
	if before.Channel != nil {
		a.MaxKbps = before.Channel.MaxKbps
	}
	if before.relayMaxKbps > 0 && (caller.RelayMaxKbps == 0 || before.relayMaxKbps < caller.RelayMaxKbps) {
		caller.RelayMaxKbps = before.relayMaxKbps
	}
	caller.AtHome = before.Network == NetworkLocal
	r, err := s.resolve(ctx, caller, before.Device, before.Item.PublicID, a, &before.Choice, sess.ID, false)
	if (err != nil && errors.Is(err, ErrUnsupported)) || (err == nil && r.plan.Key == before.Plan.Key && r.version.PublicID == version.PublicID) {
		altAsk := a
		altAsk.VersionID = ""
		if alt, altErr := s.resolve(ctx, caller, before.Device, before.Item.PublicID, altAsk, &before.Choice, sess.ID, false); altErr == nil &&
			(alt.plan.Key != before.Plan.Key || alt.version.PublicID != version.PublicID) {
			r, err = alt, nil
		}
	}
	if err != nil {
		sess.op.Unlock()
		return Session{}, false, err
	}
	if r.plan.Key == before.Plan.Key && r.version.PublicID == version.PublicID {
		sess.op.Unlock()
		return Session{}, false, readyErr
	}
	s.Streams().Stop(sess.ID)
	s.retryRememberedFailure(ctx, before.Device, r)
	stream, err := s.Streams().Start(ctx, StartRequest{SessionID: sess.ID, Item: r.item, Version: r.version, Plan: r.plan, PositionMs: position,
		Replaced: s.replaced(sess), Failed: s.failed(sess)})
	if err != nil {
		sess.op.Unlock()
		return Session{}, false, err
	}
	s.mu.Lock()
	ended := sess.State == StateEnded
	if !ended {
		sess.version, sess.VersionID, sess.fileID = r.version, r.version.PublicID, r.version.FileID
		sess.Choice, sess.Plan, sess.Stream, sess.awayKbps = r.choice, r.plan, stream, r.awayKbps
		sess.Generation++
		sess.StartPositionMs = position
		sess.generationAt = now
		sess.generationBytes = 0
		sess.docRevision = r.docRevision
	}
	s.mu.Unlock()
	sess.op.Unlock()
	if ended {
		s.Streams().Stop(sess.ID)
		return Session{}, false, ErrEnded
	}
	wait, cancel := context.WithTimeout(ctx, readyWait)
	defer cancel()
	err = s.Streams().Ready(wait, sess.ID)
	switch {
	case err == nil:
		s.mu.Lock()
		sess.ready = true
		s.mu.Unlock()
		return s.snapshot(sess), true, nil
	case errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil:
		return s.snapshot(sess), false, nil
	case ctx.Err() != nil:
		return Session{}, false, ctx.Err()
	}
	return Session{}, false, err
}

func (s *Service) create(ctx context.Context, in StartInput, key startKey) (*session, error) {
	c := in.Caller
	device, err := s.db.SessionDevice(ctx, c.SignInID)
	if err != nil {
		return nil, err
	}
	if in.Prepared != nil {
		in.Prepared.mu.Lock()
		dead := in.Prepared.failed
		in.Prepared.mu.Unlock()
		if !dead {
			if checker, ok := s.Streams().(interface{ Alive(string) bool }); ok && !checker.Alive(in.Prepared.SessionID) {
				dead = true
			}
		}
		if dead {
			s.Drop(in.Prepared)
			in.Prepared = nil
		}
	}
	var r resolved
	if in.Prepared != nil {
		r = in.Prepared.r
	} else if r, err = s.resolve(ctx, c, device, in.ItemID, in.Ask, nil, "", true); err != nil {
		if errors.Is(err, ErrUploadFull) {
			s.uploadRefused()
		}
		return nil, err
	}
	limits, err := s.Limits(ctx)
	if err != nil {
		return nil, err
	}
	profile, err := s.db.ProfileByID(ctx, c.Viewer.UserID, c.Viewer.ProfileID)
	if err != nil {
		return nil, err
	}
	now := s.now()
	position := resumeAt(r.item, r.prefs)
	switch {
	case in.PositionMs != nil:
		position = max(*in.PositionMs, 0)
	case in.FromStart:
		position = 0
	}
	sess := &session{
		version:      r.version,
		awayKbps:     r.awayKbps,
		uploadHeld:   r.held,
		docRevision:  r.docRevision,
		generationAt: now,
		startKey:     key,
		hasStartKey:  true,
		startCaller:  c,
	}
	sess.Session = Session{ID: db.NewID("pbs"), UserID: c.Viewer.UserID, ProfileID: c.Viewer.ProfileID, SignInID: c.SignInID, ProfilePublicID: profile.PublicID,
		Device: device, Item: r.item, VersionID: r.version.PublicID, fileID: r.version.FileID, Queue: in.Queue,
		State: StatePlaying, Choice: r.choice, Network: r.network, Plan: r.plan, Generation: 1,
		StartPositionMs: position, PositionMs: position, StartedAt: now, LeaseUntil: now.Add(lease), Channel: in.Channel,
		relayMaxKbps: c.RelayMaxKbps}
	if in.Prepared != nil {
		// The stream is already running under this id, from the start of the title.
		in.Prepared.mu.Lock()
		sess.ID, sess.Stream, sess.ready = in.Prepared.SessionID, in.Prepared.Stream, true
		in.Prepared.sess = sess
		in.Prepared.mu.Unlock()
		sess.StartPositionMs, sess.PositionMs, position = 0, 0, 0
	}
	sess.OpenedAtMs, sess.furthestMs = position, position
	sess.Item.Versions = nil
	if in.Paused {
		sess.State, sess.pausedSince = StatePaused, now
	}

	// Admission, replacing what this device was playing, and joining the registry are one
	// step, so two starts at once cannot both take the last allowed stream.
	s.mu.Lock()
	var replaced []*session
	account, total := 0, 0
	for _, other := range s.sessions {
		switch {
		case other.State == StateEnded:
		case other.Device.ID == device.ID:
			replaced = append(replaced, other)
		case other.ID == in.Moving && other.UserID == c.Viewer.UserID:
		default:
			total++
			if other.UserID == c.Viewer.UserID {
				account++
			}
		}
	}
	if s.OtherStreams != nil {
		a, t := s.OtherStreams(c.Viewer.UserID, c.SignInID)
		account, total = account+a, total+t
	}
	if limit := limits.forAccount(device.UserPublicID); limit > 0 && account >= limit {
		s.mu.Unlock()
		return nil, &LimitReached{Scope: "account", Limit: limit}
	}
	if limits.Total > 0 && total >= limits.Total {
		s.mu.Unlock()
		return nil, &LimitReached{Scope: "server", Limit: limits.Total}
	}
	// Another away play may have started since this one was planned.
	if upload := settings.Streaming.Get(s.settings).UploadSpeedKbps; upload > 0 && r.network != NetworkLocal &&
		s.awayInUseLocked("", device.ID)+sess.awayKbps > upload*uploadSharePercent/100 {
		s.mu.Unlock()
		s.uploadRefused()
		return nil, &Unplayable{Err: ErrUploadFull}
	}
	for _, other := range replaced {
		s.endLocked(other, EndReplaced, "")
	}
	s.started++
	sess.order = s.started
	s.sessions[sess.ID] = sess
	s.changedLocked(sess)
	s.tell(StatePlaying, sess)
	sess.op.Lock()
	s.mu.Unlock()
	// The play itself, and who played, are counted once it has played a second (sampleLocked),
	// as Play history lists it: a start that never plays is in neither.
	if s.totals != nil {
		s.totals.Most("streams_peak", int64(total+1))
	}
	defer sess.op.Unlock()
	var replacedStops []<-chan struct{}
	for _, other := range replaced {
		replacedStops = append(replacedStops, s.finishReplaced(ctx, other))
	}

	stream := sess.Stream
	if in.Prepared == nil {
		s.retryRememberedFailure(ctx, device, r)
		stream, err = s.Streams().Start(ctx, StartRequest{SessionID: sess.ID, Item: r.item, Version: r.version, Plan: r.plan, PositionMs: position,
			Replaced: s.replaced(sess), Failed: s.failed(sess)})
	}
	s.mu.Lock()
	if err != nil {
		delete(s.sessions, sess.ID)
		s.mu.Unlock()
		return nil, err
	}
	sess.Stream = stream
	ended := sess.State == StateEnded
	s.mu.Unlock()
	if ended {
		// Stopped or signed out while the stream was starting.
		s.Streams().Stop(sess.ID)
	}
	waitReplacedStops(replacedStops, replacedStopGrace)
	if r.audioPicked || r.subtitlePicked {
		s.remember(ctx, c.Viewer, r, r.audioPicked, r.subtitlePicked)
	}
	return sess, nil
}

// replacedStopGrace bounds how long a new play start yields for an instant
// replaced-stream stop before continuing asynchronously.
const replacedStopGrace = 5 * time.Millisecond

// finishReplaced tears down a session replaced by a new start on the same device
// without blocking the new start on slow progress saves or stream cleanup.
func (s *Service) finishReplaced(ctx context.Context, sess *session) <-chan struct{} {
	s.mu.Lock()
	dirty := sess.dirty
	s.mu.Unlock()
	if dirty {
		saveCtx := context.WithoutCancel(ctx)
		go func() {
			s.Save(saveCtx, db.Background, sess.ID)
			s.tellEnded(sess)
		}()
	} else {
		s.tellEnded(sess)
	}
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		sess.op.Lock()
		s.Streams().Stop(sess.ID)
		sess.op.Unlock()
	}()
	return stopped
}

func waitReplacedStops(stops []<-chan struct{}, grace time.Duration) {
	if len(stops) == 0 {
		return
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	for _, done := range stops {
		select {
		case <-done:
		case <-timer.C:
			return
		}
	}
}

// replaced is what the engine calls when a session's stream gave way to another by itself:
// the session plays the new address, and its app learns of it from its next progress report.
func (s *Service) replaced(sess *session) func(Stream) {
	return func(stream Stream) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if sess.State != StateEnded {
			sess.Stream, sess.StartPositionMs = stream, sess.PositionMs
			sess.Generation++
			sess.generationAt = s.now()
			sess.generationBytes = 0
		}
	}
}

// FailureConversion is the failure the server itself records when a conversion breaks down
// in the middle of playing.
const FailureConversion = "conversion_failed"

// failed is what the engine calls when a session's stream stopped working in the middle of
// playing. The server does what the player would do on finding the address dead, without
// waiting for it to find out: it remembers that this way of playing failed and starts the
// next way where the viewer was. The app learns of the new address from its next progress
// report. When there is no other way, the session ends as failed.
//
// The engine says which stream failed. By the time this runs the session may already be
// playing another (the viewer changed quality, or the engine replaced the stream): a failure
// of a stream the session no longer plays is ignored, under the session's own lock in change.
func (s *Service) failed(sess *session) func(Stream) {
	return func(failed Stream) {
		s.mu.Lock()
		ready := sess.ready
		caller := Caller{Viewer: sess.Viewer(), SignInID: sess.SignInID}
		s.mu.Unlock()
		if failed.Problem != "" {
			// The server's own fault: no other way of playing would fare better, and nothing is
			// remembered against this way of playing. The viewer is told, if this is still the
			// stream the session plays.
			s.mu.Lock()
			current := sess.Stream.Grant == failed.Grant && sess.State != StateEnded
			if current {
				s.endLocked(sess, EndFailed, failed.Problem)
			}
			s.mu.Unlock()
			if current {
				s.finish(context.Background(), sess)
			}
			return
		}
		if !ready || failed.Grant == "" {
			// A stream that fails before it has produced anything ends the start: awaitReady.
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		_, _ = s.change(ctx, sess.ID, caller, Change{Failure: &Failure{Code: FailureConversion}}, failed.Grant)
	}
}

// Change is a request to change a running session. Only what is set changes.
type Change struct {
	// State is playing or paused.
	State string
	Ask   Ask
	// AudioSet and the like say the request named that choice (Ask's nil means "not named").
	Replan bool
	// Seek moves playback; SeekID names the seek, so the same one is never applied twice.
	SeekMs *int64
	SeekID string
	// PositionMs is where the player is now: a new stream starts there.
	PositionMs *int64
	// Failure says the player could not play the current stream.
	Failure *Failure
}

// Failure is a player's report that it could not play what it was given.
type Failure struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
	// Generation is the session presentation.generation that failed. When non-zero and
	// different from the session's current generation, the report is stale and ignored.
	Generation int `json:"generation,omitempty"`
}

// How long a failed way of playing a file is avoided on a device: a week when the failure
// names a fault of the stream itself, 15 minutes for stalls, six hours for other uncertain
// failures. legacyFailureGuardWindow protects newly escalated generations from duplicate
// failure bursts sent by older clients that omit Failure.Generation.
const (
	certainFailureKept       = 7 * 24 * time.Hour
	uncertainFailureKept     = 6 * time.Hour
	stallFailureKept         = 15 * time.Minute
	legacyFailureGuardWindow = 1500 * time.Millisecond
)

var certainFailures = map[string]bool{"decode_error": true, "source_not_supported": true, "audio_decode_error": true,
	"manifest_incompatible": true}

func failureDuration(code string) time.Duration {
	if certainFailures[code] {
		return certainFailureKept
	}
	if code == "stalled_without_data" {
		return stallFailureKept
	}
	return uncertainFailureKept
}

func failureRecordFor(before Session, version db.PlaybackVersion, docRevision string, f Failure, now time.Time) (db.RouteFailure, time.Duration) {
	kept := failureDuration(f.Code)
	strategy := before.Plan.Strategy
	if strategy == "" {
		strategy = before.Plan.Route
	}
	videoCodec := before.Plan.VideoCodec
	if videoCodec == "" && before.Plan.Video != nil && before.Plan.Video.To != "" {
		videoCodec = before.Plan.Video.To
	}
	if videoCodec == "" && before.Video() {
		for _, t := range version.Tracks {
			if t.Kind == db.StreamVideo && t.Codec != "" {
				videoCodec = t.Codec
				break
			}
		}
	}
	audioCodec := before.Plan.AudioCodec
	if audioCodec == "" && before.Plan.Audio != nil && before.Plan.Audio.To != "" {
		audioCodec = before.Plan.Audio.To
	}
	if audioCodec == "" && before.Plan.AudioTrackID != "" {
		if t, ok := findTrack(version, db.StreamAudio, before.Plan.AudioTrackID); ok {
			audioCodec = t.Codec
		}
	}
	if audioCodec == "" {
		for _, t := range version.Tracks {
			if t.Kind == db.StreamAudio && t.Codec != "" {
				audioCodec = t.Codec
				if t.Default {
					break
				}
			}
		}
	}
	container := before.Plan.Container
	if container == "" {
		container = version.Container
	}
	return db.RouteFailure{
		Player:       before.Plan.Player,
		Route:        before.Plan.Route,
		Strategy:     strategy,
		VideoCodec:   videoCodec,
		AudioCodec:   audioCodec,
		Container:    container,
		AudioTrackID: before.Plan.AudioTrackID,
		DocRevision:  docRevision,
		Cause:        f.Code,
		Code:         f.Code,
		Detail:       f.Detail,
		FailedAt:     now,
		ExpiresAt:    now.Add(kept),
	}, kept
}

// Change applies a change to the caller's own session. A change of quality, audio, version
// or a burned-in subtitle plans again, stops the stream and starts a new one where the player
// was. A change that cannot be made leaves playback as it was.
func (s *Service) Change(ctx context.Context, id string, c Caller, ch Change) (Session, error) {
	return s.change(ctx, id, c, ch, "")
}

// change is Change. failedGrant, when set, is the stream the engine says failed by itself:
// the change is then made only if the session still plays that stream, and if it cannot be
// moved to another way of playing the session ends as failed.
func (s *Service) change(ctx context.Context, id string, c Caller, ch Change, failedGrant string) (Session, error) {
	sess, err := s.owned(id, c.Viewer, c.SignInID)
	if err != nil {
		return Session{}, err
	}
	sess.op.Lock()
	defer sess.op.Unlock()
	now := s.now()
	s.mu.Lock()
	if sess.State == StateEnded {
		s.mu.Unlock()
		return Session{}, ErrEnded
	}
	if failedGrant != "" && sess.Stream.Grant != failedGrant {
		// The stream that failed is no longer the one this session plays.
		out := sess.Session
		s.mu.Unlock()
		return out, nil
	}
	if ch.Failure != nil && failedGrant == "" {
		if ch.Failure.Generation > 0 && ch.Failure.Generation != sess.Generation {
			// Stale failure report for a superseded generation: ignore completely and return
			// the active session without poisoning its route memory.
			out := sess.Session
			s.mu.Unlock()
			return out, nil
		}
		if ch.Failure.Generation == 0 && sess.Generation > 1 && now.Sub(sess.generationAt) < legacyFailureGuardWindow && sess.generationBytes == 0 {
			// Legacy client omitting generation: block duplicate bursts right after an escalation
			// before the new generation has served any media bytes.
			out := sess.Session
			s.mu.Unlock()
			return out, nil
		}
	}
	before := sess.Session
	version := sess.version
	beforeDocRevision := sess.docRevision
	beforeGenBytes := sess.generationBytes
	// failed ends the session when the stream the engine reported cannot be moved to another
	// way of playing. change holds the session's lock, which end and finish take, so it is
	// ended here.
	failed := func(err error) (Session, error) {
		s.mu.Lock()
		if sess.State != StateEnded {
			s.endLocked(sess, EndFailed, "")
		}
		s.mu.Unlock()
		s.Save(ctx, db.User, id)
		s.tellEnded(sess)
		s.Streams().Stop(id)
		return Session{}, err
	}
	if ch.PositionMs != nil {
		s.sampleLocked(sess, *ch.PositionMs, sess.playedMs, now)
	}
	if ch.SeekMs != nil && ch.SeekID != sess.SeekID {
		s.sampleLocked(sess, *ch.SeekMs, sess.playedMs, now)
		sess.SeekID = ch.SeekID
	} else {
		ch.SeekMs = nil
	}
	if (ch.State == StatePlaying || ch.State == StatePaused) && ch.State != sess.State {
		s.setStateLocked(sess, ch.State, now)
		s.changedLocked(sess)
	}
	sess.LeaseUntil = now.Add(lease)
	position := sess.PositionMs
	s.mu.Unlock()
	// A pause and a seek are saved at once.
	if ch.State != "" || ch.SeekMs != nil {
		s.Save(ctx, db.User, id)
	}

	nextRoute := ""
	a := ch.Ask
	stallSteppedQuality := false
	failureRecorded := false
	var failureUntil time.Time
	recordFailure := func() error {
		if ch.Failure == nil || failureRecorded {
			return nil
		}
		// Always record under the device's current capability revision so a mid-session
		// capability republish cannot hide this failure from the immediate replan.
		activeRevision := s.currentDocRevision(ctx, c.Viewer.UserID, before.Device.PublicID, beforeDocRevision)
		rec, kept := failureRecordFor(before, version, activeRevision, *ch.Failure, now)
		if err := s.db.RecordRouteFailure(ctx, before.Device.ID, before.fileID, rec); err != nil {
			return err
		}
		failureRecorded = true
		failureUntil = now.Add(kept)
		return nil
	}
	if ch.Failure != nil {
		// Mid-stream stall: prefer lowering quality one step cleanly over a blanket route ban
		// when a lower quality rung exists on an automatic/original video session.
		if ch.Failure.Code == "stalled_without_data" && failedGrant == "" && beforeGenBytes > 0 && before.Video() && a.Quality == nil &&
			(before.Choice.Quality.Mode == QualityAutomatic || before.Choice.Quality.Mode == QualityOriginal) {
			menu := s.Engine().Qualities(version, before.Item.Kind, before.Network)
			if stepped, stepErr := askedQuality(Quality{Mode: QualityAutomatic, Step: "down"}, before.Choice.Quality, menu); stepErr == nil &&
				stepped != before.Choice.Quality && stepped.ID != "" {
				a.Quality = &stepped
				stallSteppedQuality = true
			}
		}
		if !stallSteppedQuality {
			if err := recordFailure(); err != nil {
				if failedGrant != "" {
					return failed(err)
				}
				return Session{}, err
			}
		}
		defer func() {
			if failureRecorded {
				s.logRememberedFailure(before, nextRoute, failureUntil)
			}
		}()
	}
	replan := ch.Replan || ch.Failure != nil || a.VersionID != "" || a.Audio != nil || a.Subtitle != nil || a.Quality != nil ||
		a.SubtitleDelivery != "" || a.SubtitleOffsetMs != nil
	if !replan {
		// A seek needs nothing from the stream: the player asks for a later part of it.
		return s.snapshot(sess), nil
	}

	pinnedVersion := a.VersionID == ""
	if pinnedVersion {
		a.VersionID = before.VersionID
	}
	if a.Network == "" {
		a.Network = before.Network
	}
	if before.Channel != nil {
		a.MaxKbps = before.Channel.MaxKbps // a channel's ceiling holds for the whole session
	}
	if before.relayMaxKbps > 0 && (c.RelayMaxKbps == 0 || before.relayMaxKbps < c.RelayMaxKbps) {
		c.RelayMaxKbps = before.relayMaxKbps
	}
	c.AtHome = before.Network == NetworkLocal
	r, err := s.resolve(ctx, c, before.Device, before.Item.PublicID, a, &before.Choice, id, a.Quality != nil)
	if stallSteppedQuality && (err != nil || (r.plan.Key == before.Plan.Key && r.version.PublicID == version.PublicID)) {
		// Quality step-down did not yield a distinct stream; fall back to recording the short stall failure and replanning routes.
		a.Quality = ch.Ask.Quality
		if recErr := recordFailure(); recErr != nil {
			return Session{}, recErr
		}
		r, err = s.resolve(ctx, c, before.Device, before.Item.PublicID, a, &before.Choice, id, a.Quality != nil)
	}
	if ch.Failure != nil && pinnedVersion &&
		((err != nil && errors.Is(err, ErrUnsupported)) || (err == nil && r.plan.Key == before.Plan.Key && r.version.PublicID == version.PublicID)) {
		// Pinned version has no distinct admissible route left; try alternate versions of the same item.
		altAsk := a
		altAsk.VersionID = ""
		if alt, altErr := s.resolve(ctx, c, before.Device, before.Item.PublicID, altAsk, &before.Choice, id, a.Quality != nil); altErr == nil &&
			(alt.plan.Key != before.Plan.Key || alt.version.PublicID != version.PublicID) {
			r, err = alt, nil
		}
	}
	if err != nil {
		if failedGrant != "" || ch.Failure != nil {
			return failed(err)
		}
		return Session{}, err
	}
	stream := before.Stream
	generation := before.Generation
	restart := r.plan.Key != before.Plan.Key || r.version.PublicID != version.PublicID
	if ch.Failure != nil && !restart {
		// Planning again gave the exact same plan that just failed: no distinct route remains.
		if failedGrant != "" {
			return failed(ErrEnded)
		}
		return failed(ErrUnsupported)
	}
	if restart {
		s.Streams().Stop(id)
		s.retryRememberedFailure(ctx, before.Device, r)
		request := StartRequest{SessionID: id, Item: r.item, Version: r.version, Plan: r.plan, PositionMs: position, Replaced: s.replaced(sess), Failed: s.failed(sess)}
		if stream, err = s.Streams().Start(ctx, request); err != nil {
			if failedGrant != "" {
				// The stream it had is the one that failed: there is nothing to go back to.
				return failed(err)
			}
			// Playback is left as it was: the stream it had is started again.
			old := StartRequest{SessionID: id, Item: r.item, Version: version, Plan: before.Plan, PositionMs: position, Replaced: s.replaced(sess), Failed: s.failed(sess)}
			if _, again := s.Streams().Start(ctx, old); again != nil {
				return failed(err)
			}
			return Session{}, err
		}
		generation++
	}
	nextRoute = r.plan.Route
	s.mu.Lock()
	ended := sess.State == StateEnded
	if !ended {
		sess.version, sess.VersionID, sess.fileID = r.version, r.version.PublicID, r.version.FileID
		sess.Choice, sess.Plan, sess.Stream, sess.awayKbps = r.choice, r.plan, stream, r.awayKbps
		if a.Quality != nil {
			// Only a quality change is fitted to the upload speed again.
			sess.uploadHeld = r.held
		}
		if generation != sess.Generation {
			sess.Generation, sess.StartPositionMs = generation, position
			sess.generationAt = now
			sess.generationBytes = 0
		}
		sess.docRevision = r.docRevision
	}
	out := sess.Session
	s.mu.Unlock()
	if ended {
		s.Streams().Stop(id)
		return Session{}, ErrEnded
	}
	if a.Audio != nil || a.Subtitle != nil {
		s.remember(ctx, c.Viewer, r, a.Audio != nil, a.Subtitle != nil)
	}
	if a.SubtitleOffsetMs != nil {
		// A timing nudge is kept for this title, and does not carry to the next.
		if err := s.db.SetSubtitleOffset(ctx, c.Viewer, r.item.PublicID, *a.SubtitleOffsetMs, s.now()); err != nil {
			s.logger().Error("keeping a subtitle timing nudge failed", "error", err)
		}
	}
	return out, nil
}

// LimitReached refuses a start at a stream limit. Scope is "account" (this person is playing
// as many streams as they are allowed) or "server".
type LimitReached struct {
	Scope string
	Limit int
}

func (e *LimitReached) Error() string { return "stream limit reached" }

// limitsKey is the settings row the stream limits are kept in.
const limitsKey = db.StreamLimitsSetting

// Limits are the owner's caps on streams. Zero means no limit, which is the default. A
// stream is one device playing; a paused one counts until it ends.
type Limits struct {
	// Total is how many streams the whole server plays at once.
	Total int `json:"total,omitempty"`
	// PerPerson is how many each account plays at once, unless People names its own number.
	PerPerson int `json:"perPerson,omitempty"`
	// People is one account's own number, by account id. It wins over PerPerson, and never
	// lifts Total.
	People map[string]int `json:"people,omitempty"`
	// EndPausedVideoAfterMs ends video left paused this long. Music is never ended this way.
	EndPausedVideoAfterMs int64 `json:"endPausedVideoAfterMs,omitempty"`
}

func (l Limits) forAccount(userID string) int {
	if n, ok := l.People[userID]; ok {
		return n
	}
	return l.PerPerson
}

// Limits returns the owner's stream limits.
func (s *Service) Limits(ctx context.Context) (Limits, error) {
	var out Limits
	value, ok, err := s.db.Setting(ctx, limitsKey)
	if err != nil || !ok {
		return out, err
	}
	// A value this build cannot read is no limit, not a server that plays nothing.
	json.Unmarshal([]byte(value), &out)
	return out, nil
}
