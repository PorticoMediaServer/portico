package live

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// Viewing is one device watching a source's channel. It is running state: a restart ends it
// and the app joins the channel again at live.
type Viewing struct {
	ID        string
	UserID    int64
	ProfileID int64
	SignInID  int64
	// Stamp and KeyID carry the credential that started this viewing so revocation,
	// profile changes, and key revocation take effect immediately on stream requests
	// and periodic rechecks.
	Stamp     db.TokenStamp
	KeyID     int64
	ChannelID string
	Grant     string // the stream's address is named by it, and it is the permission to read it
	Input     *Input
	done      chan struct{}
	use       *Use
	Paused    bool
	Lease     time.Time
	// Away is a viewer outside the home networks; Name is the device's name; StartedAt is
	// when it tuned in. For the owner's Now playing.
	Away      bool
	Name      string
	StartedAt time.Time
	// CountdownTo, when set, is when this stream stops so a recording can take its tuner, and
	// CountdownReason says so in a sentence.
	CountdownTo     time.Time
	CountdownReason string
	// Play is how the device plays the channel when it cannot take the source's own stream:
	// nil for the source's MPEG-TS as it is.
	Play *Play
	// Generation counts the presentations this viewing has had (starts at 1, bumped on fallback).
	Generation int
	// Network is local, remote, or cellular as negotiated at tune time.
	Network string
	// Floor is how far back this viewing was allowed to read when it began. A tighter limit
	// that moves the allowed start past it ends the viewing.
	Floor time.Time
	// ExcludedRoutes are routes/strategies that already failed on this viewing.
	ExcludedRoutes []string
}

// Play is HLS made for one device from a channel's shared input, for a device that cannot
// play the source's MPEG-TS as it is (package mediaengine makes it).
type Play struct {
	// Route is repackaged (the source's picture and sound, in HLS) or converted.
	Route string
	// Strategy is the internal delivery rung (repackaged, audio_converted, video_converted, safe_fallback).
	Strategy string
	// Engine is the device's player that plays it; Container is mpegts_hls or fmp4_hls.
	Engine, Container string
}

// Conversion is a device starting to watch a channel, for the media engine to decide how it
// plays it: the source's MPEG-TS as it is, or HLS made for the device (a Play).
type Conversion struct {
	// SessionID is the viewing the HLS belongs to.
	SessionID string
	// Input is the channel as this viewer may read it: its floor holds for every run of the
	// conversion, whether it starts, seeks or carries on after a failure.
	Input ViewingInput
	// Capabilities is the document the device last published; nil plans for a device that
	// plays only the most widely supported formats.
	Capabilities json.RawMessage
	// Preferences are the profile's and the device's settings, key to JSON value.
	Preferences map[string]string
	// Network is local, remote or cellular.
	Network string
	// ExcludedRoutes lists routes/strategies already reported broken for this live viewing.
	ExcludedRoutes []string
	// FailureCode is the latest player failure code that triggered fallback re-planning.
	FailureCode string
}

// Viewings holds every live viewing.
type Viewings struct {
	mu      sync.Mutex
	byID    map[string]*Viewing
	byGrant map[string]*Viewing
	now     func() time.Time
	// Ended is told each viewing that ends, however it ends, so what was made for it stops
	// too. Set it before the viewings are used.
	Ended func(id string)
	// Check revalidates the programme and the selected profile between live reports.
	Check func(context.Context, Viewing) (bool, error)
	// stopped are the viewings the owner or an administrator stopped, kept a while so their
	// device is told why when it next reports.
	stopped map[string]stoppedViewing
	// held are places taken for viewings still tuning: they count as streams until the
	// viewing starts or the tune fails.
	held map[string]heldPlace
}

// Lease is how long a viewing lives without a report from its device; it reports every
// ten seconds.
const (
	Lease       = time.Minute
	ReportEvery = 10 * time.Second
)

// NewViewings makes the registry.
func NewViewings(now func() time.Time) *Viewings {
	return &Viewings{byID: map[string]*Viewing{}, byGrant: map[string]*Viewing{}, now: now, stopped: map[string]stoppedViewing{}, held: map[string]heldPlace{}}
}

func token(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// IsLive says whether a playback session id names a live viewing.
func IsLive(id string) bool { return strings.HasPrefix(id, "lvs_") }

// StopDevice ends what one sign-in is watching live, before it tunes something else: changing
// channel gives its tuner back first, so a device can change channel on a source whose tuners
// are all in use, one of them by the device itself.
func (v *Viewings) StopDevice(userID, signInID int64) {
	v.mu.Lock()
	var mine []*Viewing
	for _, other := range v.byID {
		if other.UserID == userID && other.SignInID == signInID {
			mine = append(mine, other)
		}
	}
	v.mu.Unlock()
	for _, w := range mine {
		v.Stop(w.ID, userID)
	}
}

// Start records a viewing of an input the caller has already tuned with use, in the place
// held (Hold) for it, if any, and returns a snapshot of the registered viewing.
func (v *Viewings) Start(userID, profileID, signInID int64, channelID string, in *Input, use *Use, held string) Viewing {
	return v.StartWithAuth(userID, profileID, signInID, db.TokenStamp{}, 0, channelID, in, use, held)
}

// StartWithAuth records a viewing with its authorizing session stamp and API key id set
// atomically before it becomes visible to concurrent lookups and rechecks.
func (v *Viewings) StartWithAuth(userID, profileID, signInID int64, stamp db.TokenStamp, keyID int64, channelID string, in *Input, use *Use, held string) Viewing {
	v.mu.Lock()
	delete(v.held, held)
	w := &Viewing{ID: "lvs_" + token(10), UserID: userID, ProfileID: profileID, SignInID: signInID, Stamp: stamp, KeyID: keyID,
		ChannelID: channelID, Grant: token(24), Input: in, done: make(chan struct{}), use: use, Lease: v.now().Add(Lease),
		Away: use.Away, Name: use.Name, StartedAt: v.now(), Generation: 1}
	v.byID[w.ID], v.byGrant[w.Grant] = w, w
	snap := *w
	v.mu.Unlock()
	return snap
}

// Get answers a viewing of the account, or false.
func (v *Viewings) Get(id string, userID int64) (Viewing, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	w := v.byID[id]
	if w == nil || w.UserID != userID {
		return Viewing{}, false
	}
	return *w, true
}

// Report keeps a viewing alive and records whether it is paused.
func (v *Viewings) Report(id string, userID int64, paused bool) (Viewing, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	w := v.byID[id]
	if w == nil || w.UserID != userID {
		return Viewing{}, false
	}
	w.Lease, w.Paused = v.now().Add(Lease), paused
	return *w, true
}

// ByGrant finds the viewing a stream address belongs to.
func (v *Viewings) ByGrant(grant string) (Viewing, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	w := v.byGrant[grant]
	if w == nil {
		return Viewing{}, false
	}
	return *w, true
}

// Stop ends a viewing, letting go of its input. Stopping one that is gone succeeds.
func (v *Viewings) Stop(id string, userID int64) {
	v.mu.Lock()
	w := v.byID[id]
	if w == nil || w.UserID != userID {
		v.mu.Unlock()
		return
	}
	delete(v.byID, id)
	delete(v.byGrant, w.Grant)
	if w.done != nil {
		close(w.done)
	}
	v.mu.Unlock()
	if v.Ended != nil {
		v.Ended(id)
	}
	w.Input.Leave(w.use)
}

// SetAuth records the session stamp and API key id that authorized this viewing.
func (v *Viewings) SetAuth(id string, stamp db.TokenStamp, keyID int64) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if w := v.byID[id]; w != nil {
		w.Stamp, w.KeyID = stamp, keyID
	}
}

// SignInsChanged is called by the database straight after a commit that ended sign-ins or
// changed what some may see (role, profile, access). Viewings of ended sign-ins have their
// streams closed synchronously before returning; cleanup and rechecks run off the writer.
func (v *Viewings) SignInsChanged(ended, changed []int64) {
	var stop []*Viewing
	var check []Viewing
	v.mu.Lock()
	for id, w := range v.byID {
		if w.SignInID == 0 {
			continue
		}
		switch {
		case slices.Contains(ended, w.SignInID):
			delete(v.byID, id)
			delete(v.byGrant, w.Grant)
			if w.done != nil {
				close(w.done)
			}
			stop = append(stop, w)
		case slices.Contains(changed, w.SignInID):
			check = append(check, *w)
		}
	}
	v.mu.Unlock()
	if len(stop)+len(check) == 0 {
		return
	}
	go func() {
		for _, w := range stop {
			if v.Ended != nil {
				v.Ended(w.ID)
			}
			w.Input.Leave(w.use)
		}
		if v.Check == nil {
			return
		}
		ctx := context.Background()
		for _, w := range check {
			if ok, err := v.Check(ctx, w); err == nil && !ok {
				v.Stop(w.ID, w.UserID)
			}
		}
	}()
}

// SetPlay records how a viewing's device plays its channel and returns a snapshot of the
// updated viewing, or false if the viewing already ended (e.g. the device started again).
func (v *Viewings) SetPlay(id string, play *Play) (Viewing, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	w := v.byID[id]
	if w == nil {
		return Viewing{}, false
	}
	w.Play = play
	return *w, true
}

// SetNetwork records the viewing's connection class (local, remote, or cellular) for re-planning.
func (v *Viewings) SetNetwork(id, network string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if w := v.byID[id]; w != nil {
		w.Network = network
	}
}

// SetFloor records how far back the viewing may read, before anything is read for it.
func (v *Viewings) SetFloor(id string, floor time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if w := v.byID[id]; w != nil {
		w.Floor = floor
	}
}

// ApplyFallback atomically swaps a viewing onto a fallback presentation when its generation
// still matches expectedGen, rotates its grant, records the excluded routes, and bumps Generation.
func (v *Viewings) ApplyFallback(id string, userID int64, expectedGen int, excluded []string, play *Play) (Viewing, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	w := v.byID[id]
	if w == nil || w.UserID != userID {
		return Viewing{}, false
	}
	if expectedGen > 0 && w.Generation != expectedGen {
		return *w, false
	}
	delete(v.byGrant, w.Grant)
	w.Grant = token(24)
	v.byGrant[w.Grant] = w
	w.Play = play
	w.ExcludedRoutes = append([]string(nil), excluded...)
	if w.Generation <= 0 {
		w.Generation = 1
	}
	w.Generation++
	w.Lease = v.now().Add(Lease)
	return *w, true
}

// Count is how many live viewings an account has on other sign-ins, and the server
// altogether, for stream limits: the asking device's own is about to be replaced. A key
// (sign-in 0) replaces nothing, so each of its viewings counts.
func (v *Viewings) Count(userID, signInID int64) (account, total int) {
	v.mu.Lock()
	defer v.mu.Unlock()
	for _, w := range v.byID {
		total++
		if w.UserID == userID && (signInID == 0 || w.SignInID != signInID) {
			account++
		}
	}
	return account, total
}

// Run ends viewings whose device stopped reporting, until ctx ends.
func (v *Viewings) Run(ctx context.Context) {
	tick := time.NewTicker(ReportEvery)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		v.mu.Lock()
		var gone []*Viewing
		for _, w := range v.byID {
			if v.now().After(w.Lease) {
				gone = append(gone, w)
			}
		}
		for id, st := range v.stopped {
			if v.now().Sub(st.at) > Lease {
				delete(v.stopped, id)
			}
		}
		v.mu.Unlock()
		for _, w := range gone {
			v.Stop(w.ID, w.UserID)
		}
		v.Recheck(ctx)
	}
}

// SourceInput groups viewings sharing one channel input on a source, ordered oldest first.
type SourceInput struct {
	ChannelID int64
	StartedAt time.Time
	Viewings  []string
}

// OnSource lists the viewings watching a source's channels other than one, for a recording
// that needs one of their tuners. The oldest come first (deterministic by StartedAt, then ID).
func (v *Viewings) OnSource(sourceID, exceptChannel int64) []string {
	v.mu.Lock()
	defer v.mu.Unlock()
	type entry struct {
		id      string
		started time.Time
	}
	var list []entry
	for id, w := range v.byID {
		if w.Input.SourceID == sourceID && w.Input.ChannelID != exceptChannel {
			list = append(list, entry{id: id, started: w.StartedAt})
		}
	}
	slices.SortFunc(list, func(a, b entry) int {
		if c := a.started.Compare(b.started); c != 0 {
			return c
		}
		return cmp.Compare(a.id, b.id)
	})
	out := make([]string, len(list))
	for i, e := range list {
		out[i] = e.id
	}
	return out
}

// InputsOnSource groups viewings on a source (excluding exceptChannel) by their channel
// input, ordered oldest-started input first (tie-breaking by ChannelID).
func (v *Viewings) InputsOnSource(sourceID, exceptChannel int64) []SourceInput {
	v.mu.Lock()
	defer v.mu.Unlock()
	type entry struct {
		id      string
		started time.Time
	}
	byChannel := map[int64][]entry{}
	for id, w := range v.byID {
		if w.Input.SourceID == sourceID && w.Input.ChannelID != exceptChannel {
			byChannel[w.Input.ChannelID] = append(byChannel[w.Input.ChannelID], entry{id: id, started: w.StartedAt})
		}
	}
	out := make([]SourceInput, 0, len(byChannel))
	for chID, entries := range byChannel {
		slices.SortFunc(entries, func(a, b entry) int {
			if c := a.started.Compare(b.started); c != 0 {
				return c
			}
			return cmp.Compare(a.id, b.id)
		})
		ids := make([]string, len(entries))
		for i, e := range entries {
			ids[i] = e.id
		}
		out = append(out, SourceInput{ChannelID: chID, StartedAt: entries[0].started, Viewings: ids})
	}
	slices.SortFunc(out, func(a, b SourceInput) int {
		if c := a.StartedAt.Compare(b.StartedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.ChannelID, b.ChannelID)
	})
	return out
}

// Warn tells a viewing, through its session, that its stream stops at until and why.
func (v *Viewings) Warn(id string, until time.Time, reason string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if w := v.byID[id]; w != nil {
		w.CountdownTo, w.CountdownReason = until, reason
	}
}

// End stops a viewing whatever account it belongs to: the recorder taking its tuner.
func (v *Viewings) End(id string) {
	v.mu.Lock()
	w := v.byID[id]
	v.mu.Unlock()
	if w != nil {
		v.Stop(id, w.UserID)
	}
}

// Done closes when this viewing ends, even if others share its source input.
func (w Viewing) Done() <-chan struct{} { return w.done }

// Recheck ends viewings whose current programme or profile is no longer allowed.
func (v *Viewings) Recheck(ctx context.Context) {
	if v.Check == nil {
		return
	}
	for _, w := range v.All() {
		if ok, err := v.Check(ctx, w); err == nil && !ok {
			v.Stop(w.ID, w.UserID)
		}
	}
}
