package streaming

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSubtitleExtractionTimeoutScalesWithFileSize(t *testing.T) {
	small := &stream{source: libraryFile{path: "/lib/small.mkv", size: 1 << 30}}
	if got := subtitleExtractionTimeout(small); got != 2*time.Minute {
		t.Fatalf("small file timeout = %v, want 2m", got)
	}
	remux := &stream{source: libraryFile{path: "/lib/4k.mkv", size: 40 << 30}}
	if got := subtitleExtractionTimeout(remux); got != 12*time.Minute {
		t.Fatalf("40 GiB remux timeout = %v, want 12m", got)
	}
	huge := &stream{source: libraryFile{path: "/lib/huge.mkv", size: 120 << 30}}
	if got := subtitleExtractionTimeout(huge); got != 15*time.Minute {
		t.Fatalf("120 GiB file timeout = %v, want 15m cap", got)
	}
}

func TestSubtitleDiskCacheRoundTripAndInvalidation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "hls")
	streams := &Streams{hls: &HLS{root: dir, binary: "/nonexistent/ffmpeg"}}
	mod := time.Unix(1700000000, 0)
	src := libraryFile{path: "/lib/movie.mkv", size: 50 << 30, modified: mod}
	key := streams.subtitleCacheKey(src, 2, []string{"-f", "srt"})
	if key == "" {
		t.Fatal("expected non-empty cache key")
	}
	payload := []byte("1\n00:00:01,000 --> 00:00:02,000\nHello\n")
	streams.writeSubtitleCache(key, payload)

	// extractTrack hits the disk cache without invoking ffmpeg (binary is invalid).
	got, err := streams.extractTrack(context.Background(), src, 2, 1<<20, "-f", "srt")
	if err != nil {
		t.Fatalf("expected cache hit without invoking ffmpeg, got err: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("cached payload mismatch: got %q, want %q", got, payload)
	}

	// Changing mtime, size, or stream index produces a distinct cache key.
	changedMod := libraryFile{path: "/lib/movie.mkv", size: 50 << 30, modified: mod.Add(time.Second)}
	if streams.subtitleCacheKey(changedMod, 2, []string{"-f", "srt"}) == key {
		t.Fatal("expected mtime change to invalidate cache key")
	}
	if streams.subtitleCacheKey(src, 3, []string{"-f", "srt"}) == key {
		t.Fatal("expected stream index change to produce distinct cache key")
	}
}

func TestExtractSubtitleOriginalFallsBackFromStreamCopyToASSReencode(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "hls")
	streams := &Streams{hls: &HLS{root: dir, binary: "/nonexistent/ffmpeg"}}
	mod := time.Unix(1700000000, 0)
	src := libraryFile{path: filepath.Join(dir, "abbott.mkv"), size: 2 << 30, modified: mod, roots: func() []string { return []string{dir} }}
	// Seed only the re-encoded `-f ass` cache entry so `-c:s copy -f ass` fails
	// (binary is nonexistent) and must fall back cleanly to `-f ass`.
	reencodedKey := streams.subtitleCacheKey(src, 4, []string{"-f", "ass"})
	payload := []byte("[Script Info]\nScriptType: v4.00+\n[Events]\nDialogue: 0,0:07:45.00,0:07:48.00,Default,,0,0,0,,Line\n")
	streams.writeSubtitleCache(reencodedKey, payload)

	st := &stream{source: src}
	got, err := streams.extractSubtitleOriginal(context.Background(), st, TextRenditionPlan{Track: 4, Format: "ass"})
	if err != nil {
		t.Fatalf("expected fallback to -f ass to succeed, got err: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("fallback ASS mismatch: got %q, want %q", got, payload)
	}
}

func TestSubtitleStripsEmbeddedNULFromCachedAndSidecarASS(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "hls")
	streams := &Streams{hls: &HLS{root: dir, binary: "/nonexistent/ffmpeg"}, libraries: func() []string { return []string{dir} }}
	mod := time.Unix(1700000000, 0)
	src := libraryFile{path: filepath.Join(dir, "abbott-s01e02.mkv"), size: 2 << 30, modified: mod, roots: func() []string { return []string{dir} }}

	header := "[Script Info]\nScriptType: v4.00+\n[V4+ Styles]\nStyle: Default,Arial,20,&H00FFFFFF,&H0000FFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1\n"
	events := "\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,Hello class\n"
	dirty := append(append([]byte(header), 0x00), []byte(events)...)
	clean := []byte(header + events)

	// Already-cached .subtitle-cache/*.sub file containing an embedded NUL between
	// [V4+ Styles] and [Events] is sanitized on read and healed on disk.
	copyKey := streams.subtitleCacheKey(src, 2, []string{"-c:s", "copy", "-f", "ass"})
	streams.writeSubtitleCache(copyKey, dirty)

	st := &stream{source: src}
	got, err := streams.extractSubtitleOriginal(context.Background(), st, TextRenditionPlan{Track: 2, Format: "ass"})
	if err != nil {
		t.Fatalf("extractSubtitleOriginal cached dirty ASS: %v", err)
	}
	if bytes.IndexByte(got, 0) >= 0 {
		t.Fatalf("expected embedded NUL byte to be stripped, got %q", got)
	}
	if !bytes.Equal(got, clean) {
		t.Fatalf("sanitized ASS mismatch:\ngot:  %q\nwant: %q", got, clean)
	}
	healed, ok := streams.readSubtitleCache(copyKey, 1<<20)
	if !ok || bytes.IndexByte(healed, 0) >= 0 || !bytes.Equal(healed, clean) {
		t.Fatalf("expected disk cache entry to be healed in place, ok=%v got=%q", ok, healed)
	}

	// Sidecar ASS file with an embedded NUL is also stripped cleanly.
	sidecarPath := filepath.Join(dir, "abbott-s01e02.ass")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sidecarPath, dirty, 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(sidecarPath)
	if err != nil {
		t.Fatal(err)
	}
	sidecarGot, err := streams.extractSubtitleOriginal(context.Background(), st, TextRenditionPlan{
		Path: sidecarPath, Size: info.Size(), Modified: info.ModTime(), Format: "ass", Language: "en",
	})
	if err != nil {
		t.Fatalf("extractSubtitleOriginal sidecar dirty ASS: %v", err)
	}
	if !bytes.Equal(sidecarGot, clean) {
		t.Fatalf("sidecar sanitized ASS mismatch:\ngot:  %q\nwant: %q", sidecarGot, clean)
	}

	// Binary subtitle cache entries (Matroska/PGS) must keep their NUL bytes untouched.
	binaryPayload := []byte{0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x01, 0x00, 0x02}
	binKey := streams.subtitleCacheKey(src, 5, []string{"-c:s", "copy", "-f", "matroska"})
	streams.writeSubtitleCache(binKey, binaryPayload)
	binGot, err := streams.extractTrack(context.Background(), src, 5, 1<<20, "-c:s", "copy", "-f", "matroska")
	if err != nil {
		t.Fatalf("extractTrack binary cache hit: %v", err)
	}
	if !bytes.Equal(binGot, binaryPayload) {
		t.Fatalf("binary subtitle cache corrupted: got %x, want %x", binGot, binaryPayload)
	}
}
