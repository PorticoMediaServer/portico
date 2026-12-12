package reading

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
)

// ServeMedia answers one request under a book's address:
//
//	source         the file's own bytes, by range: a PDF read in the app, or with save=1 the
//	               file saved (which needs a profile allowed to download)
//	parts/{path}   one part of an EPUB, named in the book's own package document
//	pages/{n}      one page of a comic, counting from 0, no wider than w when w is given
//
// An address that was altered, has ended, whose sign-in has ended or changed, whose profile may
// no longer see the book, or that names a file the scanner no longer has is the same hidden
// "not found". A file changed since the address was given is "book changed", and
// the app opens the book again.
func (s *Service) ServeMedia(w http.ResponseWriter, r *http.Request, token, file string) {
	g, ok := s.parse(token)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found", "This is not available.")
		return
	}
	ctx := r.Context()
	if strings.HasPrefix(file, "pages/") {
		bounded, cancel := context.WithTimeout(ctx, 90*time.Second)
		defer cancel()
		ctx = bounded
	}
	ok, maySave, err := s.allowed(ctx, token, g)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Something went wrong.")
		return
	}
	if !ok {
		writeError(w, http.StatusNotFound, "not_found", "This is not available.")
		return
	}
	if s.OwnerOnlyAway != nil && s.OwnerOnlyAway(r) {
		account, err := s.db.Account(ctx, g.reader.Viewer.UserID)
		if err != nil && !errors.Is(err, db.ErrNotFound) {
			writeError(w, http.StatusInternalServerError, "internal", "Something went wrong.")
			return
		}
		if account.Role != "owner" {
			writeError(w, http.StatusForbidden, "owner_only_away", "Only the server's owner can use it from outside its home network.")
			return
		}
	}
	// An address lives for hours. An account held to the home network, or to viewing hours,
	// reads nothing outside them with an address it was given inside them.
	switch err := s.db.AccountOpen(ctx, g.reader.Viewer.UserID, s.FromHome == nil || s.FromHome(r), s.now()); {
	case errors.Is(err, db.ErrAccountUnavailable):
		writeError(w, http.StatusForbidden, "account_unavailable", "This account is turned off.")
		return
	case errors.Is(err, db.ErrAwayFromHome):
		writeError(w, http.StatusForbidden, "away_from_home", "This account can only be used on the home network.")
		return
	case errors.Is(err, db.ErrOutsideHours):
		writeError(w, http.StatusForbidden, "outside_viewing_hours", "Viewing hours have ended for this account.")
		return
	case err != nil:
		writeError(w, http.StatusInternalServerError, "internal", "Something went wrong.")
		return
	}
	// Nothing served here is a page of this server's own: a part opened on its own can run no
	// script and reach nothing, and no type is guessed from the bytes.
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	f, place, err := s.openFile(ctx, g.fileID)
	switch {
	case errors.Is(err, ErrChanged):
		writeError(w, http.StatusConflict, "book_changed", ErrChanged.Error())
		return
	case errors.Is(err, context.Canceled):
		return
	case err != nil:
		writeError(w, http.StatusNotFound, "not_found", "This is not available.")
		return
	}
	defer f.close()
	if _, picture := pageTypes[strings.ToLower(path.Ext(place.Path))]; picture {
		// A comic made of a folder of pictures: the address names its first page.
		folders, err := s.db.LibraryFolders(ctx)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal", "Something went wrong.")
			return
		}
		s.serveImagePage(w, r, g, file, folders)
		return
	}
	if string(fingerprintBytes(place.Size, place.ModifiedNS)) != string(g.fingerprint[:]) {
		writeError(w, http.StatusConflict, "book_changed", ErrChanged.Error())
		return
	}
	version := db.BookVersion{FileID: g.fileID, Size: place.Size, ModifiedNS: place.ModifiedNS}
	format := Format(place.Path)
	switch {
	case file == "source":
		save := r.URL.Query().Get("save") == "1"
		if (save || format != FormatPDF) && !maySave {
			writeError(w, http.StatusForbidden, "not_permitted", "This profile can't save books.")
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", fileType(format))
		if save {
			w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": path.Base(place.Path)}))
		}
		whole, err := f.whole()
		if err != nil {
			writeError(w, http.StatusNotFound, "not_found", "This is not available.")
			return
		}
		defer whole.Close()
		needSave := save || format != FormatPDF
		guarded := s.guardSource(ctx, r, token, g, needSave, whole)
		http.ServeContent(w, r, "", f.modified, guarded)
	case strings.HasPrefix(file, "parts/") && (format == FormatEPUB || mobiFormat(format) || fb2Format(format)):
		deadline(w)
		a, err := s.bookArchive(ctx, version, f, format)
		if err != nil {
			damaged(w, f, "book_damaged", err.Error())
			return
		}
		defer a.close()
		book, err := s.epub(version, a)
		if err != nil {
			damaged(w, f, "book_damaged", err.Error())
			return
		}
		part, ok := book.byPath[strings.TrimPrefix(file, "parts/")]
		if !ok {
			writeError(w, http.StatusNotFound, "not_found", "This is not available.")
			return
		}
		sendEntry(w, f, a, part.Path, part.Type)
	case strings.HasPrefix(file, "pages/") && comicFormat(format):
		deadline(w)
		n, err := strconv.Atoi(strings.TrimPrefix(file, "pages/"))
		width, werr := strconv.Atoi(r.URL.Query().Get("w"))
		if r.URL.Query().Get("w") == "" {
			width, werr = 0, nil
		}
		a, aerr := s.bookArchive(ctx, version, f, format)
		if aerr != nil {
			damaged(w, f, "book_damaged", aerr.Error())
			return
		}
		defer a.close()
		c, cerr := s.comic(version, a)
		if err != nil || cerr != nil || n < 0 || n >= len(c.pages) || werr != nil || width < 0 {
			writeError(w, http.StatusNotFound, "not_found", "This is not available.")
			return
		}
		s.sendPage(ctx, w, f, a, c.pages[n], width)
	default:
		writeError(w, http.StatusNotFound, "not_found", "This is not available.")
	}
}

// sendPage sends one comic page: as it is in the file, or made smaller when it is wider than
// the reader asked for. A page too large to prepare safely is refused, and only that page.
func (s *Service) sendPage(ctx context.Context, w http.ResponseWriter, f *bookFile, a *archive, name string, width int) {
	entry := a.entries[name]
	sendPicture(ctx, w, f, entry.UncompressedSize64, entry.Open, width, func() { sendEntry(w, f, a, name, pageTypes[strings.ToLower(path.Ext(name))]) })
}

// sendPicture sends one page whose bytes open gives: made smaller when it is wider than the
// reader asked for, otherwise as it is, by send. A page too large to prepare safely is
// refused, and only that page. f is the book's file when the page is inside it.
func sendPicture(ctx context.Context, w http.ResponseWriter, f *bookFile, size uint64, open func() (io.ReadCloser, error), width int, send func()) {
	if size > maxPartSize {
		writeError(w, http.StatusUnprocessableEntity, "page_too_large", errPageTooLarge.Error())
		return
	}
	if width > 0 {
		out, contentType, done, err := smaller(ctx, open, width)
		switch {
		case errors.Is(err, errPageTooLarge):
			writeError(w, http.StatusUnprocessableEntity, "page_too_large", errPageTooLarge.Error())
			return
		case errors.Is(err, errBusy):
			w.Header().Set("Retry-After", "5")
			writeErrorRetry(w, http.StatusServiceUnavailable, "busy", errBusy.Error())
			return
		case err != nil:
			damaged(w, f, "page_damaged", "This page can't be shown.")
			return
		case out != nil:
			defer done()
			w.Header().Set("Cache-Control", "private, max-age=86400")
			w.Header().Set("Content-Type", contentType)
			w.Header().Set("Content-Length", strconv.Itoa(len(out)))
			w.Write(out)
			return
		}
	}
	send()
}

// serveImagePage sends page n of a comic made of a folder of pictures. The page is the file the
// scanner recorded as that part of the comic's one version, opened through libraryfile by the
// scanner's own path; the folder is never listed. The address's fingerprint must still be the
// comic's, so pages added, removed or reordered by a scan answer "book changed".
func (s *Service) serveImagePage(w http.ResponseWriter, r *http.Request, g grant, file string, folders []string) {
	n, err := strconv.Atoi(strings.TrimPrefix(file, "pages/"))
	width, werr := strconv.Atoi(r.URL.Query().Get("w"))
	if r.URL.Query().Get("w") == "" {
		width, werr = 0, nil
	}
	if !strings.HasPrefix(file, "pages/") || err != nil || werr != nil || width < 0 {
		writeError(w, http.StatusNotFound, "not_found", "This is not available.")
		return
	}
	page, size, newest, err := s.db.ImagePage(r.Context(), g.fileID, n)
	switch {
	case errors.Is(err, db.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found", "This is not available.")
		return
	case err != nil:
		writeError(w, http.StatusInternalServerError, "internal", "Something went wrong.")
		return
	case string(fingerprintBytes(size, newest)) != string(g.fingerprint[:]):
		writeError(w, http.StatusConflict, "book_changed", ErrChanged.Error())
		return
	}
	f, err := libraryfile.Open(page.Path, folders)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "This is not available.")
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() != page.Size || info.ModTime().UnixNano() != page.ModifiedNS {
		writeError(w, http.StatusConflict, "book_changed", ErrChanged.Error())
		return
	}
	contentType := pageTypes[strings.ToLower(path.Ext(page.Path))]
	if contentType == "" {
		writeError(w, http.StatusNotFound, "not_found", "This is not available.")
		return
	}
	deadline(w)
	open := func() (io.ReadCloser, error) {
		_, err := f.Seek(0, io.SeekStart)
		return io.NopCloser(f), err
	}
	sendPicture(r.Context(), w, nil, uint64(info.Size()), open, width, func() {
		// Deciding whether to make the page smaller may have read its header: start again.
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			writeError(w, http.StatusUnprocessableEntity, "page_damaged", "This page can't be shown.")
			return
		}
		w.Header().Set("Cache-Control", "private, max-age=86400")
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
		io.Copy(w, io.LimitReader(f, info.Size()))
	})
}

// sendEntry streams one entry of the archive as it unpacks; nothing is held whole. The archive
// reader stops at the size the entry declares, so a damaged or dishonest entry ends the reply
// early instead of sending more.
func sendEntry(w http.ResponseWriter, f *bookFile, a *archive, name, contentType string) {
	entry := a.entries[name]
	if entry == nil || entry.UncompressedSize64 > maxPartSize {
		damaged(w, f, "book_damaged", errDamaged.Error())
		return
	}
	rc, err := entry.Open()
	if err != nil {
		damaged(w, f, "book_damaged", errDamaged.Error())
		return
	}
	defer rc.Close()
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.FormatUint(entry.UncompressedSize64, 10))
	io.Copy(w, rc)
}

// errGrantRevoked stops an in-flight /source transfer once the reader's sign-in, API key or
// account access is revoked.
var errGrantRevoked = errors.New("book grant revoked")

// sourceGuardBytes and sourceGuardInterval bound how much of a /source download can be read
// between live database re-checks (variables so tests can trigger revocation on small files).
var (
	sourceGuardBytes    int64 = 256 << 10
	sourceGuardInterval       = time.Second
)

// guardedReader stops handing out bytes from /source once the grant expires or its session,
// API key or account access is revoked.
type guardedReader struct {
	io.ReadSeeker
	now        func() time.Time
	fastCheck  func() error
	fullCheck  func() error
	lastCheck  time.Time
	sinceCheck int64
}

func (g *guardedReader) Read(p []byte) (int, error) {
	if err := g.fastCheck(); err != nil {
		return 0, err
	}
	now := g.now()
	if g.sinceCheck >= sourceGuardBytes || now.Sub(g.lastCheck) >= sourceGuardInterval {
		if err := g.fullCheck(); err != nil {
			return 0, err
		}
		g.lastCheck = now
		g.sinceCheck = 0
	}
	n, err := g.ReadSeeker.Read(p)
	g.sinceCheck += int64(n)
	return n, err
}

func (s *Service) guardSource(ctx context.Context, r *http.Request, token string, g grant, needSave bool, rs io.ReadSeeker) *guardedReader {
	now := s.now
	return &guardedReader{
		ReadSeeker: rs,
		now:        now,
		lastCheck:  now(),
		fastCheck: func() error {
			if now().Unix() >= g.expires || g.reader.SessionID == 0 {
				return errGrantRevoked
			}
			if g.reader.SessionID > 0 && s.db.TokenRefused(g.reader.SessionID, g.reader.Stamp) {
				return errGrantRevoked
			}
			return nil
		},
		fullCheck: func() error {
			if err := ctx.Err(); err != nil {
				return err
			}
			visible, maySave, err := s.db.BookAccess(ctx, g.reader.Viewer, g.reader.SessionID, g.itemID, g.fileID, now())
			if err != nil || !visible || (needSave && !maySave) {
				s.mu.Lock()
				delete(s.checked, token)
				s.mu.Unlock()
				if err != nil {
					return err
				}
				return errGrantRevoked
			}
			if s.OwnerOnlyAway != nil && s.OwnerOnlyAway(r) {
				account, err := s.db.Account(ctx, g.reader.Viewer.UserID)
				if err != nil || account.Role != "owner" {
					return errGrantRevoked
				}
			}
			if err := s.db.AccountOpen(ctx, g.reader.Viewer.UserID, s.FromHome == nil || s.FromHome(r), now()); err != nil {
				return errGrantRevoked
			}
			return nil
		},
	}
}

// sendWithin is the longest one part or page may take to send. A reader that stops reading is
// cut off, so it cannot hold the memory a smaller page counts, or a file, open for ever. (The
// whole file, saved, may take as long as it needs.)
const sendWithin = 2 * time.Minute

func deadline(w http.ResponseWriter) {
	// A writer that cannot take a deadline (only ever a test's) is sent without one.
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(sendWithin))
}

// damaged answers a part or page that could not be read: damaged, or, when the book is on a
// remote source that stopped answering partway, "try again". f is nil for a page that is a
// file of its own.
func damaged(w http.ResponseWriter, f *bookFile, code, message string) {
	if f != nil && f.explain(errDamaged) == ErrSourceUnreachable {
		w.Header().Set("Retry-After", "5")
		writeErrorRetry(w, http.StatusServiceUnavailable, "source_unreachable", ErrSourceUnreachable.Error())
		return
	}
	writeError(w, http.StatusUnprocessableEntity, code, message)
}

func fileType(format string) string {
	switch format {
	case FormatPDF:
		return "application/pdf"
	case FormatEPUB:
		return "application/epub+zip"
	case FormatFB2:
		return "application/x-fictionbook+xml"
	case FormatCBR:
		return "application/vnd.comicbook-rar"
	case FormatCB7:
		return "application/x-7z-compressed"
	case FormatCBT:
		return "application/vnd.comicbook+tar"
	case FormatCBZ:
		return "application/vnd.comicbook+zip"
	}
	return "application/octet-stream"
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeErrorAs(w, status, code, message, false)
}

func writeErrorRetry(w http.ResponseWriter, status int, code, message string) {
	writeErrorAs(w, status, code, message, true)
}

func writeErrorAs(w http.ResponseWriter, status int, code, message string, retry bool) {
	requestID := w.Header().Get("X-Request-Id")
	if requestID == "" {
		requestID = db.NewID("req")
		w.Header().Set("X-Request-Id", requestID)
	}
	w.Header().Del("Content-Security-Policy")
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{
		"code": code, "message": message, "retry": retry, "requestId": requestID,
	}})
}
