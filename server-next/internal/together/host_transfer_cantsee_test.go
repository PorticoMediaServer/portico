package together

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/livefeed"
)

func makeMember(id int64, name string) Member {
	return Member{
		ProfileID: id,
		UserID:    id,
		SignInID:  id,
		Username:  name,
		Name:      name,
	}
}

func TestExplicitHostTransferClearsHostGoneSince(t *testing.T) {
	var mu sync.Mutex
	cur := time.Date(2026, 6, 1, 20, 0, 0, 0, time.UTC)
	now := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return cur
	}
	advance := func(d time.Duration) {
		mu.Lock()
		cur = cur.Add(d)
		mu.Unlock()
	}

	svc := New(livefeed.New(now), now)
	hostA := makeMember(1, "hostA")
	memberB := makeMember(2, "memberB")
	entry := Entry{ItemID: 10, PublicID: "movie_10", Kind: db.KindMovie}

	g, _, err := svc.Create(hostA, "Movie Night", ControlHost, "k1", "h1")
	if err != nil {
		t.Fatal(err)
	}
	g, err = svc.SetQueue(g.ID, hostA.ProfileID, []Entry{entry})
	if err != nil {
		t.Fatal(err)
	}
	g, err = svc.Join(g.Code, memberB)
	if err != nil {
		t.Fatal(err)
	}
	var memberBID string
	for _, m := range g.Members {
		if m.ProfileID == memberB.ProfileID {
			memberBID = m.ID
		}
	}
	if memberBID == "" {
		t.Fatal("memberB missing from group")
	}

	// Choose the first queue entry so playback starts and both members report ready.
	g, err = svc.Play(g.ID, hostA.ProfileID, Action{Kind: "watch", EntryID: g.Queue[0].ID})
	if err != nil {
		t.Fatal(err)
	}
	// Mark both ready so WaitUntil clears into active playback.
	_, _ = svc.Me(g.ID, hostA.ProfileID, Report{SignInID: hostA.SignInID, State: "ready", EntryID: g.Clock.EntryID})
	g, err = svc.Me(g.ID, memberB.ProfileID, Report{SignInID: memberB.SignInID, State: "ready", EntryID: g.Clock.EntryID})
	if err != nil {
		t.Fatal(err)
	}

	// Host A goes quiet past Away + HostPause and near HostEnd while Member B stays in step.
	for step := range 19 {
		advance(30 * time.Second)
		pos := int64(step+1) * 30_000
		if step >= 4 {
			// After HostPause, playback is paused; keep reporting paused at group position to stay in step.
			curGroup, _ := svc.Get(g.ID, memberB.ProfileID)
			pos = curGroup.Clock.PositionMs
		}
		if _, err := svc.Me(g.ID, memberB.ProfileID, Report{
			SignInID: memberB.SignInID, State: "paused", EntryID: g.Clock.EntryID, PositionMs: pos,
		}); err != nil {
			t.Fatal(err)
		}
		if step == 1 || step == 4 {
			svc.Sweep()
		}
	}
	advance(20 * time.Second)
	curGroup, _ := svc.Get(g.ID, memberB.ProfileID)
	if _, err := svc.Me(g.ID, memberB.ProfileID, Report{
		SignInID: memberB.SignInID, State: "paused", EntryID: curGroup.Clock.EntryID, PositionMs: curGroup.Clock.PositionMs,
	}); err != nil {
		t.Fatal(err)
	}
	svc.Sweep()

	// Host A reconnects and explicitly transfers host to active Member B without calling Me().
	g, err = svc.Change(g.ID, hostA.ProfileID, Edit{Host: memberBID})
	if err != nil {
		t.Fatalf("explicit host transfer failed: %v", err)
	}
	if g.Host != memberB.ProfileID {
		t.Fatalf("host = %d, want %d", g.Host, memberB.ProfileID)
	}
	if !g.HostGoneSince.IsZero() {
		t.Fatalf("HostGoneSince not cleared on explicit host transfer: %v", g.HostGoneSince)
	}

	// Resume playback as new host B, advance past what would have been HostEnd, and Sweep.
	g, err = svc.Play(g.ID, memberB.ProfileID, Action{Kind: "play"})
	if err != nil {
		t.Fatal(err)
	}
	advance(2 * time.Second)
	svc.Sweep()

	after, err := svc.Get(g.ID, memberB.ProfileID)
	if err != nil {
		t.Fatalf("room vanished after host transfer + Sweep: %v", err)
	}
	if after.Ended != nil {
		t.Fatalf("active room was killed after host transfer: ended=%+v", after.Ended)
	}
	if !after.Clock.Playing {
		t.Fatal("active room was paused after host transfer")
	}
}

func TestSetCantSeeRaceDoesNotClobberJoinedRestrictedMember(t *testing.T) {
	cur := time.Date(2026, 6, 1, 20, 0, 0, 0, time.UTC)
	now := func() time.Time { return cur }
	svc := New(livefeed.New(now), now)

	host := makeMember(1, "host")
	guestB := makeMember(2, "guestB")
	kidC := makeMember(3, "kidC")
	e1 := Entry{ItemID: 100, PublicID: "item_100", Kind: db.KindMovie}
	e2 := Entry{ItemID: 200, PublicID: "item_200", Kind: db.KindMovie}

	g, _, err := svc.Create(host, "Watch", ControlHost, "c1", "ch1")
	if err != nil {
		t.Fatal(err)
	}
	g, err = svc.SetQueue(g.ID, host.ProfileID, []Entry{e1, e2})
	if err != nil {
		t.Fatal(err)
	}
	g, err = svc.Join(g.Code, guestB)
	if err != nil {
		t.Fatal(err)
	}
	// Step 1: Host calls Play("watch", e2) while members are [host, guestB] (not yet ready on e2,
	// so WaitUntil is active while async checkCantSee runs).
	g1, err := svc.Play(g.ID, host.ProfileID, Action{Kind: "watch", EntryID: g.Queue[1].ID})
	if err != nil {
		t.Fatal(err)
	}
	if g1.Clock.WaitUntil.IsZero() {
		t.Fatal("expected WaitUntil to be active right after watch")
	}

	// Step 2: Concurrently, restricted kidC joins and completes checkCantSee first, while host
	// and guestB report ready on e2 (so clearing CantSee would immediately start playback!).
	g2, err := svc.Join(g.Code, kidC)
	if err != nil {
		t.Fatal(err)
	}
	if g2.MemberGen <= g1.MemberGen {
		t.Fatalf("expected MemberGen to advance on Join: g1=%d g2=%d", g1.MemberGen, g2.MemberGen)
	}
	svc.SetCantSee(g.ID, g1.Clock.EntryID, []int64{kidC.ProfileID})
	if _, err := svc.Me(g.ID, host.ProfileID, Report{SignInID: host.SignInID, State: "ready", EntryID: g.Queue[1].ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Me(g.ID, guestB.ProfileID, Report{SignInID: guestB.SignInID, State: "ready", EntryID: g.Queue[1].ID}); err != nil {
		t.Fatal(err)
	}

	// Step 3: Host's slower checkCantSee(g1) finishes with nil and calls 3-arg SetCantSee.
	svc.SetCantSee(g.ID, g1.Clock.EntryID, nil)

	got, err := svc.Get(g.ID, host.ProfileID)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.CantSee) != 1 || got.CantSee[0] != kidC.ProfileID {
		t.Fatalf("stale SetCantSee clobbered restricted kidC: got CantSee=%v", got.CantSee)
	}
	if got.Clock.WaitUntil.IsZero() {
		t.Fatal("playback started prematurely despite restricted member in CantSee")
	}

	// Also verify versioned SetCantSeeFor discards stale memberGen explicitly.
	if svc.SetCantSeeFor(g.ID, g1.Clock.EntryID, g1.MemberGen, nil) {
		t.Fatal("SetCantSeeFor accepted stale MemberGen")
	}
	got, _ = svc.Get(g.ID, host.ProfileID)
	if len(got.CantSee) != 1 || got.CantSee[0] != kidC.ProfileID {
		t.Fatalf("SetCantSeeFor clobbered CantSee: %v", got.CantSee)
	}

	// Restriction loosening when no concurrent join occurred still clears CantSee.
	if !svc.SetCantSeeFor(g.ID, g1.Clock.EntryID, got.MemberGen, nil) {
		t.Fatal("SetCantSeeFor rejected current MemberGen")
	}
	got, _ = svc.Get(g.ID, host.ProfileID)
	if len(got.CantSee) != 0 {
		t.Fatalf("restriction loosening did not clear CantSee: %v", got.CantSee)
	}

	// Departed restricted members are filtered out of stale SetCantSee calls.
	if err := svc.Leave(g.ID, kidC.ProfileID); err != nil {
		t.Fatal(err)
	}
	svc.SetCantSee(g.ID, g1.Clock.EntryID, []int64{kidC.ProfileID})
	got, _ = svc.Get(g.ID, host.ProfileID)
	if len(got.CantSee) != 0 {
		t.Fatalf("departed member remained in CantSee: %v", got.CantSee)
	}
}

func TestTogetherConcurrentRaceStress(t *testing.T) {
	var mu sync.Mutex
	cur := time.Date(2026, 6, 1, 20, 0, 0, 0, time.UTC)
	now := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return cur
	}
	svc := New(livefeed.New(now), now)
	host := makeMember(1, "host")
	e1 := Entry{ItemID: 1, PublicID: "m1", Kind: db.KindMovie}
	e2 := Entry{ItemID: 2, PublicID: "m2", Kind: db.KindMovie}
	g, _, err := svc.Create(host, "Stress", ControlHost, "s1", "sh1")
	if err != nil {
		t.Fatal(err)
	}
	g, err = svc.SetQueue(g.ID, host.ProfileID, []Entry{e1, e2})
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for i := range 6 {
		pid := int64(i + 2)
		wg.Add(1)
		go func() {
			defer wg.Done()
			m := makeMember(pid, fmt.Sprintf("u%d", pid))
			for j := range 20 {
				snap, err := svc.Join(g.Code, m)
				if err == nil {
					_, _ = svc.Me(g.ID, pid, Report{SignInID: m.SignInID, State: "ready", EntryID: snap.Clock.EntryID})
					if pid%2 == 0 {
						svc.SetCantSeeFor(g.ID, snap.Clock.EntryID, snap.MemberGen, []int64{pid})
					} else {
						svc.SetCantSee(g.ID, snap.Clock.EntryID, nil)
					}
					if j%3 == 0 {
						_ = svc.Leave(g.ID, pid)
					}
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for j := range 25 {
			idx := j % 2
			_, _ = svc.Play(g.ID, host.ProfileID, Action{Kind: "watch", EntryID: g.Queue[idx].ID})
			mu.Lock()
			cur = cur.Add(time.Second)
			mu.Unlock()
			svc.Sweep()
		}
	}()
	wg.Wait()
}
