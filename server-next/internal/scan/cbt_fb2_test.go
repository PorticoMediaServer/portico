package scan_test

import (
	"archive/tar"
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"testing"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

func scanPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 24))
	for y := range 24 {
		for x := range 16 {
			img.Set(x, y, color.RGBA{R: 40, G: 90, B: 180, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestScanFB2BookAndCBTComic(t *testing.T) {
	t.Run("fb2 book metadata and cover scanned", func(t *testing.T) {
		f := newFixture(t, db.LibraryBooks)
		f.s.Pictures = pictures{}
		cover := base64.StdEncoding.EncodeToString(scanPNG(t))
		fb2 := fmt.Sprintf(`<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description><title-info>
    <author><first-name>Stanislaw</first-name><last-name>Lem</last-name></author>
    <book-title>Solaris</book-title>
    <annotation><p>A sentient ocean on a distant planet.</p></annotation>
    <date value="1961-01-01">1961</date>
    <coverpage><image l:href="#cover.png"/></coverpage>
    <lang>en</lang>
  </title-info></description>
  <body><section><title><p>The Arrival</p></title><p>Kris Kelvin descended toward the station.</p></section></body>
  <binary id="cover.png" content-type="image/png">%s</binary>
</FictionBook>`, cover)
		f.put("Stanislaw Lem/Solaris.fb2", []byte(fb2))
		f.scan()

		item := f.titles(db.KindBook)["Solaris"]
		if item.PublicID == "" {
			t.Fatal("Solaris.fb2 was not imported")
		}
		detail := f.detail(item.PublicID)
		if detail.Year != 1961 || len(detail.Credits) != 1 || detail.Credits[0].Name != "Stanislaw Lem" {
			t.Fatalf("fb2 detail = %+v", detail)
		}
		if pics, err := f.d.Pictures(ctx, item.PublicID, db.ImageCover); err != nil || len(pics) != 1 || pics[0].Source != db.ImageFromEmbedded {
			t.Fatalf("expected embedded cover from fb2: pics=%+v err=%v", pics, err)
		}
	})

	t.Run("cbt comic metadata and cover scanned while djvu skipped", func(t *testing.T) {
		f := newFixture(t, db.LibraryComics)
		f.s.Pictures = pictures{}
		var buf bytes.Buffer
		tw := tar.NewWriter(&buf)
		p := scanPNG(t)
		info := []byte(`<ComicInfo><Title>Issue Zero</Title><Series>Tar Heroes</Series><Number>1</Number><Writer>Alex Vance</Writer><Year>2022</Year></ComicInfo>`)
		for _, entry := range []struct {
			name string
			body []byte
		}{{"001.png", p}, {"ComicInfo.xml", info}} {
			if err := tw.WriteHeader(&tar.Header{Name: entry.name, Mode: 0o644, Size: int64(len(entry.body)), Typeflag: tar.TypeReg}); err != nil {
				t.Fatal(err)
			}
			if _, err := tw.Write(entry.body); err != nil {
				t.Fatal(err)
			}
		}
		tw.Close()

		f.put("Tar Heroes/Tar Heroes 001.cbt", buf.Bytes())
		f.write("Tar Heroes/Legacy.djvu")
		f.scan()

		series := f.titles(db.KindSeries)["Tar Heroes"]
		if series.PublicID == "" {
			t.Fatal("Tar Heroes comic series was not imported from .cbt")
		}
		if pics, err := f.d.Pictures(ctx, series.PublicID, db.ImageCover); err != nil || len(pics) != 1 || pics[0].Source != db.ImageFromEmbedded {
			t.Fatalf("expected embedded cover from cbt: pics=%+v err=%v", pics, err)
		}
		skipped, total, err := f.d.SkippedFiles(ctx, f.lib.ID, 0, 10)
		if err != nil || total != 1 || skipped[0].Problem != db.ProblemUnsupported {
			t.Fatalf("skipped = %d (%+v), err=%v; want 1 ProblemUnsupported (.djvu)", total, skipped, err)
		}
	})
}
