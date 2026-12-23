// Package livefeed tells apps about things that live only in memory: a device being asked to
// play, what a device is playing, a group changing. The change feed (GET /v1/events) merges
// these in beside the changes it reads from the database.
//
// Like the database's changes, an event only says "this changed, read it again". Unlike them,
// nothing here is kept for long: an event is kept fifteen minutes, and a reader who was away
// longer than that, or whose cursor is from before a restart, is told to read everything
// again. That is the whole promise across a reconnect.
package livefeed

import (
	"cmp"
	"slices"
	"sync"
	"time"
)

// Topics of the events this package carries.
const (
	// TopicActivity: a stream or task in the owner's activity read changed; owner account only.
	TopicActivity = "activity"
	// TopicReceiver: a request to one of the account's devices was made or answered, or the
	// account's devices open to playback changed. ID is the request, or empty.
	TopicReceiver = "receiver"
	// TopicPlayback: one of the account's devices started, changed or stopped playing, or was
	// sent a command from another device. ID is the playback session.
	TopicPlayback = "playback"
	// TopicGroup: a Watch Together group this profile is in changed or ended. ID is the group.
	TopicGroup = "group"
)

// Ops of an event.
const (
	OpUpdated = "updated"
	OpDeleted = "deleted"
)

// Event is one thing to read again.
type Event struct {
	Seq   int64
	Topic string
	Op    string
	ID    string
}

const (
	// keep is how long an event is kept for a reader that has not looked yet. A fifteen-minute
	// window covers routine mobile/desktop backgrounding without forcing a full resync.
	keep = 15 * time.Minute
	// perRing is the most events kept for one account or one profile. A reader that missed
	// more than this reads everything again.
	perRing = 256
)

type ring struct {
	events []Event
	// dropped is the newest event let go because the ring was full.
	dropped int64
}

// Publisher keeps the recent events of each account and each profile. It is safe for
// concurrent use and its size is bounded by the accounts and profiles that had an event in
// the last fifteen minutes, with at most perRing events retained per ring.
type Publisher struct {
	now func() time.Time

	mu       sync.Mutex
	start    int64
	seq      int64
	accounts map[int64]*ring
	profiles map[int64]*ring
	swept    time.Time
	// waiting are the readers' channels, by whom they read for: each is closed by the next
	// event for that account or profile and by no other.
	waiting map[waiter]chan struct{}
}

// New returns a publisher. now is the server's clock.
func New(now func() time.Time) *Publisher {
	p := &Publisher{now: now, accounts: map[int64]*ring{}, profiles: map[int64]*ring{}, waiting: map[waiter]chan struct{}{}}
	p.start = p.next()
	return p
}

// waiter names an account or a profile whose next event somebody waits for.
type waiter struct {
	profile bool
	id      int64
}

// Next returns two channels: one closes at the next event for the account, the other at the
// next for the profile. Call it before After so no publish between reading and waiting can be
// missed.
func (p *Publisher) Next(userID, profileID int64) (account, profile <-chan struct{}) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.nextLocked(waiter{id: userID}), p.nextLocked(waiter{profile: true, id: profileID})
}

func (p *Publisher) nextLocked(w waiter) <-chan struct{} {
	ch := p.waiting[w]
	if ch == nil {
		ch = make(chan struct{})
		p.waiting[w] = ch
	}
	return ch
}

func (p *Publisher) wakeLocked(w waiter) {
	if ch := p.waiting[w]; ch != nil {
		close(ch)
		delete(p.waiting, w)
	}
}

// next is a new sequence number. Numbers are microseconds of the clock, so a cursor says when
// it was made, and they always grow within one run of the server.
func (p *Publisher) next() int64 {
	p.seq = max(p.seq+1, p.now().UnixMicro())
	return p.seq
}

// ToAccount tells every device and profile of an account.
func (p *Publisher) ToAccount(userID int64, topic, op, id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.publishLocked(p.accounts, userID, topic, op, id)
	p.wakeLocked(waiter{id: userID})
}

// ToProfile tells one profile, on every device it is open on.
func (p *Publisher) ToProfile(profileID int64, topic, op, id string) {
	p.ToProfiles([]int64{profileID}, topic, op, id)
}

// ToProfiles tells each of several profiles the same thing once.
func (p *Publisher) ToProfiles(profileIDs []int64, topic, op, id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for n, profileID := range profileIDs {
		if slices.Contains(profileIDs[:n], profileID) {
			continue
		}
		p.publishLocked(p.profiles, profileID, topic, op, id)
		p.wakeLocked(waiter{profile: true, id: profileID})
	}
}

func (p *Publisher) publishLocked(rings map[int64]*ring, key int64, topic, op, id string) {
	r := rings[key]
	if r == nil {
		r = &ring{}
		rings[key] = r
	}
	ev := Event{Seq: p.next(), Topic: topic, Op: op, ID: id}
	if len(r.events) == perRing {
		r.dropped = r.events[0].Seq
		copy(r.events, r.events[1:])
		r.events[perRing-1] = ev
	} else {
		r.events = append(r.events, ev)
	}
	p.sweepLocked()
}

// sweepLocked lets go of rings whose newest event is older than keep, at most every so often.
func (p *Publisher) sweepLocked() {
	now := p.now()
	if now.Sub(p.swept) < keep/4 {
		return
	}
	p.swept = now
	oldest := now.Add(-keep).UnixMicro()
	for _, rings := range []map[int64]*ring{p.accounts, p.profiles} {
		for key, r := range rings {
			if r.events[len(r.events)-1].Seq < oldest {
				delete(rings, key)
			}
		}
	}
}

// Now is the cursor of a reader that starts from now.
func (p *Publisher) Now() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.next()
}

// After returns what an account's profile should hear after a cursor, oldest first, and the
// cursor to ask from next. Lost is true when the reader may have missed something: its cursor
// is from before this run, older than events are kept, or older than an event let go. It
// should then read everything again.
func (p *Publisher) After(userID, profileID, cursor int64) (events []Event, next int64, lost bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	next = p.next()
	if cursor < p.start || cursor < p.now().Add(-keep).UnixMicro() || cursor > next {
		return nil, next, true
	}
	for _, r := range []*ring{p.accounts[userID], p.profiles[profileID]} {
		if r == nil {
			continue
		}
		if r.dropped > cursor {
			return nil, next, true
		}
		for _, e := range r.events {
			if e.Seq > cursor {
				events = append(events, e)
			}
		}
	}
	// The two rings are each in order; together they are put in order.
	slices.SortFunc(events, func(a, b Event) int { return cmp.Compare(a.Seq, b.Seq) })
	return events, next, false
}
