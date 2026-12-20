package audiofacts

import (
	"strings"
	"testing"
)

func TestParseITunSMPBCaseInsensitiveAndOverflowSafe(t *testing.T) {
	buildProbe := func(tagKey, itun string) string {
		var b strings.Builder
		b.WriteString("packet|duration=1024|side_datum/skip_samples:skip_samples=2112|side_datum/skip_samples:discard_padding=0\n")
		for i := 0; i < 218; i++ {
			b.WriteString("frame|nb_samples=1024\n")
			if i > 0 {
				b.WriteString("packet|duration=1024\n")
			}
		}
		b.WriteString("stream|codec_name=aac|sample_rate=44100|channels=2|bits_per_sample=0|bits_per_raw_sample=N/A\n")
		b.WriteString("format|format_name=mov,mp4,m4a|" + tagKey + "=" + itun + "\n")
		return b.String()
	}

	// Uppercase tag:ITUNSMPB must be recognized case-insensitively.
	f, err := Parse(strings.NewReader(buildProbe("tag:ITUNSMPB", " 00000000 00000840 00000010 0000000000035FB0 00000000")))
	if err != nil {
		t.Fatal(err)
	}
	if f.TrimSource != "itunsmpb" || f.StartFrames != 2112 || f.DurationFrames != 221104 || f.EndFrames != 16 {
		t.Fatalf("uppercase tag:ITUNSMPB = %+v", f)
	}

	// Crafted iTunSMPB with total near MaxInt64 must not overflow delay+total to a negative int64.
	f, err = Parse(strings.NewReader(buildProbe("tag:iTunSMPB", " 00000000 00000840 00000010 7FFFFFFFFFFFFFFF 00000000")))
	if err != nil {
		t.Fatalf("overflow iTunSMPB failed instead of falling back to measured: %v", err)
	}
	if f.TrimSource != "measured" || f.DurationFrames != 223232-2112 {
		t.Fatalf("overflow iTunSMPB = %+v, want TrimSource=measured", f)
	}
}
