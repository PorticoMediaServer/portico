package artwork

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"image"
	"image/png"
	"path/filepath"

	"github.com/PorticoMediaServer/portico/server-next/internal/secrets"
)

// fallbackRevision is mixed into every fallback picture's server-keyed hash so a future design
// change gives every client a fresh immutable address automatically.
const fallbackRevision = "editorial-1"

// FallbackKind names the media-type emblem drawn on a generated fallback card.
type FallbackKind string

const (
	FallbackMovie      FallbackKind = "movie"
	FallbackShow       FallbackKind = "show"
	FallbackEpisode    FallbackKind = "episode"
	FallbackAnime      FallbackKind = "anime"
	FallbackMusic      FallbackKind = "music"
	FallbackAudiobook  FallbackKind = "audiobook"
	FallbackBook       FallbackKind = "book"
	FallbackComic      FallbackKind = "comic"
	FallbackPeriodical FallbackKind = "periodical"
	FallbackCollection FallbackKind = "collection"
	FallbackPerson     FallbackKind = "person"
	FallbackLive       FallbackKind = "live"
)

// FallbackAspect names the card proportion of a generated fallback picture.
type FallbackAspect string

const (
	AspectPoster    FallbackAspect = "poster"
	AspectSquare    FallbackAspect = "square"
	AspectLandscape FallbackAspect = "landscape"
)

// FallbackPaletteCount is the number of distinct dark editorial palettes rotated across items.
const FallbackPaletteCount = 6

// FallbackSpec identifies one finite editorial fallback variant.
type FallbackSpec struct {
	Kind    FallbackKind
	Aspect  FallbackAspect
	Palette int
}

type fallbackCacheKey struct {
	spec    FallbackSpec
	variant string
}

type fallbackPair struct {
	kind   FallbackKind
	aspect FallbackAspect
}

// supportedFallbackPairs lists every (kind, aspect) combination the server generates. Keeping the
// table finite guarantees the in-memory cache stays tiny regardless of library size.
var supportedFallbackPairs = []fallbackPair{
	{FallbackMovie, AspectPoster},
	{FallbackMovie, AspectLandscape},
	{FallbackShow, AspectPoster},
	{FallbackEpisode, AspectLandscape},
	{FallbackAnime, AspectPoster},
	{FallbackAnime, AspectLandscape},
	{FallbackMusic, AspectSquare},
	{FallbackAudiobook, AspectSquare},
	{FallbackBook, AspectPoster},
	{FallbackComic, AspectPoster},
	{FallbackPeriodical, AspectPoster},
	{FallbackCollection, AspectPoster},
	{FallbackPerson, AspectPoster},
	{FallbackPerson, AspectSquare},
	{FallbackLive, AspectLandscape},
	{FallbackLive, AspectSquare},
}

var defaultAspectByKind = map[FallbackKind]FallbackAspect{
	FallbackMovie:      AspectPoster,
	FallbackShow:       AspectPoster,
	FallbackEpisode:    AspectLandscape,
	FallbackAnime:      AspectPoster,
	FallbackMusic:      AspectSquare,
	FallbackAudiobook:  AspectSquare,
	FallbackBook:       AspectPoster,
	FallbackComic:      AspectPoster,
	FallbackPeriodical: AspectPoster,
	FallbackCollection: AspectPoster,
	FallbackPerson:     AspectPoster,
	FallbackLive:       AspectLandscape,
}

// FallbackPalette deterministically picks a palette index for an item's identity and kind.
func FallbackPalette(seed string, kind FallbackKind) int {
	sum := sha256.Sum256([]byte(string(kind) + "\x00" + seed))
	return int(binary.BigEndian.Uint32(sum[:4]) % FallbackPaletteCount)
}

func normalizeFallback(kind FallbackKind, aspect FallbackAspect) (FallbackKind, FallbackAspect) {
	def, ok := defaultAspectByKind[kind]
	if !ok {
		return FallbackMovie, AspectPoster
	}
	for _, pair := range supportedFallbackPairs {
		if pair.kind == kind && pair.aspect == aspect {
			return kind, aspect
		}
	}
	return kind, def
}

func (s *Store) openKey() error {
	s.once.Do(func() { s.box, s.keyErr = secrets.Open(filepath.Dir(s.dir)) })
	return s.keyErr
}

func (s *Store) initFallbacks() error {
	s.fallbackOnce.Do(func() {
		if err := s.openKey(); err != nil {
			s.fallbackErr = err
			return
		}
		total := len(supportedFallbackPairs) * FallbackPaletteCount
		byID := make(map[string]FallbackSpec, total)
		ids := make(map[FallbackSpec]string, total)
		for _, pair := range supportedFallbackPairs {
			for palette := range FallbackPaletteCount {
				spec := FallbackSpec{Kind: pair.kind, Aspect: pair.aspect, Palette: palette}
				key := fmt.Sprintf("%s|%s|%s|%d", fallbackRevision, spec.Kind, spec.Aspect, spec.Palette)
				id := s.box.PublicID("fallback-artwork", []byte(key))
				byID[id] = spec
				ids[spec] = id
			}
		}
		s.fallbackByID = byID
		s.fallbackIDs = ids
		s.fallbackCache = make(map[fallbackCacheKey][]byte)
	})
	return s.fallbackErr
}

// FallbackID returns the stable server-keyed picture id for an item lacking real artwork.
// Equal (kind, aspect, palette) variants share one immutable id so clients cache them cleanly.
func (s *Store) FallbackID(kind FallbackKind, aspect FallbackAspect, seed string) (string, error) {
	if err := s.initFallbacks(); err != nil {
		return "", err
	}
	kind, aspect = normalizeFallback(kind, aspect)
	spec := FallbackSpec{Kind: kind, Aspect: aspect, Palette: FallbackPalette(seed, kind)}
	return s.fallbackIDs[spec], nil
}

// IsFallback reports whether id names one of this server's generated editorial fallback cards.
func (s *Store) IsFallback(id string) bool {
	_, ok := s.lookupFallback(id)
	return ok
}

func (s *Store) lookupFallback(id string) (FallbackSpec, bool) {
	if !ValidID(id) || s.initFallbacks() != nil {
		return FallbackSpec{}, false
	}
	spec, ok := s.fallbackByID[id]
	return spec, ok
}

func fallbackSizeChoice(aspect FallbackAspect, w, h int) (variant string, width, height int) {
	sw, sh := fallbackDimensions(aspect, "small")
	if (w > 0 || h > 0) && w <= sw && h <= sh {
		return "small", sw, sh
	}
	lw, lh := fallbackDimensions(aspect, "large")
	return "large", lw, lh
}

func (s *Store) readFallback(spec FallbackSpec, w, h int) ([]byte, string, error) {
	variant, width, height := fallbackSizeChoice(spec.Aspect, w, h)
	key := fallbackCacheKey{spec: spec, variant: variant}
	s.fallbackMu.RLock()
	cached := s.fallbackCache[key]
	s.fallbackMu.RUnlock()
	if cached != nil {
		return cached, "image/png", nil
	}
	rendered := RenderFallbackImage(spec, width, height)
	var buf bytes.Buffer
	if err := png.Encode(&buf, rendered); err != nil {
		return nil, "", err
	}
	data := buf.Bytes()
	s.fallbackMu.Lock()
	if existing := s.fallbackCache[key]; existing != nil {
		data = existing
	} else {
		s.fallbackCache[key] = data
	}
	s.fallbackMu.Unlock()
	return data, "image/png", nil
}

func (s *Store) readFallbackAmbient(spec FallbackSpec, variant string) ([]byte, string, error) {
	key := fallbackCacheKey{spec: spec, variant: variant}
	s.fallbackMu.RLock()
	cached := s.fallbackCache[key]
	s.fallbackMu.RUnlock()
	if cached != nil {
		return cached, "image/png", nil
	}
	smallBytes, _, err := s.readFallback(spec, 1, 1)
	if err != nil {
		return nil, "", err
	}
	source, _, err := image.Decode(bytes.NewReader(smallBytes))
	if err != nil {
		return nil, "", err
	}
	data, err := ambientPNG(source, variant == AmbientVariantV2)
	if err != nil {
		return nil, "", err
	}
	s.fallbackMu.Lock()
	if existing := s.fallbackCache[key]; existing != nil {
		data = existing
	} else {
		s.fallbackCache[key] = data
	}
	s.fallbackMu.Unlock()
	return data, "image/png", nil
}
