package livefeed

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestKeepWindowIsFifteenMinutes(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	p := New(func() time.Time { return now })
	start := p.Now()

	now = now.Add(time.Second)
	p.ToAccount(1, TopicPlayback, OpUpdated, "ses_1")
	now = now.Add(time.Second)
	p.ToProfile(2, TopicGroup, OpUpdated, "grp_1")

	// After 10 minutes (far past the old 2m limit, within 15m), replay succeeds without resync.
	now = now.Add(10 * time.Minute)
	events, next, lost := p.After(1, 2, start)
	if lost {
		t.Fatalf("cursor 10m old reported lost; want replay within 15m window")
	}
	if len(events) != 2 || events[0].ID != "ses_1" || events[1].ID != "grp_1" || next <= events[1].Seq {
		t.Fatalf("unexpected replayed events: %+v next=%d", events, next)
	}

	// Just before 15 minutes from start cursor, replay still succeeds.
	now = time.Date(2026, 12, 1, 12, 14, 59, 0, time.UTC)
	events, _, lost = p.After(1, 2, start)
	if lost || len(events) != 2 {
		t.Fatalf("cursor at 14m59s: lost=%v len=%d, want lost=false len=2", lost, len(events))
	}

	// Past 15 minutes, cursor expires and signals resync.
	now = time.Date(2026, 12, 1, 12, 15, 1, 0, time.UTC)
	events, _, lost = p.After(1, 2, start)
	if !lost || len(events) != 0 {
		t.Fatalf("cursor at 15m01s: lost=%v len=%d, want lost=true len=0", lost, len(events))
	}
}

func TestRingCapBoundsMemoryAndSignalsEviction(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	p := New(func() time.Time { return now })
	beforeBurst := p.Now()

	var midCursor int64
	total := perRing + 100
	for i := range total {
		now = now.Add(10 * time.Millisecond)
		p.ToAccount(7, TopicActivity, OpUpdated, fmt.Sprintf("evt_%d", i))
		if i == total-10 {
			midCursor = p.Now()
		}
	}

	p.mu.Lock()
	ringLen := len(p.accounts[7].events)
	ringCap := cap(p.accounts[7].events)
	p.mu.Unlock()
	if ringLen != perRing || ringCap > perRing*2 {
		t.Fatalf("ring size unbounded: len=%d cap=%d perRing=%d", ringLen, ringCap, perRing)
	}

	// Old cursor evicted by ring cap gracefully reports lost=true.
	if events, _, lost := p.After(7, 0, beforeBurst); !lost || len(events) != 0 {
		t.Fatalf("evicted cursor: lost=%v len=%d, want lost=true", lost, len(events))
	}

	// Recent cursor still inside the bounded ring replays cleanly.
	events, _, lost := p.After(7, 0, midCursor)
	if lost || len(events) != 9 {
		t.Fatalf("recent cursor after burst: lost=%v len=%d, want lost=false len=9", lost, len(events))
	}
	if events[0].ID != fmt.Sprintf("evt_%d", total-9) || events[8].ID != fmt.Sprintf("evt_%d", total-1) {
		t.Fatalf("unexpected tail events: first=%+v last=%+v", events[0], events[len(events)-1])
	}
}

func TestSweepDropsExpiredRingsAndConcurrentSafe(t *testing.T) {
	var mu sync.Mutex
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	p := New(clock)
	p.ToAccount(1, TopicActivity, OpUpdated, "old")

	mu.Lock()
	now = now.Add(16 * time.Minute)
	mu.Unlock()
	p.ToAccount(2, TopicActivity, OpUpdated, "fresh")

	p.mu.Lock()
	_, oldKept := p.accounts[1]
	_, freshKept := p.accounts[2]
	p.mu.Unlock()
	if oldKept || !freshKept {
		t.Fatalf("sweep state: oldKept=%v freshKept=%v, want false true", oldKept, freshKept)
	}

	// Concurrent publishes and reads under -race.
	var wg sync.WaitGroup
	cursor := p.Now()
	for g := range 4 {
		wg.Go(func() {
			for i := range 80 {
				p.ToAccount(int64(g+10), TopicPlayback, OpUpdated, fmt.Sprintf("s_%d_%d", g, i))
				p.ToProfile(int64(g+10), TopicGroup, OpUpdated, fmt.Sprintf("g_%d_%d", g, i))
				_, _, _ = p.After(int64(g+10), int64(g+10), cursor)
				_, _ = p.Next(int64(g+10), int64(g+10))
			}
		})
	}
	wg.Wait()
}
