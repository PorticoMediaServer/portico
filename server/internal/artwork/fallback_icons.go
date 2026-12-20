package artwork

import "math"

// sdfFunc evaluates a centered emblem's signed distance in normalized [-1, +1] icon coordinates
// (negative inside the glyph, positive outside).
type sdfFunc func(x, y float64) float64

const (
	strokeMed  = 0.052 // half-width of standard editorial icon strokes
	strokeThin = 0.038 // half-width of inner detail lines
)

func fallbackIconSDF(kind FallbackKind) sdfFunc {
	switch kind {
	case FallbackMovie:
		return sdfMovie
	case FallbackShow:
		return sdfShow
	case FallbackEpisode:
		return sdfEpisode
	case FallbackAnime:
		return sdfAnime
	case FallbackMusic:
		return sdfMusic
	case FallbackAudiobook:
		return sdfAudiobook
	case FallbackBook:
		return sdfBook
	case FallbackComic:
		return sdfComic
	case FallbackPeriodical:
		return sdfPeriodical
	case FallbackCollection:
		return sdfCollection
	case FallbackPerson:
		return sdfPerson
	case FallbackLive:
		return sdfLive
	default:
		return sdfMovie
	}
}

// --- SDF primitives ---

func sdCircle(x, y, cx, cy, r float64) float64 {
	return math.Hypot(x-cx, y-cy) - r
}

func sdRoundedBox(x, y, cx, cy, bx, by, r float64) float64 {
	qx := math.Abs(x-cx) - bx + r
	qy := math.Abs(y-cy) - by + r
	return math.Hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r
}

func sdSegment(x, y, ax, ay, bx, by, r float64) float64 {
	pax, pay := x-ax, y-ay
	bax, bay := bx-ax, by-ay
	denom := bax*bax + bay*bay
	h := 0.0
	if denom > 0 {
		h = clamp01((pax*bax + pay*bay) / denom)
	}
	return math.Hypot(pax-bax*h, pay-bay*h) - r
}

// sdArc draws a circular arc centered at (cx, cy) with radius rad, oriented along unit direction
// (dirX, dirY), spanning ±halfAngle around that direction, with stroke half-width sw.
func sdArc(x, y, cx, cy, rad, dirX, dirY, halfAngle, sw float64) float64 {
	px, py := x-cx, y-cy
	// Rotate into local frame where the arc center points along +X.
	lx := px*dirX + py*dirY
	ly := math.Abs(-px*dirY + py*dirX)
	scx, scy := math.Cos(halfAngle), math.Sin(halfAngle)
	if scy*lx > scx*ly {
		return math.Abs(math.Hypot(lx, ly)-rad) - sw
	}
	return math.Hypot(lx-rad*scx, ly-rad*scy) - sw
}

// sdTriangle returns exact signed distance to a triangle with vertices a, b, c.
func sdTriangle(px, py, ax, ay, bx, by, cx, cy float64) float64 {
	e0x, e0y := bx-ax, by-ay
	e1x, e1y := cx-bx, cy-by
	e2x, e2y := ax-cx, ay-cy
	v0x, v0y := px-ax, py-ay
	v1x, v1y := px-bx, py-by
	v2x, v2y := px-cx, py-cy

	t0 := clamp01((v0x*e0x + v0y*e0y) / (e0x*e0x + e0y*e0y))
	t1 := clamp01((v1x*e1x + v1y*e1y) / (e1x*e1x + e1y*e1y))
	t2 := clamp01((v2x*e2x + v2y*e2y) / (e2x*e2x + e2y*e2y))

	pq0x, pq0y := v0x-e0x*t0, v0y-e0y*t0
	pq1x, pq1y := v1x-e1x*t1, v1y-e1y*t1
	pq2x, pq2y := v2x-e2x*t2, v2y-e2y*t2

	s := 1.0
	if e0x*e2y-e0y*e2x < 0 {
		s = -1.0
	}
	d0 := pq0x*pq0x + pq0y*pq0y
	d1 := pq1x*pq1x + pq1y*pq1y
	d2 := pq2x*pq2x + pq2y*pq2y
	minD := min(d0, min(d1, d2))

	c0 := s * (v0x*e0y - v0y*e0x)
	c1 := s * (v1x*e1y - v1y*e1x)
	c2 := s * (v2x*e2y - v2y*e2x)
	if min(c0, min(c1, c2)) > 0 {
		return -math.Sqrt(minD)
	}
	return math.Sqrt(minD)
}

func sdTiltedEllipse(x, y, cx, cy, rx, ry, angle float64) float64 {
	c, s := math.Cos(angle), math.Sin(angle)
	dx, dy := x-cx, y-cy
	lx := (dx*c + dy*s) / rx
	ly := (-dx*s + dy*c) / ry
	k := math.Hypot(lx, ly)
	if k == 0 {
		return -min(rx, ry)
	}
	// First-order gradient correction for accurate anti-aliasing on mild ellipses.
	gx, gy := lx/rx, ly/ry
	gn := math.Hypot(gx, gy)
	return (k - 1.0) * k / gn
}

// sdFourPointStar draws a crisp, sleek 4-point editorial sparkle centered at (cx, cy).
func sdFourPointStar(x, y, cx, cy, radius, pinch float64) float64 {
	px := math.Abs(x-cx) / radius
	py := math.Abs(y-cy) / radius
	// Four concave quadrants formed by four tangent circles centered at (pinch, pinch).
	// When r = pinch - 0.10, the four concave curves meet smoothly at crisp tips at (1, 0) and (0, 1).
	r := pinch - 0.10
	dCorner := r - math.Hypot(px-pinch, py-pinch)
	dBound := max(px-1.0, py-1.0)
	dDiamond := (px + py - 1.04) * 0.70710678
	return max(max(dCorner, dBound), dDiamond) * radius
}

func stroke(d, halfWidth float64) float64 { return math.Abs(d) - halfWidth }

// --- Media-type emblems ---

// sdfMovie: cinema film strip frame with sprocket columns and a subtle centered play mark.
func sdfMovie(x, y float64) float64 {
	outer := stroke(sdRoundedBox(x, y, 0, 0, 0.78, 0.60, 0.13), strokeMed)
	railL := sdSegment(x, y, -0.47, -0.58, -0.47, 0.58, strokeThin)
	railR := sdSegment(x, y, 0.47, -0.58, 0.47, 0.58, strokeThin)
	d := min(outer, min(railL, railR))
	for _, sy := range []float64{-0.20, 0.20} {
		d = min(d, sdSegment(x, y, -0.75, sy, -0.47, sy, strokeThin))
		d = min(d, sdSegment(x, y, 0.47, sy, 0.75, sy, strokeThin))
	}
	play := sdTriangle(x, y, -0.11, -0.20, -0.11, 0.20, 0.21, 0.0) - 0.045
	return min(d, play)
}

// sdfShow: sleek minimalist television screen with a clean pedestal stand.
func sdfShow(x, y float64) float64 {
	screen := stroke(sdRoundedBox(x, y, 0, -0.10, 0.80, 0.52, 0.13), strokeMed)
	neck := sdSegment(x, y, 0, 0.44, 0, 0.66, strokeMed)
	base := sdSegment(x, y, -0.34, 0.68, 0.34, 0.68, strokeMed)
	return min(screen, min(neck, base))
}

// sdfEpisode: widescreen episode still frame with a centered play mark.
func sdfEpisode(x, y float64) float64 {
	frame := stroke(sdRoundedBox(x, y, 0, 0, 0.82, 0.52, 0.13), strokeMed)
	play := sdTriangle(x, y, -0.13, -0.22, -0.13, 0.22, 0.24, 0.0) - 0.05
	return min(frame, play)
}

// sdfAnime: refined constellation of sleek four-point editorial sparkles.
func sdfAnime(x, y float64) float64 {
	main := sdFourPointStar(x, y, -0.14, 0.08, 0.62, 1.02) - 0.025
	upper := sdFourPointStar(x, y, 0.46, -0.44, 0.30, 1.02) - 0.018
	lower := sdFourPointStar(x, y, 0.54, 0.36, 0.20, 1.02) - 0.014
	return min(main, min(upper, lower))
}

// sdfMusic: beamed pair of eighth notes with tilted elliptical note heads.
func sdfMusic(x, y float64) float64 {
	headL := sdTiltedEllipse(x, y, -0.36, 0.48, 0.22, 0.16, -0.32)
	headR := sdTiltedEllipse(x, y, 0.30, 0.36, 0.22, 0.16, -0.32)
	stemL := sdSegment(x, y, -0.18, 0.44, -0.18, -0.46, strokeMed)
	stemR := sdSegment(x, y, 0.48, 0.32, 0.48, -0.58, strokeMed)
	beamTop := sdSegment(x, y, -0.18, -0.46, 0.48, -0.58, 0.068)
	beamSub := sdSegment(x, y, -0.18, -0.22, 0.48, -0.34, 0.044)
	return min(min(headL, headR), min(min(stemL, stemR), min(beamTop, beamSub)))
}

// sdfAudiobook: studio headphones with smooth headband arch and contoured ear cups.
func sdfAudiobook(x, y float64) float64 {
	// Outer headband flows smoothly down into the outer wall of each ear cup without crossing inside.
	arch := sdArc(x, y, 0, 0.02, 0.68, 0, -1, math.Pi*0.5, strokeMed)
	sideL := sdSegment(x, y, -0.68, 0.02, -0.68, 0.32, strokeMed)
	sideR := sdSegment(x, y, 0.68, 0.02, 0.68, 0.32, strokeMed)
	cupL := stroke(sdRoundedBox(x, y, -0.54, 0.30, 0.14, 0.28, 0.10), strokeMed*0.92)
	cupR := stroke(sdRoundedBox(x, y, 0.54, 0.30, 0.14, 0.28, 0.10), strokeMed*0.92)
	return min(arch, min(min(sideL, sideR), min(cupL, cupR)))
}

// sdfBook: open hardcover book with symmetrical wings, spine crease and delicate text lines.
func sdfBook(x, y float64) float64 {
	// Mirror horizontally across the spine.
	ax := math.Abs(x)
	// Top and bottom page edges slope gently down toward the center spine.
	topEdge := sdSegment(ax, y, 0.0, -0.38, 0.74, -0.52, strokeMed)
	botEdge := sdSegment(ax, y, 0.0, 0.54, 0.74, 0.40, strokeMed)
	outerEdge := sdSegment(ax, y, 0.74, -0.52, 0.74, 0.40, strokeMed)
	spine := sdSegment(x, y, 0.0, -0.38, 0.0, 0.54, strokeMed)
	line1 := sdSegment(ax, y, 0.20, -0.14, 0.54, -0.20, strokeThin*0.85)
	line2 := sdSegment(ax, y, 0.20, 0.12, 0.54, 0.06, strokeThin*0.85)
	return min(min(topEdge, botEdge), min(min(outerEdge, spine), min(line1, line2)))
}

// sdfComic: graphic novel page with asymmetric storyboard panels.
func sdfComic(x, y float64) float64 {
	page := stroke(sdRoundedBox(x, y, 0, 0, 0.66, 0.78, 0.12), strokeMed)
	midH := sdSegment(x, y, -0.64, -0.06, 0.64, -0.06, strokeThin)
	topV := sdSegment(x, y, 0.12, -0.76, 0.12, -0.06, strokeThin)
	botV := sdSegment(x, y, -0.14, -0.06, -0.14, 0.76, strokeThin)
	return min(min(page, midH), min(topV, botV))
}

// sdfPeriodical: editorial magazine/newspaper sheet with masthead, lead block and columns.
func sdfPeriodical(x, y float64) float64 {
	page := stroke(sdRoundedBox(x, y, 0, 0, 0.66, 0.78, 0.12), strokeMed)
	masthead := sdSegment(x, y, -0.40, -0.46, 0.40, -0.46, strokeMed*0.95)
	photo := stroke(sdRoundedBox(x, y, -0.22, -0.02, 0.19, 0.20, 0.04), strokeThin*0.9)
	col1 := sdSegment(x, y, 0.12, -0.18, 0.42, -0.18, strokeThin*0.85)
	col2 := sdSegment(x, y, 0.12, -0.01, 0.42, -0.01, strokeThin*0.85)
	col3 := sdSegment(x, y, 0.12, 0.16, 0.42, 0.16, strokeThin*0.85)
	foot1 := sdSegment(x, y, -0.40, 0.38, 0.42, 0.38, strokeThin*0.85)
	foot2 := sdSegment(x, y, -0.40, 0.54, 0.24, 0.54, strokeThin*0.85)
	d := min(min(page, masthead), photo)
	d = min(d, min(min(col1, col2), col3))
	return min(d, min(foot1, foot2))
}

// sdfCollection: layered editorial card stack.
func sdfCollection(x, y float64) float64 {
	front := stroke(sdRoundedBox(x, y, 0, 0.18, 0.72, 0.46, 0.11), strokeMed)
	mid := sdSegment(x, y, -0.54, -0.44, 0.54, -0.44, strokeMed)
	back := sdSegment(x, y, -0.36, -0.64, 0.36, -0.64, strokeMed)
	return min(front, min(mid, back))
}

// sdfPerson: clean minimalist head-and-shoulders portrait silhouette.
func sdfPerson(x, y float64) float64 {
	head := stroke(sdCircle(x, y, 0, -0.34, 0.28), strokeMed)
	// Shoulders arch clipped cleanly along the bottom baseline.
	shoulderArc := sdArc(x, y, 0, 0.66, 0.58, 0, -1, math.Pi*0.44, strokeMed)
	return min(head, shoulderArc)
}

// sdfLive: crisp broadcast beacon with symmetric dual signal arcs.
func sdfLive(x, y float64) float64 {
	dot := sdCircle(x, y, 0, 0, 0.13)
	inR := sdArc(x, y, 0, 0, 0.40, 1, 0, 0.74, strokeMed)
	inL := sdArc(x, y, 0, 0, 0.40, -1, 0, 0.74, strokeMed)
	outR := sdArc(x, y, 0, 0, 0.70, 1, 0, 0.80, strokeMed)
	outL := sdArc(x, y, 0, 0, 0.70, -1, 0, 0.80, strokeMed)
	return min(dot, min(min(inR, inL), min(outR, outL)))
}
