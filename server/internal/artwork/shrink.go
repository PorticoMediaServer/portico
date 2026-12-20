package artwork

import (
	"image"
	"image/color"
	"image/draw"
)

// shrink scales a picture down so its longest edge is at most edge, averaging the pixels each
// new pixel covers. A picture already that small is kept as it is; none is enlarged.
func shrink(source image.Image, edge int) *image.RGBA {
	bounds := source.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	longest := max(srcW, srcH)
	if longest <= edge {
		if rgba, ok := source.(*image.RGBA); ok && bounds.Min == (image.Point{}) {
			return rgba
		}
		to := image.NewRGBA(image.Rect(0, 0, srcW, srcH))
		draw.Draw(to, to.Bounds(), source, bounds.Min, draw.Src)
		return to
	}
	width, height := max(1, srcW*edge/longest), max(1, srcH*edge/longest)
	return shrinkTo(source, width, height)
}

func shrinkTo(source image.Image, width, height int) *image.RGBA {
	switch src := source.(type) {
	case *image.YCbCr:
		return shrinkYCbCr(src, width, height)
	case *image.RGBA:
		return shrinkRGBA(src, width, height)
	case *image.NRGBA:
		return shrinkNRGBA(src, width, height)
	case *image.Gray:
		return shrinkGray(src, width, height)
	default:
		return shrinkGeneric(source, width, height)
	}
}

func ycbcrShifts(ratio image.YCbCrSubsampleRatio) (xShift, yShift uint, ok bool) {
	switch ratio {
	case image.YCbCrSubsampleRatio444:
		return 0, 0, true
	case image.YCbCrSubsampleRatio422:
		return 1, 0, true
	case image.YCbCrSubsampleRatio420:
		return 1, 1, true
	case image.YCbCrSubsampleRatio440:
		return 0, 1, true
	case image.YCbCrSubsampleRatio411:
		return 2, 0, true
	case image.YCbCrSubsampleRatio410:
		return 2, 1, true
	default:
		return 0, 0, false
	}
}

type pixelSpan struct {
	left, right int
}

func makeSpans(srcLen, dstLen, offset int) []pixelSpan {
	spans := make([]pixelSpan, dstLen)
	for i := range dstLen {
		start := i * srcLen / dstLen
		end := max((i+1)*srcLen/dstLen, start+1)
		spans[i] = pixelSpan{left: offset + start, right: offset + end}
	}
	return spans
}

func divReciprocal(count int) uint64 {
	return (uint64(1)<<32 + uint64(count) - 1) / uint64(count)
}

func shrinkYCbCr(src *image.YCbCr, width, height int) *image.RGBA {
	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	minX, minY := bounds.Min.X, bounds.Min.Y
	to := image.NewRGBA(image.Rect(0, 0, width, height))

	if src.SubsampleRatio == image.YCbCrSubsampleRatio420 && srcW == 2*width && srcH == 2*height && minX == 0 && minY == 0 {
		for y := range height {
			sy := y * 2
			yRow0 := src.Y[sy*src.YStride:]
			yRow1 := src.Y[(sy+1)*src.YStride:]
			cOff := y * src.CStride
			cbRow := src.Cb[cOff:]
			crRow := src.Cr[cOff:]
			dstRow := to.Pix[y*to.Stride:]
			for x := range width {
				sx := x * 2
				yAvg := uint8((int(yRow0[sx]) + int(yRow0[sx+1]) + int(yRow1[sx]) + int(yRow1[sx+1])) >> 2)
				r, g, b := color.YCbCrToRGB(yAvg, cbRow[x], crRow[x])
				at := dstRow[x*4:]
				at[0], at[1], at[2], at[3] = r, g, b, 255
			}
		}
		return to
	}

	xShift, yShift, fast := ycbcrShifts(src.SubsampleRatio)
	fast = fast && minX >= 0 && minY >= 0
	cMinX, cMinY := minX>>xShift, minY>>yShift
	xSpans := makeSpans(srcW, width, minX)
	baseW := max(1, srcW/width)
	for y := range height {
		top := minY + y*srcH/height
		bottom := minY + max((y+1)*srcH/height, y*srcH/height+1)
		boxH := bottom - top
		count0, count1 := boxH*baseW, boxH*(baseW+1)
		var inv0, inv1 uint64
		if count0 <= 4096 {
			inv0 = divReciprocal(count0)
		}
		if count1 <= 4096 {
			inv1 = divReciprocal(count1)
		}
		dstRow := to.Pix[y*to.Stride:]
		for x, sp := range xSpans {
			left, right := sp.left, sp.right
			var sumY, sumCb, sumCr int
			if fast {
				for sy := top; sy < bottom; sy++ {
					yRow := src.Y[(sy-minY)*src.YStride:]
					cOff := ((sy >> yShift) - cMinY) * src.CStride
					cbRow := src.Cb[cOff:]
					crRow := src.Cr[cOff:]
					for sx := left; sx < right; sx++ {
						sumY += int(yRow[sx-minX])
						cx := (sx >> xShift) - cMinX
						sumCb += int(cbRow[cx])
						sumCr += int(crRow[cx])
					}
				}
			} else {
				for sy := top; sy < bottom; sy++ {
					for sx := left; sx < right; sx++ {
						yi := src.YOffset(sx, sy)
						ci := src.COffset(sx, sy)
						sumY += int(src.Y[yi])
						sumCb += int(src.Cb[ci])
						sumCr += int(src.Cr[ci])
					}
				}
			}
			var avgY, avgCb, avgCr uint8
			switch count := boxH * (right - left); {
			case count == count0 && inv0 != 0:
				avgY = uint8((uint64(sumY) * inv0) >> 32)
				avgCb = uint8((uint64(sumCb) * inv0) >> 32)
				avgCr = uint8((uint64(sumCr) * inv0) >> 32)
			case count == count1 && inv1 != 0:
				avgY = uint8((uint64(sumY) * inv1) >> 32)
				avgCb = uint8((uint64(sumCb) * inv1) >> 32)
				avgCr = uint8((uint64(sumCr) * inv1) >> 32)
			default:
				avgY = uint8(sumY / count)
				avgCb = uint8(sumCb / count)
				avgCr = uint8(sumCr / count)
			}
			r, g, b := color.YCbCrToRGB(avgY, avgCb, avgCr)
			at := dstRow[x*4:]
			at[0], at[1], at[2], at[3] = r, g, b, 255
		}
	}
	return to
}

func shrinkRGBA(src *image.RGBA, width, height int) *image.RGBA {
	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	to := image.NewRGBA(image.Rect(0, 0, width, height))
	xSpans := makeSpans(srcW, width, 0)
	baseW := max(1, srcW/width)
	for y := range height {
		top := y * srcH / height
		bottom := max((y+1)*srcH/height, top+1)
		boxH := bottom - top
		count0, count1 := boxH*baseW, boxH*(baseW+1)
		var inv0, inv1 uint64
		if count0 <= 4096 {
			inv0 = divReciprocal(count0)
		}
		if count1 <= 4096 {
			inv1 = divReciprocal(count1)
		}
		dstRow := to.Pix[y*to.Stride:]
		for x, sp := range xSpans {
			left, right := sp.left, sp.right
			var sumR, sumG, sumB, sumA int
			for sy := top; sy < bottom; sy++ {
				row := src.Pix[sy*src.Stride+left*4 : sy*src.Stride+right*4]
				for i := 0; i < len(row); i += 4 {
					sumR += int(row[i])
					sumG += int(row[i+1])
					sumB += int(row[i+2])
					sumA += int(row[i+3])
				}
			}
			at := dstRow[x*4:]
			switch count := boxH * (right - left); {
			case count == count0 && inv0 != 0:
				at[0] = uint8((uint64(sumR) * inv0) >> 32)
				at[1] = uint8((uint64(sumG) * inv0) >> 32)
				at[2] = uint8((uint64(sumB) * inv0) >> 32)
				at[3] = uint8((uint64(sumA) * inv0) >> 32)
			case count == count1 && inv1 != 0:
				at[0] = uint8((uint64(sumR) * inv1) >> 32)
				at[1] = uint8((uint64(sumG) * inv1) >> 32)
				at[2] = uint8((uint64(sumB) * inv1) >> 32)
				at[3] = uint8((uint64(sumA) * inv1) >> 32)
			default:
				at[0] = uint8(sumR / count)
				at[1] = uint8(sumG / count)
				at[2] = uint8(sumB / count)
				at[3] = uint8(sumA / count)
			}
		}
	}
	return to
}

func shrinkNRGBA(src *image.NRGBA, width, height int) *image.RGBA {
	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	to := image.NewRGBA(image.Rect(0, 0, width, height))
	xSpans := makeSpans(srcW, width, 0)
	baseW := max(1, srcW/width)
	for y := range height {
		top := y * srcH / height
		bottom := max((y+1)*srcH/height, top+1)
		boxH := bottom - top
		count0, count1 := boxH*baseW, boxH*(baseW+1)
		var inv0, inv1 uint64
		if count0 <= 4096 {
			inv0 = divReciprocal(count0)
		}
		if count1 <= 4096 {
			inv1 = divReciprocal(count1)
		}
		dstRow := to.Pix[y*to.Stride:]
		for x, sp := range xSpans {
			left, right := sp.left, sp.right
			var sumR, sumG, sumB, sumA int
			for sy := top; sy < bottom; sy++ {
				row := src.Pix[sy*src.Stride+left*4 : sy*src.Stride+right*4]
				for i := 0; i < len(row); i += 4 {
					a := uint32(row[i+3])
					if a == 255 {
						sumR += int(row[i])
						sumG += int(row[i+1])
						sumB += int(row[i+2])
						sumA += 255
					} else if a > 0 {
						sumR += int(((uint32(row[i]) * 0x101) * a / 0xff) >> 8)
						sumG += int(((uint32(row[i+1]) * 0x101) * a / 0xff) >> 8)
						sumB += int(((uint32(row[i+2]) * 0x101) * a / 0xff) >> 8)
						sumA += int(a)
					}
				}
			}
			at := dstRow[x*4:]
			switch count := boxH * (right - left); {
			case count == count0 && inv0 != 0:
				at[0] = uint8((uint64(sumR) * inv0) >> 32)
				at[1] = uint8((uint64(sumG) * inv0) >> 32)
				at[2] = uint8((uint64(sumB) * inv0) >> 32)
				at[3] = uint8((uint64(sumA) * inv0) >> 32)
			case count == count1 && inv1 != 0:
				at[0] = uint8((uint64(sumR) * inv1) >> 32)
				at[1] = uint8((uint64(sumG) * inv1) >> 32)
				at[2] = uint8((uint64(sumB) * inv1) >> 32)
				at[3] = uint8((uint64(sumA) * inv1) >> 32)
			default:
				at[0] = uint8(sumR / count)
				at[1] = uint8(sumG / count)
				at[2] = uint8(sumB / count)
				at[3] = uint8(sumA / count)
			}
		}
	}
	return to
}

func shrinkGray(src *image.Gray, width, height int) *image.RGBA {
	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	to := image.NewRGBA(image.Rect(0, 0, width, height))
	xSpans := makeSpans(srcW, width, 0)
	baseW := max(1, srcW/width)
	for y := range height {
		top := y * srcH / height
		bottom := max((y+1)*srcH/height, top+1)
		boxH := bottom - top
		count0, count1 := boxH*baseW, boxH*(baseW+1)
		var inv0, inv1 uint64
		if count0 <= 4096 {
			inv0 = divReciprocal(count0)
		}
		if count1 <= 4096 {
			inv1 = divReciprocal(count1)
		}
		dstRow := to.Pix[y*to.Stride:]
		for x, sp := range xSpans {
			left, right := sp.left, sp.right
			var sum int
			for sy := top; sy < bottom; sy++ {
				row := src.Pix[sy*src.Stride+left : sy*src.Stride+right]
				for _, v := range row {
					sum += int(v)
				}
			}
			var v uint8
			switch count := boxH * (right - left); {
			case count == count0 && inv0 != 0:
				v = uint8((uint64(sum) * inv0) >> 32)
			case count == count1 && inv1 != 0:
				v = uint8((uint64(sum) * inv1) >> 32)
			default:
				v = uint8(sum / count)
			}
			at := dstRow[x*4:]
			at[0], at[1], at[2], at[3] = v, v, v, 255
		}
	}
	return to
}

func shrinkGeneric(src image.Image, width, height int) *image.RGBA {
	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	minX, minY := bounds.Min.X, bounds.Min.Y
	to := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		top := minY + y*srcH/height
		bottom := minY + max((y+1)*srcH/height, y*srcH/height+1)
		dstRow := to.Pix[y*to.Stride:]
		for x := range width {
			left := minX + x*srcW/width
			right := minX + max((x+1)*srcW/width, x*srcW/width+1)
			var sumR, sumG, sumB, sumA int
			for sy := top; sy < bottom; sy++ {
				for sx := left; sx < right; sx++ {
					r, g, b, a := src.At(sx, sy).RGBA()
					sumR += int(r >> 8)
					sumG += int(g >> 8)
					sumB += int(b >> 8)
					sumA += int(a >> 8)
				}
			}
			count := (bottom - top) * (right - left)
			at := dstRow[x*4:]
			at[0] = uint8(sumR / count)
			at[1] = uint8(sumG / count)
			at[2] = uint8(sumB / count)
			at[3] = uint8(sumA / count)
		}
	}
	return to
}
