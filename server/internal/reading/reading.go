// Package reading opens books and comics for the apps' readers. Nothing is "open" on the
// server: opening a book reads its file's own list of parts once and hands the app an address
// that carries its own permission, under which each part, page or the whole file is read from
// the library file when asked for, a part at a time. A book's file is reached only through
// libraryfile, by the path the scanner recorded; inside an archive only the entries the book's
// own lists name can be asked for.
package reading

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/remote"
)

// The formats this server opens, by the file's extension, with MOBI and AZW3 (mobi.go). A book
// in any other format says it cannot be opened yet, and can be saved as a file.
const (
	FormatEPUB = "epub"
	FormatPDF  = "pdf"
	FormatCBZ  = "cbz"
	FormatCBR  = "cbr"
	FormatCB7  = "cb7"
	// FormatImages is a comic made of a folder of pictures, one page each.
	FormatImages = "images"
)

// Why a book cannot be opened. Each is a sentence the app shows as it is.
var (
	ErrFormatLater = errors.New("This server can't open this kind of book yet.")
	ErrRemote      = errors.New("This server can't open books kept on remote storage yet.")
	ErrUnavailable = errors.New("This book's file can't be reached.")
	// ErrTooManyPages: a comic made of a folder of more pictures than an archive may hold.
	ErrTooManyPages = errors.New("This comic has more pages than this server can open.")
)

// grantLifetime is how long a book's address works. It ends sooner with the sign-in that asked
// for it. An app whose address has ended asks for the book again, which gives it a new one,
// and carries on at the same page.
const grantLifetime = 4 * time.Hour

// Service opens books.
type Service struct {
	db  *db.DB
	key []byte
	now func() time.Time
	// remote opens a remote source by its id, behind its throttle (remote.Registry.Open). Nil
	// when there is none: a book on remote storage then says it cannot be reached that way.
	remote func(ctx context.Context, sourceID int64) (remote.Storage, time.Duration, error)
	// FromHome says whether a request came from the home network. With it set, a book's
	// address is held to its account's home-only limit; viewing hours are held either way.
	FromHome func(*http.Request) bool
	// OwnerOnlyAway reports whether this request came from outside the home network while
	// only the server's owner may use the server from away.
	OwnerOnlyAway func(*http.Request) bool

	mu       sync.Mutex
	books    *lruCache[string, *epub]     // EPUB package documents already read, by file and fingerprint
	comics   *lruCache[string, *comic]    // comic page lists already read, by file and fingerprint
	mobis    *lruCache[string, *mobiBook] // MOBI and AZW3 books already rebuilt, by file and fingerprint
	fb2s     *lruCache[string, *fb2Book]  // FictionBook 2.0 books already rebuilt, by file and fingerprint
	classics *classicCBZCache             // CBR and CB7 comics unpacked once to bounded LRU temp CBZs
	// Copies is the folder download copies are made in (copies.go); copying makes one at a time.
	Copies  string
	copying sync.Mutex
	// checked remembers, for a few seconds, that an address's profile may still see its book,
	// so a page turn costs no database read. See allowed.
	checked map[string]checked
}

// Reader is who asked for a book: the sign-in, the stamp of the token it asked with, and the
// profile. A book's address is good only while all three still hold.
type Reader struct {
	SessionID int64
	Stamp     db.TokenStamp
	db.Viewer
}

// New makes the service. key signs the addresses it hands out; it is kept by the server so
// an address still works after a restart. sources opens remote sources, as playback's do.
func New(d *db.DB, key string, now func() time.Time, sources func(context.Context, int64) (remote.Storage, time.Duration, error)) *Service {
	return &Service{
		db:       d,
		key:      []byte(key),
		now:      now,
		remote:   sources,
		books:    newLRU[string, *epub](64, nil),
		comics:   newLRU[string, *comic](64, nil),
		mobis:    newLRU[string, *mobiBook](8, nil),
		fb2s:     newLRU[string, *fb2Book](8, nil),
		classics: newClassicCBZCache(defaultClassicMaxEntries, defaultClassicMaxBytes),
		checked:  map[string]checked{},
	}
}

// Opened is a book as its reader needs it.
type Opened struct {
	Version     db.BookVersion
	Format      string
	Fingerprint string
	// Problem says why the book cannot be read on this server; the fields below it are then empty.
	Problem error
	// MediaURL is the address its parts, pages and file are read under.
	MediaURL  string
	SaveURL   string
	Direction string
	Parts     []Part
	Spine     []string
	Contents  []Contents
	Pages     []string
}

// Format is a book file's format, from its extension.
func Format(fileName string) string {
	return strings.TrimPrefix(strings.ToLower(path.Ext(fileName)), ".")
}

// VersionFormat is a book version's format: its file's, or images for a folder of pictures.
func VersionFormat(v db.BookVersion) string {
	if v.Name == db.ImageVersion && v.Pages != nil {
		return FormatImages
	}
	return Format(v.FileName)
}

// Fingerprint names one exact file of a book: its size and when it was last changed. A file
// that is replaced has a new one; one that is only moved keeps it, as the scanner does.
func Fingerprint(size, modifiedNS int64) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "%d:%d", size, modifiedNS))
	return hex.EncodeToString(sum[:8])
}

// Choose picks the version to open: the one asked for, or else the first that can be read,
// EPUB (then AZW3 and MOBI, read as EPUBs) before CBZ before PDF, since an EPUB fits any screen.
func Choose(book db.Book, version string) (db.BookVersion, bool) {
	if version != "" {
		for _, v := range book.Versions {
			if v.PublicID == version {
				return v, true
			}
		}
		return db.BookVersion{}, false
	}
	for _, format := range []string{FormatEPUB, FormatFB2, FormatAZW3, FormatMOBI, FormatCBZ, FormatCBT, FormatCBR, FormatCB7, FormatImages, FormatPDF} {
		for _, v := range book.Versions {
			if VersionFormat(v) == format && (format != FormatCBR || rarEnabled) && (format != FormatCB7 || sevenEnabled) {
				return v, true
			}
		}
	}
	if len(book.Versions) == 0 {
		return db.BookVersion{}, false
	}
	return book.Versions[0], true
}

// Open reads what a reader needs to know about one version of a book before it asks for any
// part of it. A book that cannot be read says why in Problem, and can still be saved.
func (s *Service) Open(ctx context.Context, who Reader, book db.Book, v db.BookVersion) Opened {
	out := Opened{Version: v, Format: VersionFormat(v), Fingerprint: Fingerprint(v.Size, v.ModifiedNS)}
	if v.Path != "" || s.remote != nil {
		g := grant{fileID: v.FileID, itemID: book.ID, reader: who, expires: s.now().Add(grantLifetime).Unix()}
		copy(g.fingerprint[:], fingerprintBytes(v.Size, v.ModifiedNS))
		out.MediaURL = "/v1/media/" + s.sign(g)
		// A folder of pictures is not one file, so it has nothing to save.
		if book.MaySave && out.Format != FormatImages {
			out.SaveURL = out.MediaURL + "/source?save=1"
		}
	}
	switch {
	case out.Format != FormatEPUB && !mobiFormat(out.Format) && !fb2Format(out.Format) && out.Format != FormatPDF && !comicFormat(out.Format) && out.Format != FormatImages:
		out.Problem = ErrFormatLater
	case v.Path == "" && s.remote == nil:
		out.Problem = ErrRemote
	case out.Format == FormatImages && len(v.Pages) > maxEntries:
		// As an archive with more entries is refused: a folder of tens of thousands of photos
		// is not a comic, and listing it would make the book slow to open.
		out.Problem = ErrTooManyPages
	case out.Format == FormatImages:
		// The pages are the scanner's own list; the folder is never listed.
		out.Pages = v.Pages
	}
	if out.Problem != nil || out.Format == FormatPDF || out.Format == FormatImages {
		return out
	}
	err := s.withArchive(ctx, v, func(a *archive) error {
		if comicFormat(out.Format) {
			c, err := s.comic(v, a)
			if err == nil {
				out.Pages, out.Direction = c.pages, c.direction
			}
			return err
		}
		e, err := s.epub(v, a)
		if err == nil {
			out.Direction, out.Spine, out.Contents = e.direction, e.spine, e.contents
			out.Parts = e.parts
		}
		return err
	})
	if err != nil {
		out.Problem, out.Pages = err, nil
	}
	if (mobiFormat(out.Format) || fb2Format(out.Format)) && out.Problem == nil {
		// The reader reads the EPUB it is rebuilt into.
		out.Format = FormatEPUB
	}
	return out
}

// epub returns an EPUB's package, read once and then remembered in a bounded LRU cache for as
// long as the file is unchanged, so each part asked for does not read it again.
func (s *Service) epub(v db.BookVersion, a *archive) (*epub, error) {
	key := fmt.Sprint(v.FileID, ":", Fingerprint(v.Size, v.ModifiedNS))
	s.mu.Lock()
	if s.books == nil {
		s.books = newLRU[string, *epub](64, nil)
	}
	e, ok := s.books.get(key)
	s.mu.Unlock()
	if ok && e != nil {
		return e, nil
	}
	e, err := readEPUB(a)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.books.put(key, e)
	s.mu.Unlock()
	return e, nil
}

// comic returns a comic archive's page list and direction, cached in a bounded LRU by
// (fileID, fingerprint) so page turns do not re-sort entries or re-read ComicInfo.xml.
func (s *Service) comic(v db.BookVersion, a *archive) (*comic, error) {
	key := fmt.Sprint(v.FileID, ":", Fingerprint(v.Size, v.ModifiedNS))
	s.mu.Lock()
	if s.comics == nil {
		s.comics = newLRU[string, *comic](64, nil)
	}
	c, ok := s.comics.get(key)
	s.mu.Unlock()
	if ok && c != nil {
		return c, nil
	}
	c, err := readComic(a)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.comics.put(key, c)
	s.mu.Unlock()
	return c, nil
}

// withArchive opens a version's file through libraryfile and reads its list of entries. The
// file must still be the one the scanner recorded.
func (s *Service) withArchive(ctx context.Context, v db.BookVersion, fn func(*archive) error) error {
	f, place, err := s.openFile(ctx, v.FileID)
	if err != nil {
		return err
	}
	defer f.close()
	if place.Size != v.Size || place.ModifiedNS != v.ModifiedNS {
		return ErrChanged
	}
	a, err := s.bookArchive(ctx, v, f, VersionFormat(v))
	if err != nil {
		return f.explain(err)
	}
	defer a.close()
	return f.explain(fn(a))
}

// bookArchive opens a book's file as its reader reads it. A MOBI or AZW3 is rebuilt as an EPUB
// once and kept in an LRU cache; a CBR or CB7 is converted once to a bounded LRU temp CBZ so
// page turns read directly from the cached zip without re-copying or forking per page.
func (s *Service) bookArchive(ctx context.Context, v db.BookVersion, f *bookFile, format string) (*archive, error) {
	if format == FormatCBR || format == FormatCB7 {
		key := fmt.Sprint(v.FileID, ":", Fingerprint(v.Size, v.ModifiedNS))
		s.mu.Lock()
		if s.classics == nil {
			s.classics = newClassicCBZCache(defaultClassicMaxEntries, defaultClassicMaxBytes)
		}
		cache := s.classics
		s.mu.Unlock()
		return cache.open(ctx, s.Copies, key, func(ctx context.Context) (*bookFile, error) {
			own, place, err := s.openFile(ctx, v.FileID)
			if err == nil && (place.Size != v.Size || place.ModifiedNS != v.ModifiedNS) {
				own.close()
				return nil, ErrChanged
			}
			return own, err
		}, format)
	}
	if fb2Format(format) {
		key := fmt.Sprint(v.FileID, ":", Fingerprint(v.Size, v.ModifiedNS))
		s.mu.Lock()
		if s.fb2s == nil {
			s.fb2s = newLRU[string, *fb2Book](8, nil)
		}
		book, ok := s.fb2s.get(key)
		s.mu.Unlock()
		if !ok || book == nil {
			var err error
			if book, err = convertFB2(f.at, f.size); err != nil {
				return nil, err
			}
			s.mu.Lock()
			s.fb2s.put(key, book)
			s.mu.Unlock()
		}
		return book.archive(), nil
	}
	if !mobiFormat(format) {
		return openBookArchive(ctx, f, format)
	}
	key := fmt.Sprint(v.FileID, ":", Fingerprint(v.Size, v.ModifiedNS))
	s.mu.Lock()
	if s.mobis == nil {
		s.mobis = newLRU[string, *mobiBook](8, nil)
	}
	book, ok := s.mobis.get(key)
	s.mu.Unlock()
	if !ok || book == nil {
		var err error
		if book, err = convertMobi(f.at, f.size); err != nil {
			return nil, err
		}
		s.mu.Lock()
		s.mobis.put(key, book)
		s.mu.Unlock()
	}
	return book.archive(f.at, f.size)
}

// ErrChanged says the file is no longer the one the reader was given; the app opens the book again.
var ErrChanged = errors.New("This book changed.")

// grant is what a book's address carries: which book and file, which exact copy of it, who
// asked (the sign-in, its token's stamp and the profile), and until when. It is signed, so it
// cannot be altered or made up. Every request through it checks that the sign-in still holds
// and that the profile may still see the book, so an address dies with its sign-in and with the
// profile's right to the book, and one that leaks is worth no more than the sign-in it came from.
type grant struct {
	fileID      int64
	itemID      int64
	fingerprint [8]byte
	reader      Reader
	expires     int64
}

const grantLen = 8*8 + 8 // seven numbers, the fingerprint and the expiry

func fingerprintBytes(size, modifiedNS int64) []byte {
	raw, _ := hex.DecodeString(Fingerprint(size, modifiedNS))
	return raw
}

// grantPrefix starts every book address, which no playback address can contain.
const grantPrefix = "b."

// IsGrant reports whether a media address belongs to a book.
func IsGrant(token string) bool { return strings.HasPrefix(token, grantPrefix) }

func (s *Service) sign(g grant) string {
	payload := make([]byte, 0, grantLen+16)
	for _, n := range []int64{g.fileID, g.itemID, g.reader.SessionID, g.reader.Stamp.Boot, g.reader.Stamp.Seq, g.reader.UserID,
		g.reader.ProfileID} {
		payload = binary.BigEndian.AppendUint64(payload, uint64(n))
	}
	payload = append(payload, g.fingerprint[:]...)
	payload = binary.BigEndian.AppendUint64(payload, uint64(g.expires))
	return grantPrefix + base64.RawURLEncoding.EncodeToString(append(payload, s.mac(payload)...))
}

func (s *Service) mac(payload []byte) []byte {
	m := hmac.New(sha256.New, s.key)
	m.Write([]byte("book address\x00"))
	m.Write(payload)
	return m.Sum(nil)[:16]
}

// parse checks a book address. One that was altered, made up or has ended is not a grant.
func (s *Service) parse(token string) (grant, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(token, grantPrefix))
	if !IsGrant(token) || err != nil || len(raw) != grantLen+16 || !hmac.Equal(raw[grantLen:], s.mac(raw[:grantLen])) {
		return grant{}, false
	}
	n := func(i int) int64 { return int64(binary.BigEndian.Uint64(raw[i*8:])) }
	g := grant{fileID: n(0), itemID: n(1), reader: Reader{SessionID: n(2), Stamp: db.TokenStamp{Boot: n(3), Seq: n(4)},
		Viewer: db.Viewer{UserID: n(5), ProfileID: n(6)}}, expires: n(8)}
	copy(g.fingerprint[:], raw[56:64])
	return g, s.now().Unix() < g.expires
}

// checkFor is how long the answer to "may this profile still see this book" is reused. A
// profile that loses a book stops reading it within this time.
const checkFor = 5 * time.Second

type checked struct {
	maySave bool
	until   time.Time
}

// allowed reports whether an address may still be used, and whether its profile may save the
// file. Session-backed sign-ins are checked every time in memory via TokenRefused and cached
// for a few seconds against database reads; key-backed grants (SessionID < 0) always re-verify
// live against api_keys and users with no stale cache window so revocation takes effect at once.
func (s *Service) allowed(ctx context.Context, token string, g grant) (ok, maySave bool, err error) {
	if g.reader.SessionID == 0 || (g.reader.SessionID > 0 && s.db.TokenRefused(g.reader.SessionID, g.reader.Stamp)) {
		return false, false, nil
	}
	now := s.now()
	if g.reader.SessionID > 0 {
		s.mu.Lock()
		c, found := s.checked[token]
		s.mu.Unlock()
		if found && now.Before(c.until) {
			return true, c.maySave, nil
		}
	}
	visible, maySave, err := s.db.BookAccess(ctx, g.reader.Viewer, g.reader.SessionID, g.itemID, g.fileID, now)
	if err != nil || !visible {
		s.mu.Lock()
		delete(s.checked, token)
		s.mu.Unlock()
		return false, false, err
	}
	if g.reader.SessionID > 0 {
		s.mu.Lock()
		if len(s.checked) >= 10_000 {
			clear(s.checked)
		}
		s.checked[token] = checked{maySave: maySave, until: now.Add(checkFor)}
		s.mu.Unlock()
	}
	return true, maySave, nil
}
