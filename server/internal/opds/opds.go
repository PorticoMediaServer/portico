package opds

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/artwork"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/remote"
)

// BasicAuthChallenge is sent on every 401 Unauthorized response so OPDS readers such as
// KOReader, Panels and Moon+ Reader automatically prompt for credentials.
const BasicAuthChallenge = `Basic realm="Portico OPDS"`

// HTTPError carries an HTTP refusal status returned by the authentication callback.
type HTTPError struct {
	Status     int
	Message    string
	RetryAfter time.Duration
	Challenge  bool
}

func (e *HTTPError) Error() string { return e.Message }

// Server answers /opds routes: root navigation, OpenSearch description, library feeds with
// author and series facets, recently added titles, search, cover images and file downloads.
type Server struct {
	DB           *db.DB
	Artwork      *artwork.Store
	Remote       func(ctx context.Context, sourceID int64) (remote.Storage, time.Duration, error)
	Authenticate func(r *http.Request) (db.Viewer, error)
	ServerID     func() string
	Name         func() string
	Now          func() time.Time
	Log          *slog.Logger
}

var readingKinds = []db.ItemKind{db.KindBook, db.KindComic, db.KindIssue}

func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now().UTC()
	}
	return time.Now().UTC()
}

func (s *Server) serverID() string {
	if s.ServerID != nil {
		if id := s.ServerID(); id != "" {
			return id
		}
	}
	return "portico"
}

func (s *Server) serverName() string {
	if s.Name != nil {
		if name := strings.TrimSpace(s.Name()); name != "" {
			return name
		}
	}
	return "Portico"
}

// ServeHTTP authenticates the caller and dispatches every /opds request.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
		return
	}
	if s.Authenticate == nil {
		s.writeAuthError(w, &HTTPError{Status: http.StatusUnauthorized, Message: "Authentication required.", Challenge: true})
		return
	}
	viewer, err := s.Authenticate(r)
	if err != nil {
		s.writeAuthError(w, err)
		return
	}

	rel := strings.TrimPrefix(r.URL.Path, Prefix)
	switch {
	case rel == "" || rel == "/":
		s.serveRoot(w, r, viewer)
	case rel == "/opensearch.xml":
		s.serveOpenSearch(w, r)
	case rel == "/recent":
		s.serveRecent(w, r, viewer)
	case rel == "/search":
		s.serveSearch(w, r, viewer)
	case strings.HasPrefix(rel, "/libraries/"):
		s.routeLibrary(w, r, viewer, strings.TrimPrefix(rel, "/libraries/"))
	case strings.HasPrefix(rel, "/items/"):
		s.routeItem(w, r, viewer, strings.TrimPrefix(rel, "/items/"))
	default:
		http.NotFound(w, r)
	}
}

func (s *Server) routeLibrary(w http.ResponseWriter, r *http.Request, viewer db.Viewer, rest string) {
	rest = strings.TrimSuffix(rest, "/")
	parts := strings.Split(rest, "/")
	if len(parts) == 0 || parts[0] == "" {
		http.NotFound(w, r)
		return
	}
	libID := parts[0]
	switch len(parts) {
	case 1:
		s.serveLibrary(w, r, viewer, libID)
	case 2:
		switch parts[1] {
		case "authors":
			s.serveLibraryAuthors(w, r, viewer, libID)
		case "series":
			s.serveLibrarySeries(w, r, viewer, libID)
		default:
			http.NotFound(w, r)
		}
	case 3:
		if parts[2] == "" {
			http.NotFound(w, r)
			return
		}
		switch parts[1] {
		case "authors":
			s.serveLibraryAuthorBooks(w, r, viewer, libID, parts[2])
		case "series":
			s.serveLibrarySeriesBooks(w, r, viewer, libID, parts[2])
		default:
			http.NotFound(w, r)
		}
	default:
		http.NotFound(w, r)
	}
}

func (s *Server) routeItem(w http.ResponseWriter, r *http.Request, viewer db.Viewer, rest string) {
	parts := strings.Split(rest, "/")
	if len(parts) != 2 || parts[0] == "" {
		http.NotFound(w, r)
		return
	}
	switch parts[1] {
	case "cover":
		s.serveCover(w, r, viewer, parts[0])
	case "download":
		s.serveDownload(w, r, viewer, parts[0])
	default:
		http.NotFound(w, r)
	}
}

func (s *Server) writeAuthError(w http.ResponseWriter, err error) {
	w.Header().Set("Cache-Control", "no-store")
	var he *HTTPError
	if errors.As(err, &he) {
		if he.Challenge || he.Status == http.StatusUnauthorized {
			w.Header().Set("WWW-Authenticate", BasicAuthChallenge)
		}
		if he.RetryAfter > 0 {
			secs := int64((he.RetryAfter + time.Second - 1) / time.Second)
			if secs < 1 {
				secs = 1
			}
			w.Header().Set("Retry-After", strconv.FormatInt(secs, 10))
		}
		msg := he.Message
		if msg == "" {
			msg = http.StatusText(he.Status)
		}
		http.Error(w, msg, he.Status)
		return
	}
	s.logError("opds authentication failed", err)
	http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
}

func (s *Server) logError(msg string, err error) {
	if s.Log != nil && !errors.Is(err, context.Canceled) {
		s.Log.Error(msg, "error", err)
	}
}

func (s *Server) writeXML(w http.ResponseWriter, r *http.Request, contentType string, doc any) {
	body, err := MarshalXML(doc)
	if err != nil {
		s.logError("opds xml marshal failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", contentType+";charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func (s *Server) urn(parts ...string) string {
	return "urn:portico:opds:" + s.serverID() + ":" + strings.Join(parts, ":")
}

func (s *Server) baseLinks(selfHref, selfType string) []Link {
	return []Link{
		{Rel: RelSelf, Href: selfHref, Type: selfType},
		{Rel: RelStart, Href: Prefix, Type: NavigationType},
		{Rel: RelSearch, Href: Prefix + "/opensearch.xml", Type: OpenSearchType, Title: "Search"},
	}
}

func isReadingLibrary(kind string) bool {
	return kind == db.LibraryBooks || kind == db.LibraryComics
}

func (s *Server) readingLibraries(ctx context.Context, viewer db.Viewer) ([]db.Library, error) {
	all, err := s.DB.Libraries(ctx, viewer)
	if err != nil {
		return nil, err
	}
	out := make([]db.Library, 0, len(all))
	for _, lib := range all {
		if isReadingLibrary(lib.Kind) {
			out = append(out, lib)
		}
	}
	return out, nil
}

func (s *Server) readingLibrary(ctx context.Context, viewer db.Viewer, libID string) (db.Library, error) {
	lib, err := s.DB.Library(ctx, viewer, libID)
	if err != nil {
		return db.Library{}, err
	}
	if !isReadingLibrary(lib.Kind) {
		return db.Library{}, db.ErrNotFound
	}
	return lib, nil
}

func formatTime(ms int64, fallback time.Time) string {
	if ms > 0 {
		return time.UnixMilli(ms).UTC().Format(time.RFC3339)
	}
	return fallback.UTC().Format(time.RFC3339)
}

func parsePageParams(r *http.Request) (page, limit int, ok bool) {
	q := r.URL.Query()
	page = 1
	if raw := q.Get("page"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 {
			return 0, 0, false
		}
		page = n
	}
	limit = DefaultPageSize
	if raw := q.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 {
			return 0, 0, false
		}
		limit = min(n, MaxPageSize)
	}
	return page, limit, true
}

func pageHref(basePath string, page, limit int) string {
	v := url.Values{}
	if page > 1 {
		v.Set("page", strconv.Itoa(page))
	}
	if limit != DefaultPageSize {
		v.Set("limit", strconv.Itoa(limit))
	}
	if len(v) == 0 {
		return basePath
	}
	return basePath + "?" + v.Encode()
}

func cursorHref(basePath, cursor string, limit int) string {
	v := url.Values{}
	if cursor != "" {
		v.Set("cursor", cursor)
	}
	if limit != DefaultPageSize {
		v.Set("limit", strconv.Itoa(limit))
	}
	if len(v) == 0 {
		return basePath
	}
	return basePath + "?" + v.Encode()
}

func searchHref(queryText, cursor string, limit int) string {
	v := url.Values{}
	v.Set("q", queryText)
	if cursor != "" {
		v.Set("cursor", cursor)
	}
	if limit != DefaultPageSize {
		v.Set("limit", strconv.Itoa(limit))
	}
	return Prefix + "/search?" + v.Encode()
}

func appendPaginationLinks(links []Link, basePath, mediaType string, page, limit int, hasNext bool) []Link {
	if page > 1 {
		links = append(links,
			Link{Rel: RelFirst, Href: pageHref(basePath, 1, limit), Type: mediaType},
			Link{Rel: RelPrevious, Href: pageHref(basePath, page-1, limit), Type: mediaType},
		)
	}
	if hasNext {
		links = append(links, Link{Rel: RelNext, Href: pageHref(basePath, page+1, limit), Type: mediaType})
	}
	return links
}
