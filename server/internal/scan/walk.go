package scan

import (
	"context"
	"errors"
	"log/slog"
	"path"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/localmetadata"
	"github.com/PorticoMediaServer/portico/server/internal/naming"
	"github.com/PorticoMediaServer/portico/server/internal/remote"
	"github.com/PorticoMediaServer/portico/server/internal/strm"
)

// Scanner scans libraries. One Scanner serves every scan of a server.
type Scanner struct {
	DB *db.DB
	// DataDir, when set, is checked alongside libraryfile.ServerData during local walks.
	DataDir string
	// STRM fetches opted-in URL targets through the public-address-only reader.
	STRM *strm.Client
	// Prober reads the inside of media files. With none, files are listed and never read.
	Prober Prober
	// Source opens the tree a library folder on this machine's disks points at. With none it
	// is the folder itself.
	Source func(root string) Source
	// Remote opens a remote source by its id: its storage, already behind that source's
	// throttle, and how often the source is scanned by itself (0 for never). With none, a
	// folder on remote storage is unavailable, which marks nothing missing.
	Remote func(ctx context.Context, sourceID int64) (remote.Storage, time.Duration, error)
	// ReaderProber reads the inside of a file that is not on a disk here. With none, such
	// files are listed and never read.
	ReaderProber ReaderProber
	// Scheduled says this scan started by itself (a rescan interval, a source's preset), not
	// because the owner asked. Such a scan lists a remote folder only when its source is due;
	// a local folder is listed by every scan, and so is everything when the owner asks.
	Scheduled bool
	// AllFiles reads every file again, changed or not (Scan all files): each is treated as
	// changed, so each title is brought up to date with what its own files say now (its tags,
	// a book's package, a comic's ComicInfo, its sidecar files), where neither a match nor a
	// person's edit has taken those details over.
	AllFiles bool
	// Heard are the folders a change was heard in since the last scan, by their path on this
	// machine: such a folder is listed even when its own time has not moved, which writing to
	// a file already in it does not do. "" stands for a change heard without its folder, and
	// has every folder listed.
	Heard map[string]bool
	// OnlyPathID, when nonzero, limits the walk and probing to that membership of the library.
	OnlyPathID int64
	// Pictures takes a copy of each picture found beside the media. With none, those
	// pictures are listed as files and never become artwork.
	Pictures Pictures
	Log      *slog.Logger
	// BatchFiles is about how many files go into one transaction. 0 means 200.
	BatchFiles int
	// Progress, if set, is told how far a scan has got after every folder with changes and
	// every so many unchanged ones.
	Progress func(Stats)
}

// Stats is what a scan did.
type Stats struct {
	Folders      int
	Files        int // files looked at
	FilesNew     int
	FilesChanged int // replaced, or back after being missing
	FilesMoved   int
	FilesGone    int
	ItemsNew     int
	AddedIDs     []int64
	Probed       int
	// Unread is how many of the library's files still have their details (length, tracks)
	// to be read: it grows while the folders are walked and falls as the reading pass goes.
	Unread       int
	Removed      int              // missing titles the library's trash rule removed
	RemovedItems []db.RemovedItem // titles removed by EmptyTrash during this scan
	RowsWritten  int64            // rows the folder walk inserted, updated or deleted
	// Current is the file the scan is on, as a path within its library folder: the last one
	// stored, or the first of those being read.
	Current string
}

// errEmptied is the state of a library folder that had files and now lists as empty: most
// likely a disk that is not mounted. Nothing in it is marked missing.
var errEmptied = errors.New("the folder is empty where it had files before; nothing was marked missing")

// Scan scans one library: every folder is listed, the differences are stored, the files not
// yet read are read (unless the library's depth is the file list only), and the library's
// trash rule is applied. It is safe to run again after any interruption: what was stored is
// found unchanged, and the rest is done.
func (s *Scanner) Scan(ctx context.Context, lib db.Library) (Stats, error) {
	scan, err := s.DB.BeginScan(ctx, lib.ID)
	if err != nil {
		return Stats{}, err
	}
	r := s.metadataRun(ctx, lib)
	r.scan = scan
	had, err := s.DB.HasMediaFiles(ctx, lib.ID)
	if err != nil {
		return Stats{}, err
	}
	r.startedEmpty = !had
	paths := map[int64]error{}
	for _, p := range lib.Paths {
		if s.OnlyPathID != 0 && p.ID != s.OnlyPathID {
			continue
		}
		if p.RemoteID != 0 && s.Scheduled && !r.due(p) {
			// Not listed this time, so nothing in it is compared, changed or marked missing.
			continue
		}
		r.path, r.src = p, r.source(p.ID)
		unavailable, err := r.walkPath()
		if err != nil {
			return r.stats, err
		}
		if unavailable != nil {
			s.log().Warn("library folder not scanned", "library", lib.Name, "folder", p.Path, "error", unavailable)
		}
		paths[p.ID] = unavailable
	}
	if r.reads() {
		if lib.Kind == db.LibraryAudiobooks {
			if err := s.DB.RereadFolderAudioWithoutPackets(ctx, lib.ID, s.OnlyPathID); err != nil {
				return r.stats, err
			}
		}
		if err := r.probe(); err != nil {
			return r.stats, err
		}
	}
	if cutoff, ok := lib.Options.Trash.Cutoff(time.Now()); ok {
		skipTrash := r.hadUnavailable
		for _, pErr := range paths {
			if pErr != nil {
				skipTrash = true
				break
			}
		}
		if !skipTrash {
			bad, err := s.DB.UnavailablePathIDs(ctx, lib.ID)
			if err != nil {
				return r.stats, err
			}
			for _, id := range bad {
				if pErr, scanned := paths[id]; !scanned || pErr != nil {
					skipTrash = true
					break
				}
			}
		}
		if !skipTrash {
			removed, err := s.DB.EmptyTrashItems(ctx, lib.ID, cutoff)
			if err != nil {
				return r.stats, err
			}
			r.stats.Removed, r.stats.RemovedItems = len(removed), removed
		}
	}
	return r.stats, s.DB.EndScan(ctx, lib.ID, paths)
}

// reads reports whether this scan reads the inside of files. Books and comics are not audio
// or video: there is nothing in them for the prober.
func (r *run) reads() bool {
	return r.lib.Options.Depth != db.DepthFiles && (r.s.Prober != nil || r.s.ReaderProber != nil) && r.lib.Kind != db.LibraryBooks &&
		r.lib.Kind != db.LibraryComics
}

func (s *Scanner) log() *slog.Logger {
	if s.Log != nil {
		return s.Log
	}
	return slog.Default()
}

// run is one scan of one library.
type run struct {
	s       *Scanner
	ctx     context.Context
	lib     db.Library
	names   string // the library's kind as the naming rules call it
	scan    int64
	batch   int
	stats   Stats
	path    db.LibraryPath
	src     Source
	rules   []naming.IgnoreRules
	pending db.ImportBatch                      // what has been gathered for the next transaction
	claimed map[int64]bool                      // stored files already recognised at a new place by this scan
	sources map[int64]Source                    // by library folder
	paths   map[int64]db.LibraryPath            // the library's folders
	walked  map[string]bool                     // folders this scan has already taken, by Entry.FolderID
	nfos    map[string][]localmetadata.VideoNFO // NFO files read by this scan, by path
	shows   map[string]showLocal                // the pictures in a show's own folder, by folder
	artists map[db.ItemKey][]db.ImportImage     // local artwork by artist folder
	albums  map[string]albumLocal               // an album folder's album.nfo and cover pictures, by folder
	// bookPictures are audiobook folders above disc folders whose pictures changed this scan.
	bookPictures   map[string]bool
	albumSidecars  map[string]bool // music album folders above disc folders whose album.nfo or cover changed
	unreadMu       sync.Mutex
	unread         []db.FileRef // files of this library folder that could not be read, until the next write
	hadUnavailable bool         // true when any path or subfolder errored or appeared emptied during this scan
	startedEmpty   bool         // the library had no media file stored when this scan began
	// peeked are the stored folders read to decide whether to list a folder at all, kept
	// for the folder's own walk. flushes counts this scan's writes, which can change them.
	peeked  map[string]peekedFolder
	flushes int
}

// peekedFolder is what was stored about a folder of one library path and how many writes the
// scan had made when it was read.
type peekedFolder struct {
	stored  db.StoredFolder
	path    int64
	flushes int
}

// storedFolder is what is stored about a folder. A scheduled scan has often just read it, to
// decide whether the folder needed listing; that reading is used when this scan has written
// nothing since, which is the only thing that could have changed it. A file found moved out
// of the folder is such a write.
func (r *run) storedFolder(rel string) (db.StoredFolder, error) {
	if peek, ok := r.peeked[rel]; ok {
		delete(r.peeked, rel)
		if peek.path == r.path.ID && peek.flushes == r.flushes {
			return peek.stored, nil
		}
	}
	return r.s.DB.Folder(r.ctx, r.path.ID, rel)
}

// source is the tree of one of the library's folders, opened once for the scan.
func (r *run) source(pathID int64) Source {
	if src, ok := r.sources[pathID]; ok {
		return src
	}
	p := r.paths[pathID]
	var src Source = Local{Root: p.Path, DataDir: r.s.DataDir}
	switch {
	case p.RemoteID != 0:
		src = unreachable{errors.New("remote storage is not available on this server")}
		if r.s.Remote != nil {
			if storage, _, err := r.s.Remote(r.ctx, p.RemoteID); err != nil {
				src = unreachable{err}
			} else {
				src = Remote{Storage: storage, Root: p.Path}
			}
		}
	case r.s.Source != nil:
		src = r.s.Source(p.Path)
	}
	r.sources[pathID] = src
	return src
}

// due reports whether a folder on remote storage is due to be listed by a scan nobody asked
// for. A source that cannot be opened is tried, so that its folder says it is unavailable.
func (r *run) due(p db.LibraryPath) bool {
	if p.LastScanAt == 0 {
		return true // the source's Never schedule does not cancel a folder's first scan
	}
	if r.s.Remote == nil {
		return true
	}
	_, every, err := r.s.Remote(r.ctx, p.RemoteID)
	var last time.Time
	if p.LastScanAt != 0 {
		last = time.UnixMilli(p.LastScanAt)
	}
	return err != nil || remote.Due(last, every, time.Now())
}

// walkPath scans one folder of the library. The first error is why the folder could not be
// scanned at all, which marks nothing missing; the second stops the scan.
func (r *run) walkPath() (unavailable, err error) {
	entries, err := r.src.List(r.ctx, "")
	if err != nil {
		return err, r.ctx.Err()
	}
	if !r.hasKeptEntries("", entries) {
		had, err := r.s.DB.FilesUnder(r.ctx, r.path.ID)
		if err != nil {
			return nil, err
		}
		if had > 0 {
			return errEmptied, nil
		}
	}
	var rootModNS int64
	if m, ok := r.src.(interface{ ModTime(string) int64 }); ok {
		rootModNS = m.ModTime("")
	}
	if local, ok := r.src.(interface{ FolderID(string) string }); ok {
		if id := local.FolderID(""); id != "" {
			r.walked[id] = true
		}
	}
	if err := r.walkFolder("", entries, 0, rootModNS); err != nil {
		return nil, err
	}
	return nil, r.flush()
}

// state is how a file compares with what the last scan stored.
type state int

const (
	same    state = iota
	added         // not stored
	changed       // stored with another size or modified time, or with another problem
	back          // stored as missing
	moved         // stored at another place, which no longer has it
)

// found is one file a folder holds now.
type found struct {
	entry   Entry
	rel     string // path under the library folder
	role    db.FileRole
	state   state
	problem db.FileProblem
	from    *db.FilePlace // where a moved file was
	stream  *db.Stream    // what a subtitle's name says about it
	reading *naming.Reading
	written bool
}

func (f *found) ref() db.FileRef {
	dir := path.Dir(f.rel)
	if dir == "." {
		dir = ""
	}
	return db.FileRef{Dir: dir, Name: path.Base(f.rel)}
}

// touched reports whether the titles this file plays need looking at: it is new here.
func (f *found) touched() bool { return f.state == added || f.state == moved }

// folder is one folder being scanned.
type folder struct {
	rel      string
	modNS    int64
	files    []*found // every file the scan keeps, by name
	media    []*found
	differs  bool
	cover    *[]db.ImportImage // the folder's own pictures as an album's or a book's, once read
	show     *showLocal        // the folder's pictures as a show's own folder, once read
	fresh    bool              // the last scan did not store this folder
	ix       *folderIndex      // the folder's sidecars arranged for lookup, once asked for
	embedded *embeddedPicture  // the last picture taken from inside one of the folder's audio files
	// changed are the names, in lower case, of the NFO files and pictures here that were
	// added, changed or removed since the last scan.
	changed []string
}

type childDir struct {
	name  string
	modNS int64
}

func (r *run) walkFolder(rel string, entries []Entry, depth int, modNS int64) error {
	if err := r.ctx.Err(); err != nil {
		return err
	}
	if rel != "" {
		defer r.evictSubtree(rel)
	}
	pushed, unsettled := 0, false
	for _, e := range entries {
		if !e.Dir && (e.Name == ".ignore" || e.Name == ".plexignore") && e.Size <= naming.MaxIgnoreBytes {
			raw, err := readSmall(r.ctx, r.src, path.Join(rel, e.Name), naming.MaxIgnoreBytes)
			if err != nil {
				// What it asks to have passed over is not known: the folder is listed again.
				unsettled = true
			} else {
				scope := rel
				if scope == "" {
					scope = "."
				}
				rules, _ := naming.ParseIgnore(scope, string(raw), rel == "")
				r.rules = append(r.rules, rules)
				pushed++
			}
		}
	}
	defer func() { r.rules = r.rules[:len(r.rules)-pushed] }()

	stored, err := r.storedFolder(rel)
	if err != nil {
		return err
	}
	f := &folder{rel: rel, modNS: modNS, differs: !stored.Known, fresh: !stored.Known}
	var folders []childDir
	inDisc := discFolder(path.Base(rel))
	settledBefore := time.Now().Add(-unsettledFor).UnixNano()
	listed := map[string]bool{}
	for _, e := range entries {
		child := path.Join(rel, e.Name)
		file := &found{entry: e, rel: child}
		switch {
		case !utf8.ValidString(e.Name):
			// Never guessed at: the entry is listed for the owner under a readable stand-in.
			file.entry.Name = strings.ToValidUTF8(e.Name, "�")
			file.rel = path.Join(rel, file.entry.Name)
			file.role, file.problem = db.FileOther, db.ProblemUnreadableName
		case naming.IgnoreNameBeforeStat(e.Name):
			continue
		case len(child) > naming.MaxPathBytes || depth+1 >= naming.MaxDepth:
			file.role, file.problem = db.FileOther, db.ProblemUnsupported
		case e.Dir:
			if !inDisc && !naming.IgnorePathWithSize(child, true, 0) && !r.ignored(child, true) {
				// A folder reached a second time (a link to a folder above this one, or two
				// links to one folder) is read once: a loop would otherwise multiply the library.
				if e.FolderID != "" {
					if r.walked[e.FolderID] {
						continue
					}
					r.walked[e.FolderID] = true
				}
				folders = append(folders, childDir{name: e.Name, modNS: e.ModifiedNS})
			}
			continue
		default:
			file.role = role(r.lib.Kind, e.Name)
			if strings.EqualFold(path.Ext(e.Name), ".strm") && r.lib.Options.STRM && r.lib.Kind != db.LibraryBooks && r.lib.Kind != db.LibraryComics {
				file.role = db.FileMedia
			}
			if inDisc {
				file.role = 0
				if discTitle(path.Base(rel), e.Name) {
					file.role = db.FileMedia
				}
			}
			if file.role == 0 {
				if unsupportedReadingFormat(r.lib.Kind, e.Name) && !naming.IgnorePathWithSize(child, false, e.Size) && !r.ignored(child, false) {
					file.role, file.problem = db.FileOther, db.ProblemUnsupported
					r.s.log().Warn("unsupported reading format skipped", "library", r.lib.Name, "file", child)
				} else {
					continue
				}
			} else if naming.IgnorePathWithSize(child, false, e.Size) || r.ignored(child, false) {
				continue
			}
		}
		if file.problem != db.ProblemNone {
			file.entry.Dir, file.entry.Size, file.entry.ModifiedNS = false, 0, 0
		}
		if listed[file.entry.Name] {
			continue
		}
		listed[file.entry.Name] = true
		was, known := stored.Files[file.entry.Name]
		switch {
		case !known:
			file.state = added
		case was.Size != file.entry.Size || was.ModifiedNS != file.entry.ModifiedNS || was.Problem != file.problem && file.problem != db.ProblemNone ||
			was.Problem == db.ProblemUnreadable && !was.Missing:
			file.state = changed
		case was.Missing:
			file.state = back
		case r.s.AllFiles:
			file.state = changed
		}
		f.differs = f.differs || file.state != same
		unsettled = unsettled || file.entry.ModifiedNS > settledBefore
		f.files = append(f.files, file)
		if file.role == db.FileMedia {
			f.media = append(f.media, file)
		}
	}
	// Guard a previously mountpoint-scale subdirectory (holding subdirectories or >=10 active
	// files) that suddenly returns zero kept entries (e.g. an unmounted child NAS mountpoint
	// that may still contain dotfiles or lost+found), without blocking ordinary single-movie
	// or small-folder deletions.
	if rel != "" && stored.Known && len(f.files) == 0 && len(folders) == 0 && storedLooksLikeMountpoint(stored) {
		r.hadUnavailable = true
		r.s.log().Warn("folder is empty where it had a subtree before; nothing was marked missing",
			"library", r.lib.Name, "folder", r.src.LocalPath(rel))
		return nil
	}
	// A disc folder is read again when the pictures or album.nfo in the folder above it changed.
	f.differs = f.differs || r.bookPictures[path.Dir(rel)] || r.albumSidecars[path.Dir(rel)]
	r.stats.Folders++
	r.stats.Files += len(f.files)
	var gone []db.FileRef
	for name, was := range stored.Files {
		if !listed[name] && !was.Missing {
			gone = append(gone, db.FileRef{Dir: rel, Name: name})
		}
	}
	if unsettled {
		// Stored without its time, the folder is listed again by the next scan.
		f.modNS = 0
	}
	if f.differs || len(gone) > 0 {
		sort.Slice(f.files, func(a, b int) bool { return f.files[a].entry.Name < f.files[b].entry.Name })
		sort.Slice(f.media, func(a, b int) bool { return f.media[a].entry.Name < f.media[b].entry.Name })
		if err := r.store(f, gone); err != nil {
			return err
		}
	} else if len(folders) == 0 && stored.ModifiedNS != f.modNS {
		if err := r.storeFolderTime(f); err != nil {
			return err
		}
	}
	if r.s.Progress != nil && r.stats.Folders%500 == 0 {
		r.s.Progress(r.stats)
	}

	sort.Slice(folders, func(a, b int) bool { return folders[a].name < folders[b].name })
	here := map[string]bool{}
	for _, cd := range folders {
		here[path.Join(rel, cd.name)] = true
	}
	const listChunk = 16
	workers := min(8, max(2, runtime.NumCPU()))
	for start := 0; start < len(folders); start += listChunk {
		if err := r.ctx.Err(); err != nil {
			return err
		}
		chunk := folders[start:min(start+listChunk, len(folders))]
		type listedDir struct {
			child   string
			modNS   int64
			entries []Entry
			err     error
			skipped bool
		}
		results := make([]listedDir, len(chunk))
		var toList []int
		for i, cd := range chunk {
			child := path.Join(rel, cd.name)
			results[i] = listedDir{child: child, modNS: cd.modNS}
			// On scheduled rescans, skip listing leaf folders whose mtime matches the stored
			// directory mtime and that have no missing, zero-byte, or damaged files or parent sidecar changes,
			// unless a change was heard in the folder.
			if r.s.Scheduled && !r.s.AllFiles && !r.heardIn(child) && cd.modNS != 0 && len(r.rules) == 0 && !r.bookPictures[rel] && !r.albumSidecars[rel] {
				cs, err := r.s.DB.Folder(r.ctx, r.path.ID, child)
				if err == nil && cs.Known && cs.ModifiedNS == cd.modNS && len(cs.Folders) == 0 && !storedNeedsRescan(cs) {
					results[i].skipped = true
					r.stats.Folders++
					r.stats.Files += len(cs.Files)
					if r.s.Progress != nil && r.stats.Folders%500 == 0 {
						r.s.Progress(r.stats)
					}
					continue
				}
				if err == nil {
					// The folder is walked after all: its walk uses what was just read.
					r.peeked[child] = peekedFolder{stored: cs, path: r.path.ID, flushes: r.flushes}
				}
			}
			toList = append(toList, i)
		}
		if len(toList) == 1 {
			i := toList[0]
			results[i].entries, results[i].err = r.src.List(r.ctx, results[i].child)
		} else if len(toList) > 1 {
			sem := make(chan struct{}, min(workers, len(toList)))
			var wg sync.WaitGroup
			for _, idx := range toList {
				sem <- struct{}{}
				wg.Add(1)
				go func(idx int) {
					defer func() { <-sem; wg.Done() }()
					results[idx].entries, results[idx].err = r.src.List(r.ctx, results[idx].child)
				}(idx)
			}
			wg.Wait()
		}
		for _, res := range results {
			if res.skipped {
				continue
			}
			if res.err != nil {
				if r.ctx.Err() != nil {
					return r.ctx.Err()
				}
				// One folder that cannot be read is passed over: nothing in it is marked missing.
				r.hadUnavailable = true
				r.s.log().Warn("folder not read", "library", r.lib.Name, "folder", r.src.LocalPath(res.child), "error", res.err)
				continue
			}
			if err := r.walkFolder(res.child, res.entries, depth+1, res.modNS); err != nil {
				return err
			}
		}
	}
	// A folder the last scan stored and this complete listing does not have is gone, with
	// everything under it.
	for _, child := range stored.Folders {
		if !here[child] {
			if err := r.flush(); err != nil {
				return err
			}
			if err := r.s.DB.MarkFolderGone(r.ctx, r.lib.ID, r.path.ID, child); err != nil {
				return err
			}
		}
	}
	return nil
}

func (r *run) hasKeptEntries(rel string, entries []Entry) bool {
	for _, e := range entries {
		if !utf8.ValidString(e.Name) {
			return true
		}
		if naming.IgnoreNameBeforeStat(e.Name) {
			continue
		}
		child := path.Join(rel, e.Name)
		if e.Dir {
			if !naming.IgnorePathWithSize(child, true, 0) {
				return true
			}
			continue
		}
		fileRole := role(r.lib.Kind, e.Name)
		if strings.EqualFold(path.Ext(e.Name), ".strm") && r.lib.Options.STRM && r.lib.Kind != db.LibraryBooks && r.lib.Kind != db.LibraryComics {
			fileRole = db.FileMedia
		}
		if (fileRole != 0 || unsupportedReadingFormat(r.lib.Kind, e.Name)) && !naming.IgnorePathWithSize(child, false, e.Size) {
			return true
		}
	}
	return false
}

// childMountFileThreshold is the minimum number of active files in a flat subdirectory before
// sudden emptying to zero kept entries is treated as an unmounted child mountpoint.
const childMountFileThreshold = 10

func storedLooksLikeMountpoint(stored db.StoredFolder) bool {
	if len(stored.Folders) > 0 {
		return true
	}
	active := 0
	for _, f := range stored.Files {
		if !f.Missing {
			active++
			if active >= childMountFileThreshold {
				return true
			}
		}
	}
	return false
}

// unsettledFor is how recently a file may have been written for its folder to count as still
// being filled. A copy that a scan catches midway is stored with the size it had then, and the
// rest of it changes the file but not its folder's time, so such a folder is stored without
// one and looked at again until its files have been left alone this long.
const unsettledFor = 10 * time.Minute

// heardIn reports whether a change was heard in a folder since the last scan.
func (r *run) heardIn(rel string) bool {
	return len(r.s.Heard) > 0 && (r.s.Heard[""] || r.s.Heard[r.src.LocalPath(rel)])
}

// storeFolderTime stores the time of a folder in which nothing else changed, so that the next
// scan by schedule can pass it over.
func (r *run) storeFolderTime(f *folder) error {
	if r.pending.PathID != r.path.ID {
		r.pending = db.ImportBatch{LibraryID: r.lib.ID, PathID: r.path.ID, Scan: r.scan}
	}
	r.pending.Dirs = append(r.pending.Dirs, db.ImportDir{RelPath: f.rel, ModifiedNS: f.modNS})
	if len(r.pending.Dirs) >= 1000 {
		return r.flush()
	}
	return nil
}

// storedNeedsRescan reports whether a folder contains missing, zero-byte, or damaged files
// that could recover in place without updating the parent directory's mtime.
func storedNeedsRescan(stored db.StoredFolder) bool {
	for _, f := range stored.Files {
		if f.Missing || f.Size == 0 || f.Problem != db.ProblemNone {
			return true
		}
	}
	return false
}

// evictSubtree drops per-folder NFO and artwork caches once the walk leaves a subtree so
// memory stays O(depth) on large libraries.
func (r *run) evictSubtree(rel string) {
	delete(r.shows, rel)
	delete(r.albums, rel)
	delete(r.artists, db.FolderKey(r.path.ID, rel))
	delete(r.bookPictures, rel)
	delete(r.albumSidecars, rel)
	prefix := rel + "/"
	for k := range r.nfos {
		if k == rel || strings.HasPrefix(k, prefix) {
			delete(r.nfos, k)
		}
	}
}

func (r *run) ignored(rel string, dir bool) bool {
	for _, rules := range r.rules {
		if rules.Match(rel, dir) {
			return true
		}
	}
	return false
}

// unit is the rows of one title: the files that make it up and the items they are. A unit is
// always written in one transaction, so a title is never stored half made.
type unit struct {
	files []*found
	items []db.ImportItem
}

// store writes what differs in one folder, in transactions of about batch files.
func (r *run) store(f *folder, gone []db.FileRef) error {
	if err := r.findMoves(f, &gone); err != nil {
		return err
	}
	for _, file := range f.files {
		if file.state != same && (file.role == db.FileMetadata || file.role == db.FileArtwork) {
			f.changed = append(f.changed, strings.ToLower(file.entry.Name))
		}
	}
	for _, ref := range gone {
		if was := role(r.lib.Kind, ref.Name); was == db.FileMetadata || was == db.FileArtwork {
			f.changed = append(f.changed, strings.ToLower(ref.Name))
		}
	}
	units := r.units(f)
	// Files no title claimed are stored too: artwork, sidecars of nothing, files with problems.
	rest := unit{}
	var claimed map[*found]bool
	if len(units) > 0 && len(f.files) > 0 {
		claimed = make(map[*found]bool, len(f.files))
		for _, u := range units {
			for _, file := range u.files {
				claimed[file] = true
			}
		}
	}
	for _, file := range f.files {
		if !claimed[file] && file.state != same {
			rest.files = append(rest.files, file)
		}
	}
	// A title may reference an unclaimed cover file: store sidecars first even when
	// that title fills the batch and is flushed before the rest of the folder.
	if len(rest.files) > 0 {
		units = append([]unit{rest}, units...)
	}

	// Folders share transactions: a library of one film to a folder would otherwise sync the
	// disk once for every film.
	batch := &r.pending
	if batch.PathID != r.path.ID {
		*batch = db.ImportBatch{LibraryID: r.lib.ID, PathID: r.path.ID, Scan: r.scan}
	}
	batch.Dirs = append(batch.Dirs, db.ImportDir{RelPath: f.rel, ModifiedNS: f.modNS})
	batch.Gone = append(batch.Gone, gone...)
	r.stats.FilesGone += len(gone)
	for _, u := range units {
		base := len(batch.Items)
		for _, file := range u.files {
			if file.written || file.state == same {
				continue
			}
			file.written = true
			if file.state == moved {
				batch.Moves = append(batch.Moves, db.ImportMove{FileID: file.from.ID, To: file.ref(), KeepTitle: r.tagLed()})
				r.stats.FilesMoved++
				continue
			}
			in := db.ImportFile{FileRef: file.ref(), Role: file.role, Size: file.entry.Size, ModifiedNS: file.entry.ModifiedNS,
				Unprobed: file.role == db.FileMedia, Problem: file.problem}
			if in.Unprobed && r.reads() {
				r.stats.Unread++
			}
			if file.stream != nil {
				in.Streams = []db.Stream{*file.stream}
			}
			batch.Files = append(batch.Files, in)
		}
		for _, item := range u.items {
			if item.ParentRow > 0 {
				item.ParentRow += base
			}
			batch.Items = append(batch.Items, item)
		}
		if len(batch.Files)+len(batch.Moves) >= r.batch {
			if err := r.flush(); err != nil {
				return err
			}
			// The rest of this folder goes into the next transaction, which names the folder again.
			batch.Dirs = append(batch.Dirs, db.ImportDir{RelPath: f.rel, ModifiedNS: f.modNS})
		}
	}
	return nil
}

// flush writes what the scan has gathered, in one transaction.
func (r *run) flush() error {
	batch := r.pending
	r.pending = db.ImportBatch{LibraryID: batch.LibraryID, PathID: batch.PathID, Scan: batch.Scan}
	r.unreadMu.Lock()
	batch.Unreadable, r.unread = r.unread, nil
	r.unreadMu.Unlock()
	if len(batch.Dirs) == 0 && len(batch.Unreadable) == 0 {
		return nil
	}
	if len(batch.Dirs) == 0 {
		batch.LibraryID, batch.PathID, batch.Scan = r.lib.ID, r.path.ID, r.scan
	}
	r.flushes++
	stats, err := r.s.DB.Import(r.ctx, batch)
	// While someone is using the server the next transaction is kept short, so a tap does
	// not wait for two hundred files; with nobody waiting it goes back to the full batch.
	normal := r.s.BatchFiles
	if normal <= 0 {
		normal = 200
	}
	r.batch = r.s.DB.NextImportFiles(len(batch.Files)+len(batch.Moves), normal, stats.Took)
	r.stats.FilesNew += stats.FilesNew
	r.stats.FilesChanged += stats.FilesChanged
	r.stats.ItemsNew += stats.ItemsNew
	r.stats.AddedIDs = append(r.stats.AddedIDs, stats.AddedIDs...)
	r.stats.RowsWritten += stats.RowsWritten
	if n := len(batch.Files); n > 0 {
		r.stats.Current = path.Join(batch.Files[n-1].Dir, batch.Files[n-1].Name)
	}
	if r.s.Progress != nil {
		r.s.Progress(r.stats)
	}
	// Reuse bounded batch slice backing arrays across transactions so full scans
	// avoid repeated slice-growth copies of ImportItem and ImportFile structs.
	const maxReuseCap = 1024
	if cap(batch.Items) <= maxReuseCap {
		clear(batch.Items)
		r.pending.Items = batch.Items[:0]
	}
	if cap(batch.Files) <= maxReuseCap {
		clear(batch.Files)
		r.pending.Files = batch.Files[:0]
	}
	if cap(batch.Dirs) <= maxReuseCap {
		clear(batch.Dirs)
		r.pending.Dirs = batch.Dirs[:0]
	}
	if cap(batch.Moves) <= maxReuseCap {
		clear(batch.Moves)
		r.pending.Moves = batch.Moves[:0]
	}
	if cap(batch.Gone) <= maxReuseCap {
		clear(batch.Gone)
		r.pending.Gone = batch.Gone[:0]
	}
	return err
}

// units groups a folder's files into titles, for the kind of library this is.
func (r *run) units(f *folder) []unit {
	for _, file := range f.media {
		reading := naming.Read(r.readPath(file), r.names)
		file.reading = &reading
	}
	switch r.lib.Kind {
	case db.LibraryMovies:
		return r.filmUnits(f)
	case db.LibraryShows, db.LibraryAnime:
		return append(r.rereadUnits(f), r.showUnits(f)...)
	case db.LibraryMusic:
		return append(r.albumRereads(f), r.musicUnits(f)...)
	case db.LibraryAudiobooks:
		return localRereads(r.audiobookUnits(f))
	case db.LibraryBooks:
		return localRereads(r.bookUnits(f))
	case db.LibraryComics:
		return localRereads(r.comicUnits(f))
	}
	return nil
}

// readPath is the path the naming rules read for a file. A disc is read as its folder.
func (r *run) readPath(file *found) string { return readPath(file.rel) }

// readPath is the path a file's name is read from: a disc folder's own, for a file inside one.
func readPath(rel string) string {
	if strings.EqualFold(path.Ext(rel), ".strm") {
		return strings.TrimSuffix(rel, path.Ext(rel)) + ".mkv"
	}
	if dir := path.Dir(rel); discFolder(path.Base(dir)) {
		return dir
	}
	return rel
}
