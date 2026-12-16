package api

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/gif"
	"image/png"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/artwork"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func (sh *shelf) posters(id string) []ArtworkPicture {
	sh.t.Helper()
	var page Page[ArtworkPicture]
	sh.do("GET", "/v1/admin/items/"+id+"/artwork?role=poster", nil, &page, 200)
	return page.Items
}

func (sh *shelf) uploadPoster(token, id string, data []byte) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/v1/admin/items/"+id+"/artwork?role=poster", bytes.NewReader(data))
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", "application/octet-stream")
	w := httptest.NewRecorder()
	sh.s.ServeHTTP(w, r)
	return w
}

// A matched film gets the provider's poster, served from the server's own copy; Find more
// brings the others; the owner uses one, uploads one, removes the upload and falls back, and
// undoes a choice from History. Only a real picture is taken, and a limited admin is told nothing.
func TestArtwork(t *testing.T) {
	t.Parallel()
	sh := newShelf(t, "Heat (1995).mkv")
	var films ItemPage
	sh.do("GET", "/v1/items?kind=movie&library="+sh.library, nil, &films, 200)
	heat := films.Items[0].ID
	// The lookup gives the film its details at once and only records its pictures: the picture
	// pass fetches them after, so details never wait for pictures. Before the pass, the poster
	// is the server's editorial fallback and backdrop/logo are absent.
	if item := sh.detail(heat); item.Title != "Heat" || len(item.Images) != 1 || !sh.s.isFallbackAddress(item.Images["poster"]) {
		t.Fatalf("straight after the lookup: %q with pictures %v; want its details and only a fallback poster", item.Title, item.Images)
	}
	library, err := sh.s.db.LibraryID(context.Background(), sh.library)
	if err != nil {
		t.Fatal(err)
	}
	if stored, err := sh.s.metadata.FetchPictures(context.Background(), library, 100); err != nil || stored != 3 {
		t.Fatalf("the picture pass stored %d: %v; want the poster, backdrop and logo", stored, err)
	}
	item := sh.detail(heat)
	if item.Images["poster"] == "" || sh.s.isFallbackAddress(item.Images["poster"]) || item.Images["backdrop"] == "" || item.Images["logo"] == "" {
		t.Fatalf("a matched film's pictures after the pass: %v", item.Images)
	}
	if w := call(t, sh.s, "GET", item.Images["poster"], "", nil, nil); w.Code != 200 || w.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("the stored poster answered %d %s", w.Code, w.Header().Get("Content-Type"))
	}
	if got := sh.posters(heat); len(got) != 1 || got[0].Source != "provider" || !got[0].Selected || got[0].Locked {
		t.Fatalf("posters after matching: %+v", got)
	}
	var found Page[ArtworkPicture]
	// TMDB has 96 posters of Heat in English or without words: the title's own and 20 more.
	sh.do("POST", "/v1/admin/items/"+heat+"/artwork/find?role=poster", nil, &found, 200)
	if len(found.Items) != 21 {
		t.Fatalf("Find more: %+v", found.Items)
	}
	other := found.Items[1].ID
	sh.do("PUT", "/v1/admin/items/"+heat+"/artwork/poster", ArtworkChoice{ImageID: other}, &found, 200)
	if found.Items[0].ID != other || !found.Items[0].Selected || !found.Items[0].Locked {
		t.Fatalf("after Use this: %+v", found.Items)
	}

	var picture bytes.Buffer
	png.Encode(&picture, image.NewRGBA(image.Rect(0, 0, 30, 45)))
	w := sh.uploadPoster(sh.owner, heat, picture.Bytes())
	if w.Code != 201 {
		t.Fatalf("upload answered %d: %s", w.Code, w.Body)
	}
	if got := sh.posters(heat); got[0].Source != "upload" || !got[0].Locked || got[0].Width != 30 || sh.detail(heat).Images["poster"] != got[0].URL {
		t.Fatalf("after upload: %+v", got)
	}
	if w := sh.uploadPoster(sh.owner, heat, []byte("GIF89a not really a picture")); w.Code != 415 {
		t.Fatalf("a file that is not a picture was answered %d", w.Code)
	}
	if w := sh.uploadPoster(sh.owner, heat, make([]byte, maxPictureUpload+1)); w.Code != 413 {
		t.Fatalf("a picture over 10 MB was answered %d", w.Code)
	}
	upload, uploadURL := sh.posters(heat)[0].ID, sh.posters(heat)[0].URL
	sh.do("DELETE", "/v1/admin/items/"+heat+"/artwork/"+upload, nil, nil, 204)
	if got := sh.posters(heat); len(got) != 21 || got[0].Source != "provider" || got[0].Locked {
		t.Fatalf("after removing the upload: %+v", got)
	}
	sh.do("DELETE", "/v1/admin/items/"+heat+"/artwork/"+other, nil, nil, 409) // a provider's picture stays to choose from

	// Undo of the removal puts the upload back as the choice: its file was kept for History.
	var history Page[MetadataHistoryEntry]
	sh.do("GET", "/v1/admin/items/"+heat+"/metadata/history", nil, &history, 200)
	if len(history.Items) != 3 || history.Items[0].Kind != "artwork_chosen" {
		t.Fatalf("history: %+v", history.Items)
	}
	sh.do("POST", "/v1/admin/items/"+heat+"/metadata/history/"+history.Items[0].ID+"/undo", nil, nil, 200)
	if got := sh.posters(heat); got[0].Source != "upload" || !got[0].Locked || got[0].URL != uploadURL || sh.detail(heat).Images["poster"] != uploadURL {
		t.Fatalf("after undoing the removal: %+v", got)
	}
	// Undo to before the upload: the choice before it comes back.
	sh.do("GET", "/v1/admin/items/"+heat+"/metadata/history", nil, &history, 200)
	sh.do("POST", "/v1/admin/items/"+heat+"/metadata/history/"+history.Items[2].ID+"/undo", nil, nil, 200)
	if got := sh.posters(heat); got[0].ID != other || !got[0].Locked {
		t.Fatalf("after undoing the upload: %+v", got)
	}

	// The daily tidy-up's sweep takes a removed upload's file only once no History entry names
	// it, and never a picture in use. A picture stored in the last hour is kept, so the clock
	// is moved on for each sweep.
	for _, p := range sh.posters(heat) {
		if p.Source == "upload" {
			sh.do("DELETE", "/v1/admin/items/"+heat+"/artwork/"+p.ID, nil, nil, 204)
		}
	}
	sweep := func() int {
		t.Helper()
		sh.s.setClock(func() time.Time { return time.Now().Add(2 * time.Hour) })
		defer sh.s.setClock(time.Now)
		removed, err := sh.s.SweepPictures(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return removed
	}
	if removed, err := sh.s.SweepPictures(context.Background()); err != nil || removed != 0 {
		t.Fatalf("a sweep within the hour removed %d: %v", removed, err)
	}
	if removed := sweep(); removed != 0 {
		t.Fatalf("the sweep removed %d pictures while History names the upload", removed)
	}
	for range 20 { // History keeps a title's last 20 changes
		sh.do("PUT", "/v1/admin/items/"+heat+"/artwork/backdrop", ArtworkChoice{Unlock: true}, nil, 200)
	}
	if removed := sweep(); removed != 1 {
		t.Fatalf("the sweep removed %d pictures, want the one upload no History entry names", removed)
	}
	if w := call(t, sh.s, "GET", uploadURL, "", nil, nil); w.Code != 404 {
		t.Fatalf("the removed upload's picture is still served: %d", w.Code)
	}
	if w := call(t, sh.s, "GET", sh.detail(heat).Images["poster"], "", nil, nil); w.Code != 200 {
		t.Fatalf("the poster in use was swept: %d", w.Code)
	}

	// A GIF is taken by its first frame and stored at the large size, 1920 on its longest edge.
	var animated bytes.Buffer
	gif.EncodeAll(&animated, &gif.GIF{Image: []*image.Paletted{image.NewPaletted(image.Rect(0, 0, 1200, 2400), color.Palette{color.Black, color.White})},
		Delay: []int{0}})
	var gifPoster ArtworkPicture
	if w := sh.uploadPoster(sh.owner, heat, animated.Bytes()); w.Code != 201 || jsonInto(w, &gifPoster) != nil || gifPoster.Width != 960 || gifPoster.Height != 1920 {
		t.Fatalf("a large GIF upload: %d %s", w.Code, w.Body)
	}
	if got := sh.posters(heat); got[0].ID != gifPoster.ID || got[0].Source != "upload" {
		t.Fatalf("after the GIF upload: %+v", got)
	}

	if w := sh.uploadPoster(sh.limitedAdmin, heat, picture.Bytes()); w.Code != http.StatusNotFound {
		t.Fatalf("an admin limited to 13 and under uploaded to an R-rated film: %d", w.Code)
	}
}

func (sh *shelf) detail(id string) Item {
	sh.t.Helper()
	var item Item
	sh.do("GET", "/v1/items/"+id, nil, &item, 200)
	return item
}

// Undo of an older choice of a poster leaves a poster chosen since as the one choice.
func TestUndoOfAnOlderPictureChoiceKeepsALaterOne(t *testing.T) {
	t.Parallel()
	sh := newShelf(t, "Heat (1995).mkv")
	var films ItemPage
	sh.do("GET", "/v1/items?kind=movie&library="+sh.library, nil, &films, 200)
	heat := films.Items[0].ID
	var found Page[ArtworkPicture]
	sh.do("POST", "/v1/admin/items/"+heat+"/artwork/find?role=poster", nil, &found, 200)
	first, second := found.Items[0].ID, found.Items[1].ID
	sh.do("PUT", "/v1/admin/items/"+heat+"/artwork/poster", ArtworkChoice{ImageID: first}, nil, 200)
	sh.do("PUT", "/v1/admin/items/"+heat+"/artwork/poster", ArtworkChoice{ImageID: second}, nil, 200)
	var picture bytes.Buffer
	png.Encode(&picture, image.NewRGBA(image.Rect(0, 0, 30, 45)))
	if w := sh.uploadPoster(sh.owner, heat, picture.Bytes()); w.Code != 201 {
		t.Fatalf("upload answered %d: %s", w.Code, w.Body)
	}
	var history Page[MetadataHistoryEntry]
	sh.do("GET", "/v1/admin/items/"+heat+"/metadata/history", nil, &history, 200)
	sh.do("POST", "/v1/admin/items/"+heat+"/metadata/history/"+history.Items[1].ID+"/undo", nil, nil, 200) // the second choice
	locked := 0
	for _, p := range sh.posters(heat) {
		if p.Locked {
			locked++
		}
	}
	if got := sh.posters(heat); locked != 1 || got[0].Source != "upload" || !got[0].Locked {
		t.Fatalf("after undoing an older choice, %d posters are chosen: %+v", locked, got)
	}
}

// A library's lookup or refresh starts its picture pass by itself: the film's details come
// first, and its pictures fill in after without anyone asking.
func TestPicturesFillInAfterTheDetails(t *testing.T) {
	t.Parallel()
	sh := newShelf(t, "Heat (1995).mkv")
	var films ItemPage
	sh.do("GET", "/v1/items?kind=movie&library="+sh.library, nil, &films, 200)
	heat := films.Items[0].ID
	if item := sh.detail(heat); item.Title != "Heat" || len(item.Images) != 1 || !sh.s.isFallbackAddress(item.Images["poster"]) {
		t.Fatalf("after the lookup: %q with pictures %v; want details and only a fallback poster yet", item.Title, item.Images)
	}
	if job := sh.startJob(JobStart{Kind: "refresh_library", Target: JobTarget{Library: sh.library}}); job.State != "done" {
		t.Fatalf("refresh: %+v", job)
	}
	// The pass stores the film's pictures one at a time, the poster first: wait for all three,
	// not the first, before reading them.
	var item Item
	for range 500 {
		if item = sh.detail(heat); item.Images["poster"] != "" && !sh.s.isFallbackAddress(item.Images["poster"]) && item.Images["backdrop"] != "" && item.Images["logo"] != "" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if item.Images["poster"] == "" || sh.s.isFallbackAddress(item.Images["poster"]) || item.Images["backdrop"] == "" || item.Images["logo"] == "" {
		t.Fatalf("the picture pass did not fill in the film's pictures: %v", item.Images)
	}
}

// Re-fetch chosen downloads the provider's picture in use again, keeping it chosen; a picture
// that is not the provider's has nothing to fetch again (definition area 4, section 3).
func TestRefetchChosenDownloadsTheProvidersPictureAgain(t *testing.T) {
	t.Parallel()
	sh := newShelf(t, "Heat (1995).mkv")
	var films ItemPage
	sh.do("GET", "/v1/items?kind=movie&library="+sh.library, nil, &films, 200)
	heat := films.Items[0].ID
	library, err := sh.s.db.LibraryID(context.Background(), sh.library)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sh.s.metadata.FetchPictures(context.Background(), library, 100); err != nil {
		t.Fatal(err)
	}
	asked := sh.tmdb.PictureRequests.Load()
	var page Page[ArtworkPicture]
	sh.do("POST", "/v1/admin/items/"+heat+"/artwork/refetch?role=poster", nil, &page, 200)
	if sh.tmdb.PictureRequests.Load() != asked+1 || len(page.Items) != 1 || !page.Items[0].Selected || page.Items[0].Source != "provider" {
		t.Fatalf("Re-fetch asked the provider %d times; posters %+v", sh.tmdb.PictureRequests.Load()-asked, page.Items)
	}
	sh.tmdb.PicturesDown.Store(true)
	sh.do("POST", "/v1/admin/items/"+heat+"/artwork/refetch?role=poster", nil, nil, 502)
	sh.tmdb.PicturesDown.Store(false)
	var picture bytes.Buffer
	png.Encode(&picture, image.NewRGBA(image.Rect(0, 0, 30, 45)))
	if w := sh.uploadPoster(sh.owner, heat, picture.Bytes()); w.Code != 201 {
		t.Fatalf("upload answered %d", w.Code)
	}
	sh.do("POST", "/v1/admin/items/"+heat+"/artwork/refetch?role=poster", nil, nil, 409)
}

// Make from the video is for an episode only, and says so plainly when the server cannot read
// video (the frame itself is mediaanalysis.MakeEpisodeThumbnail's, tested there).
func TestMakeFromTheVideoIsForAnEpisode(t *testing.T) {
	t.Parallel()
	sh := shelfOf(t, db.LibraryShows, "Breaking Bad/Season 01/Breaking Bad - S01E01.mkv")
	var episodes ItemPage
	sh.do("GET", "/v1/items?kind=episode&library="+sh.library, nil, &episodes, 200)
	var shows ItemPage
	sh.do("GET", "/v1/items?kind=show&library="+sh.library, nil, &shows, 200)
	sh.do("POST", "/v1/admin/items/"+shows.Items[0].ID+"/artwork/make", nil, nil, 409)
	if w := call(t, sh.s, "POST", "/v1/admin/items/"+episodes.Items[0].ID+"/artwork/make", sh.owner, nil, nil); w.Code != 503 || refusalCode(w) != "no_decoder" {
		t.Fatalf("Make from the video on a server with no decoder answered %d %s", w.Code, w.Body)
	}
}

// The daily sweep of unused pictures takes only what nothing names: never a title's picture, a
// collection's, a profile's or one an upload has just stored and not yet recorded. Elsewhere: a
// channel's logo (TestPresetsFixedTimesAndALogo), a History entry's upload (TestArtwork) and
// scrub sheets (TestScrubPreviewsAreMadeInBackgroundAndRestricted).
func TestTheSweepKeepsEveryPictureInUse(t *testing.T) {
	t.Parallel()
	sh := newShelf(t, "Heat (1995).mkv")
	ctx := context.Background()
	picture := func(width int) []byte {
		var b bytes.Buffer
		png.Encode(&b, image.NewRGBA(image.Rect(0, 0, width, 40)))
		return b.Bytes()
	}
	heat := get[ItemPage](t, sh.s, sh.owner, "/v1/items?kind=movie&library="+sh.library).Items[0].ID
	var collection Item
	sh.do("POST", "/v1/admin/libraries/"+sh.library+"/collections", CollectionCreate{Title: "Favourites", ItemIDs: []string{heat}}, &collection, 200)
	var uploaded []string
	for n, id := range []string{heat, collection.ID} {
		var p ArtworkPicture
		if w := sh.uploadPoster(sh.owner, id, picture(30+n)); w.Code != 201 || jsonInto(w, &p) != nil {
			t.Fatalf("uploading a poster answered %d %s", w.Code, w.Body)
		}
		uploaded = append(uploaded, p.URL)
	}
	profile := "/v1/profiles/" + get[Page[Profile]](t, sh.s, sh.owner, "/v1/profiles").Items[0].ID
	var withPicture Profile
	if w := sendPicture(sh.s, sh.owner, profile+"/avatar", picture(50)); w.Code != 200 || jsonInto(w, &withPicture) != nil {
		t.Fatalf("uploading a profile picture answered %d %s", w.Code, w.Body)
	}
	// One picture nothing names, so the sweep is seen to take something. Then everything stored
	// so far is made two hours old, past the hour a just-stored picture is kept.
	unused, err := sh.s.artwork.Hash(picture(60))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := sh.s.artwork.PutSized(unused, picture(60), artwork.Artwork); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	filepath.WalkDir(filepath.Join(sh.s.dataDir, "artwork"), func(path string, e fs.DirEntry, err error) error {
		if err == nil && !e.IsDir() {
			err = os.Chtimes(path, old, old)
		}
		return err
	})
	// An upload in flight: stored a moment before the row that will name it is written.
	inFlight, err := sh.s.artwork.Hash(picture(70))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := sh.s.artwork.PutSized(inFlight, picture(70), artwork.Artwork); err != nil {
		t.Fatal(err)
	}

	if removed, err := sh.s.SweepPictures(ctx); err != nil || removed != 1 {
		t.Fatalf("the sweep removed %d (%v), want only the picture nothing names", removed, err)
	}
	for _, address := range append(uploaded, "/v1/images/"+inFlight) {
		if w := call(t, sh.s, "GET", address, "", nil, nil); w.Code != 200 {
			t.Errorf("%s answered %d after the sweep", address, w.Code)
		}
	}
	if w := call(t, sh.s, "GET", withPicture.Avatar, sh.owner, nil, nil); w.Code != 200 {
		t.Errorf("the profile picture answered %d after the sweep", w.Code)
	}
	if w := call(t, sh.s, "GET", "/v1/images/"+unused, "", nil, nil); w.Code != 404 {
		t.Errorf("the unused picture answered %d after the sweep", w.Code)
	}
}
