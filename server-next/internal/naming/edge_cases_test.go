package naming

import (
	"reflect"
	"testing"
)

func TestYearInTitleMultiYearAndEditionTagEdgeCases(t *testing.T) {
	// Future year in title (Blade Runner 2049) must not become the release year.
	r := Read("Blade.Runner.2049.1080p.BluRay.mkv", "movie")
	if title, year := r.PreferredTitle(); title != "Blade Runner 2049" || year != 0 {
		t.Fatalf("Blade.Runner.2049.1080p.BluRay.mkv = (%q, %d), want (Blade Runner 2049, 0)", title, year)
	}

	// Mid-title year followed by title words and actual release year must keep the real release year.
	r = Read("The.1999.Experiment.2020.1080p.BluRay.mkv", "movie")
	if title, year := r.PreferredTitle(); title != "The 1999 Experiment" || year != 2020 {
		t.Fatalf("The.1999.Experiment.2020 = (%q, %d), want (The 1999 Experiment, 2020)", title, year)
	}

	// Year or release token inside {edition-...} must not corrupt title, year, or version.
	r = Read("Movie {edition-1997 Cut} 1080p.mkv", "movie")
	if title, year := r.PreferredTitle(); title != "Movie" || year != 0 {
		t.Fatalf("Movie {edition-1997 Cut} = (%q, %d), want (Movie, 0)", title, year)
	}
	if len(r.Editions) != 1 || r.Editions[0].Value != "1997 Cut" {
		t.Fatalf("editions = %+v, want [1997 Cut]", r.Editions)
	}

	r = Read("Movie (2000) {edition-4K Remaster}.mkv", "movie")
	if title, year := r.PreferredTitle(); title != "Movie" || year != 2000 {
		t.Fatalf("Movie (2000) {edition-4K Remaster} = (%q, %d), want (Movie, 2000)", title, year)
	}
	if len(r.Editions) != 1 || r.Editions[0].Value != "4K Remaster" {
		t.Fatalf("editions = %+v, want [4K Remaster]", r.Editions)
	}
	if len(r.Versions) != 0 {
		t.Fatalf("4K inside {edition-...} leaked into Versions: %+v", r.Versions)
	}

	// Part suffix followed by {edition-...} still stacks as Part 1.
	r = Read("Movie (2003)/Movie (2003) - Part 1 {edition-Director's Cut}.mkv", "movie")
	if title, year := r.PreferredTitle(); title != "Movie" || year != 2003 {
		t.Fatalf("title/year = (%q, %d)", title, year)
	}
	if len(r.Parts) != 1 || r.Parts[0].Value != 1 {
		t.Fatalf("Parts = %+v, want [1]", r.Parts)
	}
	if len(r.Editions) != 1 || r.Editions[0].Value != "Director's Cut" {
		t.Fatalf("Editions = %+v, want [Director's Cut]", r.Editions)
	}
}

func TestDoubleEpisodesVersionSuffixAndAnimeResolutionNumbers(t *testing.T) {
	// Same-season double/triple episode syntax S01E01-S01E02 and S01E01 - S01E02.
	for _, tc := range []struct {
		path    string
		wantEps []int
		wantTit string
	}{
		{"Show/Season 01/Show - S01E01-S01E02.mkv", []int{1, 2}, ""},
		{"Show/Season 01/Show - S01E01 - S01E02 - Pilot Parts 1 and 2.mkv", []int{1, 2}, "Pilot Parts 1 and 2"},
		{"Show/Season 01/Show - S01E01-S01E03.mkv", []int{1, 2, 3}, ""},
		{"Show/Season 01/Show - S01E01 S01E02.mkv", []int{1, 2}, ""},
	} {
		r := Read(tc.path, "tv")
		if len(r.Diagnostics) != 0 {
			t.Errorf("%s: unexpected diagnostics %v", tc.path, r.Diagnostics)
		}
		if len(r.Seasons) == 0 || r.Seasons[0].Value != 1 {
			t.Errorf("%s: seasons = %+v, want 1", tc.path, r.Seasons)
		}
		if len(r.Episodes) != 1 || !reflect.DeepEqual(r.Episodes[0].Value, tc.wantEps) {
			t.Errorf("%s: episodes = %+v, want %v", tc.path, r.Episodes, tc.wantEps)
		}
		gotTitle := ""
		if len(r.EpisodeTitles) > 0 {
			gotTitle = r.EpisodeTitles[0].Value
		}
		if gotTitle != tc.wantTit {
			t.Errorf("%s: episode title = %q, want %q", tc.path, gotTitle, tc.wantTit)
		}
	}

	// Conflicting seasons still emit conflicting_episode_markers.
	conflict := Read("Show S01E01-S02E02.mkv", "tv")
	if len(conflict.Diagnostics) == 0 || len(conflict.Episodes) != 0 {
		t.Fatalf("cross-season markers should conflict: %+v", conflict)
	}

	// Seasonal marker with release version suffix S01E01v2.
	ver := Read("Show/Season 01/Show - S01E01v2 [1080p].mkv", "tv")
	if len(ver.Seasons) == 0 || ver.Seasons[0].Value != 1 || len(ver.Episodes) != 1 || !reflect.DeepEqual(ver.Episodes[0].Value, []int{1}) {
		t.Fatalf("S01E01v2 misparsed: seasons=%+v episodes=%+v", ver.Seasons, ver.Episodes)
	}
	if len(ver.Versions) == 0 || ver.Versions[0].Value != "v2" {
		t.Fatalf("S01E01v2 version = %+v, want v2", ver.Versions)
	}

	// Long-running anime episodes numbered 480, 720, 1080 with parenthesized resolution.
	for _, tc := range []struct {
		path string
		kind string
		want int
	}{
		{"One Piece/[SubsPlease] One Piece - 1080 (1080p) [ABCD1234].mkv", "tv", 1080},
		{"One Piece/[SubsPlease] One Piece - 1080 (1080p) [ABCD1234].mkv", "anime", 1080},
		{"One Piece/One Piece - 720 (1080p).mkv", "anime", 720},
		{"Detective Conan/Detective Conan - 480.mkv", "anime", 480},
	} {
		r := Read(tc.path, tc.kind)
		if len(r.AbsoluteNumbers) != 1 || r.AbsoluteNumbers[0].Value != tc.want {
			t.Errorf("%s (%s): AbsoluteNumbers = %+v, want [%d]", tc.path, tc.kind, r.AbsoluteNumbers, tc.want)
		}
	}

	// 3-digit multiples of 100 in TV must not produce Season N Episode 0.
	hundred := Read("Show/Show - 100.mkv", "tv")
	if len(hundred.Episodes) != 0 {
		t.Fatalf("Show - 100.mkv produced seasonal episode (would be S01E00): seasons=%+v episodes=%+v", hundred.Seasons, hundred.Episodes)
	}
	if len(hundred.AbsoluteNumbers) != 1 || hundred.AbsoluteNumbers[0].Value != 100 {
		t.Fatalf("Show - 100.mkv AbsoluteNumbers = %+v, want [100]", hundred.AbsoluteNumbers)
	}
}
