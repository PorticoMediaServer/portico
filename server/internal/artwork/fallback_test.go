package artwork

import (
	"bytes"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func TestFallbackIDsAreDeterministicServerKeyedAndValid(t *testing.T) {
	first := New(t.TempDir())
	second := New(t.TempDir())

	id1, err := first.FallbackID(FallbackMovie, AspectPoster, "itm_movie_1")
	if err != nil {
		t.Fatal(err)
	}
	id2, err := first.FallbackID(FallbackMovie, AspectPoster, "itm_movie_1")
	if err != nil {
		t.Fatal(err)
	}
	if id1 != id2 {
		t.Fatalf("same item returned different fallback ids: %q vs %q", id1, id2)
	}
	if !ValidID(id1) || len(id1) != 64 {
		t.Fatalf("fallback id %q is not a 64-char hex picture id", id1)
	}
	if !first.IsFallback(id1) {
		t.Fatalf("store did not recognize its own fallback id %q", id1)
	}

	otherServerID, err := second.FallbackID(FallbackMovie, AspectPoster, "itm_movie_1")
	if err != nil {
		t.Fatal(err)
	}
	if otherServerID == id1 {
		t.Fatalf("two servers with different keys produced the same fallback id %q", id1)
	}
	if second.IsFallback(id1) {
		t.Fatalf("another server recognized a foreign fallback id %q", id1)
	}
	if _, _, err := second.Read(id1, 300, 450); err != ErrNotFound {
		t.Fatalf("foreign fallback id answered %v; want ErrNotFound", err)
	}

	// Reopening the same data folder keeps the exact same server-keyed fallback id.
	reopened := New(filepath.Dir(first.dir))
	again, err := reopened.FallbackID(FallbackMovie, AspectPoster, "itm_movie_1")
	if err != nil || again != id1 {
		t.Fatalf("reopened store returned %q (%v); want %q", again, err, id1)
	}

	// A row of items spreads deterministically across the editorial palettes.
	seen := map[int]bool{}
	for n := range 60 {
		seen[FallbackPalette("itm_"+string(rune('A'+n)), FallbackMovie)] = true
	}
	if len(seen) < FallbackPaletteCount {
		t.Fatalf("palettes hit: %d; want all %d", len(seen), FallbackPaletteCount)
	}
}

func TestFallbackRenderingSizingCachingAndAmbient(t *testing.T) {
	dir := t.TempDir()
	store := New(dir)

	cases := []struct {
		kind           FallbackKind
		aspect         FallbackAspect
		smallW, smallH int
		largeW, largeH int
	}{
		{FallbackMovie, AspectPoster, 400, 600, 800, 1200},
		{FallbackMusic, AspectSquare, 480, 480, 960, 960},
		{FallbackEpisode, AspectLandscape, 640, 360, 1280, 720},
		{FallbackBook, AspectPoster, 400, 600, 800, 1200},
		{FallbackAudiobook, AspectSquare, 480, 480, 960, 960},
		{FallbackAnime, AspectPoster, 400, 600, 800, 1200},
		{FallbackComic, AspectPoster, 400, 600, 800, 1200},
		{FallbackPeriodical, AspectPoster, 400, 600, 800, 1200},
		{FallbackCollection, AspectPoster, 400, 600, 800, 1200},
		{FallbackPerson, AspectPoster, 400, 600, 800, 1200},
		{FallbackShow, AspectPoster, 400, 600, 800, 1200},
		{FallbackLive, AspectLandscape, 640, 360, 1280, 720},
	}

	for _, tc := range cases {
		id, err := store.FallbackID(tc.kind, tc.aspect, "seed-"+string(tc.kind))
		if err != nil {
			t.Fatalf("%s: %v", tc.kind, err)
		}
		small, contentType, err := store.Read(id, 320, 320)
		if err != nil || contentType != "image/png" {
			t.Fatalf("%s small: %v (%s)", tc.kind, err, contentType)
		}
		img, err := png.Decode(bytes.NewReader(small))
		if err != nil {
			t.Fatalf("%s decode small: %v", tc.kind, err)
		}
		if img.Bounds().Dx() != tc.smallW || img.Bounds().Dy() != tc.smallH {
			t.Fatalf("%s small size %dx%d; want %dx%d", tc.kind, img.Bounds().Dx(), img.Bounds().Dy(), tc.smallW, tc.smallH)
		}
		if !hasVisualContrast(img) {
			t.Fatalf("%s small rendered flat/blank", tc.kind)
		}

		// Second read hits the in-memory cache and returns the exact same slice.
		again, _, err := store.Read(id, 320, 320)
		if err != nil || !bytes.Equal(small, again) {
			t.Fatalf("%s cached read mismatch: %v", tc.kind, err)
		}

		large, contentType, err := store.Read(id, 0, 0)
		if err != nil || contentType != "image/png" {
			t.Fatalf("%s large: %v (%s)", tc.kind, err, contentType)
		}
		cfg, format, err := image.DecodeConfig(bytes.NewReader(large))
		if err != nil || format != "png" || cfg.Width != tc.largeW || cfg.Height != tc.largeH {
			t.Fatalf("%s large size %dx%d (%s) %v; want %dx%d", tc.kind, cfg.Width, cfg.Height, format, err, tc.largeW, tc.largeH)
		}
	}

	// Ambient variants also work seamlessly on fallback ids without writing to disk.
	movieID, _ := store.FallbackID(FallbackMovie, AspectPoster, "seed-ambient")
	v1, ct1, err := store.ReadAmbient(movieID)
	if err != nil || ct1 != "image/png" {
		t.Fatalf("ambient v1: %v (%s)", err, ct1)
	}
	v2, ct2, err := store.ReadAmbientV2(movieID)
	if err != nil || ct2 != "image/png" || bytes.Equal(v1, v2) {
		t.Fatalf("ambient v2: %v (%s), equal=%v", err, ct2, bytes.Equal(v1, v2))
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(v1))
	if err != nil || max(cfg.Width, cfg.Height) != 64 {
		t.Fatalf("ambient dimensions %dx%d (%v); want 64px long edge", cfg.Width, cfg.Height, err)
	}

	// Nothing was written inside the artwork folder on disk.
	if entries, err := os.ReadDir(store.dir); err == nil && len(entries) != 0 {
		t.Fatalf("fallback reads wrote %d files to disk", len(entries))
	}
}

func hasVisualContrast(img image.Image) bool {
	b := img.Bounds()
	var minL, maxL uint32 = 1 << 30, 0
	for y := b.Min.Y; y < b.Max.Y; y += 3 {
		for x := b.Min.X; x < b.Max.X; x += 3 {
			r, g, bl, _ := img.At(x, y).RGBA()
			lum := (r*299 + g*587 + bl*114) / 1000
			if lum < minL {
				minL = lum
			}
			if lum > maxL {
				maxL = lum
			}
		}
	}
	// Require visible contrast between the dark canvas and the emblem.
	return maxL-minL > 18000
}
