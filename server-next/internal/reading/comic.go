package reading

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	_ "image/gif" // comic pages in GIF can be made smaller too

	"github.com/PorticoMediaServer/portico/server-next/internal/hostlimits"
)

// pageTypes are the pictures a comic's pages may be, by extension.
var pageTypes = map[string]string{".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
	".webp": "image/webp", ".avif": "image/avif"}

// comic is a comic archive's pages in reading order, and its direction when it says it reads
// right to left.
type comic struct {
	pages     []string
	direction string
}

// readComic lists a comic archive's pictures in natural order ("2" before "10"). Hidden files
// and the folders macOS adds are not pages, and nothing inside an archive inside the archive
// is ever looked at. ComicInfo.xml may say the comic reads right to left.
func readComic(a *archive) (*comic, error) {
	c := &comic{}
	info := ""
	for _, name := range a.names {
		if strings.EqualFold(name, "ComicInfo.xml") {
			info = name
		}
		if _, isPage := pageTypes[strings.ToLower(path.Ext(name))]; !isPage || hidden(name) {
			continue
		}
		// A page too large to send is still listed, so the page numbers stay the book's own;
		// asking for it says it can't be shown.
		c.pages = append(c.pages, name)
	}
	if len(c.pages) == 0 {
		return nil, errDamaged
	}
	slices.SortFunc(c.pages, naturalCompare)
	if info != "" {
		var meta struct {
			Manga string `xml:"Manga"`
		}
		if raw, err := a.read(info, 1<<20); err == nil && decode(raw, &meta) == nil {
			manga := strings.TrimSpace(meta.Manga)
			if strings.EqualFold(manga, "YesAndRightToLeft") || strings.EqualFold(manga, "Yes") {
				c.direction = "rtl"
			}
		}
	}
	return c, nil
}

func hidden(name string) bool {
	for _, segment := range strings.Split(name, "/") {
		if strings.HasPrefix(segment, ".") || segment == "__MACOSX" {
			return true
		}
	}
	return false
}

// naturalCompare orders names as a person would: runs of digits by their value, everything
// else without regard to case.
func naturalCompare(a, b string) int {
	for a != "" && b != "" {
		ad, bd := digitRun(a), digitRun(b)
		if ad > 0 && bd > 0 {
			x, y := strings.TrimLeft(a[:ad], "0"), strings.TrimLeft(b[:bd], "0")
			if c := len(x) - len(y); c != 0 {
				return c
			}
			if c := strings.Compare(x, y); c != 0 {
				return c
			}
			a, b = a[ad:], b[bd:]
			continue
		}
		x, y := strings.ToLower(a[:1]), strings.ToLower(b[:1])
		if c := strings.Compare(x, y); c != 0 {
			return c
		}
		a, b = a[1:], b[1:]
	}
	return len(a) - len(b)
}

func digitRun(s string) int {
	n := 0
	for n < len(s) && s[n] >= '0' && s[n] <= '9' {
		n++
	}
	return n
}

// errPageTooLarge says one page is too large to prepare safely, and errPageDamaged that it
// cannot be read. The rest of the book reads.
var (
	errPageTooLarge = errors.New("This page can't be shown.")
	errPageDamaged  = errors.New("This page can't be shown.")
)

// memoryLimit is the most memory making pages smaller may hold at once, counting each picture
// unpacked, its smaller copy, and that copy until a slow reader has received all of it.
const memoryLimit = 256 << 20

// errBusy says the memory for making pages smaller is all in use and stayed so for
// busyWait: the reader tries the page again shortly.
var errBusy = errors.New("The server is busy. Try again in a moment.")

// busyWait is the longest a page waits for memory to be free. (A variable only for a test.)
var busyWait = 10 * time.Second

// budget counts memory held by page work. A request that would go over it waits for others to
// finish, for busyWait at most; one that could never fit is refused.
type budget struct {
	mu    sync.Mutex
	limit int64
	used  int64
	freed chan struct{}
}

func (b *budget) cap() int64 {
	if b.limit > 0 {
		return b.limit
	}
	return memoryLimit
}

func readingPageMemoryLimit(memory int64) int64 {
	if memory > 0 && memory <= 768<<20 {
		return 96 << 20
	}
	if memory > 0 && memory < 2<<30 {
		return 128 << 20
	}
	return memoryLimit
}

var (
	pageMemoryOnce sync.Once
	pageMemory     = &budget{freed: make(chan struct{})}
	encodeBufPool  = sync.Pool{New: func() any { return new(bytes.Buffer) }}
)

func activePageMemory() *budget {
	pageMemoryOnce.Do(func() {
		pageMemory.mu.Lock()
		if pageMemory.limit == 0 {
			pageMemory.limit = readingPageMemoryLimit(hostlimits.EffectiveMemoryBytes())
		}
		pageMemory.mu.Unlock()
	})
	return pageMemory
}

func (b *budget) take(ctx context.Context, n int64) error {
	limit := b.cap()
	if n <= 0 || n > limit {
		return errPageTooLarge
	}
	timer := time.NewTimer(busyWait)
	defer timer.Stop()
	for {
		b.mu.Lock()
		if b.used+n <= limit {
			b.used += n
			b.mu.Unlock()
			return nil
		}
		freed := b.freed
		b.mu.Unlock()
		select {
		case <-freed:
		case <-timer.C:
			return errBusy
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (b *budget) give(n int64) {
	b.mu.Lock()
	b.used -= n
	close(b.freed)
	b.freed = make(chan struct{})
	b.mu.Unlock()
}

// smaller returns a page made no wider than width, or nil when the page is already narrow
// enough or is a kind of picture this server does not redraw, in which case the page is sent
// as it is. Whether the page fits in memory is decided from its header, before it is unpacked.
// The memory the smaller copy holds stays counted until done is called, once it is sent.
func smaller(ctx context.Context, open func() (io.ReadCloser, error), width int) (out []byte, contentType string, done func(), err error) {
	if width <= 0 {
		return nil, "", nil, nil
	}
	rc, err := open()
	if err != nil {
		return nil, "", nil, err
	}
	defer rc.Close()
	// Peek dimensions from the single open stream, buffering only the header bytes consumed
	// by image.DecodeConfig so full decode reuses the same stream without reopening.
	var header bytes.Buffer
	config, format, err := image.DecodeConfig(io.TeeReader(rc, &header))
	if err != nil || config.Width <= width || config.Width <= 0 || config.Height <= 0 {
		return nil, "", nil, nil
	}
	// Guard against int/int64 overflow on crafted image headers (e.g. huge PNG IHDR)
	// before computing memory budget requirements. Direct shrinking avoids an intermediate
	// full-resolution RGBA copy: JPEGs decode to YCbCr (budgeted at 4 B/px), while PNG and
	// other formats may decode up to 8 B/px (16-bit channels).
	mem := activePageMemory()
	limit := mem.cap()
	sourceBytesPerPixel := int64(8)
	if format == "jpeg" {
		sourceBytesPerPixel = 4
	}
	maxSourcePixels := limit / sourceBytesPerPixel
	if int64(config.Width) > maxSourcePixels/int64(config.Height) {
		return nil, "", nil, errPageTooLarge
	}
	height := max(1, int(int64(config.Height)*int64(width)/int64(config.Width)))
	source, target := int64(config.Width)*int64(config.Height), int64(width)*int64(height)
	if target > (limit-sourceBytesPerPixel*source)/4 {
		return nil, "", nil, errPageTooLarge
	}
	need := sourceBytesPerPixel*source + 4*target
	if err := mem.take(ctx, need); err != nil {
		return nil, "", nil, err
	}
	kept := int64(0)
	defer func() { mem.give(need - kept) }()
	picture, _, err := image.Decode(io.MultiReader(&header, rc))
	if err != nil {
		return nil, "", nil, errPageDamaged
	}
	bounds := picture.Bounds()
	if bounds.Dx() <= 0 || bounds.Dy() <= 0 {
		return nil, "", nil, errPageDamaged
	}
	if int64(bounds.Dx()) > maxSourcePixels/int64(bounds.Dy()) {
		return nil, "", nil, errPageTooLarge
	}
	small := shrink(picture, width)
	picture = nil
	buf := encodeBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	contentType = "image/jpeg"
	if format == "png" {
		contentType, err = "image/png", png.Encode(buf, small)
	} else {
		err = jpeg.Encode(buf, small, &jpeg.Options{Quality: 85})
	}
	small = nil
	if err != nil {
		if buf.Cap() <= 2<<20 {
			buf.Reset()
			encodeBufPool.Put(buf)
		}
		return nil, "", nil, err
	}
	encoded := bytes.Clone(buf.Bytes())
	if buf.Cap() <= 2<<20 {
		buf.Reset()
		encodeBufPool.Put(buf)
	}
	kept = min(int64(len(encoded)), need)
	return encoded, contentType, func() { mem.give(kept) }, nil
}

// shrink scales a picture down to the given width by averaging the pixels each new pixel
// covers directly from the decoded image without copying to a full-resolution RGBA buffer.
func shrink(source image.Image, width int) *image.RGBA {
	bounds := source.Bounds()
	height := max(1, bounds.Dy()*width/bounds.Dx())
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

// divReciprocal returns a 32-bit fixed-point multiplier so (uint64(sum)*inv)>>32 equals
// sum/count exactly for all 0 <= sum <= 255*count when 1 <= count <= 4096.
func divReciprocal(count int) uint64 {
	return (uint64(1)<<32 + uint64(count) - 1) / uint64(count)
}

func shrinkYCbCr(src *image.YCbCr, width, height int) *image.RGBA {
	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	minX, minY := bounds.Min.X, bounds.Min.Y
	to := image.NewRGBA(image.Rect(0, 0, width, height))

	// Common 2x downscale on 4:2:0 JPEGs: each 2x2 block of Y shares one Cb/Cr sample.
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
	// Within any row, every x-span has width floor(srcW/width) or floor(srcW/width)+1.
	baseW := max(1, srcW/width)
	for y := range height {
		top := minY + y*srcH/height
		bottom := minY + max((y+1)*srcH/height, y*srcH/height+1)
		boxH := bottom - top
		count0 := boxH * baseW
		count1 := boxH * (baseW + 1)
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
