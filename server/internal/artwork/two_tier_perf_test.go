package artwork

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"testing"
)

func TestTwoTierArtworkConstantsCapsAndEagerAmbient(t *testing.T) {
	if Artwork.Small != 500 || Artwork.SmallCap != 65_000 {
		t.Fatalf("Artwork small = %d / %d, want 500 / 65000", Artwork.Small, Artwork.SmallCap)
	}
	if Artwork.Large != 1920 || Artwork.LargeCap != 220_000 {
		t.Fatalf("Artwork large = %d / %d, want 1920 / 220000", Artwork.Large, Artwork.LargeCap)
	}
	if len(Artwork.SmallQualities) != 2 || Artwork.SmallQualities[0] != 80 || Artwork.SmallQualities[1] != 74 {
		t.Fatalf("Artwork SmallQualities = %v, want [80 74]", Artwork.SmallQualities)
	}
	if len(Artwork.LargeQualities) != 2 || Artwork.LargeQualities[0] != 80 || Artwork.LargeQualities[1] != 72 {
		t.Fatalf("Artwork LargeQualities = %v, want [80 72]", Artwork.LargeQualities)
	}
	if ProfilePicture.Small != 160 || ProfilePicture.Large != 512 {
		t.Fatalf("ProfilePicture = %d/%d, want 160/512", ProfilePicture.Small, ProfilePicture.Large)
	}

	s := New(t.TempDir())
	// High-entropy 2560x1440 backdrop JPEG exercises shrinking + quality ladder capping.
	backdrop := image.NewRGBA(image.Rect(0, 0, 2560, 1440))
	for y := 0; y < 1440; y++ {
		for x := 0; x < 2560; x++ {
			r := uint8((x*3 + y*5) ^ (x >> 2))
			g := uint8((x*7 + y*11) ^ (y >> 2))
			b := uint8((x*13 + y*17) ^ ((x + y) >> 3))
			backdrop.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, backdrop, &jpeg.Options{Quality: 92}); err != nil {
		t.Fatal(err)
	}
	const jpgID = "0123456789abcdef0123456789abcdef"
	w, h, err := s.PutSized(jpgID, jpgBuf.Bytes(), Artwork)
	if err != nil {
		t.Fatal(err)
	}
	if w != 1920 || h != 1080 {
		t.Fatalf("PutSized large dimensions = %dx%d, want 1920x1080", w, h)
	}
	smallData, smallCT, err := s.Read(jpgID, 1, 1)
	if err != nil || smallCT != "image/jpeg" {
		t.Fatalf("small read: %q %v", smallCT, err)
	}
	if sw, sh, fmtName := size(t, smallData); sw != 500 || sh != 281 || fmtName != "jpeg" {
		t.Fatalf("small size = %dx%d %s, want 500x281 jpeg", sw, sh, fmtName)
	}
	largeData, largeCT, err := s.Read(jpgID, 0, 0)
	if err != nil || largeCT != "image/jpeg" {
		t.Fatalf("large read: %q %v", largeCT, err)
	}
	if lw, lh, fmtName := size(t, largeData); lw != 1920 || lh != 1080 || fmtName != "jpeg" {
		t.Fatalf("large size = %dx%d %s, want 1920x1080 jpeg", lw, lh, fmtName)
	}
	// Both ambient-v1 and ambient-v2 must exist eagerly on disk right after PutSized.
	for _, variant := range []string{AmbientVariant, AmbientVariantV2} {
		if _, err := os.Stat(s.place(jpgID, variant)); err != nil {
			t.Fatalf("variant %s not eagerly written: %v", variant, err)
		}
		opened, err := s.OpenAmbient(jpgID, variant)
		if err != nil {
			t.Fatalf("OpenAmbient(%s): %v", variant, err)
		}
		if opened.File == nil || opened.ContentType != "image/png" {
			opened.Close()
			t.Fatalf("OpenAmbient(%s) did not serve prebuilt disk file (file=%v ct=%q)", variant, opened.File != nil, opened.ContentType)
		}
		opened.Close()
	}

	// Dimensions() caches large dimensions across warm and cold meta cache lookups.
	if dw, dh, ok := s.Dimensions(jpgID); !ok || dw != 1920 || dh != 1080 {
		t.Fatalf("warm Dimensions = %dx%d ok=%v, want 1920x1080 true", dw, dh, ok)
	}
	s.forgetMeta(jpgID)
	if dw, dh, ok := s.Dimensions(jpgID); !ok || dw != 1920 || dh != 1080 {
		t.Fatalf("cold Dimensions = %dx%d ok=%v, want 1920x1080 true", dw, dh, ok)
	}
	if m, cached := s.getMeta(jpgID); !cached || m.largeW != 1920 || m.largeH != 1080 {
		t.Fatalf("cold Dimensions did not populate meta cache: %+v ok=%v", m, cached)
	}

	// Transparent PNG logo stays PNG in both 500px small and 1920px large tiers.
	logo := image.NewNRGBA(image.Rect(0, 0, 2400, 1000))
	for y := 200; y < 800; y++ {
		for x := 200; x < 2200; x++ {
			logo.SetNRGBA(x, y, color.NRGBA{R: 240, G: 200, B: 60, A: 255})
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, logo); err != nil {
		t.Fatal(err)
	}
	const pngID = "fedcba9876543210fedcba9876543210"
	lw, lh, err := s.PutSized(pngID, pngBuf.Bytes(), Artwork)
	if err != nil || lw != 1920 || lh != 800 {
		t.Fatalf("PutSized logo = %dx%d %v, want 1920x800", lw, lh, err)
	}
	smallLogo, ct, err := s.Read(pngID, 1, 1)
	if err != nil || ct != "image/png" {
		t.Fatalf("small logo: %q %v", ct, err)
	}
	if sw, sh, fmtName := size(t, smallLogo); sw != 500 || sh != 208 || fmtName != "png" {
		t.Fatalf("small logo = %dx%d %s, want 500x208 png", sw, sh, fmtName)
	}
}
