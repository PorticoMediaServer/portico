package localmetadata

import (
	"testing"
)

func TestComicInfoExtendedFields(t *testing.T) {
	raw := []byte(`<?xml version="1.0" encoding="utf-8"?>
<ComicInfo>
  <Title>The Grand Spread</Title>
  <Series>Star Runners</Series>
  <Volume>3</Volume>
  <Number>12</Number>
  <Writer>Alice Writer</Writer>
  <Penciller>Bob Pencil, Carol Pencil</Penciller>
  <Inker>Dan Ink</Inker>
  <Colorist>Eve Color, Bob Pencil</Colorist>
  <StoryArc>Eclipse Saga</StoryArc>
  <AgeRating>Teen</AgeRating>
  <Manga>Yes</Manga>
  <Pages>
    <Page Image="0" Type="FrontCover"/>
    <Page Image="5" Type="DoublePage"/>
    <Page Image="2" DoublePage="true"/>
    <Page Image="5" Type="Story,DoublePage"/>
  </Pages>
</ComicInfo>`)
	got, err := ComicInfo(raw)
	if err != nil {
		t.Fatalf("ComicInfo: %v", err)
	}
	if got["volume"] != "3" {
		t.Fatalf("volume = %q, want 3", got["volume"])
	}
	if got["story_arc"] != "Eclipse Saga" {
		t.Fatalf("story_arc = %q", got["story_arc"])
	}
	if got["content_rating"] != "Teen" {
		t.Fatalf("content_rating = %q", got["content_rating"])
	}
	if got["direction"] != "rtl" {
		t.Fatalf("direction = %q, want rtl for Manga=Yes", got["direction"])
	}
	if got["double_pages"] != "2,5" {
		t.Fatalf("double_pages = %q, want 2,5", got["double_pages"])
	}
	if got["artist"] != "Bob Pencil; Carol Pencil; Dan Ink; Eve Color" {
		t.Fatalf("artist = %q", got["artist"])
	}
	if len(Names(got["pencillers"])) != 2 || len(Names(got["inkers"])) != 1 || len(Names(got["colorists"])) != 2 {
		t.Fatalf("credit lists: pencillers=%q inkers=%q colorists=%q", got["pencillers"], got["inkers"], got["colorists"])
	}
}
