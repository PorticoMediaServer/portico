package decoder

import (
	"testing"
	"time"
)

// A driver that refuses one encode too many has told us how many it runs: the next ones go to
// software at once instead of failing first. It is asked again later, because another program
// may have held part of the card.
func TestAFullCardSetsACeilingThatIsForgotten(t *testing.T) {
	p := &HardwareSessionPermits{ceilings: map[PermitCell]int{}, inflight: map[PermitCell]int{}}
	cell := PermitCell{Identity: "ffmpeg", Backend: BackendNVENC, Device: "card-0"}
	const full = "OpenEncodeSessionEx failed: out of memory (10): (no details)"
	var release []func()
	for range 3 {
		done, ok := p.Reserve(cell)
		if !ok {
			t.Fatal("refused before anything was measured")
		}
		release = append(release, done)
	}
	if p.RefusedBusy(cell, "Invalid data found when processing input") || p.ceilings[cell] != 0 {
		t.Fatal("an ordinary failure was taken for a full card")
	}
	if !p.RefusedBusy(cell, full) || p.ceilings[cell] != 2 {
		t.Fatalf("ceiling %d, want the 2 sessions running beside the refused one", p.ceilings[cell])
	}
	release[0]()
	if _, ok := p.Reserve(cell); ok {
		t.Fatal("a third encode was started on a card that runs two")
	}
	p.measured[cell] = time.Now().Add(-permitCeilingKept)
	if _, ok := p.Reserve(cell); !ok {
		t.Fatal("the ceiling was never measured again")
	}
	// With nothing of ours running, something else holds the card: no number to keep.
	other := PermitCell{Identity: "ffmpeg", Backend: BackendNVENC, Device: "card-1"}
	if _, ok := p.Reserve(other); !ok || !p.RefusedBusy(other, full) || p.ceilings[other] != 0 {
		t.Fatal("a card held by another program was given a ceiling")
	}
}
