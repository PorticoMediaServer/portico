package metadata_test

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/artwork"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// FetchPictures must persist the actual stored large-tier (width, height) returned by
// artwork.Store.PutSized into images.{width,height}, replacing NULL or unshrunk provider sizes.
func TestFetchPicturesPersistsStoredArtworkDimensions(t *testing.T) {
	f := newFixture(t, db.LibraryMovies, "The Matrix (1999).mkv")
	store := artwork.New(t.TempDir())
	f.s.Pictures = store

	// Serve a real 2400x1200 JPEG that shrinks to 1920x960 in the large tier.
	img := image.NewRGBA(image.Rect(0, 0, 2400, 1200))
	for y := 0; y < 1200; y += 8 {
		for x := 0; x < 2400; x += 8 {
			img.SetRGBA(x, y, color.RGBA{R: uint8(x), G: uint8(y), B: 180, A: 255})
		}
	}
	var jpg bytes.Buffer
	if err := jpeg.Encode(&jpg, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/jpeg")
		_, _ = w.Write(jpg.Bytes())
	}))
	defer srv.Close()

	// Record a provider backdrop with NULL/0 dimensions and a logo with oversized provider dimensions.
	items, err := f.d.Items(ctx, f.viewer, db.ItemQuery{Library: f.lib.PublicID, Kinds: []db.ItemKind{db.KindMovie}})
	if err != nil || len(items.Items) != 1 {
		t.Fatalf("items: %d %v", len(items.Items), err)
	}
	movie := items.Items[0]
	if err := f.d.AddProviderPictures(ctx, db.User, movie.ID, []db.NewPicture{
		{Role: db.ImageBackdrop, SourceURL: srv.URL + "/backdrop.jpg"},
		{Role: db.ImageLogo, SourceURL: srv.URL + "/logo.jpg", Width: 2400, Height: 1200},
	}); err != nil {
		t.Fatal(err)
	}

	stored, err := f.s.FetchPictures(ctx, f.lib.ID, 10)
	if err != nil || stored != 2 {
		t.Fatalf("FetchPictures = %d, %v; want 2", stored, err)
	}

	for _, role := range []db.ImageRole{db.ImageBackdrop, db.ImageLogo} {
		pics, err := f.d.Pictures(ctx, movie.PublicID, role)
		if err != nil || len(pics) != 1 {
			t.Fatalf("Pictures(%s): %d %v", role, len(pics), err)
		}
		if pics[0].Width != 1920 || pics[0].Height != 960 {
			t.Fatalf("Pictures(%s) persisted %dx%d, want stored large size 1920x960", role, pics[0].Width, pics[0].Height)
		}
	}
}
