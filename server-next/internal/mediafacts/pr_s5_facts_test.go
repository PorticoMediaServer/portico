package mediafacts

import (
	"encoding/json"
	"fmt"
	"testing"
)

func TestProbeRateRejectsBogusRatesAtOrAbove300(t *testing.T) {
	if got := probeRate("300/1"); got != 0 {
		t.Fatalf("probeRate(300/1) = %v, want 0", got)
	}
	if got := probeRate("1000/1"); got != 0 {
		t.Fatalf("probeRate(1000/1) = %v, want 0", got)
	}
	if got := probeRate("240/1"); got != 240 {
		t.Fatalf("probeRate(240/1) = %v, want 240", got)
	}
	if n, d := exactProbeRate("300/1"); n != 0 || d != 0 {
		t.Fatalf("exactProbeRate(300/1) = %d/%d, want 0/0", n, d)
	}
	if n, d := exactProbeRate("24000/1001"); n != 24000 || d != 1001 {
		t.Fatalf("exactProbeRate(24000/1001) = %d/%d", n, d)
	}
}

func TestApplyFrameCadenceHandlesMultiWindowSeekGaps(t *testing.T) {
	type frame struct {
		TS  string `json:"best_effort_timestamp_time"`
		Int int    `json:"interlaced_frame"`
	}
	var frames []frame
	// Window 1 at 0s (progressive, 25fps -> 0.04s step)
	for i := 0; i < 6; i++ {
		frames = append(frames, frame{TS: fmt.Sprintf("%.3f", float64(i)*0.04), Int: 0})
	}
	// Window 2 at 60s (progressive, 25fps -> 0.04s step)
	for i := 0; i < 6; i++ {
		frames = append(frames, frame{TS: fmt.Sprintf("%.3f", 60.0+float64(i)*0.04), Int: 0})
	}
	// Window 3 at 300s (interlaced body after progressive studio logo!)
	for i := 0; i < 6; i++ {
		frames = append(frames, frame{TS: fmt.Sprintf("%.3f", 300.0+float64(i)*0.04), Int: 1})
	}
	raw, err := json.Marshal(map[string]any{"frames": frames})
	if err != nil {
		t.Fatal(err)
	}
	var d StreamDetail
	if err := ApplyFrameCadence(raw, &d); err != nil {
		t.Fatal(err)
	}
	if !d.Interlaced || d.InterlaceAnalysis != InterlaceDecodedInterlaced {
		t.Fatalf("expected interlacing detected in 50%% window, got interlaced=%v analysis=%q", d.Interlaced, d.InterlaceAnalysis)
	}
	if d.FrameRateMode != "constant" {
		t.Fatalf("seek gaps between windows falsely flagged VFR: mode=%q", d.FrameRateMode)
	}
}
