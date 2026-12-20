package reading

import (
	"archive/zip"
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"testing"
)

func TestReadingMemoryLimitsScaleWithHostMemory(t *testing.T) {
	if got := readingPageMemoryLimit(512 << 20); got != 96<<20 {
		t.Fatalf("512 MiB page memory limit = %d, want 96 MiB", got)
	}
	if got := readingPageMemoryLimit(1 << 30); got != 128<<20 {
		t.Fatalf("1 GiB page memory limit = %d, want 128 MiB", got)
	}
	if got := readingPageMemoryLimit(4 << 30); got != memoryLimit {
		t.Fatalf("4 GiB page memory limit = %d, want %d", got, memoryLimit)
	}
	if got := readingPageMemoryLimit(0); got != memoryLimit {
		t.Fatalf("unknown host page memory limit = %d, want %d", got, memoryLimit)
	}

	pages512, idle512, interp512 := pdfPoolSettings(512 << 20)
	pages4G, idle4G, interp4G := pdfPoolSettings(4 << 30)
	if pages512 >= pages4G || idle512 >= idle4G || !interp512 || interp4G {
		t.Fatalf("pdfPoolSettings 512M=(%d,%v,%v) 4G=(%d,%v,%v)", pages512, idle512, interp512, pages4G, idle4G, interp4G)
	}
}

func TestComicShrinkYCbCrAvoidsIntermediateRGBA(t *testing.T) {
	srcRGBA := image.NewRGBA(image.Rect(0, 0, 800, 1200))
	for y := range 1200 {
		for x := range 800 {
			srcRGBA.SetRGBA(x, y, color.RGBA{R: uint8(x), G: uint8(y), B: 120, A: 255})
		}
	}
	var jpg bytes.Buffer
	if err := jpeg.Encode(&jpg, srcRGBA, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	decoded, _, err := image.Decode(bytes.NewReader(jpg.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	ref := image.NewRGBA(decoded.Bounds())
	draw.Draw(ref, ref.Bounds(), decoded, decoded.Bounds().Min, draw.Src)

	for _, targetW := range []int{400, 500, 267} {
		got := shrink(decoded, targetW)
		wantH := max(1, decoded.Bounds().Dy()*targetW/decoded.Bounds().Dx())
		want := shrinkRGBA(ref, targetW, wantH)
		if got.Bounds() != want.Bounds() {
			t.Fatalf("width %d: bounds = %v, want %v", targetW, got.Bounds(), want.Bounds())
		}
		maxDiff := 0
		for i := range got.Pix {
			diff := int(got.Pix[i]) - int(want.Pix[i])
			if diff < 0 {
				diff = -diff
			}
			if diff > maxDiff {
				maxDiff = diff
			}
		}
		if maxDiff > 4 {
			t.Fatalf("width %d: comic YCbCr shrink max channel diff = %d, want <= 4", targetW, maxDiff)
		}
	}
}

func TestDivReciprocalExactAcrossRange(t *testing.T) {
	for count := 1; count <= 4096; count++ {
		inv := divReciprocal(count)
		for _, q := range []int{0, 1, 127, 128, 254, 255} {
			for _, rem := range []int{0, count - 1} {
				sum := q*count + rem
				if sum > 255*count {
					continue
				}
				got := int((uint64(sum) * inv) >> 32)
				want := sum / count
				if got != want {
					t.Fatalf("divReciprocal(%d) for sum=%d: got %d, want %d", count, sum, got, want)
				}
			}
		}
	}
}

func BenchmarkComicShrinkYCbCr(b *testing.B) {
	src := image.NewRGBA(image.Rect(0, 0, 2400, 3600))
	for i := 0; i < len(src.Pix); i += 4 {
		src.Pix[i], src.Pix[i+1], src.Pix[i+2], src.Pix[i+3] = uint8(i), uint8(i>>3), 100, 255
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
		_ = shrink(decoded, 1200)
	}
}

func BenchmarkCheckDirectory(b *testing.B) {
	var raw bytes.Buffer
	zw := zip.NewWriter(&raw)
	w, err := zw.Create("page001.jpg")
	if err != nil {
		b.Fatal(err)
	}
	if _, err := w.Write(bytes.Repeat([]byte("a"), 128<<10)); err != nil {
		b.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		b.Fatal(err)
	}
	data := raw.Bytes()
	reader := bytes.NewReader(data)
	size := int64(len(data))
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		if err := checkDirectory(reader, size); err != nil {
			b.Fatal(err)
		}
	}
}
