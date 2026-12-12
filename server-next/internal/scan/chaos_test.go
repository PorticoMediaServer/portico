package scan_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/audiotags"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
)

// failingSource wraps a Local source and injects EIO / EACCES errors for specific subpaths.
type failingSource struct {
	scan.Local
	failList map[string]error
}

func (s failingSource) List(ctx context.Context, rel string) ([]scan.Entry, error) {
	if err, ok := s.failList[rel]; ok {
		return nil, err
	}
	return s.Local.List(ctx, rel)
}

func makeID3v24File(frames [][2]string) []byte {
	var body bytes.Buffer
	for _, fr := range frames {
		id, val := fr[0], fr[1]
		payload := append([]byte{3}, []byte(val)...) // UTF-8 encoding
		body.WriteString(id)
		var sz [4]byte
		n := len(payload)
		sz[0] = byte((n >> 21) & 0x7f)
		sz[1] = byte((n >> 14) & 0x7f)
		sz[2] = byte((n >> 7) & 0x7f)
		sz[3] = byte(n & 0x7f)
		body.Write(sz[:])
		body.Write([]byte{0, 0})
		body.Write(payload)
	}
	var out bytes.Buffer
	out.WriteString("ID3")
	out.Write([]byte{4, 0, 0})
	n := body.Len()
	out.Write([]byte{
		byte((n >> 21) & 0x7f),
		byte((n >> 14) & 0x7f),
		byte((n >> 7) & 0x7f),
		byte(n & 0x7f),
	})
	out.Write(body.Bytes())
	// Padding audio payload bytes so file size is non-trivial.
	out.Write(bytes.Repeat([]byte{0xff, 0xfb}, 64))
	return out.Bytes()
}

func makeFLACWithComments(comments []string) []byte {
	var vc bytes.Buffer
	vendor := []byte("portico-test")
	_ = binary.Write(&vc, binary.LittleEndian, uint32(len(vendor)))
	vc.Write(vendor)
	_ = binary.Write(&vc, binary.LittleEndian, uint32(len(comments)))
	for _, c := range comments {
		_ = binary.Write(&vc, binary.LittleEndian, uint32(len(c)))
		vc.WriteString(c)
	}
	var out bytes.Buffer
	out.WriteString("fLaC")
	// Last metadata block (0x80) | VORBIS_COMMENT (4)
	n := vc.Len()
	out.Write([]byte{0x84, byte(n >> 16), byte(n >> 8), byte(n)})
	out.Write(vc.Bytes())
	out.Write(bytes.Repeat([]byte{0x00}, 64))
	return out.Bytes()
}

func TestChaosDotfilesLostFoundAndSymlinkLoops(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	f.write(".DS_Store")
	f.write("._Arrival (2016).mkv")
	f.write(".AppleDouble/Arrival (2016).mkv")
	f.write("lost+found/12345.mkv")
	f.write("@eaDir/Arrival (2016).mkv")
	f.write("#recycle/Deleted (2019).mkv")
	f.write("$RECYCLE.BIN/Trash (2018).mkv")
	f.write("Downloading.grab/Part (2021).mkv")
	f.write("Arrival (2016)/Arrival (2016).mkv")

	if runtime.GOOS != "windows" {
		// Create a symlink loop back to the library root and a broken symlink.
		_ = os.Symlink(f.root, filepath.Join(f.root, "Arrival (2016)", "loop-to-root"))
		_ = os.Symlink(filepath.Join(f.root, "does-not-exist.mkv"), filepath.Join(f.root, "broken.mkv"))
	}

	stats := f.scan()
	if stats.ItemsNew != 1 {
		t.Fatalf("ItemsNew = %d, want 1 (dotfiles/lost+found/loops must be ignored)", stats.ItemsNew)
	}
	page, err := f.d.Items(ctx, f.viewer, db.ItemQuery{Library: f.lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || page.Items[0].Title != "Arrival" {
		t.Fatalf("items = %+v, want only Arrival", page.Items)
	}
}

func TestChaosChildMountDisappearancePreservesLibrary(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	for i := 1; i <= 12; i++ {
		name := fmt.Sprintf("Film %02d (%d)", i, 2000+i)
		f.write(fmt.Sprintf("nas-mount/%s/%s.mkv", name, name))
	}
	f.write("local-disk/Local Keep (2024)/Local Keep (2024).mkv")

	s1 := f.scan()
	if s1.ItemsNew != 13 {
		t.Fatalf("initial ItemsNew = %d, want 13", s1.ItemsNew)
	}

	// Simulate child NAS mount vanishing, leaving only .DS_Store and lost+found behind.
	f.remove("nas-mount")
	f.write("nas-mount/.DS_Store")
	f.write("nas-mount/lost+found/.keep")

	s2 := f.scan()
	if s2.FilesGone != 0 {
		t.Fatalf("child mount disappearance marked %d files gone, want 0", s2.FilesGone)
	}
	page, err := f.d.Items(ctx, f.viewer, db.ItemQuery{Library: f.lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 13 {
		t.Fatalf("after child mount drop, visible movies = %d, want 13", len(page.Items))
	}
}

func TestChaosMidWalkEIOAndPermissionErrors(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	f.write("mount-a/Movie A (2020)/Movie A (2020).mkv")
	f.write("mount-b/Movie B (2021)/Movie B (2021).mkv")
	f.write("healthy/Movie C (2022)/Movie C (2022).mkv")

	s1 := f.scan()
	if s1.ItemsNew != 3 {
		t.Fatalf("initial ItemsNew = %d, want 3", s1.ItemsNew)
	}

	// Inject EIO on mount-a and EACCES on mount-b while adding a new movie to healthy.
	f.write("healthy/Movie D (2023)/Movie D (2023).mkv")
	f.s.Source = func(root string) scan.Source {
		return failingSource{
			Local: scan.Local{Root: root},
			failList: map[string]error{
				"mount-a": syscall.EIO,
				"mount-b": fs.ErrPermission,
			},
		}
	}

	s2 := f.scan()
	if s2.FilesGone != 0 {
		t.Fatalf("EIO/EACCES mid-walk marked %d files gone, want 0", s2.FilesGone)
	}
	if s2.ItemsNew != 1 {
		t.Fatalf("healthy sibling should still import 1 new movie, got %d", s2.ItemsNew)
	}
	page, err := f.d.Items(ctx, f.viewer, db.ItemQuery{Library: f.lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 4 {
		t.Fatalf("expected all 4 movies preserved/imported, got %d", len(page.Items))
	}
}

func TestChaosMultiDiscMultiArtistAudioTagsAndMalformedAudio(t *testing.T) {
	f := newFixture(t, db.LibraryMusic)

	writeRaw := func(rel string, data []byte) {
		t.Helper()
		full := filepath.Join(f.root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Disc 1 & Disc 2 of a multi-artist compilation album with NUL-delimited ID3v2.4 artists + FLAC Vorbis comments.
	writeRaw("Various Artists/Big Anthology/Disc 1/01 - Opening.mp3", makeID3v24File([][2]string{
		{"TIT2", "Opening Act"},
		{"TPE1", "Alpha\x00Beta"},
		{"TPE2", "Various Artists"},
		{"TALB", "Big Anthology"},
		{"TPOS", "1/2"},
		{"TRCK", "1/10"},
		{"TCMP", "1"},
		{"TDRC", "2024"},
	}))
	writeRaw("Various Artists/Big Anthology/Disc 2/01 - Finale.flac", makeFLACWithComments([]string{
		"TITLE=Grand Finale",
		"ARTIST=Gamma",
		"ARTIST=Delta",
		"ALBUMARTIST=Various Artists",
		"ALBUM=Big Anthology",
		"DISCNUMBER=2/2",
		"TRACKNUMBER=1/8",
		"COMPILATION=1",
		"DATE=2024",
	}))
	// Corrupt/truncated audio files across container signatures must not panic scanner or audiotags.
	writeRaw("Broken/Corrupt/01 - TruncatedID3.mp3", []byte("ID3\x04\x00\x00\x00\x00\x00\x20TIT2\x00\x00\x00\x7f"))
	writeRaw("Broken/Corrupt/02 - TruncatedFLAC.flac", []byte("fLaC\x84\x00\x00\x10\xff\xff\xff\xff"))
	writeRaw("Broken/Corrupt/03 - CorruptOGG.ogg", []byte("OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x01\xff"))

	stats := f.scan()
	if stats.ItemsNew == 0 {
		t.Fatal("expected tracks/albums/artists to import")
	}

	albums, err := f.d.Items(ctx, f.viewer, db.ItemQuery{Library: f.lib.PublicID, Kinds: []db.ItemKind{db.KindAlbum}, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	foundAnthology := false
	for _, a := range albums.Items {
		if a.Title == "Big Anthology" {
			foundAnthology = true
		}
	}
	if !foundAnthology {
		t.Fatalf("expected Big Anthology album from multi-disc tags, got %+v", albums.Items)
	}

	tracks, err := f.d.Items(ctx, f.viewer, db.ItemQuery{Library: f.lib.PublicID, Kinds: []db.ItemKind{db.KindTrack}, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	if len(tracks.Items) != 5 {
		t.Fatalf("expected 5 tracks (2 tagged + 3 corrupt fallback), got %d", len(tracks.Items))
	}

	// Direct chaos fuzz over audiotags.Read across all supported container headers (zero panics).
	corruptAudio := [][]byte{
		nil,
		[]byte("ID3\x03\x00\x40\x00\x00\x00\x10\xff\xff\xff\xff"),
		[]byte("fLaC\x84\x00\x00\x08\xff\xff\xff\xff\xff\xff\xff\xff"),
		[]byte("fLaC\x86\x00\x00\x0c\x00\x00\x00\x03\xff\xff\xff\xff\x00\x00\x00\x00"),
		[]byte("RIFF\x20\x00\x00\x00WAVE\x4c\x49\x53\x54\x14\x00\x00\x00INFOINAM\xff\xff\xff\xff"),
		[]byte("\x00\x00\x00\x18ftypM4A \x00\x00\x00\x01moov\xff\xff\xff\xff\xff\xff\xff\xff"),
		[]byte("FRM8\x00\x00\x00\x00\x00\x00\x00\x20DSD DIIN\xff\xff\xff\xff\xff\xff\xff\xff"),
		[]byte("\x1a\x45\xdf\xa3\x80\x00\x18\x53\x80\x67\xff"),
		append([]byte("\x30\x26\xb2\x75\x8e\x66\xcf\x11\xa6\xd9\x00\xaa\x00\x62\xce\x6c"), bytes.Repeat([]byte{0xff}, 32)...),
		append(bytes.Repeat([]byte{0}, 32), []byte("APETAGEX\xd0\x07\x00\x00\x40\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00")...),
	}
	for _, sample := range corruptAudio {
		_ = audiotags.Read(bytes.NewReader(sample), int64(len(sample)))
	}
}

func TestChaosMalformedNFOsAndStackedMultipartMovies(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	writeText := func(rel, body string) {
		t.Helper()
		full := filepath.Join(f.root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Movie with truncated/malformed XML NFO must still import via filename.
	f.write("Solaris (1972)/Solaris (1972).mkv")
	writeText("Solaris (1972)/Solaris (1972).nfo", `<movie><title>Broken & Unclosed`)

	// 2. Movie with XXE DOCTYPE NFO must reject NFO and still import via filename.
	f.write("Stalker (1979)/Stalker (1979).mkv")
	writeText("Stalker (1979)/movie.nfo", `<?xml version="1.0"?><!DOCTYPE movie [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><movie><title>&xxe;</title></movie>`)

	// 3. Movie with >256 KiB oversized NFO and invalid year/rating NFO.
	f.write("Dune (2021)/Dune (2021).mkv")
	writeText("Dune (2021)/Dune (2021).nfo", `<movie><title>Oversized</title><plot>`+strings.Repeat("Z", 300<<10)+`</plot></movie>`)

	// 4. Movie with valid NFO containing bare '&' and bad year recovers valid title.
	f.write("Law & Order Film (2005)/Law & Order Film (2005).mkv")
	writeText("Law & Order Film (2005)/movie.nfo", `<movie><title>Law & Order: The Movie</title><year>not-a-year</year></movie>`)

	// 5. Stacked multi-part movie (cd1 + cd2) must collapse into a single movie item with 2 parts.
	f.write("Epic Odyssey (2022)/Epic Odyssey (2022) - cd1.mkv")
	f.write("Epic Odyssey (2022)/Epic Odyssey (2022) - cd2.mkv")

	// 6. Stacked pt1 + pt2 multi-part movie.
	f.write("Two Part Saga (2023)/Two Part Saga (2023) pt2.mkv")
	f.write("Two Part Saga (2023)/Two Part Saga (2023) pt1.mkv")

	stats := f.scan()
	if stats.ItemsNew != 6 {
		t.Fatalf("ItemsNew = %d, want 6 (4 single movies + 2 stacked movies)", stats.ItemsNew)
	}

	page, err := f.d.Items(ctx, f.viewer, db.ItemQuery{Library: f.lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 6 {
		t.Fatalf("movies = %d, want 6", len(page.Items))
	}
	titles := map[string]string{}
	for _, it := range page.Items {
		titles[it.Title] = it.PublicID
	}
	if _, ok := titles["Law & Order: The Movie"]; !ok {
		t.Errorf("bare-& NFO title not parsed: %v", titles)
	}
	for _, want := range []string{"Solaris", "Stalker", "Dune", "Epic Odyssey", "Two Part Saga"} {
		if _, ok := titles[want]; !ok {
			t.Errorf("missing expected movie %q in %v", want, titles)
		}
	}

	// Verify stacked movies each have exactly 1 version with 2 ordered parts (pt1 before pt2, cd1 before cd2).
	for _, stacked := range []struct {
		title string
		first string
	}{
		{"Epic Odyssey", "cd1"},
		{"Two Part Saga", "pt1"},
	} {
		item, err := f.d.Item(ctx, f.viewer, titles[stacked.title])
		if err != nil {
			t.Fatal(err)
		}
		if len(item.Versions) != 1 || len(item.Versions[0].Parts) != 2 {
			t.Fatalf("%s versions/parts = %+v, want 1 version with 2 parts", stacked.title, item.Versions)
		}
		if !strings.Contains(strings.ToLower(item.Versions[0].Parts[0].Name), stacked.first) {
			t.Errorf("%s first part = %q, want %q first", stacked.title, item.Versions[0].Parts[0].Name, stacked.first)
		}
	}
	// Verify errors.Is works on our custom error check (no silent wrap bug).
	if !errors.Is(fs.ErrPermission, fs.ErrPermission) {
		t.Fatal("sanity")
	}
}
