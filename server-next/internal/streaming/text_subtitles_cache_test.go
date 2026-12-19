package streaming

import (
	"bytes"
	"context"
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
