package db

import "testing"

func TestSameCanonicalTitle(t *testing.T) {
	t.Parallel()
	movie := func(id int64, title string, year int, ext map[string]string) canonicalIdentity {
		return canonicalIdentity{
			itemID:    id,
			kind:      KindMovie,
			normTitle: normalizeCanonicalTitle(title),
			year:      year,
			extIDs:    ext,
		}
	}
	show := func(id int64, title string, year int, ext map[string]string) canonicalIdentity {
		return canonicalIdentity{
			itemID:    id,
			kind:      KindShow,
			normTitle: normalizeCanonicalTitle(title),
			year:      year,
			extIDs:    ext,
		}
	}
	album := func(id int64, title string, year int, artist string, ext map[string]string) canonicalIdentity {
		return canonicalIdentity{
			itemID:    id,
			kind:      KindAlbum,
			normTitle: normalizeCanonicalTitle(title),
			year:      year,
			normRoot:  canonicalRootTitle(KindAlbum, artist),
			extIDs:    ext,
		}
	}

	cases := []struct {
		name string
		a, b canonicalIdentity
		want bool
	}{
		{
			name: "same tmdb id even with localized title",
			a:    movie(1, "Spirited Away", 2001, map[string]string{"tmdb": "129"}),
			b:    movie(2, "Sen to Chihiro no Kamikakushi", 2001, map[string]string{"tmdb": "129"}),
			want: true,
		},
		{
			name: "same tvdb id for show",
			a:    show(1, "Ted Lasso", 2020, map[string]string{"tvdb": "383203"}),
			b:    show(2, "Ted Lasso", 2020, map[string]string{"tvdb": "383203"}),
			want: true,
		},
		{
			name: "same imdb id via secondary provider",
			a:    movie(1, "Interstellar", 2014, map[string]string{"tmdb": "157336", "imdb": "tt0816692"}),
			b:    movie(2, "Interstellar (IMAX)", 2014, map[string]string{"imdb": "tt0816692"}),
			want: true,
		},
		{
			name: "same anilist id",
			a:    show(1, "Cowboy Bebop", 1998, map[string]string{"anilist": "1"}),
			b:    show(2, "Cowboy Bebop", 1998, map[string]string{"anilist": "1"}),
			want: true,
		},
		{
			name: "same musicbrainz id",
			a:    album(1, "Discovery", 2001, "Daft Punk", map[string]string{"musicbrainz": "mb-1"}),
			b:    album(2, "Discovery", 2001, "Daft Punk", map[string]string{"musicbrainz": "mb-1"}),
			want: true,
		},
		{
			name: "same tmdb id across different kinds stay distinct",
			a:    movie(1, "Fargo", 1996, map[string]string{"tmdb": "275"}),
			b:    show(2, "Fargo", 2014, map[string]string{"tmdb": "275"}),
			want: false,
		},
		{
			name: "conflicting external ids with same title and year stay distinct",
			a:    movie(1, "Home", 2020, map[string]string{"tmdb": "111"}),
			b:    movie(2, "Home", 2020, map[string]string{"tmdb": "222"}),
			want: false,
		},
		{
			name: "fallback same normalized title and year without external ids",
			a:    movie(1, "Schindler's List", 1993, nil),
			b:    movie(2, "  schindler’s   list ", 1993, nil),
			want: true,
		},
		{
			name: "fallback matches diacritics",
			a:    movie(1, "Amélie", 2001, nil),
			b:    movie(2, "Amelie", 2001, nil),
			want: true,
		},
		{
			name: "one matched and one unmatched with same title and year",
			a:    movie(1, "Interstellar", 2014, map[string]string{"tmdb": "157336"}),
			b:    movie(2, "Interstellar", 2014, nil),
			want: true,
		},
		{
			name: "different year remakes without external ids stay distinct",
			a:    movie(1, "Dune", 1984, nil),
			b:    movie(2, "Dune", 2021, nil),
			want: false,
		},
		{
			name: "different year remakes with external ids stay distinct",
			a:    movie(1, "Dune", 1984, map[string]string{"tmdb": "841"}),
			b:    movie(2, "Dune", 2021, map[string]string{"tmdb": "438631"}),
			want: false,
		},
		{
			name: "undated titles without external ids stay distinct",
			a:    movie(1, "Untitled Film", 0, nil),
			b:    movie(2, "Untitled Film", 0, nil),
			want: false,
		},
		{
			name: "albums with same title and year by different artists stay distinct",
			a:    album(1, "Greatest Hits", 2020, "Artist A", nil),
			b:    album(2, "Greatest Hits", 2020, "Artist B", nil),
			want: false,
		},
		{
			name: "albums with same title year and artist match",
			a:    album(1, "Greatest Hits", 2020, "Artist A", nil),
			b:    album(2, "Greatest Hits", 2020, "artist a", nil),
			want: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := sameCanonicalTitle(tc.a, tc.b); got != tc.want {
				t.Fatalf("sameCanonicalTitle(%+v, %+v) = %v, want %v", tc.a, tc.b, got, tc.want)
			}
			if got := sameCanonicalTitle(tc.b, tc.a); got != tc.want {
				t.Fatalf("symmetric sameCanonicalTitle(%+v, %+v) = %v, want %v", tc.b, tc.a, got, tc.want)
			}
		})
	}
}

func TestCanonicalSetTransitivityAndConflict(t *testing.T) {
	t.Parallel()
	s := newCanonicalSet()
	unmatched := canonicalIdentity{itemID: 1, kind: KindMovie, normTitle: "interstellar", year: 2014}
	matched := canonicalIdentity{itemID: 2, kind: KindMovie, normTitle: "interstellar", year: 2014, extIDs: map[string]string{"tmdb": "157336"}}
	localized := canonicalIdentity{itemID: 3, kind: KindMovie, normTitle: "interstellar imax", year: 2014, extIDs: map[string]string{"tmdb": "157336"}}
	remake := canonicalIdentity{itemID: 4, kind: KindMovie, normTitle: "interstellar", year: 2099}

	if !s.addIfNew(unmatched) {
		t.Fatal("first copy should be kept")
	}
	if s.addIfNew(matched) {
		t.Fatal("matched copy of same title+year should be skipped")
	}
	if s.addIfNew(localized) {
		t.Fatal("third copy sharing tmdb id should be skipped transitively")
	}
	if !s.addIfNew(remake) {
		t.Fatal("different-year title should stay distinct")
	}

	// Conflicting external IDs with same title+year must both be kept.
	s2 := newCanonicalSet()
	first := canonicalIdentity{itemID: 10, kind: KindMovie, normTitle: "home", year: 2020, extIDs: map[string]string{"tmdb": "111"}}
	second := canonicalIdentity{itemID: 11, kind: KindMovie, normTitle: "home", year: 2020, extIDs: map[string]string{"tmdb": "222"}}
	if !s2.addIfNew(first) || !s2.addIfNew(second) {
		t.Fatal("conflicting provider IDs with same title+year must both be kept")
	}
}
