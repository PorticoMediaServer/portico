package scan

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/naming"
)

func TestStoredNeedsRescanCatchesZeroByteAndDamagedFiles(t *testing.T) {
	clean := db.StoredFolder{
		Known: true,
		Files: map[string]db.StoredFile{
			"movie.mkv": {Size: 1024, Problem: db.ProblemNone},
		},
	}
	if storedNeedsRescan(clean) {
		t.Fatal("healthy stored folder should not force rescan")
	}
	zeroByte := db.StoredFolder{
		Known: true,
		Files: map[string]db.StoredFile{
			"movie.mkv": {Size: 0, Problem: db.ProblemNone},
		},
	}
	if !storedNeedsRescan(zeroByte) {
		t.Fatal("folder with zero-byte file must force scheduled rescan")
	}
	damaged := db.StoredFolder{
		Known: true,
		Files: map[string]db.StoredFile{
			"movie.mkv": {Size: 512, Problem: db.ProblemDamaged},
		},
	}
	if !storedNeedsRescan(damaged) {
		t.Fatal("folder with damaged file must force scheduled rescan")
	}
	missing := db.StoredFolder{
		Known: true,
		Files: map[string]db.StoredFile{
			"movie.mkv": {Size: 512, Missing: true},
		},
	}
	if !storedNeedsRescan(missing) {
		t.Fatal("folder with missing file must force scheduled rescan")
	}
}

func TestLocalListSkipsUnreadableSymlinkWithoutAbortingFolder(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX permission semantics required and non-root user needed")
	}
	root := t.TempDir()
	secretDir := filepath.Join(t.TempDir(), "restricted")
	if err := os.MkdirAll(secretDir, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(secretDir, "hidden.mkv")
	if err := os.WriteFile(target, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(secretDir, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(secretDir, 0o700) })

	if err := os.WriteFile(filepath.Join(root, "good.mkv"), []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(root, "unreadable.mkv")); err != nil {
		t.Fatal(err)
	}
	entries, err := (Local{Root: root}).List(context.Background(), "")
	if err != nil {
		t.Fatalf("Local.List aborted on unreadable symlink: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "good.mkv" {
		t.Fatalf("entries = %+v, want [good.mkv]", entries)
	}
}

type negSizeFile struct{}

func (negSizeFile) ReadAt([]byte, int64) (int, error) { return 0, io.EOF }
func (negSizeFile) Close() error                      { return nil }
func (negSizeFile) Size() int64                       { return -1 }

type negSizeSource struct{ unreachable }

func (negSizeSource) Open(context.Context, string) (File, error) { return negSizeFile{}, nil }

func TestReadSmallRejectsNegativeSize(t *testing.T) {
	if _, err := readSmall(context.Background(), negSizeSource{}, "bad.nfo", 1024); err == nil {
		t.Fatal("expected error for negative file size")
	}
}

func TestStemUnicodeNFCAndSubtitleStreamParsing(t *testing.T) {
	nfc := stem("Caf\u00e9 (2020).mkv")
	nfd := stem("Cafe\u0301 (2020).srt")
	if nfc != nfd {
		t.Fatalf("NFC stem %q != NFD stem %q", nfc, nfd)
	}

	s := subtitleStream(nfc, "Cafe\u0301 (2020).English.foreign.srt")
	if s.Language != "en" || !s.Forced {
		t.Fatalf("English.foreign = %+v, want lang=en forced=true", s)
	}
	s2 := subtitleStream(stem("Film.mkv"), "Film.en.by.me.srt")
	if s2.Language != "en-by" {
		t.Fatalf("expected at most one region subtag, got %q", s2.Language)
	}
	s3 := subtitleStream(stem("Film.mkv"), "Film.pt.br.sdh.srt")
	if s3.Language != "pt-br" || !s3.HearingImpaired {
		t.Fatalf("pt.br.sdh = %+v, want lang=pt-br sdh=true", s3)
	}
}

func TestAudiobookUnitSelectsNaturallyFirstLeadFile(t *testing.T) {
	id3v1 := func(album string) []byte {
		buf := make([]byte, 128)
		copy(buf[0:3], "TAG")
		copy(buf[63:93], album)
		return buf
	}
	root := t.TempDir()
	bookDir := filepath.Join(root, "Book")
	if err := os.MkdirAll(bookDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bookDir, "10.mp3"), id3v1("Wrong Part 10"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bookDir, "2.mp3"), id3v1("Real Book Title"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := &run{
		ctx: context.Background(),
		s:   &Scanner{},
		src: Local{Root: root},
		lib: db.Library{Kind: db.LibraryAudiobooks},
	}
	f := &folder{rel: "Book"}
	r10 := naming.Read("Book/10.mp3", "audiobook")
	r2 := naming.Read("Book/2.mp3", "audiobook")
	here := []*found{
		{rel: "Book/10.mp3", entry: Entry{Name: "10.mp3"}, reading: &r10},
		{rel: "Book/2.mp3", entry: Entry{Name: "2.mp3"}, reading: &r2},
	}
	u := r.audiobookUnit(f, "", here, nil)
	if len(u.items) == 0 || u.items[0].Title != "Real Book Title" {
		t.Fatalf("audiobookUnit items = %+v, want Real Book Title (from natural-first 2.mp3)", u.items)
	}
}
