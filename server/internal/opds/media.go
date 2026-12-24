package opds

import (
	"bytes"
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/artwork"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server/internal/reading"
	"github.com/PorticoMediaServer/portico/server/internal/streaming"
)

func (s *Server) serveCover(w http.ResponseWriter, r *http.Request, viewer db.Viewer, itemID string) {
	if s.Artwork == nil {
		http.NotFound(w, r)
		return
	}
	hash, err := s.DB.OPDSCoverHash(r.Context(), viewer, itemID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds cover lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	sizeParam := r.URL.Query().Get("size")
	width, height := 0, 0
	variant := "large"
	if sizeParam == "small" {
		width, height, variant = 1, 1, "small"
	}
	pic, err := s.Artwork.Open(hash, width, height)
	defer pic.Close()
	if errors.Is(err, artwork.ErrNotFound) || (err == nil && !strings.HasPrefix(pic.ContentType, "image/")) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds cover open failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	etag := `"` + hash + "-" + variant + "-" + strconv.FormatInt(pic.Size, 10) + `"`
	w.Header().Set("Content-Type", pic.ContentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("ETag", etag)
	var content io.ReadSeeker
	if pic.File != nil {
		content = pic.File
	} else {
		content = bytes.NewReader(pic.Data)
	}
	http.ServeContent(w, r, "", time.Time{}, content)
}

func (s *Server) serveDownload(w http.ResponseWriter, r *http.Request, viewer db.Viewer, itemID string) {
	ctx := r.Context()
	book, err := s.DB.Book(ctx, viewer, itemID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds download lookup failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	if !book.MaySave {
		http.Error(w, "This profile is not permitted to download books.", http.StatusForbidden)
		return
	}
	ver, ok := ChooseBookVersion(book.Versions, r.URL.Query().Get("version"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	rs, size, modTime, err := s.openDownload(ctx, ver.FileID)
	if errors.Is(err, db.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		s.logError("opds download open failed", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	defer rs.Close()

	etag := `"` + reading.Fingerprint(size, modTime.UnixNano()) + `"`
	w.Header().Set("Content-Type", MIMEType(ver.FileName))
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": path.Base(ver.FileName)}))
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, "", modTime, rs)
}

func (s *Server) openDownload(ctx context.Context, fileID int64) (io.ReadSeekCloser, int64, time.Time, error) {
	place, err := s.DB.FileOnDisk(ctx, fileID)
	if err == nil {
		folders, err := s.DB.LibraryFolders(ctx)
		if err != nil {
			return nil, 0, time.Time{}, err
		}
		f, err := libraryfile.Open(place.Path, folders)
		if err != nil {
			return nil, 0, time.Time{}, db.ErrNotFound
		}
		info, err := f.Stat()
		if err != nil {
			f.Close()
			return nil, 0, time.Time{}, err
		}
		return f, info.Size(), info.ModTime(), nil
	}
	if !errors.Is(err, db.ErrNotFound) {
		return nil, 0, time.Time{}, err
	}
	if s.Remote == nil {
		return nil, 0, time.Time{}, db.ErrNotFound
	}
	sourceID, rplace, err := s.DB.RemoteFileOf(ctx, fileID)
	if err != nil {
		return nil, 0, time.Time{}, err
	}
	storage, _, err := s.Remote(ctx, sourceID)
	if err != nil {
		return nil, 0, time.Time{}, db.ErrNotFound
	}
	modTime := time.Unix(0, rplace.ModifiedNS)
	rs, _, _, err := streaming.RemoteFile(storage, rplace.Path, rplace.Size, modTime).Open(ctx)
	if err != nil {
		return nil, 0, time.Time{}, db.ErrNotFound
	}
	return rs, rplace.Size, modTime, nil
}
