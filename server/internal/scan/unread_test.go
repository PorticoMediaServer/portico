package scan_test

import (
	"context"
	"errors"
	"path"
	"testing"

	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/scan"
)

// awaySource lists its files and, while away, reads none of them, as a share does whose
// server has just gone. With late set files open and then fail to be read.
type awaySource struct {
	scan.Local
	away, late bool
	only       string // the one extension it cannot read, or "" for every file
}

var errAway = errors.New("host is down")

type awayFile struct{ scan.File }

func (awayFile) ReadAt([]byte, int64) (int, error) { return 0, errAway }

func (s *awaySource) Open(ctx context.Context, rel string) (scan.File, error) {
	if !s.away || s.only != "" && path.Ext(rel) != s.only {
		return s.Local.Open(ctx, rel)
	}
	if s.late {
		f, err := s.Local.Open(ctx, rel)
		return awayFile{f}, err
	}
	return nil, errAway
}

func (f *fixture) problem(folder, name string) db.FileProblem {
	f.t.Helper()
	stored, err := f.d.Folder(ctx, f.lib.Paths[0].ID, folder)
	if err != nil {
		f.t.Fatal(err)
	}
	return stored.Files[name].Problem
}

// A song whose tags cannot be read is not filed under what its name says: it waits, and a
// scheduled scan files it once it can be read, though neither it nor its folder changed.
func TestASongThatCannotBeReadIsFiledOnceItCan(t *testing.T) {
	for _, late := range []bool{false, true} {
		f := newFixture(t, db.LibraryMusic)
		f.tagged("Rips/01.mp3", "TPE1", "Nina Simone", "TALB", "Pastel Blues", "TIT2", "Sinnerman")
		f.age("Rips/01.mp3")
		src := &awaySource{Local: scan.Local{Root: f.root}, away: true, late: late}
		f.s.Source = func(string) scan.Source { return src }
		f.s.Scheduled = true
		f.scan()
		if songs := f.titles(db.KindTrack); len(songs) != 0 {
			t.Fatalf("a song that could not be read was filed: %v", songs)
		}
		if got := f.problem("Rips", "01.mp3"); got != db.ProblemUnreadable {
			t.Fatalf("the file's problem is %q", got)
		}
		src.away = false
		f.scan()
		if _, ok := f.titles(db.KindArtist)["Nina Simone"]; !ok {
			t.Fatalf("artists: %v", f.titles(db.KindArtist))
		}
		if _, ok := f.titles(db.KindTrack)["Sinnerman"]; !ok {
			t.Fatalf("songs: %v", f.titles(db.KindTrack))
		}
		if got := f.problem("Rips", "01.mp3"); got != db.ProblemNone {
			t.Fatalf("the file still has the problem %q", got)
		}
		if stats := f.scan(); stats.FilesChanged+stats.FilesNew != 0 {
			t.Fatalf("the next scan found changes: %+v", stats)
		}
	}
}

// A retagged song that cannot be read keeps the title it has.
func TestARetaggedSongThatCannotBeReadKeepsItsTitle(t *testing.T) {
	f := newFixture(t, db.LibraryMusic)
	src := &awaySource{Local: scan.Local{Root: f.root}}
	f.s.Source = func(string) scan.Source { return src }
	f.tagged("Rips/01.mp3", "TPE1", "Nina Simone", "TALB", "Pastel Blues", "TIT2", "Sinerman")
	f.scan()
	f.tagged("Rips/01.mp3", "TPE1", "Nina Simone", "TALB", "Pastel Blues", "TIT2", "Sinnerman")
	src.away = true
	f.scan()
	if _, ok := f.titles(db.KindTrack)["Sinerman"]; !ok {
		t.Fatalf("songs: %v", f.titles(db.KindTrack))
	}
	src.away = false
	f.scan()
	if _, ok := f.titles(db.KindTrack)["Sinnerman"]; !ok {
		t.Fatalf("songs: %v", f.titles(db.KindTrack))
	}
}

func TestAnAudiobookThatCannotBeReadIsFiledOnceItCan(t *testing.T) {
	f := newFixture(t, db.LibraryAudiobooks)
	src := &awaySource{Local: scan.Local{Root: f.root}, away: true}
	f.s.Source = func(string) scan.Source { return src }
	f.tagged("rip/01.mp3", "TPE1", "Jane Doe", "TALB", "The Quiet Harbour")
	f.tagged("rip/02.mp3", "TPE1", "Jane Doe", "TALB", "The Quiet Harbour")
	f.scan()
	if books := f.titles(db.KindAudiobook); len(books) != 0 {
		t.Fatalf("a book that could not be read was filed: %v", books)
	}
	src.away = false
	f.scan()
	if _, ok := f.titles(db.KindAudiobook)["The Quiet Harbour"]; !ok {
		t.Fatalf("books: %v", f.titles(db.KindAudiobook))
	}
}

// A book is shown under its file's name meanwhile, and takes what the file says once it can
// be read.
func TestABookThatCannotBeReadIsReadLater(t *testing.T) {
	f := newFixture(t, db.LibraryBooks)
	src := &awaySource{Local: scan.Local{Root: f.root}, away: true}
	f.s.Source = func(string) scan.Source { return src }
	f.put("scan0001.epub", epub(t, "3.0", `<dc:title>The Quiet Harbour</dc:title><dc:creator>Jane Doe</dc:creator>`))
	f.scan()
	src.away = false
	f.scan()
	if _, ok := f.titles(db.KindBook)["The Quiet Harbour"]; !ok {
		t.Fatalf("books: %v", f.titles(db.KindBook))
	}
}

// A film's .nfo that cannot be read says nothing this time and is read by the next scan, by
// schedule and with nothing in the folder changed.
func TestAnNFOThatCannotBeReadIsReadLater(t *testing.T) {
	f := newFixture(t, db.LibraryMovies)
	src := &awaySource{Local: scan.Local{Root: f.root}, away: true, only: ".nfo"}
	f.s.Source = func(string) scan.Source { return src }
	f.s.Scheduled = true
	f.write("Heat (1995)/Heat (1995).mkv")
	f.text("Heat (1995)/movie.nfo", `<movie><title>Heat: The Long Cut</title></movie>`)
	f.age("Heat (1995)/Heat (1995).mkv")
	f.age("Heat (1995)/movie.nfo")
	f.scan()
	if _, ok := f.titles(db.KindMovie)["Heat"]; !ok {
		t.Fatalf("films: %v", f.titles(db.KindMovie))
	}
	if got := f.problem("Heat (1995)", "movie.nfo"); got != db.ProblemUnreadable {
		t.Fatalf("the .nfo's problem is %q", got)
	}
	src.away = false
	f.scan()
	if _, ok := f.titles(db.KindMovie)["Heat: The Long Cut"]; !ok {
		t.Fatalf("films: %v", f.titles(db.KindMovie))
	}
}
