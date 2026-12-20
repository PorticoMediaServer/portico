package artwork

import (
	"image"
	"math"
)

type rgb struct {
	r, g, b float64
}

type fallbackPalette struct {
	top           rgb
	bottom        rgb
	glowPrimary   rgb
	glowSecondary rgb
	emblemTop     rgb
	emblemBottom  rgb
	ring          rgb
}

// Six restrained dark editorial palettes anchored to Portico's deep midnight-navy base (#071018),
// so rows of unmatched titles look curated and varied without breaking visual cohesion.
var fallbackPalettes = [FallbackPaletteCount]fallbackPalette{
	// Midnight Teal (Portico signature)
	{
		top:           rgb{0x0D, 0x1D, 0x2A},
		bottom:        rgb{0x06, 0x0E, 0x15},
		glowPrimary:   rgb{0x1D, 0x62, 0x7A},
		glowSecondary: rgb{0x10, 0x3A, 0x4E},
		emblemTop:     rgb{0xBD, 0xDB, 0xE6},
		emblemBottom:  rgb{0x7C, 0xA4, 0xB5},
		ring:          rgb{0x96, 0xC4, 0xD6},
	},
	// Slate Indigo
	{
		top:           rgb{0x10, 0x18, 0x2B},
		bottom:        rgb{0x07, 0x0C, 0x16},
		glowPrimary:   rgb{0x2D, 0x46, 0x7E},
		glowSecondary: rgb{0x18, 0x29, 0x52},
		emblemTop:     rgb{0xC2, 0xCF, 0xEC},
		emblemBottom:  rgb{0x83, 0x96, 0xBE},
		ring:          rgb{0x9D, 0xB2, 0xDF},
	},
	// Abyssal Pine
	{
		top:           rgb{0x0C, 0x1E, 0x22},
		bottom:        rgb{0x06, 0x0F, 0x13},
		glowPrimary:   rgb{0x1B, 0x5E, 0x5B},
		glowSecondary: rgb{0x0F, 0x39, 0x3D},
		emblemTop:     rgb{0xB7, 0xDC, 0xD8},
		emblemBottom:  rgb{0x77, 0xA6, 0xA3},
		ring:          rgb{0x92, 0xC6, 0xC1},
	},
	// Nocturne Plum
	{
		top:           rgb{0x16, 0x15, 0x28},
		bottom:        rgb{0x09, 0x0B, 0x15},
		glowPrimary:   rgb{0x4A, 0x36, 0x6B},
		glowSecondary: rgb{0x28, 0x1E, 0x44},
		emblemTop:     rgb{0xD1, 0xC6, 0xE6},
		emblemBottom:  rgb{0x95, 0x88, 0xB3},
		ring:          rgb{0xB4, 0xA5, 0xD2},
	},
	// Smoked Bronze
	{
		top:           rgb{0x18, 0x19, 0x21},
		bottom:        rgb{0x09, 0x0D, 0x13},
		glowPrimary:   rgb{0x5E, 0x47, 0x30},
		glowSecondary: rgb{0x34, 0x29, 0x20},
		emblemTop:     rgb{0xDE, 0xCF, 0xBC},
		emblemBottom:  rgb{0xA4, 0x93, 0x7E},
		ring:          rgb{0xC4, 0xB2, 0x9C},
	},
	// Steel Horizon
	{
		top:           rgb{0x11, 0x1F, 0x2D},
		bottom:        rgb{0x07, 0x0F, 0x17},
		glowPrimary:   rgb{0x2B, 0x54, 0x74},
		glowSecondary: rgb{0x16, 0x32, 0x4A},
		emblemTop:     rgb{0xC4, 0xD7, 0xE6},
		emblemBottom:  rgb{0x84, 0x9F, 0xB5},
		ring:          rgb{0xA0, 0xBC, 0xD1},
	},
}

// 4x4 Bayer ordered dithering offsets in [-0.5, +0.5] to eliminate 8-bit dark-gradient banding
// while preserving repeating patterns that compress cleanly in PNG.
var bayer4 = [4][4]float64{
	{-0.46875, 0.03125, -0.34375, 0.15625},
	{0.28125, -0.21875, 0.40625, -0.09375},
	{-0.28125, 0.21875, -0.40625, 0.09375},
	{0.46875, -0.03125, 0.34375, -0.15625},
}

// FallbackDimensions returns the pixel dimensions of one generated fallback card variant ("small" or "large").
func FallbackDimensions(aspect FallbackAspect, size string) (int, int) {
	large := size == "large"
	switch aspect {
	case AspectSquare:
		if large {
			return 960, 960
		}
		return 480, 480
	case AspectLandscape:
		if large {
			return 1280, 720
		}
		return 640, 360
	default:
		if large {
			return 800, 1200
		}
		return 400, 600
	}
}

// RenderFallbackImage draws one clean editorial fallback card at the given pixel dimensions.
func RenderFallbackImage(spec FallbackSpec, width, height int) *image.RGBA {
	pal := fallbackPalettes[spec.Palette%FallbackPaletteCount]
	img := image.NewRGBA(image.Rect(0, 0, width, height))

	fw, fh := float64(width), float64(height)
	minEdge := min(fw, fh)
	cx := fw * 0.5
	cy := fh * 0.5
	if spec.Aspect == AspectPoster {
		// Optical vertical balance for tall cards whose title is drawn below the frame.
		cy = fh * 0.485
	}

	// Medallion and icon geometry scaled cleanly from the shorter card edge.
	medallionR := minEdge * 0.19
	iconScale := minEdge * 0.11
	invIconScale := 1.0 / iconScale
	aaIcon := 1.15 * invIconScale
	shadowOffsetY := iconScale * 0.045
	shadowSoft := 0.11

	// Directional glow centers in pixel coordinates.
	g1x, g1y := fw*0.24, fh*0.18
	g1InvR := 1.0 / (max(fw, fh) * 0.72)
	g2x, g2y := fw*0.84, fh*0.86
	g2InvR := 1.0 / (max(fw, fh) * 0.68)
	haloInvR := 1.0 / (minEdge * 0.44)

	// Hairline inner edge thickness scales cleanly between small and large renditions.
	borderPx := max(1.0, math.Round(minEdge/420.0))

	iconFn := fallbackIconSDF(spec.Kind)

	// Bounding box for emblem + medallion so we skip SDF evaluation on outer pixels.
	medPad := medallionR + 6.0
	mLeft := max(0, int(math.Floor(cx-medPad)))
	mRight := min(width-1, int(math.Ceil(cx+medPad)))
	mTop := max(0, int(math.Floor(cy-medPad)))
	mBottom := min(height-1, int(math.Ceil(cy+medPad)))

	iconPad := iconScale * 1.35
	iLeft := max(0, int(math.Floor(cx-iconPad)))
	iRight := min(width-1, int(math.Ceil(cx+iconPad)))
	iTop := max(0, int(math.Floor(cy-iconPad)))
	iBottom := min(height-1, int(math.Ceil(cy+iconPad+shadowOffsetY)))

	// Precompute separable 1D Gaussian curves so the pixel loop replaces millions of Exp calls
	// with simple multiplies: exp(-(dx^2 + dy^2) * k) == exp(-dx^2 * k) * exp(-dy^2 * k).
	g1xTab := make([]float64, width)
	g2xTab := make([]float64, width)
	hxTab := make([]float64, width)
	vx2Tab := make([]float64, width)
	for x := range width {
		fx := float64(x) + 0.5
		dx1 := (fx - g1x) * g1InvR
		g1xTab[x] = math.Exp(-dx1 * dx1 * 2.35)
		dx2 := (fx - g2x) * g2InvR
		g2xTab[x] = math.Exp(-dx2 * dx2 * 2.6)
		dxc := (fx - cx) * haloInvR
		hxTab[x] = math.Exp(-dxc * dxc * 2.8)
		vx := (fx/fw - 0.5) * 2.0
		vx2Tab[x] = vx * vx
	}

	for y := range height {
		fy := float64(y) + 0.5
		v := fy / fh
		rowOff := y * img.Stride
		bayerRow := bayer4[y&3]
		inMedY := y >= mTop && y <= mBottom
		inIconY := y >= iTop && y <= iBottom
		dy1 := (fy - g1y) * g1InvR
		g1yVal := math.Exp(-dy1*dy1*2.35) * 0.36
		dy2 := (fy - g2y) * g2InvR
		g2yVal := math.Exp(-dy2*dy2*2.6) * 0.16
		dyc := (fy - cy) * haloInvR
		hyVal := math.Exp(-dyc*dyc*2.8) * 0.15
		vy := (v - 0.5) * 2.0
		vy2 := vy * vy
		edgeY := min(float64(y), float64(height-1-y))

		for x := range width {
			fx := float64(x) + 0.5
			u := fx / fw

			// Base vertical + subtle diagonal midnight gradient.
			gradT := clamp01(0.80*v + 0.20*u)
			r := lerp(pal.top.r, pal.bottom.r, gradT)
			g := lerp(pal.top.g, pal.bottom.g, gradT)
			b := lerp(pal.top.b, pal.bottom.b, gradT)

			// Upper-left architectural radial ambient glow.
			glow1 := g1xTab[x] * g1yVal
			r = lerp(r, pal.glowPrimary.r, glow1)
			g = lerp(g, pal.glowPrimary.g, glow1)
			b = lerp(b, pal.glowPrimary.b, glow1)

			// Soft lower-right atmospheric counter-glow.
			glow2 := g2xTab[x] * g2yVal
			r = lerp(r, pal.glowSecondary.r, glow2)
			g = lerp(g, pal.glowSecondary.g, glow2)
			b = lerp(b, pal.glowSecondary.b, glow2)

			// Subtle luminous pool behind the centered emblem.
			halo := hxTab[x] * hyVal
			r = lerp(r, pal.glowPrimary.r*1.12, halo)
			g = lerp(g, pal.glowPrimary.g*1.12, halo)
			b = lerp(b, pal.glowPrimary.b*1.12, halo)

			// Gentle outer corner vignette.
			vig := 1.0 - 0.22*smoothstep(0.55, 1.38, math.Sqrt(vx2Tab[x]+vy2))
			r *= vig
			g *= vig
			b *= vig

			// Subtle frosted circular medallion behind the emblem.
			if inMedY && x >= mLeft && x <= mRight {
				dx, dy := fx-cx, fy-cy
				dist := math.Sqrt(dx*dx + dy*dy)
				discAlpha := 1.0 - smoothstep(medallionR-0.8, medallionR+0.8, dist)
				if discAlpha > 0 {
					// Whisper-soft frosted glass fill, slightly brighter toward the top.
					topBias := clamp01(0.5 - dy/(2.0*medallionR))
					fillA := (0.032 + 0.028*topBias) * discAlpha
					r = lerp(r, 255, fillA)
					g = lerp(g, 255, fillA)
					b = lerp(b, 255, fillA)
				}
				// Delicate 1px hairline ring with soft upper specular catch-light.
				ringDist := math.Abs(dist - medallionR)
				ringW := max(0.85, borderPx*0.75)
				ringAlpha := 1.0 - smoothstep(ringW-0.55, ringW+0.55, ringDist)
				if ringAlpha > 0 {
					topCatch := clamp01(0.5 - dy/(2.0*medallionR))
					ra := (0.08 + 0.12*topCatch) * ringAlpha
					r = lerp(r, pal.ring.r, ra)
					g = lerp(g, pal.ring.g, ra)
					b = lerp(b, pal.ring.b, ra)
				}
			}

			// Centered anti-aliased SDF emblem with subtle soft shadow and top-to-bottom sheen.
			if inIconY && x >= iLeft && x <= iRight {
				ix := (fx - cx) * invIconScale
				iy := (fy - cy) * invIconScale

				// Soft drop shadow.
				sdShadow := iconFn(ix, (fy-cy-shadowOffsetY)*invIconScale)
				shadowA := (1.0 - smoothstep(-shadowSoft*0.5, shadowSoft, sdShadow)) * 0.28
				if shadowA > 0 {
					r = lerp(r, 2, shadowA)
					g = lerp(g, 5, shadowA)
					b = lerp(b, 9, shadowA)
				}

				// Crisp anti-aliased glyph fill/stroke.
				sd := iconFn(ix, iy)
				cov := 1.0 - smoothstep(-aaIcon*0.5, aaIcon*0.5, sd)
				if cov > 0 {
					sheen := clamp01((iy + 0.85) / 1.7)
					er := lerp(pal.emblemTop.r, pal.emblemBottom.r, sheen)
					eg := lerp(pal.emblemTop.g, pal.emblemBottom.g, sheen)
					eb := lerp(pal.emblemTop.b, pal.emblemBottom.b, sheen)
					alpha := cov * 0.92
					r = lerp(r, er, alpha)
					g = lerp(g, eg, alpha)
					b = lerp(b, eb, alpha)
				}
			}

			// Crisp hairline inner edge highlight (top sheen fading subtly along sides and bottom).
			edgeDist := min(min(float64(x), float64(width-1-x)), edgeY)
			if edgeDist < borderPx {
				edgeAlpha := 0.045
				if float64(y) < borderPx {
					// Subtle specular catch along the top edge.
					centerBoost := 1.0 - 0.55*math.Abs(u-0.5)*2.0
					edgeAlpha = 0.08 + 0.08*centerBoost
				} else if float64(x) < borderPx || float64(width-1-x) < borderPx {
					edgeAlpha = 0.035 + 0.055*(1.0-v)
				}
				r = lerp(r, pal.ring.r*1.12, edgeAlpha)
				g = lerp(g, pal.ring.g*1.12, edgeAlpha)
				b = lerp(b, pal.ring.b*1.12, edgeAlpha)
			}

			dither := bayerRow[x&3] * 0.85
			p := rowOff + x*4
			img.Pix[p] = clampByte(r + dither)
			img.Pix[p+1] = clampByte(g + dither)
			img.Pix[p+2] = clampByte(b + dither)
			img.Pix[p+3] = 255
		}
	}
	return img
}

func lerp(a, b, t float64) float64 { return a + (b-a)*t }

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func clampByte(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(v + 0.5)
}

func smoothstep(e0, e1, x float64) float64 {
	t := clamp01((x - e0) / (e1 - e0))
	return t * t * (3 - 2*t)
}
