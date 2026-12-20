package subtitles

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func buildLargeASS(targetBytes int) []byte {
	var b strings.Builder
	b.WriteString("[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n")
	b.WriteString("[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, ")
	b.WriteString("OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, ")
	b.WriteString("Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n")
	b.WriteString("Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1\n\n")
	b.WriteString("[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")
	for i := 0; b.Len() < targetBytes; i++ {
		sec := i % 59
		min := (i / 59) % 59
		b.WriteString("Dialogue: 0,0:")
		b.WriteString(itoa2(min))
		b.WriteByte(':')
		b.WriteString(itoa2(sec))
		b.WriteString(".00,0:")
		b.WriteString(itoa2(min))
		b.WriteByte(':')
		b.WriteString(itoa2(sec + 1))
		b.WriteString(".00,Default,,0,0,0,,Line payload padding to grow the script deterministically.\n")
	}
	return []byte(b.String())
}

func itoa2(n int) string {
	return string([]byte{byte('0' + n/10), byte('0' + n%10)})
}

func encodeUTF16LE(s []byte) []byte {
	out := make([]byte, 2+len(s)*2)
	out[0], out[1] = 0xff, 0xfe
	for i, b := range s {
		binary.LittleEndian.PutUint16(out[2+i*2:], uint16(b))
	}
	return out
}

// Large ASS/SSA files (0.6..0.95 of MaxBinaryBytes) must produce RenderAsset JSON within
// MaxAssetBytes that DecodeRenderAsset accepts, for both UTF-8 and transcoded encodings.
func TestCanonicalAssetLargeASSRoundTripsWithinLimit(t *testing.T) {
	prevBin, prevAsset := maxBinaryBytes, maxAssetBytes
	maxBinaryBytes = 64 << 10
	maxAssetBytes = maxBinaryBytes * 3 / 2
	t.Cleanup(func() {
		maxBinaryBytes, maxAssetBytes = prevBin, prevAsset
	})

	// 48 KiB UTF-8 (~75% of 64 KiB): previously ~128 KiB JSON > 96 KiB limit.
	utf8ASS := buildLargeASS(48 << 10)
	got, err := CanonicalAsset(utf8ASS, nil, "ass", 0)
	if err != nil {
		t.Fatalf("CanonicalAsset(utf8): %v", err)
	}
	if len(got) > maxAssetBytes {
		t.Fatalf("UTF-8 asset len %d exceeds maxAssetBytes %d", len(got), maxAssetBytes)
	}
	decoded, err := DecodeRenderAsset(got)
	if err != nil {
		t.Fatalf("DecodeRenderAsset(utf8): %v", err)
	}
	if !bytes.Equal(decoded.Data, utf8ASS) {
		t.Fatal("decoded UTF-8 ASS data mismatch")
	}

	// CanonicalAssetWithLanguage on non-UTF-8 (UTF-16LE ~56 KiB -> ~28 KiB UTF-8):
	// both Data and Authored differ; Authored must be dropped when keeping both would overflow.
	base := buildLargeASS(30 << 10)
	utf16 := encodeUTF16LE(base) // ~60 KiB <= 64 KiB
	gotLang, err := CanonicalAssetWithLanguage(utf16, nil, "ass", 0, "en")
	if err != nil {
		t.Fatalf("CanonicalAssetWithLanguage(utf16): %v", err)
	}
	if len(gotLang) > maxAssetBytes {
		t.Fatalf("UTF-16 asset len %d exceeds maxAssetBytes %d", len(gotLang), maxAssetBytes)
	}
	if _, err := DecodeRenderAsset(gotLang); err != nil {
		t.Fatalf("DecodeRenderAsset(utf16): %v", err)
	}

	// Oversized TextOnly fallback must respect maxBinaryBytes instead of bypassing it.
	oversizedTextOnly := append([]byte("[Script Info]\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,hi\n[Fonts]\n"),
		bytes.Repeat([]byte("a"), maxBinaryBytes+100)...)
	if _, err := CanonicalAsset(oversizedTextOnly, nil, "ass", 0); !errors.Is(err, ErrCapacity) {
		t.Fatalf("oversized TextOnly fallback err = %v, want ErrCapacity", err)
	}
}

// Dialogue text mentioning "[fonts]" or "[graphics]" is ordinary subtitle text and must stay
// burn-in; actual [Fonts] / [Graphics] sections (even with CR line endings or long header lines)
// must still be refused by validateASS.
func TestValidateASSFontsSectionVsDialogueText(t *testing.T) {
	dialogueWithBracketWord := "[Script Info]\nScriptType: v4.00+\n[Events]\n" +
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
		"Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,Check the [fonts] and [graphics] folder.\n"

	got, err := CanonicalAsset([]byte(dialogueWithBracketWord), nil, "ass", 10_000_000)
	if err != nil {
		t.Fatalf("CanonicalAsset rejected dialogue containing [fonts]: %v", err)
	}
	if _, err := DecodeRenderAsset(got); err != nil {
		t.Fatalf("dialogue mentioning [fonts] was wrongly downgraded to TextOnly: %v", err)
	}

	realSections := []struct {
		name string
		raw  string
	}{
		{
			name: "standard [Fonts]",
			raw:  dialogueWithBracketWord + "[Fonts]\nfontname: evil.ttf\n",
		},
		{
			name: "CR-only [Graphics]",
			raw:  strings.ReplaceAll(dialogueWithBracketWord, "\n", "\r") + "[Graphics]\rfilename: x.png\r",
		},
		{
			name: "overlong [Fonts] header line",
			raw:  dialogueWithBracketWord + "[Fonts]" + strings.Repeat(" ", MaxCueBytes*5) + "\n",
		},
	}
	for _, tc := range realSections {
		t.Run(tc.name, func(t *testing.T) {
			if err := validateASS([]byte(tc.raw), 10_000_000); !errors.Is(err, ErrText) {
				t.Fatalf("validateASS accepted real section (%s): err=%v", tc.name, err)
			}
			got, err := CanonicalAsset([]byte(tc.raw), nil, "ass", 10_000_000)
			if err != nil {
				t.Fatalf("CanonicalAsset(%s) err=%v", tc.name, err)
			}
			var a RenderAsset
			if err := json.Unmarshal(got, &a); err != nil || !a.TextOnly {
				t.Fatalf("real section (%s) was not downgraded to TextOnly: %+v %v", tc.name, a, err)
			}
		})
	}
}

// A dialogue line starting within durationUS and ending more than 2s past durationUS must be
// clamped (matching ParseASSAsText) rather than dropped and forcing a TextOnly downgrade.
func TestValidateASSClampsOvershootingEndTimestamp(t *testing.T) {
	// Film is 10s (10_000_000 us); cue starts at 8s and ends at 25s.
	raw := "[Script Info]\nScriptType: v4.00+\n[Events]\n" +
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
		"Dialogue: 0,0:00:08.00,0:00:25.00,Default,,0,0,0,,End credits line\n"
	got, err := CanonicalAsset([]byte(raw), nil, "ass", 10_000_000)
	if err != nil {
		t.Fatalf("CanonicalAsset: %v", err)
	}
	if _, err := DecodeRenderAsset(got); err != nil {
		t.Fatalf("overshooting end timestamp was wrongly downgraded to TextOnly: %v", err)
	}

	// A cue starting completely after durationUS + 2s is still skipped.
	pastEnd := "[Script Info]\nScriptType: v4.00+\n[Events]\n" +
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n" +
		"Dialogue: 0,0:00:15.00,0:00:20.00,Default,,0,0,0,,Beyond end\n"
	if err := validateASS([]byte(pastEnd), 10_000_000); !errors.Is(err, ErrText) {
		t.Fatalf("cue starting beyond duration+2s got %v, want ErrText", err)
	}
}
