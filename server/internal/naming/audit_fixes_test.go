package naming

import (
	"reflect"
	"testing"
)

func TestPartTokenReleaseOrderAndLetterSuffixes(t *testing.T) {
	cases := []struct {
		path    string
		title   string
		year    int
		part    int
		version string
	}{
		{"Film (2003)/Film (2003) - 1080p - Part 1.mkv", "Film", 2003, 1, "1080p"},
		{"Film (2003)/Film (2003) - 1080p - Part 2.mkv", "Film", 2003, 2, "1080p"},
		{"Film (2003)/Film (2003) - Part 1 - 1080p.mkv", "Film", 2003, 1, "1080p"},
		{"Film (2003)/Film (2003) - Part 2 - 1080p.mkv", "Film", 2003, 2, "1080p"},
		{"Film (2003)/Film (2003) cdA.mkv", "Film", 2003, 1, ""},
		{"Film (2003)/Film (2003) cdB.mkv", "Film", 2003, 2, ""},
		{"Film (2003)/Film (2003) - Part A.mkv", "Film", 2003, 1, ""},
		{"Film (2003)/Film (2003) - Part B.mkv", "Film", 2003, 2, ""},
	}
	for _, tc := range cases {
		r := Read(tc.path, "movie")
		title, year := r.PreferredTitle()
		if title != tc.title || year != tc.year {
			t.Errorf("%s: title/year = (%q, %d), want (%q, %d)", tc.path, title, year, tc.title, tc.year)
		}
		if len(r.Parts) == 0 || r.Parts[0].Value != tc.part {
			t.Errorf("%s: Parts = %+v, want %d", tc.path, r.Parts, tc.part)
		}
		gotVersion := ""
		if len(r.Versions) > 0 {
			gotVersion = r.Versions[0].Value
		}
		if gotVersion != tc.version {
			t.Errorf("%s: Version = %q, want %q", tc.path, gotVersion, tc.version)
		}
	}

	// Roman numeral "Part I" must not be misread as a letter-part stack index.
	roman := Read("The Godfather Part I (1972).mkv", "movie")
	if len(roman.Parts) != 0 {
		t.Fatalf("roman numeral misread as stack part: %+v", roman.Parts)
	}
}

func TestAnimeAbsoluteAndDecimalEpisodes(t *testing.T) {
	// Fansub absolute numbering in a TV library must not be misread as S01E04.
	r := Read("One Piece/[SubGroup] One Piece - 104 [1080p][DEADBEEF].mkv", "tv")
	if len(r.Seasons) != 0 || len(r.Episodes) != 0 {
		t.Fatalf("anime fansub misparsed as season/episode: seasons=%+v episodes=%+v", r.Seasons, r.Episodes)
	}
	if len(r.AbsoluteNumbers) != 1 || r.AbsoluteNumbers[0].Value != 104 {
		t.Fatalf("anime fansub absolute = %+v, want [104]", r.AbsoluteNumbers)
	}

	// Decimal episode 12.5 must not collide with episode 12.
	for _, tc := range []struct {
		path string
		kind string
	}{
		{"Show/Show - 12.5 [1080p].mkv", "anime"},
		{"Show/Show - 12.5 [1080p].mkv", "tv"},
		{"Show/Season 01/Show - S01E12.5.mkv", "tv"},
	} {
		dec := Read(tc.path, tc.kind)
		if len(dec.DecimalEpisodes) != 1 || dec.DecimalEpisodes[0].Value != "12.5" {
			t.Errorf("%s (%s): DecimalEpisodes = %+v, want [12.5]", tc.path, tc.kind, dec.DecimalEpisodes)
		}
		if len(dec.Episodes) != 0 {
			t.Errorf("%s (%s): unexpected integer Episodes = %+v (would collide with 12)", tc.path, tc.kind, dec.Episodes)
		}
		if len(dec.AbsoluteNumbers) != 0 {
			t.Errorf("%s (%s): unexpected integer AbsoluteNumbers = %+v", tc.path, tc.kind, dec.AbsoluteNumbers)
		}
	}

	// Regular integer episode still parses as episode 12.
	reg := Read("Show/Show - 12 [1080p].mkv", "anime")
	if len(reg.DecimalEpisodes) != 0 || !reflect.DeepEqual(valuesInt(reg.AbsoluteNumbers), []int{12}) {
		t.Fatalf("integer anime episode: abs=%+v dec=%+v", reg.AbsoluteNumbers, reg.DecimalEpisodes)
	}
}

func valuesInt(in []Evidence[int]) []int {
	out := make([]int, len(in))
	for i, e := range in {
		out[i] = e.Value
	}
	return out
}
