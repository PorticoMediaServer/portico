package artwork

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"io/fs"
	"os"

	xdraw "golang.org/x/image/draw"

	"github.com/PorticoMediaServer/portico/server-next/internal/atomicfile"
)

// AmbientVariant is the clients' tiny, preblurred PNG, separate from sharp sizes.
const AmbientVariant = "ambient-v1"
const AmbientVariantV2 = "ambient-v2"

// phone-app.html: album and title pages use .amb-l img { filter: ... saturate(1.5) }.
const ambientV2Saturation = 1.5

// ambientBoth builds both ambient-v1 (Web) and ambient-v2 (Native/Vega/Roku) from a single
// 64px scale and blur pass so arrival eagerly precomputes both with no cold-hit semaphore stall.
func ambientBoth(source image.Image) (v1, v2 []byte, err error) {
	a := blurAmbient(source)
	v1, err = encodeAmbientPNG(a)
	if err != nil {
		return nil, nil, err
	}
	saturateAmbient(a)
	v2, err = encodeAmbientPNG(a)
	if err != nil {
		return nil, nil, err
	}
	return v1, v2, nil
}

func ambientPNG(source image.Image, saturate bool) ([]byte, error) {
	a := blurAmbient(source)
	if saturate {
		saturateAmbient(a)
	}
	return encodeAmbientPNG(a)
}

func blurAmbient(source image.Image) *image.RGBA {
	w, h := source.Bounds().Dx(), source.Bounds().Dy()
	if edge := max(w, h); edge > 64 {
		w, h = max(1, w*64/edge), max(1, h*64/edge)
	}
	small := image.NewNRGBA(image.Rect(0, 0, w, h))
	xdraw.CatmullRom.Scale(small, small.Bounds(), source, source.Bounds(), draw.Src, nil)
	a := image.NewRGBA(small.Bounds())
	draw.Draw(a, a.Bounds(), small, small.Bounds().Min, draw.Src)
	b := image.NewRGBA(a.Bounds())
	for pass := 0; pass < 3; pass++ {
		ambientBoxPass(b, a, true)
		ambientBoxPass(a, b, false)
	}
	return a
}

func saturateAmbient(a *image.RGBA) {
	// CSS saturate's sRGB matrix, applied to premultiplied channels; preserve alpha.
	for i := 0; i < len(a.Pix); i += 4 {
		p := a.Pix[i : i+4]
		grey := .213*float64(p[0]) + .715*float64(p[1]) + .072*float64(p[2])
		for c := 0; c < 3; c++ {
			value := grey + ambientV2Saturation*(float64(p[c])-grey)
			p[c] = uint8(min(float64(p[3]), max(0, value)) + .5)
		}
	}
}

func encodeAmbientPNG(a *image.RGBA) ([]byte, error) {
	out := acquireEncodeBuf()
	defer releaseEncodeBuf(out)
	if err := png.Encode(out, a); err != nil {
		return nil, err
	}
	return bytes.Clone(out.Bytes()), nil
}

func ambientBoxPass(dst, src *image.RGBA, horizontal bool) {
	const radius = 4
	for y := 0; y < src.Rect.Dy(); y++ {
		for x := 0; x < src.Rect.Dx(); x++ {
			var r, g, b, a uint32
			for offset := -radius; offset <= radius; offset++ {
				sx, sy := x, y
				if horizontal {
					sx = min(src.Rect.Dx()-1, max(0, x+offset))
				} else {
					sy = min(src.Rect.Dy()-1, max(0, y+offset))
				}
				c := src.RGBAAt(sx, sy)
				r, g, b, a = r+uint32(c.R), g+uint32(c.G), b+uint32(c.B), a+uint32(c.A)
			}
			const n = 2*radius + 1
			dst.SetRGBA(x, y, color.RGBA{uint8((r + n/2) / n), uint8((g + n/2) / n), uint8((b + n/2) / n), uint8((a + n/2) / n)})
		}
	}
}

// ReadAmbient serves a stored variant. Pictures from before this variant existed
// get it once from their stored small copy, then use the same file on every read.
func (s *Store) ReadAmbient(id string) ([]byte, string, error) {
	return s.readAmbient(id, AmbientVariant)
}

// ReadAmbientV2 lazily makes the native wash from the stored sharp copy, never from v1.
func (s *Store) ReadAmbientV2(id string) ([]byte, string, error) {
	return s.readAmbient(id, AmbientVariantV2)
}

// OpenAmbient returns an open file (or in-memory bytes for generated fallbacks and freshly
// built ambient copies) for the requested ambient variant.
func (s *Store) OpenAmbient(id, variant string) (Opened, error) {
	if !ValidID(id) {
		return Opened{}, ErrNotFound
	}
	if spec, ok := s.lookupFallback(id); ok {
		data, contentType, err := s.readFallbackAmbient(spec, variant)
		if err != nil {
			return Opened{}, err
		}
		return Opened{Data: data, Size: int64(len(data)), ContentType: contentType}, nil
	}
	place := s.place(id, variant)
	f, err := os.Open(place)
	if err == nil {
		info, statErr := f.Stat()
		if statErr != nil {
			f.Close()
			return Opened{}, statErr
		}
		return Opened{File: f, Size: info.Size(), ContentType: "image/png"}, nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return Opened{}, err
	}
	data, err := s.buildAmbient(id, variant)
	if err != nil {
		return Opened{}, err
	}
	return Opened{Data: data, Size: int64(len(data)), ContentType: "image/png"}, nil
}

func (s *Store) readAmbient(id, variant string) ([]byte, string, error) {
	if !ValidID(id) {
		return nil, "", ErrNotFound
	}
	if spec, ok := s.lookupFallback(id); ok {
		return s.readFallbackAmbient(spec, variant)
	}
	place := s.place(id, variant)
	data, err := os.ReadFile(place)
	if !errors.Is(err, fs.ErrNotExist) {
		return data, "image/png", err
	}
	data, err = s.buildAmbient(id, variant)
	return data, "image/png", err
}

func (s *Store) buildAmbient(id, variant string) ([]byte, error) {
	return s.ambientFlight.do(ambientFlightKey{id: id, variant: variant}, func() ([]byte, error) {
		place := s.place(id, variant)
		if data, err := os.ReadFile(place); !errors.Is(err, fs.ErrNotExist) {
			return data, err
		}
		release := acquireDecode()
		defer release()
		// A concurrent arrival or first request may have written it while we waited.
		if data, err := os.ReadFile(place); !errors.Is(err, fs.ErrNotExist) {
			return data, err
		}
		sharp, _, err := s.Read(id, 1, 1)
		if err != nil {
			return nil, err
		}
		source, _, err := image.Decode(bytes.NewReader(sharp))
		if err != nil {
			return nil, err
		}
		data, err := ambientPNG(source, variant == AmbientVariantV2)
		if err == nil {
			unlock := s.lockID(id)
			if _, statErr := os.Stat(s.place(id, "small")); statErr == nil {
				err = atomicfile.Write(place, data, 0o644)
			}
			unlock()
		}
		return data, err
	})
}
