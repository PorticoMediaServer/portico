package playback

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
)

const (
	// lease is how long a session lives without a word from its device.
	lease = 2 * time.Minute
	// How often a device reports where it is. It also reports at once on pause, seek and stop.
	reportPlaying = 10 * time.Second
	reportPaused  = 30 * time.Second
	// readyWait is how long a start waits for a stream before it answers "preparing".
	readyWait = 1500 * time.Millisecond
	// RetryAfter is when an app that was told "preparing" sends the same start again.
	RetryAfter = 500 * time.Millisecond
	// startsKept is how long a start is remembered by its Idempotency-Key, and endedKept how
	// long an ended session can still be read, so its app can say why it ended.
	startsKept = 2 * time.Minute
	endedKept  = 2 * time.Minute
	// A device reports every ten seconds; saving every five bounds crash loss to about fifteen.
	saveEvery  = 5 * time.Second
	sweepEvery = 5 * time.Second
)

// Session states.
const (
	StatePlaying = "playing"
	StatePaused  = "paused"
	// StateBuffering is what a player reports while it waits for the stream. It is kept on
	// the session as BufferingSince; the session stays playing, a stream like any other.
	StateBuffering = "buffering"
	// StateError is what a player reports on an error screen: last known position is kept,
	// the lease is not extended, and the session transitions out of playing.
	StateError = "error"
	StateEnded = "ended"
)

// Why a session ended, when its own device did not stop it.
const (
	EndStopped = "stopped"
	// EndStoppedElsewhere: another of the account's devices stopped it (the stream limit
	// screen, or a move to another device), or the server undid a move that failed.
	EndStoppedElsewhere = "stopped_elsewhere"
	EndReplaced         = "replaced"       // the same device started something else
	EndLeaseExpired     = "lease_expired"  // the device went quiet
	EndSignedOut        = "signed_out"     // the sign-in was ended or the account turned off
	EndAccess           = "access_removed" // the profile may no longer see the title
	EndTerminated       = "terminated"     // the owner or an administrator stopped it
	EndPausedTooLong    = "paused_timeout"
	EndFailed           = "failed"
)

// ErrEnded: the session is known and over.
var ErrEnded = errors.New("this playback has ended")

// ErrKeyReused: the Idempotency-Key was already used for a different start.
var ErrKeyReused = errors.New("idempotency key reused with a different request")

// QueueLink ties a session to the queue entry it plays.
type QueueLink struct {
	QueueID string `json:"queueId"`
	EntryID string `json:"entryId"`
}

// End says why a session ended and what the viewer is told.
type End struct {
	Reason  string `json:"reason"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

// Session is one device playing one title. Values of this type handed out by the Service are
// copies.
type Session struct {
	ID              string
	UserID          int64
	ProfileID       int64
	ProfilePublicID string // stable identity for observations delivered after this session is gone
	// SignInID is the sign-in the session was started from. Ending it ends the session.
	SignInID int64
	Device   db.SessionDevice

	Item      db.PlaybackItem // without its versions
	VersionID string
	fileID    int64
	Queue     *QueueLink
	// Channel is the Library Channel the session joined, or nil.
	Channel *LibraryChannelLink

	State   string
	Choice  Choice
	Network string
	Plan    Plan
	Stream  Stream
	// Generation counts the streams this session has had. Client failure reports carry it
	// so stale reports for superseded generations are ignored.
	Generation      int
	StartPositionMs int64
	SeekID          string
	// OpenedAtMs is where this playing began, which a seek or a new stream does not change:
	// whether it began from the title's resume point decides what a short stop keeps.
	OpenedAtMs int64

	// PositionMs is where the device last said it was.
	PositionMs int64
	// BufferingSince is when the device said it was waiting for the stream, until it next
	// says it is playing or paused; zero while it is not.
	BufferingSince time.Time
	StartedAt      time.Time
	// order is the session's place among all that were ever started: lists are oldest first.
	order       int64
	LeaseUntil  time.Time
	pausedSince time.Time
	End         *End
	endedAt     time.Time
	// Completed is true once this session crossed the watched/completion threshold.
	Completed bool
	// Command is the latest thing another of the account's devices asked this session's device
	// to do. The device does it through its own routes, as if its person had pressed it.
	Command *Command

	relayMaxKbps int
}

// Command is what another device asked a session's device to do: play or pause, seek, skip
// to the next or previous entry of its queue, or pick an audio or subtitle track. ID is new
// for each command, so the device does each once.
type Command struct {
	ID         string    `json:"id"`
	State      string    `json:"state,omitempty"`
	SeekMs     *int64    `json:"seekMs,omitempty"`
	Skip       string    `json:"skip,omitempty"`
	AudioID    *string   `json:"audioTrackId,omitempty"`
	SubtitleID *string   `json:"subtitleTrackId,omitempty"`
	From       string    `json:"fromDeviceId"`
	At         time.Time `json:"at"`

	key string
}

// ReportEvery is how often the session's device should say where it is.
func (s Session) ReportEvery() time.Duration {
	if s.State == StatePaused {
		return reportPaused
	}
	return reportPlaying
}

// Viewer is who the session plays for.
func (s Session) Viewer() db.Viewer { return db.Viewer{UserID: s.UserID, ProfileID: s.ProfileID} }

// Video reports whether the session plays video; the rest is music and audiobooks.
func (s Session) Video() bool {
	return s.Item.Kind == db.KindMovie || s.Item.Kind == db.KindEpisode
}

type session struct {
	Session
	// op serialises starting, changing and stopping this session's stream.
	op      sync.Mutex
	version db.PlaybackVersion
	ready   bool
	// seen says the app has been handed the session as ready.
	seen bool
	// The latest progress sample and whether it still has to be saved.
	sampleAt time.Time
	playedMs int64
	// furthestMs is the furthest position the device reported in this playing.
	furthestMs int64
	dirty      bool
	// counted says this play is in the day's totals: once Play history lists it (countLocked).
	counted bool
	// endTold says StateEnded has been delivered to notify.
	endTold bool
	// awayKbps is what this stream takes of the upload speed, 0 at home. See away.go.
	awayKbps int
	// uploadHeld says the upload speed lowered the quality this stream was asked for.
	uploadHeld bool
	// docRevision is the capability document digest active when the current plan was made.
	docRevision string
	// generationAt and generationBytes track the current generation's age and media bytes
	// served, for guarding legacy clients that omit failure.generation.
	generationAt    time.Time
	generationBytes int64
	// Start bookkeeping for pre-ready escalation and idempotency cleanup.
	startKey       startKey
	hasStartKey    bool
	startCaller    Caller
	startReplanned bool
	startErr       error
	// endedReported tracks that the client reported StateEnded (natural EOF) so the
	// session transitions out of "playing" and stale pre-seek/pre-EOF reports cannot
	// regress position_ms back to a resume point.
	endedReported   bool
	endedReportedAt time.Time
	// transientFailures holds in-memory route exclusions from transient hardware decoder
	// timeouts and the server's own faults during this session, so the active session can fall
	// back immediately without persisting a strike to playback_route_failures.
	transientFailures []db.RouteFailure
	// earlyFailure is a failure reported for a stream this session does not play, or not yet:
	// a new stream can fail before it is stored here. See takeEarlyFailureLocked.
	earlyFailure *Stream
	// pendingReplace counts concurrent same-device starts that have not yet admitted their
	// stream and will end this session once they do.
	pendingReplace int
}

type startKey struct {
	userID, profileID, signInID int64
	key                         string
}

type startRecord struct {
	hash      string
	sessionID string
	at        time.Time
	// done is closed once the first request with this key has made its session, or failed.
	done chan struct{}
}

// Service holds every running session.
type Service struct {
	// OtherStreams counts the streams held outside these sessions (live channels watched),
	// other than one sign-in's own: the account's and the server's. They count against the
	// stream limits as titles do. Set once before serving; nil is none.
	OtherStreams func(userID, signInID int64) (account, total int)

	db     *db.DB
	engine atomic.Pointer[enginePair]
	log    atomic.Pointer[slog.Logger]
	now    func() time.Time
	// totals counts the server's lifetime statistics; nil counts nothing. See totals.go.
	totals Counter
	// settings are the owner's settings, for the limits away from home. See away.go.
	settings *settings.Settings
	// refusals are the times of the starts lately refused for the upload speed. See away.go.
	refusals []time.Time

	mu       sync.Mutex
	sessions map[string]*session
	// grants finds a session by the grant in its media addresses: one is looked up for every
	// piece of a film that is sent, however many people are playing something.
	grants  map[string]*session
	starts  map[startKey]*startRecord
	started int64
	// accessChecked is when running sessions were last checked against what may be seen.
	accessChecked time.Time
	// changed is told, under the lock, when a session starts, ends, is paused or played, or
	// is sent a command, so the account's other devices can read it again.
	changed func(userID int64, sessionID string)
	notify  func(event string, sess Session)
}

// OnChange sets the function told when one of an account's sessions starts, ends, pauses,
// plays or is sent a command. It is called with the service's lock held and must return at
// once.
func (s *Service) OnChange(fn func(userID int64, sessionID string)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.changed = fn
}

func (s *Service) changedLocked(sess *session) {
	if s.changed != nil {
		s.changed(sess.UserID, sess.ID)
	}
}

// Session returns any running or recently ended session of an account, for another of its
// devices to look at or control.
func (s *Service) Session(id string, userID int64) (Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.sessions[id]
	if sess == nil || sess.UserID != userID {
		return Session{}, db.ErrNotFound
	}
	return sess.Session, nil
}

// Furthest is the furthest position a running or recently ended session of the account
// reached, when the server still has it: a final position sent with its progress token then
// knows how far the playing really went.
func (s *Service) Furthest(id string, userID int64) (int64, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.sessions[id]
	if sess == nil || sess.UserID != userID {
		return 0, false
	}
	return max(sess.furthestMs, sess.OpenedAtMs+sess.playedMs), true
}

// SendCommand gives a running session a command from another of the account's devices. Its
// device hears of it on its change feed, does it, and reports as usual.
// A command sent again with the same key is not given again: a repeated "next" skips once.
func (s *Service) SendCommand(id string, userID int64, cmd Command, key string) (Session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.sessions[id]
	switch {
	case sess == nil || sess.UserID != userID:
		return Session{}, db.ErrNotFound
	case sess.State == StateEnded:
		return Session{}, ErrEnded
	case key != "" && sess.Command != nil && sess.Command.key == key && sess.Command.From == cmd.From:
		return sess.Session, nil
	}
	cmd.ID, cmd.At, cmd.key = db.NewID("cmd"), s.now(), key
	sess.Command = &cmd
	s.changedLocked(sess)
	return sess.Session, nil
}

// New returns the session service. Run must be started for leases and progress to be kept.
// now is the server's clock.
func New(d *db.DB, planner Planner, streams Streams, log *slog.Logger, now func() time.Time) *Service {
	s := &Service{db: d, now: now,
		sessions: map[string]*session{}, grants: map[string]*session{}, starts: map[startKey]*startRecord{}}
	s.SetLog(log)
	s.SetEngine(planner, streams)
	d.WatchSessions(s.signInsChanged)
	return s
}

// SetLog replaces the logger safely while background loops may read it.
func (s *Service) SetLog(log *slog.Logger) { s.log.Store(log) }

func (s *Service) logger() *slog.Logger { return s.log.Load() }

// Run saves progress in batches and ends sessions whose device went quiet, until ctx ends.
// Then it saves what is left, so a clean shutdown loses nothing.
func (s *Service) Run(ctx context.Context) {
	sweep, save := time.NewTicker(sweepEvery), time.NewTicker(saveEvery)
	defer sweep.Stop()
	defer save.Stop()
	for {
		select {
		case <-ctx.Done():
			s.Save(context.Background(), db.User)
			return
		case <-save.C:
			s.Save(ctx, db.Background)
		case <-sweep.C:
			s.Sweep(ctx)
		}
	}
}

func (s *Service) get(id string) *session {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sessions[id]
}

// owned returns the caller's own session: started from this sign-in, for this profile.
// Anyone else's is not found.
func (s *Service) owned(id string, v db.Viewer, signInID int64) (*session, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.sessions[id]
	if sess == nil || sess.UserID != v.UserID || sess.ProfileID != v.ProfileID || sess.SignInID != signInID {
		return nil, db.ErrNotFound
	}
	return sess, nil
}

func (s *Service) snapshot(sess *session) Session {
	s.syncSessionPlan(sess)
	s.mu.Lock()
	defer s.mu.Unlock()
	return sess.Session
}

// Get returns the caller's own session. An ended one can be read for a couple of minutes.
func (s *Service) Get(id string, v db.Viewer, signInID int64) (Session, error) {
	sess, err := s.owned(id, v, signInID)
	if err != nil {
		return Session{}, err
	}
	return s.snapshot(sess), nil
}

// ByGrant returns the running session a media address belongs to.
func (s *Service) ByGrant(grant string) (Session, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.playingLocked(grant)
	if sess == nil {
		return Session{}, false
	}
	return sess.Session, true
}

// playingLocked is ByGrant for a caller that holds the lock.
func (s *Service) playingLocked(grant string) *session {
	if sess := s.grants[grant]; sess != nil && sess.State != StateEnded {
		return sess
	}
	return nil
}

// setStreamLocked gives a session its stream. The addresses of the one before stop being its.
func (s *Service) setStreamLocked(sess *session, stream Stream) {
	delete(s.grants, sess.Stream.Grant)
	sess.Stream = stream
	if stream.Grant != "" {
		s.grants[stream.Grant] = sess
	}
}

func (s *Service) forgetLocked(sess *session) {
	delete(s.sessions, sess.ID)
	delete(s.grants, sess.Stream.Grant)
}

// AccountSessions lists what an account is playing now, on every device and profile,
// oldest first.
func (s *Service) AccountSessions(userID int64) []Session {
	return s.list(func(sess *session) bool { return sess.UserID == userID })
}

// All lists every running session, for the owner's Now playing.
func (s *Service) All() []Session { return s.list(func(*session) bool { return true }) }

func (s *Service) list(want func(*session) bool) []Session {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Session
	for _, sess := range s.sessions {
		if sess.State != StateEnded && want(sess) {
			out = append(out, sess.Session)
		}
	}
	sortSessions(out)
	return out
}

func sortSessions(list []Session) {
	slices.SortFunc(list, func(a, b Session) int { return cmp.Compare(a.order, b.order) })
}

// Report is what a device says about its playback: at least every ReportEvery, and at once
// on pause and seek.
type Report struct {
	// State is playing, paused, buffering, ended or error.
	State      string
	PositionMs int64
	// PlayedMs is how long the title has actually played in this session: not paused, not
	// buffering, not scaled by speed.
	PlayedMs int64
}

// Report takes the latest word from a session's device, renews its lease and returns the
// session. The latest sample wins; it is saved with the next batch, or at once when the
// device paused, finished or jumped.
func (s *Service) Report(ctx context.Context, id string, v db.Viewer, signInID int64, r Report) (Session, error) {
	sess, err := s.owned(id, v, signInID)
	if err != nil {
		return Session{}, err
	}
	s.syncSessionPlan(sess)
	now := s.now()
	s.mu.Lock()
	if sess.State == StateEnded {
		s.mu.Unlock()
		return Session{}, ErrEnded
	}
	if r.State == StateError {
		// Persist the last known valid position without extending the lease, and transition
		// out of playing so an abandoned error screen cannot hold stream limits or transcoders.
		if !sess.BufferingSince.IsZero() {
			sess.BufferingSince = time.Time{}
		}
		wasPlaying := sess.State != StatePaused
		s.setStateLocked(sess, StatePaused, now)
		if wasPlaying {
			s.changedLocked(sess)
		}
		pos := r.PositionMs
		if pos <= 0 && sess.PositionMs > 0 {
			pos = sess.PositionMs
		}
		if pos > 0 || r.PlayedMs > sess.playedMs {
			s.sampleLocked(sess, pos, r.PlayedMs, now)
		}
		out := sess.Session
		s.mu.Unlock()
		s.Save(ctx, db.User, id)
		return out, nil
	}
	// Guard against out-of-order / stale pre-EOF progress reports arriving within a short
	// race window right after natural EOF (StateEnded) and overwriting the completed position.
	if sess.endedReported && r.State != StateEnded {
		withinGrace := now.Sub(sess.endedReportedAt) < 10*time.Second
		if withinGrace && (r.State != StatePlaying || (r.PositionMs < sess.PositionMs && r.PlayedMs <= sess.playedMs)) {
			sess.LeaseUntil = now.Add(lease)
			out := sess.Session
			s.mu.Unlock()
			return out, nil
		}
		sess.endedReported = false
	}
	// A jump is a position that is not where playing on from the last sample would be.
	expected := sess.PositionMs
	if sess.State == StatePlaying && sess.BufferingSince.IsZero() && !sess.sampleAt.IsZero() {
		expected += now.Sub(sess.sampleAt).Milliseconds()
	}
	jumped := !sess.sampleAt.IsZero() && abs(r.PositionMs-expected) > 2*reportPlaying.Milliseconds()
	state := sess.State
	pos := r.PositionMs
	switch r.State {
	case StatePaused:
		state = StatePaused
	case StateEnded:
		// Transition out of "playing" while the viewer sits on the Finished screen
		// so active-session dashboards do not report a finished session as playing.
		state = StatePaused
		sess.endedReported = true
		sess.endedReportedAt = now
		if pos <= 0 && sess.PositionMs > 0 {
			pos = sess.PositionMs
		}
	case StatePlaying:
		state = StatePlaying
	}
	edge := jumped || state != sess.State || r.State == StateEnded
	buffering := r.State == StateBuffering
	if buffering != !sess.BufferingSince.IsZero() {
		// Now playing follows it without a refresh, as it follows playing and paused.
		sess.BufferingSince = time.Time{}
		if buffering {
			sess.BufferingSince = now
		}
		s.changedLocked(sess)
	} else if state != sess.State {
		s.changedLocked(sess)
	}
	s.setStateLocked(sess, state, now)
	s.sampleLocked(sess, pos, r.PlayedMs, now)
	sess.LeaseUntil = now.Add(lease)
	out := sess.Session
	s.mu.Unlock()
	if edge {
		s.Save(ctx, db.User, id)
	}
	return out, nil
}

func abs(n int64) int64 {
	if n < 0 {
		return -n
	}
	return n
}

func (s *Service) setStateLocked(sess *session, state string, now time.Time) {
	if state == StatePaused && sess.State != StatePaused {
		sess.pausedSince = now
	}
	was := sess.State
	sess.State = state
	switch {
	case state == StatePaused && was == StatePlaying:
		s.tell(StatePaused, sess)
	case state == StatePlaying && was == StatePaused:
		s.tell("resumed", sess)
	}
}

// Notify sets who hears that a session started (playing), paused, resumed or ended. fn is
// called with the service locked, so it must not wait for anything.
func (s *Service) Notify(fn func(event string, sess Session)) {
	s.mu.Lock()
	s.notify = fn
	s.mu.Unlock()
}

func (s *Service) tell(event string, sess *session) {
	if s.notify != nil {
		s.notify(event, sess.Session)
	}
}

func (s *Service) sampleLocked(sess *session, positionMs, playedMs int64, now time.Time) {
	sess.PositionMs = max(positionMs, 0)
	sess.furthestMs = max(sess.furthestMs, sess.PositionMs)
	// Played time only grows, and never faster than the clock.
	before := sess.playedMs
	sess.playedMs = min(max(sess.playedMs, playedMs), now.Sub(sess.StartedAt).Milliseconds())
	if s.totals != nil && sess.playedMs > before {
		s.totals.Add("played_ms"+split(&sess.Session), sess.playedMs-before)
	}
	if sess.playedMs >= db.PlayedOne {
		s.countLocked(sess)
	}
	sess.sampleAt, sess.dirty = now, true
}

// countLocked counts a play, and who played it, in the day's totals at the moment Play history
// lists it: once it has played a second, or when a save finds it finished. A start that never
// plays is recorded in neither, keeping Dashboard play totals and Play history consistent.
func (s *Service) countLocked(sess *session) {
	if s.totals == nil || sess.counted {
		return
	}
	sess.counted = true
	s.totals.Add("plays"+split(&sess.Session), 1)
	s.totals.Person(sess.UserID)
}

// Save writes the progress that has not been saved yet: of the named sessions, or of all.
func (s *Service) Save(ctx context.Context, p db.Priority, only ...string) {
	s.mu.Lock()
	var batch []db.Progress
	var owners []*session
	add := func(sess *session) {
		if sess == nil || !sess.dirty {
			return
		}
		sess.dirty = false
		owners = append(owners, sess)
		batch = append(batch, db.Progress{Viewer: sess.Viewer(), ItemID: sess.Item.PublicID, DeviceID: sess.Device.ID,
			PlayID: sess.ID, PositionMS: sess.PositionMs, At: sess.sampleAt, WatchedMS: sess.playedMs,
			Opening: &db.Opening{FromMS: sess.OpenedAtMs, FurthestMS: max(sess.furthestMs, sess.OpenedAtMs+sess.playedMs),
				StartedAtMS: sess.StartedAt.UnixMilli(), Exact: true},
			Away: sess.Network != NetworkLocal, Delivery: db.ParsePlayDelivery(sess.Plan.Route), OwnerOnly: sess.Channel != nil})
	}
	if len(only) > 0 {
		for _, id := range only {
			add(s.sessions[id])
		}
	} else {
		for _, sess := range s.sessions {
			add(sess)
		}
	}
	s.mu.Unlock()
	if len(batch) == 0 {
		return
	}
	finished, err := s.db.SaveProgress(context.WithoutCancel(ctx), p, batch)
	var newlyCompleted []Session
	s.mu.Lock()
	for i, done := range finished {
		if done {
			s.countLocked(owners[i])
			if !owners[i].Completed {
				owners[i].Completed = true
				newlyCompleted = append(newlyCompleted, owners[i].Session)
			}
		}
	}
	notify := s.notify
	s.mu.Unlock()
	if notify != nil {
		for _, completed := range newlyCompleted {
			notify("completed", completed)
		}
	}
	if err != nil {
		s.logger().Error("saving playback progress failed", "error", err)
		s.mu.Lock()
		for _, sess := range owners {
			sess.dirty = true
		}
		s.mu.Unlock()
	}
}

// Stop ends a session from its own device, or from another of the account's devices (the
// stream limit screen lists them to be stopped). positionMs, when not nil, is the final
// position, and is taken only from the device that was playing: a stop from any other device
// ends the stream and saves nothing that device sent, so the session keeps the last place
// its own device reported, and the session says another device stopped it. Stopping a session
// that is unknown or already over succeeds.
func (s *Service) Stop(ctx context.Context, id string, userID, signInID int64, positionMs *int64) {
	s.mu.Lock()
	sess := s.sessions[id]
	if sess == nil || sess.UserID != userID || sess.State == StateEnded {
		s.mu.Unlock()
		return
	}
	playing, own := sess.Device.ID, sess.SignInID == signInID
	s.mu.Unlock()
	if !own && positionMs != nil {
		// A new sign-in on the device that is playing is still that device.
		device, err := s.db.SessionDevice(ctx, signInID)
		own = err == nil && device.ID == playing
	}
	s.mu.Lock()
	if sess.State == StateEnded {
		s.mu.Unlock()
		return
	}
	reason := EndStopped
	if !own {
		reason = EndStoppedElsewhere
	}
	if own && positionMs != nil {
		pos := *positionMs
		now := s.now()
		if sess.endedReported && now.Sub(sess.endedReportedAt) < 10*time.Second && pos < sess.PositionMs {
			pos = sess.PositionMs
		}
		s.sampleLocked(sess, pos, sess.playedMs, now)
	}
	s.endLocked(sess, reason, "")
	s.mu.Unlock()
	s.finish(ctx, sess)
}

// Terminate ends any session with a message for its viewer: the owner or an administrator
// stopped it.
func (s *Service) Terminate(ctx context.Context, id, message string) {
	s.end(ctx, id, EndTerminated, message)
}

// RevokeAccess ends a session because its viewer may no longer see the title.
func (s *Service) RevokeAccess(ctx context.Context, id string) {
	s.end(ctx, id, EndAccess, "")
}

func (s *Service) end(ctx context.Context, id, reason, message string) {
	s.endWithCode(ctx, id, reason, "", message)
}

func (s *Service) endWithCode(ctx context.Context, id, reason, code, message string) {
	s.mu.Lock()
	sess := s.sessions[id]
	if sess == nil || sess.State == StateEnded {
		s.mu.Unlock()
		return
	}
	s.endLockedWithCode(sess, reason, code, message)
	s.mu.Unlock()
	s.finish(ctx, sess)
}

// endLocked marks a session over. From here it no longer counts as a stream and its device's
// reports are refused. finish must follow, outside the lock.
func (s *Service) endLocked(sess *session, reason, message string) {
	s.endLockedWithCode(sess, reason, "", message)
}

func (s *Service) endLockedWithCode(sess *session, reason, code, message string) {
	sess.State, sess.End, sess.endedAt = StateEnded, &End{Reason: reason, Code: code, Message: message}, s.now()
	s.changedLocked(sess)
	switch reason {
	case EndFailed, EndTerminated, EndLeaseExpired:
		slog.Warn("playback session ended", "session_id", sess.ID, "reason", reason, "code", code, "generation", sess.Generation, "item_id", sess.Item.PublicID)
	default:
		slog.Info("playback session ended", "session_id", sess.ID, "reason", reason, "generation", sess.Generation, "item_id", sess.Item.PublicID)
	}
}

// tellEnded delivers StateEnded once, after final progress has been saved so Completed is accurate.
func (s *Service) tellEnded(sess *session) {
	s.mu.Lock()
	if sess.endTold {
		s.mu.Unlock()
		return
	}
	sess.endTold = true
	snap, notify := sess.Session, s.notify
	s.mu.Unlock()
	if notify != nil {
		notify(StateEnded, snap)
	}
}

// finish saves an ended session's last position and stops its stream, whose addresses stop
// working. It waits for a change still in flight, so no stream is left behind.
func (s *Service) finish(ctx context.Context, sess *session) {
	s.Save(ctx, db.User, sess.ID)
	s.tellEnded(sess)
	sess.op.Lock()
	s.Streams().Stop(sess.ID)
	sess.op.Unlock()
}

// Sweep ends sessions whose device went quiet and paused video the owner does not keep, and
// forgets ended sessions and old start keys.
func (s *Service) Sweep(ctx context.Context) {
	now := s.now()
	pausedLimit := time.Duration(0)
	s.mu.Lock()
	var over []*session
	anyPausedVideo := false
	for _, sess := range s.sessions {
		switch {
		case sess.State == StateEnded:
			if now.Sub(sess.endedAt) > endedKept {
				s.forgetLocked(sess)
			}
		case now.After(sess.LeaseUntil):
			s.endLocked(sess, EndLeaseExpired, "")
			over = append(over, sess)
		case sess.State == StatePaused && sess.Video():
			anyPausedVideo = true
		}
	}
	for key, rec := range s.starts {
		if now.Sub(rec.at) > startsKept {
			delete(s.starts, key)
		}
	}
	s.mu.Unlock()
	if anyPausedVideo {
		if limits, err := s.Limits(ctx); err == nil {
			pausedLimit = time.Duration(limits.EndPausedVideoAfterMs) * time.Millisecond
		}
	}
	if pausedLimit > 0 {
		s.mu.Lock()
		for _, sess := range s.sessions {
			if sess.State == StatePaused && sess.Video() && now.Sub(sess.pausedSince) > pausedLimit {
				s.endLocked(sess, EndPausedTooLong, "")
				over = append(over, sess)
			}
		}
		s.mu.Unlock()
	}
	for _, sess := range over {
		s.finish(ctx, sess)
	}
	s.recheckAccess(ctx, now)
}

// accessEvery is how often running sessions are checked against what their profile may see.
// A sign-in's access changing is acted on at once; this catches a title that became hidden
// some other way (the owner gave it a label the profile has blocked), and a check that failed.
const accessEvery = time.Minute

func (s *Service) recheckAccess(ctx context.Context, now time.Time) {
	s.mu.Lock()
	due := now.Sub(s.accessChecked) >= accessEvery
	var running []Session
	if due {
		s.accessChecked = now
		for _, sess := range s.sessions {
			if sess.State != StateEnded {
				running = append(running, sess.Session)
			}
		}
	}
	s.mu.Unlock()
	for _, sess := range running {
		if ok, err := s.db.Visible(ctx, sess.Viewer(), sess.Item.ID); err == nil && !ok {
			s.end(ctx, sess.ID, EndAccess, "")
		}
	}
}

// signInsChanged is called by the database straight after a commit that ended sign-ins or
// changed what some may see. Sessions of an ended sign-in are over before it returns; the
// streams are stopped, and the others checked, off the writer.
func (s *Service) signInsChanged(ended, changed []int64) {
	in := func(list []int64, id int64) bool {
		for _, v := range list {
			if v == id {
				return true
			}
		}
		return false
	}
	var stop, check []*session
	s.mu.Lock()
	for _, sess := range s.sessions {
		switch {
		case sess.State == StateEnded:
		case in(ended, sess.SignInID):
			s.endLocked(sess, EndSignedOut, "")
			stop = append(stop, sess)
		case in(changed, sess.SignInID):
			check = append(check, sess)
		}
	}
	s.mu.Unlock()
	if len(stop)+len(check) == 0 {
		return
	}
	go func() {
		ctx := context.Background()
		for _, sess := range stop {
			s.finish(ctx, sess)
		}
		for _, sess := range check {
			ok, err := s.db.Visible(ctx, sess.Viewer(), sess.Item.ID)
			switch {
			case err != nil:
				// The check could not be made: the next sweep makes it again.
				s.mu.Lock()
				s.accessChecked = time.Time{}
				s.mu.Unlock()
			case !ok:
				s.end(ctx, sess.ID, EndAccess, "")
			}
		}
	}()
}
