// Package artwork keeps pictures as files, named by the hash the database knows them by. Each
// picture is stored in small, large and preblurred ambient sizes when it arrives: a provider's picture
// downloaded, a picture beside the media read, an upload accepted. A screen is served the
// stored size that fits what it asked for. Older pictures gain ambient on first use.
package artwork

import (
	"bufio"
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"image"
	_ "image/gif" // the first frame of a GIF
	"image/jpeg"
	"image/png"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "golang.org/x/image/webp"

	"github.com/PorticoMediaServer/portico/server-next/internal/atomicfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/hostlimits"
	"github.com/PorticoMediaServer/portico/server-next/internal/secrets"
)

// ErrNotFound: no picture is stored under that name.
var ErrNotFound = errors.New("no such picture")

// ErrNotAPicture: the bytes are not a JPEG, PNG, GIF or WebP this server can read, or the
// picture is larger than any it decodes.
var ErrNotAPicture = errors.New("not a picture this server can read")

// Sizes are the two sizes a kind of picture is kept in: the longest edge in pixels of each,
// the number of bytes its JPEG aims to stay within, and optional per-tier JPEG quality ladders.
type Sizes struct {
	Small, Large                   int
	SmallCap, LargeCap             int
	SmallQualities, LargeQualities []int
}

// The sizes a picture is kept in: strictly two sharp tiers (small for cards, grids, episode
// stills, search results and clearlogos; large for full-screen hero and detail backdrops),
// plus profile pictures in their own two sizes.
var (
	Artwork = Sizes{
		Small:          500,
		Large:          1920,
		SmallCap:       65_000,
		LargeCap:       220_000,
		SmallQualities: []int{80, 74},
		LargeQualities: []int{80, 72},
	}
	ProfilePicture = Sizes{Small: 160, Large: 512, SmallCap: 30_000, LargeCap: 120_000}
)

// qualities are the default JPEG qualities tried in turn when a Sizes does not specify its own
// ladder; the first that stays within the size's cap is kept, and the last is kept whatever its
// size. A picture is never made smaller in pixels to save bytes.
var qualities = []int{80, 74}

// pictureMeta caches immutable dimensions and content types for stored artwork ids so hot
// reads pick the right variant file and serve it directly without rereading headers.
type pictureMeta struct {
	smallW    int
	smallH    int
	largeW    int
	largeH    int
	smallType string
	largeType string
}

const metaCacheLimit = 4096

type ambientFlightKey struct {
	id      string
	variant string
}

// Opened is a ready-to-serve picture, either as an open file on disk (which the caller must
// close) or as in-memory bytes for generated fallbacks and freshly built ambient copies.
type Opened struct {
	File        *os.File
	Data        []byte
	Size        int64
	ContentType string
}

// Close releases the underlying file descriptor when File is non-nil.
func (o *Opened) Close() error {
	if o.File != nil {
		err := o.File.Close()
		o.File = nil
		return err
	}
	return nil
}

// Store is the folder of pictures inside the server's data folder.
type Store struct {
	dir    string
	once   sync.Once
	box    *secrets.Box
	keyErr error

	metaMu  sync.RWMutex
	meta    map[string]pictureMeta
	stripes [64]sync.Mutex

	fallbackOnce   sync.Once
	fallbackByID   map[string]FallbackSpec
	fallbackIDs    map[FallbackSpec]string
	fallbackErr    error
	fallbackMu     sync.Mutex
	fallbackCache  map[fallbackCacheKey]*list.Element
	fallbackOrder  *list.List
	fallbackBytes  int64
	fallbackLimit  int64
	fallbackFlight flightGroup[fallbackCacheKey, []byte]
	ambientFlight  flightGroup[ambientFlightKey, []byte]
}

// New returns the store inside the server's data folder.
func New(dataDir string) *Store { return &Store{dir: filepath.Join(dataDir, "artwork")} }

// ValidID says whether id can name a picture: 16 to 64 lower-case hex digits. Nothing else
// is ever joined to a folder, so a request cannot reach outside the store.
func ValidID(id string) bool {
	if len(id) < 16 || len(id) > 64 {
		return false
	}
	for _, c := range id {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func (s *Store) place(id, size string) string { return filepath.Join(s.dir, id[:2], id+"."+size) }

// lockID serializes filesystem writes and Sweep removals for the same artwork hash
// without blocking unrelated hashes or image decoding.
func (s *Store) lockID(id string) func() {
	var h uint32
	for i := 0; i < len(id); i++ {
		h = h*31 + uint32(id[i])
	}
	mu := &s.stripes[h%uint32(len(s.stripes))]
	mu.Lock()
	return mu.Unlock
}

// maxPixels is the largest picture decoded. Decoded, a picture takes four or eight bytes a
// pixel, so this is at most about 200 MB.
const maxPixels = 24_000_000

// decoding holds how many pictures are being decoded at once. A scan of a new library or an
// upload burst brings many at once, each tens of megabytes decoded: without a limit that is
// the server's whole memory. Constrained hosts serialize full decodes to stay well under cap.
var (
	decodingOnce sync.Once
	decoding     chan struct{}
)

func decodeConcurrency(memory int64) int {
	if memory > 0 && memory <= 768<<20 {
		return 1
	}
	return 2
}

func acquireDecode() func() {
	decodingOnce.Do(func() {
		decoding = make(chan struct{}, decodeConcurrency(hostlimits.EffectiveMemoryBytes()))
	})
	decoding <- struct{}{}
	return func() { <-decoding }
}

var headerReaderPool = sync.Pool{
	New: func() any { return bufio.NewReaderSize(nil, 4<<10) },
}

var encodeBufPool = sync.Pool{
	New: func() any { return new(bytes.Buffer) },
}

func acquireEncodeBuf() *bytes.Buffer {
	b := encodeBufPool.Get().(*bytes.Buffer)
	b.Reset()
	return b
}

func releaseEncodeBuf(b *bytes.Buffer) {
	if b.Cap() <= 1<<20 {
		b.Reset()
		encodeBufPool.Put(b)
	}
}

// Put stores library artwork under id in its two sizes. The same id is the same picture: one
// already stored is left as it is.
func (s *Store) Put(id string, data []byte) error {
	_, _, err := s.PutSized(id, data, Artwork)
	return err
}

// PutSized stores a picture under id in the two given sizes and answers the large one's
// width and height. ErrNotAPicture refuses what cannot be read. A picture already stored is
// marked as just stored, so a sweep running now does not take it before the row that names it
// again is written.
func (s *Store) PutSized(id string, data []byte, sizes Sizes) (width, height int, err error) {
	if !ValidID(id) {
		return 0, 0, fmt.Errorf("artwork: %q cannot name a picture", id)
	}
	unlock := s.lockID(id)
	if w, h, err := s.Stored(id); err == nil {
		now := time.Now()
		err = os.Chtimes(s.place(id, "small"), now, now)
		unlock()
		return w, h, err
	}
	unlock()
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width <= 0 || config.Height <= 0 || config.Width > maxPixels/config.Height {
		return 0, 0, ErrNotAPicture
	}
	release := acquireDecode()
	defer release()
	source, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return 0, 0, ErrNotAPicture
	}
	// Shrink and encode all variants outside the per-hash stripe lock so concurrent
	// writes and sweeps are never blocked on CPU-bound encoding.
	largeImg := shrink(source, sizes.Large)
	width, height = largeImg.Bounds().Dx(), largeImg.Bounds().Dy()
	largeEncoded, largeType, err := encode(largeImg, sizes.LargeCap, sizes.LargeQualities)
	largeImg = nil
	if err != nil {
		return 0, 0, err
	}

	smallImg := shrink(source, sizes.Small)
	source = nil
	smallW, smallH := smallImg.Bounds().Dx(), smallImg.Bounds().Dy()
	ambData, ambV2Data, err := ambientBoth(smallImg)
	if err != nil {
		return 0, 0, err
	}

	smallEncoded, smallType, err := encode(smallImg, sizes.SmallCap, sizes.SmallQualities)
	smallImg = nil
	if err != nil {
		return 0, 0, err
	}

	unlock = s.lockID(id)
	defer unlock()
	if w, h, err := s.Stored(id); err == nil {
		now := time.Now()
		return w, h, os.Chtimes(s.place(id, "small"), now, now)
	}
	if err := os.MkdirAll(filepath.Dir(s.place(id, "small")), 0o755); err != nil {
		return 0, 0, err
	}
	// Write the large and ambient sizes before small: small marks a completed arrival.
	if err := atomicfile.Write(s.place(id, "large"), largeEncoded, 0o644); err != nil {
		return 0, 0, err
	}
	if err := atomicfile.Write(s.place(id, AmbientVariant), ambData, 0o644); err != nil {
		_ = os.Remove(s.place(id, "large"))
		return 0, 0, err
	}
	if err := atomicfile.Write(s.place(id, AmbientVariantV2), ambV2Data, 0o644); err != nil {
		_ = os.Remove(s.place(id, "large"))
		_ = os.Remove(s.place(id, AmbientVariant))
		return 0, 0, err
	}
	if err := atomicfile.Write(s.place(id, "small"), smallEncoded, 0o644); err != nil {
		_ = os.Remove(s.place(id, "large"))
		_ = os.Remove(s.place(id, AmbientVariant))
		_ = os.Remove(s.place(id, AmbientVariantV2))
		return 0, 0, err
	}
	s.putMeta(id, pictureMeta{
		smallW: smallW, smallH: smallH,
		largeW: width, largeH: height,
		smallType: smallType, largeType: largeType,
	})
	return width, height, nil
}

// encode makes a picture's file: lossless PNG when it has transparency, otherwise JPEG at the
// first quality in ladder within the cap.
func encode(picture *image.RGBA, limit int, ladder []int) ([]byte, string, error) {
	out := acquireEncodeBuf()
	defer releaseEncodeBuf(out)
	if !picture.Opaque() {
		if err := png.Encode(out, picture); err != nil {
			return nil, "", err
		}
		return bytes.Clone(out.Bytes()), "image/png", nil
	}
	if len(ladder) == 0 {
		ladder = qualities
	}
	for _, quality := range ladder {
		out.Reset()
		if err := jpeg.Encode(out, picture, &jpeg.Options{Quality: quality}); err != nil {
			return nil, "", err
		}
		if out.Len() <= limit {
			break
		}
	}
	return bytes.Clone(out.Bytes()), "image/jpeg", nil
}

// Stored answers the width and height of a stored picture's large size.
func (s *Store) Stored(id string) (width, height int, err error) {
	if !ValidID(id) {
		return 0, 0, ErrNotFound
	}
	if _, err := os.Stat(s.place(id, "small")); err != nil {
		return 0, 0, ErrNotFound
	}
	f, err := os.Open(s.place(id, "large"))
	if err != nil {
		return 0, 0, ErrNotFound
	}
	defer f.Close()
	config, _, err := image.DecodeConfig(f)
	if err != nil {
		return 0, 0, err
	}
	return config.Width, config.Height, nil
}

// Dimensions returns the cached stored large-tier width and height for id, reading the large
// file's header once on a cold cache and returning ok=false if the picture is not stored.
func (s *Store) Dimensions(id string) (width, height int, ok bool) {
	if !ValidID(id) {
		return 0, 0, false
	}
	if m, cached := s.getMeta(id); cached && m.largeW > 0 && m.largeH > 0 {
		return m.largeW, m.largeH, true
	}
	w, h, err := s.Stored(id)
	if err != nil || w <= 0 || h <= 0 {
		return 0, 0, false
	}
	s.updateMeta(id, func(m *pictureMeta) {
		m.largeW, m.largeH = w, h
	})
	return w, h, true
}

func (s *Store) getMeta(id string) (pictureMeta, bool) {
	s.metaMu.RLock()
	m, ok := s.meta[id]
	s.metaMu.RUnlock()
	return m, ok
}

func (s *Store) putMeta(id string, m pictureMeta) {
	s.metaMu.Lock()
	if s.meta == nil {
		s.meta = make(map[string]pictureMeta)
	}
	if _, exists := s.meta[id]; !exists && len(s.meta) >= metaCacheLimit {
		for k := range s.meta {
			delete(s.meta, k)
			break
		}
	}
	s.meta[id] = m
	s.metaMu.Unlock()
}

func (s *Store) updateMeta(id string, fn func(*pictureMeta)) {
	s.metaMu.Lock()
	if s.meta == nil {
		s.meta = make(map[string]pictureMeta)
	}
	m, exists := s.meta[id]
	if !exists && len(s.meta) >= metaCacheLimit {
		for k := range s.meta {
			delete(s.meta, k)
			break
		}
	}
	fn(&m)
	s.meta[id] = m
	s.metaMu.Unlock()
}

func (s *Store) forgetMeta(id string) {
	s.metaMu.Lock()
	delete(s.meta, id)
	s.metaMu.Unlock()
}

func (s *Store) openVariant(id, sizeName, knownType string) (*os.File, int64, string, error) {
	f, err := os.Open(s.place(id, sizeName))
	if err != nil {
		return nil, 0, "", err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, 0, "", err
	}
	if knownType != "" {
		return f, info.Size(), knownType, nil
	}
	var head [512]byte
	n, readErr := io.ReadFull(f, head[:])
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		f.Close()
		return nil, 0, "", readErr
	}
	contentType := http.DetectContentType(head[:n])
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		f.Close()
		return nil, 0, "", err
	}
	return f, info.Size(), contentType, nil
}

// Open returns an open file (or in-memory bytes for generated fallbacks) for a stored picture:
// the small size when it is at least as large as w by h asks (0 means no limit that way), else
// the large size. Serving the returned *os.File directly lets HTTP use zero-copy transfer on
// 200 responses and skip reading file bytes altogether on 304 responses.
func (s *Store) Open(id string, w, h int) (Opened, error) {
	if !ValidID(id) {
		return Opened{}, ErrNotFound
	}
	if spec, ok := s.lookupFallback(id); ok {
		data, contentType, err := s.readFallback(spec, w, h)
		if err != nil {
			return Opened{}, err
		}
		return Opened{Data: data, Size: int64(len(data)), ContentType: contentType}, nil
	}
	meta, cached := s.getMeta(id)
	if w <= 0 && h <= 0 {
		if !cached {
			if _, err := os.Stat(s.place(id, "small")); errors.Is(err, fs.ErrNotExist) {
				return Opened{}, ErrNotFound
			} else if err != nil {
				return Opened{}, err
			}
		}
		f, size, ct, err := s.openVariant(id, "large", meta.largeType)
		if errors.Is(err, fs.ErrNotExist) {
			s.forgetMeta(id)
			return Opened{}, ErrNotFound
		}
		if err != nil {
			return Opened{}, err
		}
		if meta.largeType == "" && ct != "" {
			s.updateMeta(id, func(m *pictureMeta) { m.largeType = ct })
		}
		return Opened{File: f, Size: size, ContentType: ct}, nil
	}
	if cached && meta.smallW > 0 && meta.smallH > 0 {
		if w <= meta.smallW && h <= meta.smallH {
			f, size, ct, err := s.openVariant(id, "small", meta.smallType)
			if errors.Is(err, fs.ErrNotExist) {
				s.forgetMeta(id)
				return Opened{}, ErrNotFound
			}
			if err != nil {
				return Opened{}, err
			}
			return Opened{File: f, Size: size, ContentType: ct}, nil
		}
		f, size, ct, err := s.openVariant(id, "large", meta.largeType)
		if errors.Is(err, fs.ErrNotExist) {
			s.forgetMeta(id)
			return Opened{}, ErrNotFound
		}
		if err != nil {
			return Opened{}, err
		}
		if meta.largeType == "" && ct != "" {
			s.updateMeta(id, func(m *pictureMeta) { m.largeType = ct })
		}
		return Opened{File: f, Size: size, ContentType: ct}, nil
	}
	f, err := os.Open(s.place(id, "small"))
	if errors.Is(err, fs.ErrNotExist) {
		return Opened{}, ErrNotFound
	}
	if err != nil {
		return Opened{}, err
	}
	br := headerReaderPool.Get().(*bufio.Reader)
	br.Reset(f)
	head, _ := br.Peek(512)
	smallType := http.DetectContentType(head)
	config, _, cfgErr := image.DecodeConfig(br)
	br.Reset(nil)
	headerReaderPool.Put(br)
	if cfgErr == nil && config.Width > 0 && config.Height > 0 {
		s.updateMeta(id, func(m *pictureMeta) {
			m.smallW, m.smallH, m.smallType = config.Width, config.Height, smallType
		})
	}
	if cfgErr != nil || w > config.Width || h > config.Height {
		f.Close()
		lf, size, ct, err := s.openVariant(id, "large", meta.largeType)
		if err != nil {
			return Opened{}, err
		}
		if meta.largeType == "" && ct != "" {
			s.updateMeta(id, func(m *pictureMeta) { m.largeType = ct })
		}
		return Opened{File: lf, Size: size, ContentType: ct}, nil
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		f.Close()
		return Opened{}, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return Opened{}, err
	}
	return Opened{File: f, Size: info.Size(), ContentType: smallType}, nil
}

// Read returns a stored picture's bytes and content type: the small size when it is at least
// as large as w by h asks (0 means no limit that way), else the large size.
func (s *Store) Read(id string, w, h int) (data []byte, contentType string, err error) {
	pic, err := s.Open(id, w, h)
	if err != nil {
		return nil, "", err
	}
	if pic.File == nil {
		return pic.Data, pic.ContentType, nil
	}
	defer pic.Close()
	if pic.Size > 0 {
		data = make([]byte, pic.Size)
		if n, err := io.ReadFull(pic.File, data); err == nil {
			return data[:n], pic.ContentType, nil
		} else if errors.Is(err, io.ErrUnexpectedEOF) {
			return data[:n], pic.ContentType, nil
		} else {
			return nil, "", err
		}
	}
	data, err = io.ReadAll(pic.File)
	if err != nil {
		return nil, "", err
	}
	return data, pic.ContentType, nil
}

// Sweep removes the pictures nothing uses any more: every one stored before a time for which
// used answers false, with all its stored sizes. A picture stored since the time is kept, as one
// just stored, or stored again (PutSized marks it), may be named by a row used did not see. It
// reads one folder of the store at a time and returns how many pictures it removed.
func (s *Store) Sweep(ctx context.Context, before time.Time, used func(id string) bool) (int, error) {
	prefixes, err := os.ReadDir(s.dir)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	removed := 0
	for _, prefix := range prefixes {
		if err := ctx.Err(); err != nil {
			return removed, err
		}
		entries, err := os.ReadDir(filepath.Join(s.dir, prefix.Name()))
		if err != nil {
			return removed, err
		}
		seen := map[string]bool{}
		var orphanIDs []string
		orphanQueued := map[string]bool{}
		for _, e := range entries {
			name := e.Name()
			if id, ok := strings.CutSuffix(name, ".small"); ok {
				if !ValidID(id) || used(id) {
					seen[id] = true
					continue
				}
				if info, err := e.Info(); err != nil || !info.ModTime().Before(before) {
					seen[id] = true
					continue
				}
				unlock := s.lockID(id)
				info, statErr := os.Stat(s.place(id, "small"))
				if statErr != nil || !info.ModTime().Before(before) {
					unlock()
					seen[id] = true
					continue
				}
				s.forgetMeta(id)
				// Remove auxiliary variants before removing small, so an interrupted sweep
				// leaves small present for the next sweep rather than stranding orphans.
				for _, size := range []string{"large", AmbientVariant, AmbientVariantV2, "sheet", "small"} {
					if err := os.Remove(s.place(id, size)); err != nil && !errors.Is(err, fs.ErrNotExist) {
						unlock()
						return removed, err
					}
				}
				unlock()
				removed++
				seen[id] = true
				continue
			}
			if id, ok := strings.CutSuffix(name, ".sheet"); ok {
				if !ValidID(id) || used(id) {
					seen[id] = true
					continue
				}
				if info, err := e.Info(); err != nil || !info.ModTime().Before(before) {
					seen[id] = true
					continue
				}
				unlock := s.lockID(id)
				info, statErr := os.Stat(s.place(id, "sheet"))
				if statErr != nil || !info.ModTime().Before(before) {
					unlock()
					seen[id] = true
					continue
				}
				s.forgetMeta(id)
				for _, size := range []string{"large", AmbientVariant, AmbientVariantV2, "small", "sheet"} {
					if err := os.Remove(s.place(id, size)); err != nil && !errors.Is(err, fs.ErrNotExist) {
						unlock()
						return removed, err
					}
				}
				unlock()
				removed++
				seen[id] = true
				continue
			}
			for _, ext := range []string{".large", "." + AmbientVariant, "." + AmbientVariantV2} {
				if id, ok := strings.CutSuffix(name, ext); ok && ValidID(id) {
					if !orphanQueued[id] {
						if info, err := e.Info(); err == nil && info.ModTime().Before(before) {
							orphanQueued[id] = true
							orphanIDs = append(orphanIDs, id)
						}
					}
					break
				}
			}
		}
		// Clean up aged .large / .ambient orphans whose sibling .small file is absent
		// (e.g. from a crash mid-PutSized or partial removal).
		for _, id := range orphanIDs {
			if seen[id] || used(id) {
				continue
			}
			unlock := s.lockID(id)
			if _, err := os.Stat(s.place(id, "small")); !errors.Is(err, fs.ErrNotExist) {
				unlock()
				continue
			}
			deletedAny := false
			for _, size := range []string{"large", AmbientVariant, AmbientVariantV2} {
				p := s.place(id, size)
				info, err := os.Stat(p)
				if err != nil || !info.ModTime().Before(before) {
					continue
				}
				if err := os.Remove(p); err != nil && !errors.Is(err, fs.ErrNotExist) {
					unlock()
					return removed, err
				}
				deletedAny = true
			}
			if deletedAny {
				s.forgetMeta(id)
				removed++
			}
			unlock()
		}
	}
	return removed, nil
}

// Hash is the picture's stable name on this server. Equal content still shares one file,
// but holding a public provider picture cannot reveal whether this server has it.
func (s *Store) Hash(data []byte) (string, error) {
	if err := s.openKey(); err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return s.box.PublicID("artwork", sum[:]), nil
}
