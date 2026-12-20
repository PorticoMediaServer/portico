package artwork

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"sync"
	"testing"
	"time"
)

func TestOpenServesDiskFilesAndTracksMetaCache(t *testing.T) {
	s := New(t.TempDir())
	poster := image.NewRGBA(image.Rect(0, 0, 1200, 1800))
	for y := range 1800 {
		for x := range 1200 {
			poster.SetRGBA(x, y, color.RGBA{R: uint8(x), G: uint8(y), B: 180, A: 255})
		}
	}
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, poster, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	const id = "abcdef0123456789"
	if err := s.Put(id, encoded.Bytes()); err != nil {
		t.Fatal(err)
	}

	// Open with small dimensions returns an open disk file and populates metadata cache.
	smallPic, err := s.Open(id, 300, 450)
	if err != nil {
		t.Fatal(err)
	}
	if smallPic.File == nil || smallPic.Size <= 0 || smallPic.ContentType != "image/jpeg" {
		smallPic.Close()
		t.Fatalf("small Open = file:%v size:%d type:%q", smallPic.File != nil, smallPic.Size, smallPic.ContentType)
	}
	smallPic.Close()

	// Cold metadata cache (e.g. after server restart) populates on first Open and avoids rereading headers after.
	s.forgetMeta(id)
	coldSmall, err := s.Open(id, 300, 450)
	if err != nil {
		t.Fatal(err)
	}
	coldSmall.Close()
	m, ok := s.getMeta(id)
	if !ok || m.smallW != 333 || m.smallH != 500 || m.smallType != "image/jpeg" {
		t.Fatalf("cached meta after cold small open = %+v (ok=%v)", m, ok)
	}

	largePic, err := s.Open(id, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if largePic.File == nil || largePic.Size <= smallPic.Size || largePic.ContentType != "image/jpeg" {
		largePic.Close()
		t.Fatalf("large Open = file:%v size:%d (small %d) type:%q", largePic.File != nil, largePic.Size, smallPic.Size, largePic.ContentType)
	}
	largePic.Close()

	// Sweep invalidates metadata cache so subsequent Open returns ErrNotFound.
	removed, err := s.Sweep(context.Background(), time.Now().Add(time.Hour), func(string) bool { return false })
	if err != nil || removed != 1 {
		t.Fatalf("Sweep = %d, %v", removed, err)
	}
	if _, ok := s.getMeta(id); ok {
		t.Fatal("Sweep left stale metadata in cache")
	}
	if _, err := s.Open(id, 300, 450); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Open after Sweep = %v, want ErrNotFound", err)
	}
}

func TestShrinkDirectPathsMatchReferenceRGBA(t *testing.T) {
	// Construct a JPEG and decode it so we exercise real *image.YCbCr subsampling.
	srcRGBA := image.NewRGBA(image.Rect(0, 0, 640, 480))
	for y := range 480 {
		for x := range 640 {
			srcRGBA.SetRGBA(x, y, color.RGBA{
				R: uint8((x * 255) / 640),
				G: uint8((y * 255) / 480),
				B: uint8(((x + y) * 127) / 1120),
				A: 255,
			})
		}
	}
	var jpg bytes.Buffer
	if err := jpeg.Encode(&jpg, srcRGBA, &jpeg.Options{Quality: 92}); err != nil {
		t.Fatal(err)
	}
	decoded, _, err := image.Decode(bytes.NewReader(jpg.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := decoded.(*image.YCbCr); !ok {
		t.Fatalf("expected *image.YCbCr from jpeg.Decode, got %T", decoded)
	}
	ref := image.NewRGBA(decoded.Bounds())
	draw.Draw(ref, ref.Bounds(), decoded, decoded.Bounds().Min, draw.Src)

	gotYCbCr := shrink(decoded, 200)
	wantYCbCr := shrinkRGBA(ref, gotYCbCr.Bounds().Dx(), gotYCbCr.Bounds().Dy())
	if gotYCbCr.Bounds() != wantYCbCr.Bounds() {
		t.Fatalf("YCbCr bounds %v != %v", gotYCbCr.Bounds(), wantYCbCr.Bounds())
	}
	maxDiff := 0
	for i := range gotYCbCr.Pix {
		diff := int(gotYCbCr.Pix[i]) - int(wantYCbCr.Pix[i])
		if diff < 0 {
			diff = -diff
		}
		if diff > maxDiff {
			maxDiff = diff
		}
	}
	if maxDiff > 2 {
		t.Fatalf("YCbCr direct shrink max channel diff = %d, want <= 2", maxDiff)
	}

	// Non-premultiplied transparent NRGBA must match RGBA reference exactly.
	nrgba := image.NewNRGBA(image.Rect(0, 0, 200, 160))
	for y := range 160 {
		for x := range 200 {
			nrgba.SetNRGBA(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 200, A: uint8((x + y) % 256)})
		}
	}
	refNRGBA := image.NewRGBA(nrgba.Bounds())
	draw.Draw(refNRGBA, refNRGBA.Bounds(), nrgba, nrgba.Bounds().Min, draw.Src)
	gotNRGBA := shrink(nrgba, 80)
	wantNRGBA := shrinkRGBA(refNRGBA, gotNRGBA.Bounds().Dx(), gotNRGBA.Bounds().Dy())
	if !bytes.Equal(gotNRGBA.Pix, wantNRGBA.Pix) {
		t.Fatal("NRGBA direct shrink differed from reference premultiplied RGBA shrink")
	}

	// Grayscale must match RGBA reference exactly.
	gray := image.NewGray(image.Rect(0, 0, 200, 160))
	for y := range 160 {
		for x := range 200 {
			gray.SetGray(x, y, color.Gray{Y: uint8((x*3 + y*5) % 256)})
		}
	}
	refGray := image.NewRGBA(gray.Bounds())
	draw.Draw(refGray, refGray.Bounds(), gray, gray.Bounds().Min, draw.Src)
	gotGray := shrink(gray, 80)
	wantGray := shrinkRGBA(refGray, gotGray.Bounds().Dx(), gotGray.Bounds().Dy())
	if !bytes.Equal(gotGray.Pix, wantGray.Pix) {
		t.Fatal("Gray direct shrink differed from reference RGBA shrink")
	}
}

func TestFallbackCacheBoundsMemoryTrimsSlackAndCoalescesBurst(t *testing.T) {
	s := New(t.TempDir())
	s.fallbackLimit = 180 << 10

	// Concurrent burst for the same cold fallback and cold ambient-v2 must succeed without races.
	id, err := s.FallbackID(FallbackMovie, AspectPoster, "burst-seed")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errs := make(chan error, 32)
	for range 16 {
		wg.Go(func() {
			data, ct, err := s.Read(id, 300, 450)
			if err != nil || ct != "image/png" || len(data) == 0 {
				errs <- errors.New("fallback burst read failed")
				return
			}
			if cap(data) > len(data)+16<<10 {
				errs <- errors.New("fallback cache retained untrimmed buffer slack")
			}
		})
		wg.Go(func() {
			pic, err := s.OpenAmbient(id, AmbientVariantV2)
			if err != nil || pic.ContentType != "image/png" || pic.Size == 0 {
				errs <- errors.New("fallback ambient burst failed")
			}
			pic.Close()
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	// Filling more distinct fallbacks than fallbackLimit evicts oldest entries under the byte cap.
	for i, kind := range []FallbackKind{
		FallbackMovie, FallbackShow, FallbackEpisode, FallbackAnime, FallbackMusic,
		FallbackAudiobook, FallbackBook, FallbackComic, FallbackPeriodical, FallbackCollection,
	} {
		fid, err := s.FallbackID(kind, defaultAspectByKind[kind], "cap-"+string(rune('a'+i)))
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := s.Read(fid, 0, 0); err != nil {
			t.Fatal(err)
		}
	}
	s.fallbackMu.Lock()
	used, limit := s.fallbackBytes, s.fallbackLimit
	s.fallbackMu.Unlock()
	if used > limit {
		t.Fatalf("fallbackCache bytes = %d, exceeded limit %d", used, limit)
	}
}

func TestDecodeConcurrencyScalesWithMemory(t *testing.T) {
	if got := decodeConcurrency(512 << 20); got != 1 {
		t.Fatalf("decodeConcurrency(512M) = %d, want 1", got)
	}
	if got := decodeConcurrency(4 << 30); got != 2 {
		t.Fatalf("decodeConcurrency(4G) = %d, want 2", got)
	}
}

func BenchmarkArtworkShrinkYCbCr(b *testing.B) {
	src := image.NewRGBA(image.Rect(0, 0, 2400, 1600))
	for i := 0; i < len(src.Pix); i += 4 {
		src.Pix[i], src.Pix[i+1], src.Pix[i+2], src.Pix[i+3] = uint8(i), uint8(i>>2), 140, 255
	}
	var jpg bytes.Buffer
	if err := jpeg.Encode(&jpg, src, &jpeg.Options{Quality: 85}); err != nil {
		b.Fatal(err)
	}
	decoded, _, err := image.Decode(bytes.NewReader(jpg.Bytes()))
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		_ = shrink(decoded, 800)
	}
}

func BenchmarkArtworkOpenCached(b *testing.B) {
	s := New(b.TempDir())
	var jpg bytes.Buffer
	if err := jpeg.Encode(&jpg, image.NewRGBA(image.Rect(0, 0, 1200, 1800)), nil); err != nil {
		b.Fatal(err)
	}
	const id = "0123456789abcdef"
	if err := s.Put(id, jpg.Bytes()); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		pic, err := s.Open(id, 300, 450)
		if err != nil {
			b.Fatal(err)
		}
		pic.Close()
	}
}
