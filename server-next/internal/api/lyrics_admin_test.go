package api

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/jobs"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/lrclib"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/lrclib/lrclibtest"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/tmdb"
	"github.com/PorticoMediaServer/portico/server-next/internal/seed"
)

// The owner chooses LRCLIB for a music library and what a scan finds gets lyrics, shown with
// LRCLIB's credit; pasted lyrics come first and no fetch replaces them; pasted text is checked;
// a member may read lyrics but not set them.
func TestLyricsRoutes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := newTestServer(t)
	signedIn := setup(t, s)
	owner := onMain(t, s, signedIn).AccessToken
	server := lrclibtest.New(t)
	s.metadata.Lyrics = lrclib.New(server.URL, 0)
	scanStarted := time.Now().Add(-time.Second)
	lib, err := s.db.CreateLibrary(ctx, "Music", db.LibraryMusic, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	libraries, _ := s.db.AllLibraries(ctx)
	paths := libraries[0].Paths
	artist, album := db.ItemKey{Kind: db.KeyName, Key: "artist"}, db.ItemKey{Kind: db.KeyName, Key: "album"}
	batch := db.ImportBatch{LibraryID: lib.ID, PathID: paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{RelPath: ""}},
		Items: []db.ImportItem{{Kind: db.KindArtist, Title: "The Beatles", Keys: []db.ItemKey{artist}},
			{Kind: db.KindAlbum, Title: "Abbey Road", Parent: &artist, Keys: []db.ItemKey{album}}}}
	for n, title := range []string{"Come Together", "Something"} {
		ref := db.FileRef{Name: title + ".flac"}
		batch.Files = append(batch.Files, db.ImportFile{FileRef: ref, Role: db.FileMedia, Size: 1000, Container: "flac", DurationMS: 260_000})
		index, disc := n+1, 1
		batch.Items = append(batch.Items, db.ImportItem{Kind: db.KindTrack, Title: title, Parent: &album, IndexNumber: &index, ParentIndex: &disc,
			Keys: []db.ItemKey{{Kind: db.KeyFile, Key: ref.Name}}, Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: ref}}}}})
	}
	if _, err := s.db.Import(ctx, batch); err != nil {
		t.Fatal(err)
	}
	songs := map[string]string{}
	for _, it := range get[ItemPage](t, s, owner, "/v1/items?kind=track&library="+lib.PublicID).Items {
		songs[it.Title] = it.ID
	}
	lyrics := func(song string) []Lyrics {
		t.Helper()
		return get[Page[Lyrics]](t, s, owner, "/v1/items/"+songs[song]+"/lyrics").Items
	}

	// Files only, the default: what a scan finds is not looked up.
	// The lookup a scan starts when it ends, told when the scan started.
	afterScan := func(started time.Time) {
		t.Helper()
		params, _ := json.Marshal(afterScanParams{AddedSince: started.UnixMilli()})
		job, err := s.jobs.Start(ctx, jobAfterScan, jobs.Request{Target: jobs.Target{Library: lib.PublicID}, Params: params})
		if err != nil {
			t.Fatal(err)
		}
		waitForJob(t, s, owner, job.PublicID)
	}
	afterScan(scanStarted)
	if got := lyrics("Come Together"); len(got) != 0 || server.Requests.Load() != 0 {
		t.Fatalf("a Files-only library looked lyrics up: %+v", got)
	}
	var admin AdminLibrary
	call(t, s, "GET", "/v1/admin/libraries/"+lib.PublicID, owner, nil, &admin)
	options := admin.Options
	options.Lyrics = "lrclib"
	if w := call(t, s, "PATCH", "/v1/admin/libraries/"+lib.PublicID, owner, LibraryEdit{Options: &options}, &admin); w.Code != 200 || admin.Options.Lyrics != "lrclib" {
		t.Fatalf("choosing LRCLIB: %d %+v", w.Code, admin.Options)
	}
	// A later scan that added no songs asks about none: the library is not walked.
	afterScan(time.Now())
	if server.Requests.Load() != 0 {
		t.Fatalf("a scan that added nothing asked LRCLIB %d times", server.Requests.Load())
	}
	afterScan(scanStarted)
	if got := lyrics("Come Together"); len(got) != 1 || got[0].Origin != "provider" || got[0].Format != "lrc" || got[0].Credit != "Lyrics provided by LRCLIB" {
		t.Fatalf("lyrics after the scan's lookup: %+v", got)
	}

	// Pasted lyrics are what everyone sees, and a fetch keeps them.
	var pasted Page[Lyrics]
	if w := call(t, s, "PUT", "/v1/admin/items/"+songs["Come Together"]+"/lyrics", owner, LyricsPaste{Text: "Here come old flat top"}, &pasted); w.Code != 200 ||
		pasted.Items[0].Origin != "pasted" || pasted.Items[0].Credit != "" {
		t.Fatalf("pasting: %d %+v", w.Code, pasted.Items)
	}
	var fetched LyricsFetched
	if w := call(t, s, "POST", "/v1/admin/items/"+songs["Come Together"]+"/lyrics/fetch", owner, nil, &fetched); w.Code != 200 || fetched.Found {
		t.Fatalf("a fetch over pasted lyrics: %d %+v", w.Code, fetched)
	}
	if got := lyrics("Come Together"); got[0].Text != "Here come old flat top" {
		t.Fatalf("a fetch replaced pasted lyrics: %+v", got)
	}
	for _, bad := range []LyricsPaste{{Text: "a line\x1b[2J"}, {Text: "fine", Language: "english"}, {Text: "  "}, {Text: "abc‮dcb"}} {
		if w := call(t, s, "PUT", "/v1/admin/items/"+songs["Something"]+"/lyrics", owner, bad, nil); w.Code != 400 {
			t.Errorf("pasting %q answered %d", bad.Text, w.Code)
		}
	}

	// Fetch missing lyrics for the library, by hand.
	var job Job
	if w := call(t, s, "POST", "/v1/jobs", owner, JobStart{Kind: "fetch_lyrics", Target: JobTarget{Library: lib.PublicID}}, &job); w.Code != 202 {
		t.Fatalf("Fetch missing lyrics answered %d", w.Code)
	}
	if done := waitForJob(t, s, owner, job.ID); done.State != "done" {
		t.Fatalf("Fetch missing lyrics: %+v", done)
	}

	viewers, _ := seed.Profiles(ctx, s.db, 1)
	started, _ := s.tokens.CheckAccess(signedIn.Session.AccessToken, time.Now())
	member, _ := s.tokens.Access(auth.Claims{UserID: viewers[0].UserID, ProfileID: viewers[0].ProfileID, Role: "member", Boot: started.Boot}, time.Now(), time.Now().Add(time.Hour))
	if w := call(t, s, "GET", "/v1/items/"+songs["Come Together"]+"/lyrics", member, nil, nil); w.Code != 200 {
		t.Fatalf("a member reading lyrics: %d", w.Code)
	}
	if w := call(t, s, "PUT", "/v1/admin/items/"+songs["Come Together"]+"/lyrics", member, LyricsPaste{Text: "mine"}, nil); w.Code != 403 {
		t.Fatalf("a member pasting lyrics: %d", w.Code)
	}
}

// A scan's new songs are asked about for lyrics even when the title lookup the scan starts
// fails, since nothing asks about them again by itself; the job still ends failed, saying
// why. No music library has a title provider yet, so a films library that holds a song
// beside a film, with its provider down, stands in for one.
func TestNewSongsGetLyricsWhenTheLookupAfterAScanFails(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := newTestServer(t)
	owner := onMain(t, s, setup(t, s)).AccessToken
	server := lrclibtest.New(t)
	s.metadata.Lyrics = lrclib.New(server.URL, 0)
	s.UseProvider(tmdb.New("test-token", "http://127.0.0.1:1")) // a closed port: the lookup fails
	started := time.Now().Add(-time.Second)
	lib, err := s.db.CreateLibrary(ctx, "Films", db.LibraryMovies, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	var admin AdminLibrary
	call(t, s, "GET", "/v1/admin/libraries/"+lib.PublicID, owner, nil, &admin)
	options := admin.Options
	options.Lyrics = "lrclib"
	if w := call(t, s, "PATCH", "/v1/admin/libraries/"+lib.PublicID, owner, LibraryEdit{Options: &options}, nil); w.Code != 200 {
		t.Fatalf("choosing LRCLIB: %d", w.Code)
	}
	libraries, _ := s.db.AllLibraries(ctx)
	artist, album := db.ItemKey{Kind: db.KeyName, Key: "artist"}, db.ItemKey{Kind: db.KeyName, Key: "album"}
	film, song := db.FileRef{Name: "Heat (1995).mkv"}, db.FileRef{Name: "Come Together.flac"}
	index, disc := 1, 1
	if _, err := s.db.Import(ctx, db.ImportBatch{LibraryID: lib.ID, PathID: libraries[0].Paths[0].ID, Scan: 1, Dirs: []db.ImportDir{{RelPath: ""}},
		Files: []db.ImportFile{{FileRef: film, Role: db.FileMedia, Size: 1000, Container: "mkv", DurationMS: 60_000},
			{FileRef: song, Role: db.FileMedia, Size: 1001, Container: "flac", DurationMS: 260_000}},
		Items: []db.ImportItem{{Kind: db.KindMovie, Title: "Heat", Keys: []db.ItemKey{{Kind: db.KeyFile, Key: film.Name}},
			Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: film}}}}},
			{Kind: db.KindArtist, Title: "The Beatles", Keys: []db.ItemKey{artist}},
			{Kind: db.KindAlbum, Title: "Abbey Road", Parent: &artist, Keys: []db.ItemKey{album}},
			{Kind: db.KindTrack, Title: "Come Together", Parent: &album, IndexNumber: &index, ParentIndex: &disc,
				Keys: []db.ItemKey{{Kind: db.KeyFile, Key: song.Name}}, Versions: []db.ImportVersion{{Parts: []db.ImportPart{{File: song}}}}}}}); err != nil {
		t.Fatal(err)
	}
	params, _ := json.Marshal(afterScanParams{AddedSince: started.UnixMilli()})
	job, err := s.jobs.Start(ctx, jobAfterScan, jobs.Request{Target: jobs.Target{Library: lib.PublicID}, Params: params})
	if err != nil {
		t.Fatal(err)
	}
	// The lookup's failure is said: the job fails, or ends with the note that titles could not
	// be asked about (they are asked again later).
	if done := waitForJob(t, s, owner, job.PublicID); done.Error == "" {
		t.Fatalf("the lookup after a scan with its provider down says nothing: %+v", done)
	}
	songs := get[ItemPage](t, s, owner, "/v1/items?kind=track&library="+lib.PublicID).Items
	if len(songs) != 1 {
		t.Fatalf("songs: %+v", songs)
	}
	if got := get[Page[Lyrics]](t, s, owner, "/v1/items/"+songs[0].ID+"/lyrics").Items; len(got) != 1 || got[0].Origin != "provider" {
		t.Fatalf("the scan's new song after a failed lookup: %+v", got)
	}
}

// The server asks MusicBrainz about a music library's albums and LRCLIB about its songs'
// lyrics, neither needing a key: a new server's music library is looked up after its scans, as
// a film library is at TMDB (definition area 4, rules 2, 8 and 64).
func TestMusicLibrariesAskMusicBrainzAndLRCLIB(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := newTestServer(t)
	if s.metadata.Lyrics == nil {
		t.Fatal("the server has no lyrics provider")
	}
	music, err := s.db.CreateLibrary(ctx, "Music", db.LibraryMusic, "en", []string{t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if asks, err := s.metadata.Asks(ctx, music.PublicID); err != nil || !asks {
		t.Fatalf("a music library has a provider to ask: %v, %v; want MusicBrainz", asks, err)
	}
}
