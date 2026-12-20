package api

import (
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/artwork"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// fallbackAddress returns the immutable /v1/images/{id} address for a server-generated editorial
// fallback card, or "" when no artwork store is attached (unit tests with a bare Server).
func (s *Server) fallbackAddress(kind artwork.FallbackKind, aspect artwork.FallbackAspect, seed string) string {
	if s == nil || s.artwork == nil {
		return ""
	}
	id, err := s.artwork.FallbackID(kind, aspect, seed)
	if err != nil || id == "" {
		return ""
	}
	return "/v1/images/" + id
}

// isFallbackAddress reports whether address points to one of this server's generated fallback cards.
func (s *Server) isFallbackAddress(address string) bool {
	if s == nil || s.artwork == nil {
		return false
	}
	id, ok := strings.CutPrefix(address, "/v1/images/")
	return ok && s.artwork.IsFallback(id)
}

func hasPrimaryArtwork(images map[string]string) bool {
	return images["poster"] != "" || images["cover"] != "" || images["thumb"] != "" || images["portrait"] != ""
}

func itemFallbackSpec(it db.Item) (role string, kind artwork.FallbackKind, aspect artwork.FallbackAspect) {
	isPeriodical := it.Publication == db.PublicationMagazine || it.Publication == db.PublicationNewspaper
	switch it.Kind {
	case db.KindMovie:
		if it.LibraryKind == db.LibraryAnime {
			return "poster", artwork.FallbackAnime, artwork.AspectPoster
		}
		return "poster", artwork.FallbackMovie, artwork.AspectPoster
	case db.KindShow, db.KindSeason:
		if it.LibraryKind == db.LibraryAnime {
			return "poster", artwork.FallbackAnime, artwork.AspectPoster
		}
		return "poster", artwork.FallbackShow, artwork.AspectPoster
	case db.KindEpisode:
		if it.LibraryKind == db.LibraryAnime {
			return "thumb", artwork.FallbackAnime, artwork.AspectLandscape
		}
		return "thumb", artwork.FallbackEpisode, artwork.AspectLandscape
	case db.KindExtra:
		if it.LibraryKind == db.LibraryAnime {
			return "thumb", artwork.FallbackAnime, artwork.AspectLandscape
		}
		return "thumb", artwork.FallbackMovie, artwork.AspectLandscape
	case db.KindArtist:
		return "portrait", artwork.FallbackPerson, artwork.AspectSquare
	case db.KindAlbum, db.KindTrack:
		return "poster", artwork.FallbackMusic, artwork.AspectSquare
	case db.KindAudiobook:
		return "cover", artwork.FallbackAudiobook, artwork.AspectSquare
	case db.KindBook:
		if isPeriodical {
			return "cover", artwork.FallbackPeriodical, artwork.AspectPoster
		}
		return "cover", artwork.FallbackBook, artwork.AspectPoster
	case db.KindComic:
		return "cover", artwork.FallbackComic, artwork.AspectPoster
	case db.KindIssue:
		if isPeriodical {
			return "cover", artwork.FallbackPeriodical, artwork.AspectPoster
		}
		return "cover", artwork.FallbackComic, artwork.AspectPoster
	case db.KindSeries:
		if it.LibraryKind == db.LibraryAudiobooks {
			return "cover", artwork.FallbackAudiobook, artwork.AspectSquare
		}
		if isPeriodical {
			return "cover", artwork.FallbackPeriodical, artwork.AspectPoster
		}
		if it.LibraryKind == db.LibraryComics {
			return "cover", artwork.FallbackComic, artwork.AspectPoster
		}
		return "cover", artwork.FallbackBook, artwork.AspectPoster
	case db.KindCollection:
		return "poster", artwork.FallbackCollection, artwork.AspectPoster
	default:
		return "", "", ""
	}
}

// itemImages returns an item's artwork map, supplying a server-generated editorial fallback for
// its primary card slot when no real primary picture exists. Backdrops, logos and banners are
// left absent when missing so detail screens keep clean ambient backgrounds.
func (s *Server) itemImages(it db.Item) map[string]string {
	images, _ := s.itemImagesAndMeta(it)
	return images
}

// itemImagesAndMeta returns an item's artwork map alongside its imageMeta dimensions, marking any
// server-generated editorial fallback role with Generated: true so clients never treat placeholder
// cards as full-screen hero or detail backdrops.
func (s *Server) itemImagesAndMeta(it db.Item) (map[string]string, map[string]ImageMeta) {
	out := imageMap(it.Images)
	meta := s.itemImageMeta(it.Images)
	if hasPrimaryArtwork(out) {
		return out, meta
	}
	if role, kind, aspect := itemFallbackSpec(it); role != "" {
		if address := s.fallbackAddress(kind, aspect, it.PublicID); address != "" {
			out[role] = address
			w, h := artwork.FallbackDimensions(aspect, "large")
			if meta == nil {
				meta = map[string]ImageMeta{}
			}
			meta[role] = ImageMeta{Width: w, Height: h, Generated: true}
		}
	}
	return out, meta
}

// personImages returns a person's artwork map, supplying a server-generated portrait silhouette
// when no real portrait exists.
func (s *Server) personImages(publicID string, images []db.Image) map[string]string {
	out := imageMap(images)
	if hasPrimaryArtwork(out) {
		return out
	}
	if address := s.fallbackAddress(artwork.FallbackPerson, artwork.AspectPoster, publicID); address != "" {
		out["portrait"] = address
	}
	return out
}

func (s *Server) fallbackForKind(kind db.ItemKind, publicID string) string {
	_, fbKind, aspect := itemFallbackSpec(db.Item{Kind: kind, PublicID: publicID})
	if fbKind == "" {
		return ""
	}
	return s.fallbackAddress(fbKind, aspect, publicID)
}
