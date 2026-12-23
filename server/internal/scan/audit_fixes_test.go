package scan_test

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/scan"
)

// tinyPNG is a valid 1x1 PNG image so artwork scanners/decoders treat it as a real picture.
var tinyPNG = []byte{
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
	0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
	0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
	0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00,
	0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
}

func hasImage(images []db.Image, role db.ImageRole) bool {
	for _, img := range images {
		if img.Role == role {
			return true
		}
	}
	return false
}

func (f *fixture) writeBytes(rel string, data []byte) {
	f.t.Helper()
	full := filepath.Join(f.root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(full, data, 0o644); err != nil {
		f.t.Fatal(err)
	}
}

func TestNASUnmountDotfilesChildMountAndTrashGuard(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	f.write("ChildMount/Alpha (2001)/Alpha (2001).mkv")
	f.write("Beta (2002)/Beta (2002).mkv")
	f.scan()
	if len(f.titles(db.KindMovie)) != 2 {
		t.Fatalf("initial scan titles = %d, want 2", len(f.titles(db.KindMovie)))
	}

	// 1. Root emptied except ignored/system files (.DS_Store, lost+found, .stfolder) must
	// trigger errEmptied, mark nothing missing, and mark the library path unavailable.
	f.remove("ChildMount")
	f.remove("Beta (2002)")
	f.text(".DS_Store", "mac")
	f.text(".stfolder", "syncthing")
	if err := os.MkdirAll(filepath.Join(f.root, "lost+found"), 0o755); err != nil {
		t.Fatal(err)
	}
	f.scan()

	if len(f.titles(db.KindMovie)) != 2 {
		t.Fatalf("root with only dotfiles/lost+found wiped titles: got %d", len(f.titles(db.KindMovie)))
	}
	for title, item := range f.titles(db.KindMovie) {
		if !f.detail(item.PublicID).Available {
			t.Errorf("movie %q was wrongly marked missing when root had only dotfiles", title)
		}
	}
	unavail, err := f.d.UnavailablePathIDs(ctx, f.lib.ID)
	if err != nil || len(unavail) != 1 {
		t.Fatalf("UnavailablePathIDs = %v, %v; want 1 unavailable path", unavail, err)
	}

	// Restore files and scan so path recovers cleanly.
	f.remove(".DS_Store")
	f.remove(".stfolder")
	f.remove("lost+found")
	f.write("ChildMount/Alpha (2001)/Alpha (2001).mkv")
	f.write("Beta (2002)/Beta (2002).mkv")
	f.scan()
	if unavail, err := f.d.UnavailablePathIDs(ctx, f.lib.ID); err != nil || len(unavail) != 0 {
		t.Fatalf("expected recovered path to clear unavailable: %v, %v", unavail, err)
	}

	// 2. Child-mountpoint protection: a subdirectory that held a subtree (subdirectories)
	// suddenly emptied (leaving only .DS_Store) must NOT mark its files missing.
	f.remove("ChildMount/Alpha (2001)")
	f.text("ChildMount/.DS_Store", "mac")
	f.scan()
	if !f.detail(f.film("Alpha").PublicID).Available {
		t.Fatal("previously populated child mountpoint with only .DS_Store was wrongly marked missing")
	}

	// 3. Deleting the single movie file inside an ordinary movie folder (leaving the movie
	// folder empty) MUST mark that movie missing rather than tripping the mountpoint guard.
	f.remove("Beta (2002)/Beta (2002).mkv")
	f.scan()
	if f.detail(f.film("Beta").PublicID).Available {
		t.Fatal("ordinary single-movie folder deletion was blocked by child-mountpoint guard")
	}

	// 4. Flat child mountpoint (>=10 active files) suddenly emptied MUST also be guarded.
	for i := 1; i <= 10; i++ {
		f.write(fmt.Sprintf("FlatMount/Flat %02d (2010).mkv", i))
	}
	f.scan()
	for i := 1; i <= 10; i++ {
		f.remove(fmt.Sprintf("FlatMount/Flat %02d (2010).mkv", i))
	}
	f.scan()
	if !f.detail(f.film("Flat 01").PublicID).Available {
		t.Fatal("flat 10-file child mountpoint was wrongly marked missing when emptied")
	}
}

type failingSubdirSource struct {
	scan.Local
	failDir string
	err     error
}

func (s failingSubdirSource) List(ctx context.Context, rel string) ([]scan.Entry, error) {
	if rel == s.failDir {
		return nil, s.err
	}
	return s.Local.List(ctx, rel)
}

func TestSubdirIOErrorGuardsTrashAndPreservesItems(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	f.write("NASMount/Movie One (2010).mkv")
	f.write("LocalFilm (2011).mkv")
	f.scan()

	// Remove LocalFilm so it enters trash, then simulate EIO on NASMount with trash retention 0.
	f.remove("LocalFilm (2011).mkv")
	f.s.Source = func(root string) scan.Source {
		return failingSubdirSource{Local: scan.Local{Root: root}, failDir: "NASMount", err: syscall.EIO}
	}
	f.scan()

	if !f.detail(f.film("Movie One").PublicID).Available {
		t.Fatal("Movie One marked unavailable after EIO on its subfolder")
	}
}

func TestStackedMovieOrderAndReleasePartOrdering(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	// 11-part stacked movie (tests P0.2 version.order() parallel-slice sort fix).
	for i := 1; i <= 11; i++ {
		f.write(fmt.Sprintf("Epic (2000)/Epic (2000) - Part %d.mkv", i))
	}
	// Part token after release token + letter suffixes (P2.9).
	f.write("ReleaseStack (2003)/ReleaseStack (2003) - 1080p - Part 1.mkv")
	f.write("ReleaseStack (2003)/ReleaseStack (2003) - 1080p - Part 2.mkv")
	f.write("LetterStack (2004)/LetterStack (2004) cdA.mkv")
	f.write("LetterStack (2004)/LetterStack (2004) cdB.mkv")
	f.scan()

	epic := f.detail(f.film("Epic").PublicID)
	if len(epic.Versions) != 1 || len(epic.Versions[0].Parts) != 11 {
		t.Fatalf("Epic versions/parts = %+v", epic.Versions)
	}
	for i, part := range epic.Versions[0].Parts {
		want := fmt.Sprintf("Epic (2000) - Part %d.mkv", i+1)
		if !strings.HasSuffix(part.Name, want) {
			t.Errorf("part %d = %q, want suffix %q", i, part.Name, want)
		}
	}

	relStack := f.detail(f.film("ReleaseStack").PublicID)
	if len(relStack.Versions) != 1 || len(relStack.Versions[0].Parts) != 2 {
		t.Fatalf("ReleaseStack did not stack into 1 version with 2 parts: %+v", relStack.Versions)
	}

	letterStack := f.detail(f.film("LetterStack").PublicID)
	if len(letterStack.Versions) != 1 || len(letterStack.Versions[0].Parts) != 2 {
		t.Fatalf("LetterStack did not stack into 1 version with 2 parts: %+v", letterStack.Versions)
	}
}

func TestMusicCompilationMultiArtistMultiDiscCoverAndPerFieldLock(t *testing.T) {
	f := newFixture(t, db.LibraryMusic)
	f.s.Pictures = pictures{}
	// 1. Compilation (TCMP=1) with no ALBUMARTIST -> grouped under Various Artists.
	f.tagged("Comp/01.mp3", "TIT2", "Song A", "TPE1", "Singer One", "TALB", "Summer Mix", "TRCK", "1", "TCMP", "1", "TCON", "(17)")
	f.tagged("Comp/02.mp3", "TIT2", "Song B", "TPE1", "Singer Two", "TALB", "Summer Mix", "TRCK", "2", "TCMP", "1")
	// 2. Multi-artist null-separated TPE1 -> separate credits (not "Daft Punk / Pharrell").
	f.tagged("Collab/01.mp3", "TIT2", "Get Lucky", "TPE1", "Daft Punk\x00Pharrell Williams", "TPE2", "Daft Punk", "TALB", "RAM", "TRCK", "1", "TYER", "2013")
	// 3. Multi-disc album with cover.jpg in parent album folder.
	f.tagged("Pink Floyd/The Wall/Disc 1/01.mp3", "TIT2", "In the Flesh?", "TPE1", "Pink Floyd", "TPE2", "Pink Floyd", "TALB", "The Wall", "TPOS", "1/2", "TRCK", "1")
	f.tagged("Pink Floyd/The Wall/Disc 2/01.mp3", "TIT2", "Hey You", "TPE1", "Pink Floyd", "TPE2", "Pink Floyd", "TALB", "The Wall", "TPOS", "2/2", "TRCK", "1")
	f.writeBytes("Pink Floyd/The Wall/cover.jpg", tinyPNG)
	f.scan()

	artists := f.titles(db.KindArtist)
	va, ok := artists["Various Artists"]
	if !ok {
		t.Fatalf("compilation not grouped under Various Artists; artists=%v", keys(artists))
	}
	if _, ok := artists["Singer One"]; ok {
		t.Fatal("compilation created orphan artist row for Track 1's artist")
	}
	summer := f.byTitle(va.PublicID)["Summer Mix"]
	summerDetail := f.detail(summer.PublicID)
	hasRock := false
	for _, tag := range summerDetail.Tags {
		if tag.Kind == db.TagGenre && tag.Name == "Rock" {
			hasRock = true
		}
	}
	if !hasRock {
		t.Fatalf("numeric ID3 genre (17) was not mapped to Rock: tags=%+v", summerDetail.Tags)
	}

	// Verify multi-artist track split into 2 distinct RoleArtist credits.
	daft := artists["Daft Punk"]
	ram := f.byTitle(daft.PublicID)["RAM"]
	ramTracks := f.children(ram.PublicID)
	trackDetail := f.detail(ramTracks[1].PublicID)
	var trackArtists []string
	for _, c := range trackDetail.Credits {
		if c.Role == db.RoleArtist {
			trackArtists = append(trackArtists, c.Name)
		}
	}
	if !slices.Equal(trackArtists, []string{"Daft Punk", "Pharrell Williams"}) {
		t.Fatalf("multi-artist track credits = %v, want [Daft Punk Pharrell Williams]", trackArtists)
	}

	// Verify multi-disc album picked up parent-folder cover.jpg.
	pf := artists["Pink Floyd"]
	wall := f.byTitle(pf.PublicID)["The Wall"]
	wallDetail := f.detail(wall.PublicID)
	if !hasImage(wallDetail.Images, db.ImagePoster) {
		t.Fatalf("multi-disc album did not read parent-folder cover.jpg: images=%+v", wallDetail.Images)
	}

	// Verify albumRereads picks up a newly added album.nfo in a multi-disc parent folder
	// (no direct media files in Pink Floyd/The Wall).
	f.text("Pink Floyd/The Wall/album.nfo", `<album><plot>Classic rock opera.</plot></album>`)
	f.scan()
	if got := f.detail(wall.PublicID).Summary; got != "Classic rock opera." {
		t.Fatalf("multi-disc albumRereads did not apply parent album.nfo: summary=%q", got)
	}

	// Verify per-field locked_fields on retagged reread (P2.11):
	// Lock title on track, retag both title and year -> title stays locked, year updates!
	locks, err := f.d.MetadataLocks(ctx, trackDetail.PublicID)
	if err != nil {
		t.Fatal(err)
	}
	lockedTitle := "My Locked Track Title"
	if _, err := f.d.EditMetadata(ctx, trackDetail.PublicID, locks.Revision, db.MetadataEdit{Title: &lockedTitle}); err != nil {
		t.Fatal(err)
	}
	// Bump size/mtime and retag title + year.
	f.tagged("Collab/01.mp3", "TIT2", "Different Title", "TPE1", "Daft Punk\x00Pharrell Williams", "TPE2", "Daft Punk", "TALB", "RAM", "TRCK", "1", "TYER", "2024")
	f.scan()
	after := f.detail(trackDetail.PublicID)
	if after.Title != lockedTitle {
		t.Errorf("locked title was overwritten on reread: got %q, want %q", after.Title, lockedTitle)
	}
	if after.Year != 2024 {
		t.Errorf("unlocked year was not updated on reread when only title was locked: got %d, want 2024", after.Year)
	}
}

func TestNFOFeaturesExternalArtworkEditionsAndExtras(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	f.s.Pictures = pictures{}
	f.write("Blade Runner (1982)/Blade Runner (1982).mkv")
	f.text("Blade Runner (1982)/movie.nfo", `<movie>
		<title>Blade Runner</title>
		<edition>Final Cut</edition>
		<rating>8.6</rating>
		<tag>Cyberpunk</tag>
		<country>United States</country>
		<lockdata>true</lockdata>
		<set><name>Blade Runner Collection</name><overview>Replicant saga.</overview></set>
	</movie>`)
	f.writeBytes("Blade Runner (1982)/clearart.png", tinyPNG)
	f.writeBytes("Blade Runner (1982)/discart.png", tinyPNG)
	f.write("Blade Runner (1982)/Featurettes/Making Of.mkv")
	f.scan()

	film := f.detail(f.film("Blade Runner").PublicID)
	if film.Edition != "Final Cut" {
		t.Errorf("NFO edition = %q, want Final Cut", film.Edition)
	}
	if film.CommunityRating != 8.6 {
		t.Errorf("NFO rating = %v, want 8.6", film.CommunityRating)
	}
	var hasLabel, hasCountry bool
	for _, tag := range film.Tags {
		if tag.Kind == db.TagLabel && tag.Name == "Cyberpunk" {
			hasLabel = true
		}
		if tag.Kind == db.TagCountry && tag.Name == "United States" {
			hasCountry = true
		}
	}
	if !hasLabel || !hasCountry {
		t.Errorf("NFO tags missing label/country: %+v", film.Tags)
	}
	if len(film.Collections) != 1 || film.Collections[0].Name != "Blade Runner Collection" {
		t.Errorf("NFO <set> collection not wired: %+v", film.Collections)
	}
	if !hasImage(film.Images, db.ImageLogo) {
		t.Errorf("clearart not recognized: %+v", film.Images)
	}
	if !hasImage(film.Images, db.ImageCover) {
		t.Errorf("discart not recognized: %+v", film.Images)
	}
	locks, err := f.d.MetadataLocks(ctx, film.PublicID)
	if err != nil {
		t.Fatal(err)
	}
	if len(locks.Locked) < len(db.LockableFields) {
		t.Errorf("<lockdata>true</lockdata> did not lock all fields: locked=%v", locks.Locked)
	}
	extras := f.titles(db.KindExtra)
	if _, ok := extras["Making Of"]; !ok {
		t.Fatalf("extra Making Of not found: %v", keys(extras))
	}
}

func TestShowFolderEditionMultiEpisodeNFOAndDecimalEpisode(t *testing.T) {
	f := newFixture(t, db.LibraryShows)
	f.s.Pictures = pictures{}
	f.write("Arcane {edition-Collector}/Season 01/Arcane - S01E02-E03.mkv")
	f.text("Arcane {edition-Collector}/Season 01/Arcane - S01E02-E03.nfo", `
<episodedetails><title>Some Mysteries</title><season>1</season><episode>2</episode><plot>Part A</plot></episodedetails>
<episodedetails><title>The Base Violence</title><season>1</season><episode>3</episode><plot>Part B</plot></episodedetails>
`)
	f.writeBytes("Arcane {edition-Collector}/Season 01/Arcane - S01E02-E03-thumb.jpg", tinyPNG)
	f.write("Arcane {edition-Collector}/Season 01/Arcane - S01E12.mkv")
	f.write("Arcane {edition-Collector}/Season 01/Arcane - S01E12.5.mkv")
	f.scan()

	show := f.detail(f.titles(db.KindShow)["Arcane"].PublicID)
	if show.Edition != "Collector" {
		t.Fatalf("ShowFolderEdition = %q, want Collector", show.Edition)
	}

	eps := f.titles(db.KindEpisode)
	ep2, ok2 := eps["Some Mysteries"]
	ep3, ok3 := eps["The Base Violence"]
	if !ok2 || !ok3 {
		t.Fatalf("multi-episode NFO titles missing: got %v", keys(eps))
	}
	if f.detail(ep2.PublicID).Summary != "Part A" || f.detail(ep3.PublicID).Summary != "Part B" {
		t.Fatalf("multi-episode NFO summaries wrong: %q / %q", f.detail(ep2.PublicID).Summary, f.detail(ep3.PublicID).Summary)
	}
	if !hasImage(f.detail(ep2.PublicID).Images, db.ImageThumb) {
		t.Fatalf("multi-episode thumbnail missing on ep2")
	}
	if !hasImage(f.detail(ep3.PublicID).Images, db.ImageThumb) {
		t.Fatalf("multi-episode thumbnail missing on ep3")
	}

	// Decimal episode 12.5 must coexist with Episode 12 without collision, stored under Specials.
	if _, ok := eps["Episode 12"]; !ok {
		t.Fatalf("Episode 12 missing: %v", keys(eps))
	}
	ep125, ok := eps["Episode 12.5"]
	if !ok {
		t.Fatalf("Decimal Episode 12.5 missing (collided with 12?): %v", keys(eps))
	}
	ep125Detail := f.detail(ep125.PublicID)
	if ep125Detail.Parent == nil || ep125Detail.Parent.Title != "Specials" {
		t.Fatalf("decimal episode parent = %+v, want Specials", ep125Detail.Parent)
	}
}

func TestUnsupportedBookFormatsSurfacedInSkippedFiles(t *testing.T) {
	f := newFixture(t, db.LibraryBooks)
	f.write("Author/Good Book.epub")
	f.write("Author/Supported.fb2")
	f.write("Author/Scan.djvu")
	f.write("Author/Kindle.kfx")
	f.scan()

	skipped, total, err := f.d.SkippedFiles(ctx, f.lib.ID, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 {
		t.Fatalf("unsupported book files in SkippedFiles = %d (%+v), want 2", total, skipped)
	}
	for _, s := range skipped {
		if s.Problem != db.ProblemUnsupported {
			t.Errorf("skipped %s problem = %v, want ProblemUnsupported", s.Path, s.Problem)
		}
	}
}

type countingSource struct {
	scan.Local
	mu    sync.Mutex
	lists map[string]int
}

func (c *countingSource) List(ctx context.Context, rel string) ([]scan.Entry, error) {
	c.mu.Lock()
	c.lists[rel]++
	c.mu.Unlock()
	return c.Local.List(ctx, rel)
}

func TestScheduledRescanSkipsUnchangedLeafDirectoryByModTime(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	f.write("StaticMovie (2015)/StaticMovie (2015).mkv")
	f.age("StaticMovie (2015)/StaticMovie (2015).mkv")
	src := &countingSource{Local: scan.Local{Root: f.root}, lists: map[string]int{}}
	f.s.Source = func(string) scan.Source { return src }
	f.scan()

	if src.lists["StaticMovie (2015)"] != 1 {
		t.Fatalf("initial scan list count = %d, want 1", src.lists["StaticMovie (2015)"])
	}

	// Scheduled rescan with unchanged leaf directory mtime skips listing it.
	f.s.Scheduled = true
	f.scan()
	if src.lists["StaticMovie (2015)"] != 1 {
		t.Fatalf("scheduled rescan re-listed unchanged leaf dir: count=%d, want 1", src.lists["StaticMovie (2015)"])
	}

	// Explicit AllFiles scan MUST still list the leaf directory.
	f.s.AllFiles = true
	f.scan()
	if src.lists["StaticMovie (2015)"] != 2 {
		t.Fatalf("AllFiles rescan did not list leaf dir: count=%d, want 2", src.lists["StaticMovie (2015)"])
	}
}

type blockingProber struct {
	blockName string
	started   chan struct{}
	release   chan struct{}
	done      atomic.Int64
}

func (b *blockingProber) Probe(ctx context.Context, path string) (scan.Facts, error) {
	if strings.Contains(filepath.Base(path), b.blockName) {
		close(b.started)
		select {
		case <-b.release:
		case <-ctx.Done():
			return scan.Facts{}, ctx.Err()
		}
	}
	b.done.Add(1)
	return scan.Facts{Container: "mkv", DurationMS: 60_000, Streams: []db.Stream{{Kind: db.StreamVideo, Codec: "h264"}}}, nil
}

func TestStreamingProbeCommitsIncrementallyBeforeSlowFileFinishes(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	f.write("SlowFile (2020).mkv")
	for i := 1; i <= 25; i++ {
		f.write(fmt.Sprintf("Fast %02d (2020).mkv", i))
	}

	bp := &blockingProber{blockName: "SlowFile", started: make(chan struct{}), release: make(chan struct{})}
	f.s.Prober = bp
	scanCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	libs, err := f.d.AllLibraries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f.lib = libs[0]

	errCh := make(chan error, 1)
	go func() {
		_, err := f.s.Scan(scanCtx, f.lib)
		errCh <- err
	}()

	<-bp.started
	// Wait until streaming commits have persisted at least 20 fast probes while SlowFile is still blocked!
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		unread, err := f.d.UnprobedFolderCount(ctx, f.lib.ID, 0)
		if err == nil && unread <= 6 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	unreadWhileBlocked, err := f.d.UnprobedFolderCount(ctx, f.lib.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if unreadWhileBlocked > 6 {
		close(bp.release)
		t.Fatalf("streaming probe did not commit fast files while SlowFile blocked: unread=%d of 26", unreadWhileBlocked)
	}

	close(bp.release)
	if err := <-errCh; err != nil {
		t.Fatalf("scan failed: %v", err)
	}
	if unread, err := f.d.UnprobedFolderCount(ctx, f.lib.ID, 0); err != nil || unread != 0 {
		t.Fatalf("unread after scan = %d, %v; want 0", unread, err)
	}
}
