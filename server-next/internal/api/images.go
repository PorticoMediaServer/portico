package api

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/artwork"
)

// imageSmallMaxEdge is the longest-edge threshold for mapping ?w=&h= requests onto the
// 500px small artwork tier; requests above this threshold receive the 1920px large tier.
const imageSmallMaxEdge = 550

// imageRoutes serves artwork. An item, a person or a credit carries the address of each of
// its pictures, and an app fetches it as it is, adding only the size it will draw at.
//
// The address is its own permission: it is named by a server-keyed content hash that only a reply about
// something the caller may see ever contains, so the route asks for no token. That is what
// lets a web page put it in an <img>, and lets every cache keep it for good, because the
// picture behind one address never changes.
func (s *Server) imageRoutes() {
	route := &Route{Pattern: "GET /v1/images/{id}", Access: Public, Scope: ScopeOpen, ResponseContentType: "image/*"}
	s.routes = append(s.routes, route)
	s.mux.HandleFunc(route.Pattern, func(w http.ResponseWriter, r *http.Request) {
		var query url.Values
		if r.URL.RawQuery != "" {
			query = r.URL.Query()
		}
		size := func(name string) (int, bool) {
			text := query.Get(name)
			if text == "" {
				return 0, true
			}
			n, err := strconv.Atoi(text)
			return n, err == nil && n >= 1 && n <= 10000
		}
		width, okW := size("w")
		height, okH := size("h")
		if !okW || !okH {
			s.writeError(w, r, ErrInvalid("Give w and h as whole numbers of pixels."))
			return
		}
		variant := query.Get("size")
		if variant != "" && variant != "small" && variant != "large" && variant != artwork.AmbientVariant &&
			variant != artwork.AmbientVariantV2 || len(query["size"]) > 1 {
			s.writeError(w, r, ErrInvalid("Give size as small, large, ambient-v1 or ambient-v2."))
			return
		}
		id := r.PathValue("id")
		var pic artwork.Opened
		var err error
		if variant == artwork.AmbientVariant || variant == artwork.AmbientVariantV2 {
			pic, err = s.artwork.OpenAmbient(id, variant)
		} else {
			switch variant {
			case "small":
				width, height = 1, 1
			case "large":
				width, height = 0, 0
			default:
				if width > 0 || height > 0 {
					if max(width, height) <= imageSmallMaxEdge {
						width, height = 1, 1
						variant = "small"
					} else {
						width, height = 0, 0
						variant = "large"
					}
				} else {
					variant = "large"
				}
			}
			pic, err = s.artwork.Open(id, width, height)
		}
		defer pic.Close()
		switch {
		case errors.Is(err, artwork.ErrNotFound), err == nil && !strings.HasPrefix(pic.ContentType, "image/"):
			s.writeError(w, r, ErrNotFound())
			return
		case err != nil:
			s.writeError(w, r, err)
			return
		}
		etag := `"` + id + "-" + variant + "-" + strconv.FormatInt(pic.Size, 10) + `"`
		w.Header().Set("Content-Type", pic.ContentType)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
		w.Header().Set("ETag", etag)
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) && matchIfNoneMatch(r.Header.Values("If-None-Match"), etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		if pic.File == nil && (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
			r.Header.Get("Range") == "" && r.Header.Get("If-None-Match") == "" &&
			r.Header.Get("If-Match") == "" && r.Header.Get("If-Modified-Since") == "" &&
			r.Header.Get("If-Unmodified-Since") == "" {
			w.Header().Set("Accept-Ranges", "bytes")
			w.Header().Set("Content-Length", strconv.FormatInt(pic.Size, 10))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(pic.Data)
			}
			return
		}
		var content io.ReadSeeker
		if pic.File != nil {
			content = pic.File
		} else {
			content = bytes.NewReader(pic.Data)
		}
		http.ServeContent(w, r, "", time.Time{}, content)
	})
}
