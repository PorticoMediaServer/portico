package downloads

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server-next/internal/mediafacts"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/prepare"
	"github.com/PorticoMediaServer/portico/server-next/internal/reading"
)

// GrantPrefix starts every download address's grant. It holds a character a stream's grant
// never has, so the media route tells the two apart at a glance.
const GrantPrefix = "dl."

// grantIdle is how long a download address works after it was last used, and grantMax how
// long at most after it was given, however often it is used. A device that comes back later,
// or after a restart, asks for the title's addresses again (which needs its sign-in) and
// carries on from where its file stopped.
const (
	grantIdle = 24 * time.Hour
	grantMax  = 7 * 24 * time.Hour
)

// grantKey is what an address is for: one sign-in, one request, one title.
type grantKey struct {
	session        int64
	download, item string
}

// grant is one title of one request, fetchable by whoever holds its address for as long as
// the sign-in it was given to lasts.
type grant struct {
	grantKey
	viewer       db.Viewer
	token        string
	given        time.Time
	expires      time.Time
	usedRecorded time.Time
}

// grants are in memory: an address is a convenience for a device fetching in the background,
// and nothing a person would miss after a restart.
type grants struct {
	mu      sync.Mutex
	byToken map[string]*grant
	byKey   map[grantKey]*grant
}

// Grant returns the address part for one title of a request, given to one sign-in: the same
// one while it works.
func (s *Service) Grant(v db.Viewer, session int64, download, item string) string {
	g := &s.grants
	g.mu.Lock()
	defer g.mu.Unlock()
	now := s.Now()
	if g.byToken == nil {
		g.byToken, g.byKey = map[string]*grant{}, map[grantKey]*grant{}
	}
	key := grantKey{session: session, download: download, item: item}
	if held := g.byKey[key]; held != nil && now.Before(held.expires) && now.Before(held.given.Add(grantMax-grantIdle)) {
		held.expires = now.Add(grantIdle)
		return held.token
	}
	// Expired addresses are dropped as new ones are given, so the maps stay as large as the
	// addresses in use.
	if len(g.byToken) > 1000 {
		for token, held := range g.byToken {
			if now.After(held.expires) {
				delete(g.byToken, token)
				delete(g.byKey, held.grantKey)
			}
		}
	}
	var b [18]byte
	rand.Read(b[:])
	token := GrantPrefix + base64.RawURLEncoding.EncodeToString(b[:])
	held := &grant{grantKey: key, viewer: v, token: token, given: now, expires: now.Add(grantIdle)}
	g.byToken[token], g.byKey[key] = held, held
	return token
}

// GrantUser returns the account id behind an unexpired download grant, or 0 when unknown
// or expired. It does not extend the grant's lifetime.
func (s *Service) GrantUser(token string) int64 {
	g := &s.grants
	g.mu.Lock()
	defer g.mu.Unlock()
	held := g.byToken[token]
	if held == nil || s.Now().After(held.expires) {
		return 0
	}
	return held.viewer.UserID
}

func (s *Service) take(token string) (*grant, bool) {
	g := &s.grants
	g.mu.Lock()
	defer g.mu.Unlock()
	held := g.byToken[token]
	now := s.Now()
	if held == nil || now.After(held.expires) {
		return nil, false
	}
	held.expires = now.Add(grantIdle)
	if limit := held.given.Add(grantMax); held.expires.After(limit) {
		held.expires = limit
	}
	copied := *held
	return &copied, true
}

// recordUse notes that a title's copy was fetched through this address now.
func (s *Service) recordUse(key grantKey, now time.Time) {
	s.grants.mu.Lock()
	defer s.grants.mu.Unlock()
	if held := s.grants.byKey[key]; held != nil {
		held.usedRecorded = now
	}
}

// File is one file of a downloaded title, open for serving by range.
type File struct {
	io.ReadSeeker
	io.Closer
	Size     int64
	Modified time.Time
	// ETag is strong: the copy's hash, or the original's size and modified time.
	ETag        string
	ContentType string
	// Name is a file name for a browser to save it as.
	Name      string
	release   func()
	closeOnce sync.Once
	// last says it is the title's last file; whole, when set, is called once it has all
	// been sent (Whole).
	last  bool
	whole func()
}

// Whole tells the download that the whole file was sent, for a browser, which cannot say it
// has received the complete file.
func (f *File) Whole() {
	if f.whole != nil {
		f.whole()
	}
}

func (f *File) Close() error {
	if f.release != nil {
		defer f.closeOnce.Do(f.release)
	}
	return f.Closer.Close()
}

// ErrGone says the address no longer works: expired, or the title is no longer the
// holder's to fetch. Both answer the same hidden 404.
var ErrGone = errors.New("this download address no longer works")

// ErrNotReady says the copy is still being made, so there is nothing to fetch yet.
var ErrNotReady = errors.New("this copy is not ready yet")

// authorize checks that a download address's grant, account, session, download permission,
// download state, and item visibility are all still valid.
func (s *Service) authorize(ctx context.Context, token string, atHome bool) (*grant, db.Download, db.DownloadTitle, db.DownloadSession, error) {
	held, ok := s.take(token)
	if !ok {
		return nil, db.Download{}, db.DownloadTitle{}, db.DownloadSession{}, ErrGone
	}
	if err := s.DB.AccountOpen(ctx, held.viewer.UserID, atHome, s.Now()); err != nil {
		return nil, db.Download{}, db.DownloadTitle{}, db.DownloadSession{}, err
	}
	// The sign-in it was given to must still be live, on the same profile, on the request's
	// own device: signing out, being signed out, or moving to another profile ends it.
	session, err := s.DB.DownloadSession(ctx, held.session, s.Now())
	if err != nil || session.ProfileID != held.viewer.ProfileID {
		return nil, db.Download{}, db.DownloadTitle{}, db.DownloadSession{}, ErrGone
	}
	if err := s.May(ctx, held.viewer, session.Platform); err != nil {
		return nil, db.Download{}, db.DownloadTitle{}, db.DownloadSession{}, ErrGone
	}
	dl, title, err := s.DB.DownloadedTitle(ctx, held.viewer.ProfileID, held.download, held.item)
	if err != nil || title.State != db.DownloadWanted && title.State != db.DownloadReceived || dl.DeviceID != session.DeviceID {
		return nil, db.Download{}, db.DownloadTitle{}, db.DownloadSession{}, ErrGone
	}
	if visible, err := s.DB.Visible(ctx, held.viewer, title.ItemID); err != nil || !visible {
		return nil, db.Download{}, db.DownloadTitle{}, db.DownloadSession{}, ErrGone
	}
	return held, dl, title, session, nil
}

// StillAllowed re-verifies that an in-flight download transfer is still authorized for its
// account, session, profile, download permission, download state, and item visibility.
func (s *Service) StillAllowed(ctx context.Context, token string, atHome bool) error {
	_, _, _, _, err := s.authorize(ctx, token, atHome)
	return err
}

// Open opens one file of a title by its address. Who may fetch it is checked again on every
// request, so a person who lost the title or downloads altogether stops at the next range.
// name is "file/N" for the Nth part, or "subtitles/ID" for a subtitle file beside it.
// atHome says the request came from the home network: an account held to home, or outside
// its viewing hours, fetches nothing (db.ErrAwayFromHome, db.ErrOutsideHours), however long
// the address itself still has.
func (s *Service) Open(ctx context.Context, token, name string, atHome bool) (out *File, err error) {
	held, dl, title, session, err := s.authorize(ctx, token, atHome)
	if err != nil {
		return nil, err
	}
	if title.Prepared != nil && title.Prepared.State == db.PreparedReady && dl.Quality != Original {
		release, err := s.Prepare.ReadCopy(ctx, title.Prepared.ID)
		if err != nil {
			return nil, ErrGone
		}
		defer func() {
			if out == nil || err != nil {
				release()
			} else {
				out.release = release
			}
		}()
	}
	kind, rest, _ := strings.Cut(name, "/")
	switch kind {
	case "file":
		n, err := strconv.Atoi(rest)
		if err != nil || n < 1 {
			return nil, ErrGone
		}
		if dl.Quality != Original {
			out, err = s.openCopy(ctx, held, title, n)
		} else {
			out, err = s.openOriginal(ctx, held.viewer, title, n)
		}
		// A browser cannot say it has the file: sending its last file's last byte counts.
		if err == nil && out.last && session.Platform == "web" {
			out.whole = func() { s.Received(context.WithoutCancel(ctx), held.viewer, dl, title) }
		}
		return out, err
	case "subtitles":
		return s.openSubtitle(ctx, held.viewer, dl, title, rest)
	}
	return nil, ErrGone
}

func (s *Service) openCopy(ctx context.Context, held *grant, title db.DownloadTitle, n int) (*File, error) {
	p := title.Prepared
	if p == nil {
		return nil, ErrGone
	}
	if p.State != db.PreparedReady {
		return nil, ErrNotReady
	}
	files := s.Prepare.Files(*p)
	hashes := strings.Fields(p.ContentHash)
	if n > len(files) || len(hashes) != len(files) {
		return nil, ErrGone
	}
	// Fetching now keeps the copy past its 48 hours (prepare.Tidy): noted every ten minutes.
	if now := s.Now(); now.Sub(held.usedRecorded) > 10*time.Minute {
		s.DB.UsePrepared(ctx, p.ID, now)
		s.recordUse(held.grantKey, now)
	}
	file, err := os.Open(files[n-1])
	if err != nil {
		return nil, ErrGone
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, ErrGone
	}
	contentType := "video/mp4"
	if p.Container == "m4a" {
		contentType = "audio/mp4"
	}
	return &File{ReadSeeker: file, Closer: file, Size: info.Size(), Modified: info.ModTime(), ETag: `"` + hashes[n-1] + `"`,
		ContentType: contentType, Name: saveName(title.Title, n, len(files), p.Container), last: n == len(files)}, nil
}

func (s *Service) openOriginal(ctx context.Context, viewer db.Viewer, title db.DownloadTitle, n int) (*File, error) {
	v, kind, err := s.DB.PreparedVersion(ctx, title.MediaID)
	if err != nil || n > len(v.Parts) {
		return nil, ErrGone
	}
	if kind.Reading() && s.BookCopy != nil {
		copied, ok, err := s.BookCopy(ctx, viewer, title.ItemPublicID, v.Parts[0].FileID)
		if ok {
			// A copy that may still work is not ready yet; one that never will is gone.
			if err != nil && !reading.NeverCopies(err) {
				return nil, ErrNotReady
			}
			if err != nil || n != 1 {
				return nil, ErrGone
			}
			return openBookCopy(copied, title.Title)
		}
	}
	part := v.Parts[n-1]
	source, size, modified, err := s.Prepare.OpenFile(ctx, part.FileID)
	if err != nil {
		return nil, err
	}
	container := strings.TrimPrefix(strings.ToLower(extension(part.Name)), ".")
	video := ""
	if v.VideoCodec != "" {
		video = v.VideoCodec
	}
	return &File{ReadSeeker: io.NewSectionReader(source, 0, size), Closer: source, Size: size, Modified: modified,
		ETag: fmt.Sprintf(`"%x-%x"`, size, modified.UnixNano()), ContentType: mediafacts.OriginalContentType(v.Container, video),
		Name: saveName(title.Title, n, len(v.Parts), container), last: n == len(v.Parts)}, nil
}

// openBookCopy opens the copy a book downloads as: an EPUB or a CBZ made from its own file.
func openBookCopy(c reading.Copy, title string) (*File, error) {
	file, err := os.Open(c.Path)
	if err != nil {
		return nil, ErrGone
	}
	info, err := file.Stat()
	if err != nil || info.Size() != c.Size {
		file.Close()
		return nil, ErrGone
	}
	contentType := map[string]string{reading.FormatEPUB: "application/epub+zip", reading.FormatCBZ: "application/vnd.comicbook+zip"}[c.Container]
	return &File{ReadSeeker: file, Closer: file, Size: c.Size, Modified: info.ModTime(), ETag: `"` + c.SHA256 + `"`,
		ContentType: contentType, Name: saveName(title, 1, 1, c.Container), last: true}, nil
}

// openKeptSubtitle opens a subtitle someone searched for or uploaded, kept by the server under
// its hash. The hash from the database is the only name used.
func (s *Service) openKeptSubtitle(title string, track db.Track) (*File, error) {
	hash := track.DownloadedHash
	if _, err := hex.DecodeString(hash); err != nil || len(hash) != 64 || s.SubtitleDir == "" {
		return nil, ErrGone
	}
	file, err := libraryfile.Open(filepath.Join(s.SubtitleDir, hash[:2], hash), []string{s.SubtitleDir})
	if err != nil {
		return nil, ErrGone
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, ErrGone
	}
	return &File{ReadSeeker: file, Closer: file, Size: info.Size(), Modified: info.ModTime(), ETag: `"` + hash + `"`,
		ContentType: "application/octet-stream", Name: saveName(title, 0, 0, track.Codec)}, nil
}

// openSubtitle opens a subtitle file beside the original, or, for a smaller copy, a text
// subtitle that was inside the file and was written out beside the copy. The track is found
// among the version's own tracks; nothing in the address names a file.
func (s *Service) openSubtitle(ctx context.Context, v db.Viewer, dl db.Download, title db.DownloadTitle, trackID string) (*File, error) {
	item, err := s.DB.PlaybackItem(ctx, v, title.ItemPublicID)
	if err != nil {
		return nil, ErrGone
	}
	for _, version := range item.Versions {
		if version.MediaID() != title.MediaID {
			continue
		}
		inside := 0 // the place of a track among the subtitle tracks inside the file
		for _, track := range version.Tracks {
			if track.Kind != db.StreamSubtitle {
				continue
			}
			place := inside
			if !track.Sidecar && track.Downloaded == "" {
				inside++
			}
			if playback.TrackID(track) != trackID {
				continue
			}
			if track.Downloaded != "" {
				return s.openKeptSubtitle(title.Title, track)
			}
			if track.Sidecar {
				source, size, modified, err := s.Prepare.OpenFile(ctx, track.FileID)
				if err != nil {
					return nil, err
				}
				return &File{ReadSeeker: io.NewSectionReader(source, 0, size), Closer: source, Size: size, Modified: modified,
					ETag: fmt.Sprintf(`"%x-%x"`, size, modified.UnixNano()), ContentType: "application/octet-stream",
					Name: saveName(title.Title, 0, 0, track.Codec)}, nil
			}
			if dl.Quality == Original || title.Prepared == nil || title.Prepared.State != db.PreparedReady {
				return nil, ErrGone // inside the original file, which the device has
			}
			return s.openWritten(*title.Prepared, title.Title, 1, place)
		}
		// A subtitle inside a later part of a version in several files: "p<part>-s<place>",
		// which must name a text subtitle the scanner recorded in that part's file.
		var part, place int
		if _, err := fmt.Sscanf(trackID, "p%d-s%d", &part, &place); err != nil || PartSubtitleID(part, place) != trackID ||
			part < 2 || part > len(version.Parts) || dl.Quality == Original || title.Prepared == nil || title.Prepared.State != db.PreparedReady {
			return nil, ErrGone
		}
		if codec, ok := subtitleAt(version.Parts[part-1], place); !ok || !prepare.TextSubtitle(codec) {
			return nil, ErrGone
		}
		return s.openWritten(*title.Prepared, title.Title, part, place)
	}
	return nil, ErrGone
}

// PartSubtitleID is the track id of the subtitle at place inside a later part's file.
func PartSubtitleID(part, place int) string { return fmt.Sprintf("p%d-s%d", part, place) }

// subtitleAt is the codec of the subtitle at place among a part's subtitle tracks.
func subtitleAt(part db.Part, place int) (string, bool) {
	for _, stream := range part.Streams {
		if stream.Kind != db.StreamSubtitle {
			continue
		}
		if place == 0 {
			return stream.Codec, true
		}
		place--
	}
	return "", false
}

// openWritten opens a subtitle written out beside a copy.
func (s *Service) openWritten(p db.Prepared, title string, part, place int) (*File, error) {
	file, err := os.Open(s.Prepare.SubtitleFile(p, part, place))
	if err != nil {
		return nil, ErrGone
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, ErrGone
	}
	return &File{ReadSeeker: file, Closer: file, Size: info.Size(), Modified: info.ModTime(),
		ETag: fmt.Sprintf(`"%x-%x"`, info.Size(), info.ModTime().UnixNano()), ContentType: "text/vtt; charset=utf-8",
		Name: saveName(title, 0, 0, "vtt")}, nil
}

func extension(name string) string {
	if i := strings.LastIndexByte(name, '.'); i >= 0 {
		return name[i:]
	}
	return ""
}

// saveName is what a browser saves a file as: the title, the part when there are several,
// and the extension. Characters no file system takes become spaces.
func saveName(title string, n, of int, ext string) string {
	name := strings.Map(func(r rune) rune {
		if strings.ContainsRune(`/\:*?"<>|`, r) || r < 32 {
			return ' '
		}
		return r
	}, title)
	if of > 1 {
		name += fmt.Sprintf(" (part %d)", n)
	}
	if ext != "" {
		name += "." + ext
	}
	return strings.TrimSpace(name)
}
