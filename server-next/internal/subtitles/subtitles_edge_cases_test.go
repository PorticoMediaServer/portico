package subtitles

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/mediasource"
	"golang.org/x/text/encoding/charmap"
)

func TestDecodeSubtitleTextUTF8BOMWithMalformedBytePreservesUTF8(t *testing.T) {
	// Valid UTF-8 BOM + valid UTF-8 accented/CJK text + one stray invalid 0xe9 byte.
	raw := append([]byte{0xef, 0xbb, 0xbf}, []byte("1\n00:00:01,000 --> 00:00:02,000\nCafé \xe9 日本語\n")...)
	decoded, err := DecodeSubtitleText(raw, "en")
	if err != nil {
		t.Fatalf("DecodeSubtitleText: %v", err)
	}
	got := string(decoded)
	if strings.Contains(got, "ï»¿") {
		t.Fatalf("BOM was mojibaked as Windows-1252: %q", got)
	}
	if !strings.Contains(got, "Café é 日本語") {
		t.Fatalf("expected repaired UTF-8 preserving valid sequences, got %q", got)
	}
}

func TestParseTolerantTimestampAndStylingEdgeCases(t *testing.T) {
	// Integer timestamps, 6-digit fractional seconds, and colon-separated milliseconds.
	srt := "1\n00:01:05 --> 00:01:08\nInteger\n\n" +
		"2\n00:01:09.123456 --> 00:01:11.654321\nMicros\n\n" +
		"3\n00:01:12:250 --> 00:01:14:750\nColons\n\n" +
		"4\n00:01:15,000 --> 00:01:17,000\n<i>Hello</i> there <i>friend</i>\n\n" +
		"5\n00:01:18,000 --> 00:01:20,000\n{\\a6}SSA Top\n\n" +
		"6\n00:01:21,000 --> 00:01:23,000\n{\\a9}SSA Mid\n\n" +
		"7\n00:01:24,000 --> 00:01:26,000\nNOTEBOOK entry\n"
	cues, err := ParseTolerant([]byte(srt), "srt", 0)
	if err != nil {
		t.Fatalf("ParseTolerant: %v", err)
	}
	if len(cues) != 7 {
		t.Fatalf("got %d cues, want 7: %+v", len(cues), cues)
	}
	if cues[0].StartMS != 65000 || cues[0].EndMS != 68000 || cues[0].Text != "Integer" {
		t.Fatalf("cue 0 = %+v", cues[0])
	}
	if cues[1].StartMS != 69123 || cues[1].EndMS != 71654 || cues[1].Text != "Micros" {
		t.Fatalf("cue 1 = %+v", cues[1])
	}
	if cues[2].StartMS != 72250 || cues[2].EndMS != 74750 || cues[2].Text != "Colons" {
		t.Fatalf("cue 2 = %+v", cues[2])
	}
	if cues[3].Italic || cues[3].Text != "Hello there friend" {
		t.Fatalf("partial italic should not mark whole cue italic: %+v", cues[3])
	}
	if !cues[4].Top || cues[4].Text != "SSA Top" {
		t.Fatalf("legacy SSA \\a6 should be Top: %+v", cues[4])
	}
	if cues[5].Top || cues[5].Text != "SSA Mid" {
		t.Fatalf("legacy SSA \\a9 (middle-left) must not be Top: %+v", cues[5])
	}
	if cues[6].Text != "NOTEBOOK entry" {
		t.Fatalf("SRT line starting with NOTEBOOK was swallowed: %+v", cues[6])
	}

	// WebVTT cue identifier starting with NOTEBOOK must not be swallowed, while NOTE comments are skipped.
	vtt := "WEBVTT\n\nNOTE real comment\nstill comment\n\nNOTEBOOK\n00:00:01.000 --> 00:00:02.000\nKept\n"
	vttCues, err := ParseTolerant([]byte(vtt), "vtt", 0)
	if err != nil || len(vttCues) != 1 || vttCues[0].Text != "Kept" {
		t.Fatalf("vtt cues = %+v, err = %v", vttCues, err)
	}
}

func TestParseASSAndValidateASSEdgeCases(t *testing.T) {
	// Valid ASS whose [Events] omits Format: falls back to standard 10-column layout.
	noFormat := "[Script Info]\nScriptType: v4.00+\n[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hello\n"
	if _, err := CanonicalAsset([]byte(noFormat), nil, "ass", 0); err != nil {
		t.Fatalf("ASS without Format: rejected: %v", err)
	}

	// Custom Format: lacking Start/End must not silently use stale column defaults.
	missingCols := "[Script Info]\nScriptType: v4.00+\n[Events]\nFormat: Layer, Style, Text\nDialogue: 0,Default,NotATime\n"
	if _, err := ParseASSAsText([]byte(missingCols), 0); err == nil {
		t.Fatal("expected error for ASS Format without Start/End")
	}

	// Literal \p1 outside an override block stays visible; {\p1} vector drawing is skipped.
	ass := assHeader +
		"Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}\n" +
		"Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Path C:\\p1\\test\n"
	cues, err := ParseASSAsText([]byte(ass), 0)
	if err != nil || len(cues) != 1 || !strings.Contains(cues[0].Text, `\p1`) {
		t.Fatalf("cues = %+v, err = %v", cues, err)
	}
}

func TestTextDocumentAndTextAsASSWithLanguageUsesCharsetPrior(t *testing.T) {
	// Short Polish text in Windows-1250 is ambiguous without a "pl" language hint,
	// because Windows-1252 shares Latin script scoring.
	phrase := "Łódź żółć gęślą jaźń"
	raw, err := charmap.Windows1250.NewEncoder().Bytes([]byte("1\n00:00:01,000 --> 00:00:03,000\n" + phrase + "\n"))
	if err != nil {
		t.Fatal(err)
	}
	docBytes, err := TextDocumentWithLanguage(raw, "srt", 0, "pl")
	if err != nil {
		t.Fatalf("TextDocumentWithLanguage: %v", err)
	}
	var doc Document
	if err := json.Unmarshal(docBytes, &doc); err != nil || len(doc.Cues) != 1 || doc.Cues[0].Text != phrase {
		t.Fatalf("decoded doc = %+v (err=%v), want %q", doc, err, phrase)
	}
	assBytes, err := TextAsASSWithLanguage(raw, "srt", 0, "pl")
	if err != nil || !strings.Contains(string(assBytes), phrase) {
		t.Fatalf("TextAsASSWithLanguage = %q (err=%v), want %q", string(assBytes), err, phrase)
	}
}

func TestSidecarLanguageUnderscoreAndInventoryNormalizationAndVobSubCase(t *testing.T) {
	for raw, want := range map[string]string{
		"en_US":   "en-US",
		"pt_BR":   "pt-BR",
		"zh_Hans": "zh-Hans",
	} {
		if got := sidecarLanguage(raw); got != want {
			t.Errorf("sidecarLanguage(%q) = %q, want %q", raw, got, want)
		}
	}

	// Inventory pairs macOS NFD sidecar with NFC movie stem, and uppercase .IDX/.SUB VobSub pair.
	moviePath := "/media/Caf\u00e9.mkv" // NFC
	nfdSrtPath := "/media/Cafe\u0301.en_US.srt" // NFD
	idxPath := "/media/Caf\u00e9.en.IDX"
	subPath := "/media/Caf\u00e9.en.SUB"
	srtBytes := []byte("1\n00:00:01,000 --> 00:00:02,000\nHello\n")
	idxBytes := []byte("# VobSub index file, v7\nsize: 720x480\ntimestamp: 00:00:01:000, filepos: 000000000\n")
	subBytes := []byte{0x00, 0x00, 0x01, 0xba, 0x44, 0x00, 0x04, 0x00}

	files := fakeSidecarFiles{
		entries: []mediasource.Snapshot{
			{Name: "Cafe\u0301.en_US.srt", Path: nfdSrtPath, Size: int64(len(srtBytes)), ModifiedNS: 1},
			{Name: "Caf\u00e9.en.IDX", Path: idxPath, Size: int64(len(idxBytes)), ModifiedNS: 2},
			{Name: "Caf\u00e9.en.SUB", Path: subPath, Size: int64(len(subBytes)), ModifiedNS: 3},
		},
		data: map[string][]byte{
			nfdSrtPath: srtBytes,
			idxPath:    idxBytes,
			subPath:    subBytes,
		},
	}
	inv, err := Discover(context.Background(), files, "lib", moviePath, nil, 0, true)
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	if len(inv.Tracks) != 2 {
		t.Fatalf("tracks = %+v, want 2 (NFD srt + uppercase IDX/SUB)", inv.Tracks)
	}
	for _, tr := range inv.Tracks {
		if tr.Reason != "" {
			t.Fatalf("track %s failed with reason %q", tr.Locator, tr.Reason)
		}
		if tr.Locator == nfdSrtPath && tr.Language != "en-US" {
			t.Fatalf("NFD sidecar language = %q, want en-US", tr.Language)
		}
	}
}

type fakeSidecarFiles struct {
	entries []mediasource.Snapshot
	data    map[string][]byte
}

func (f fakeSidecarFiles) Stat(_ context.Context, _, p string) (mediasource.Snapshot, error) {
	for _, e := range f.entries {
		if e.Path == p {
			return e, nil
		}
	}
	return mediasource.Snapshot{}, ErrUnavailable
}

func (f fakeSidecarFiles) ReadSmall(_ context.Context, _, p string, _ int64) ([]byte, error) {
	if b, ok := f.data[p]; ok {
		return b, nil
	}
	return nil, ErrUnavailable
}

func (f fakeSidecarFiles) ReadSubtitleBinary(_ context.Context, _, p string, _ int64) ([]byte, error) {
	if b, ok := f.data[p]; ok {
		return b, nil
	}
	return nil, ErrUnavailable
}

func (f fakeSidecarFiles) InventorySubtitleCandidates(_ context.Context, _, _, _ string, visit func(mediasource.Snapshot) error) error {
	for _, e := range f.entries {
		if err := visit(e); err != nil {
			return err
		}
	}
	return nil
}
