package naming

import (
	"fmt"
	"math/rand/v2"
	"reflect"
	"strings"
	"testing"
	"time"

	"golang.org/x/text/unicode/norm"
)

func normalizeReadingNFC(r Reading) Reading {
	normStr := func(in []Evidence[string]) []Evidence[string] {
		if len(in) == 0 {
			return nil
		}
		out := make([]Evidence[string], len(in))
		for i, e := range in {
			e.Path = norm.NFC.String(e.Path)
			e.Value = norm.NFC.String(e.Value)
			out[i] = e
		}
		return out
	}
	normInt := func(in []Evidence[int]) []Evidence[int] {
		if len(in) == 0 {
			return nil
		}
		out := make([]Evidence[int], len(in))
		for i, e := range in {
			e.Path = norm.NFC.String(e.Path)
			out[i] = e
		}
		return out
	}
	r.Titles = normStr(r.Titles)
	r.Years = normInt(r.Years)
	r.Seasons = normInt(r.Seasons)
	if len(r.Episodes) > 0 {
		out := make([]Evidence[[]int], len(r.Episodes))
		for i, e := range r.Episodes {
			e.Path = norm.NFC.String(e.Path)
			out[i] = e
		}
		r.Episodes = out
	}
	r.EpisodeTitles = normStr(r.EpisodeTitles)
	r.AbsoluteNumbers = normInt(r.AbsoluteNumbers)
	r.DecimalEpisodes = normStr(r.DecimalEpisodes)
	r.AirDates = normStr(r.AirDates)
	r.Parts = normInt(r.Parts)
	r.Editions = normStr(r.Editions)
	r.Versions = normStr(r.Versions)
	if len(r.ProviderIDs) > 0 {
		out := make([]Evidence[ProviderID], len(r.ProviderIDs))
		for i, e := range r.ProviderIDs {
			e.Path = norm.NFC.String(e.Path)
			out[i] = e
		}
		r.ProviderIDs = out
	}
	if len(r.Extras) > 0 {
		out := make([]Evidence[Extra], len(r.Extras))
		for i, e := range r.Extras {
			e.Path = norm.NFC.String(e.Path)
			e.Value.ParentPath = norm.NFC.String(e.Value.ParentPath)
			out[i] = e
		}
		r.Extras = out
	}
	if len(r.Discs) > 0 {
		out := make([]Evidence[Disc], len(r.Discs))
		for i, e := range r.Discs {
			e.Path = norm.NFC.String(e.Path)
			e.Value.ParentPath = norm.NFC.String(e.Value.ParentPath)
			out[i] = e
		}
		r.Discs = out
	}
	r.TrackNumbers = normInt(r.TrackNumbers)
	r.DiscNumbers = normInt(r.DiscNumbers)
	r.Artists = normStr(r.Artists)
	r.Albums = normStr(r.Albums)
	return r
}

func assertEmptyEvidence(t testing.TB, p, kind string, r Reading) {
	t.Helper()
	if len(r.Titles)+len(r.Years)+len(r.Seasons)+len(r.Episodes)+len(r.EpisodeTitles)+
		len(r.AbsoluteNumbers)+len(r.DecimalEpisodes)+len(r.AirDates)+len(r.Parts)+
		len(r.Editions)+len(r.Versions)+len(r.ProviderIDs)+len(r.Extras)+len(r.Discs)+
		len(r.TrackNumbers)+len(r.DiscNumbers)+len(r.Artists)+len(r.Albums) != 0 {
		t.Fatalf("unsafe path %q (%s) produced non-empty evidence: %+v", p, kind, r)
	}
}

func assertReadingInvariants(t testing.TB, p, kind string, r Reading) {
	t.Helper()

	for _, e := range r.Episodes {
		if len(e.Value) == 0 || len(e.Value) > MaxEpisodeLinks {
			t.Fatalf("path %q (%s) episode count %d out of [1,%d]", p, kind, len(e.Value), MaxEpisodeLinks)
		}
		for i, ep := range e.Value {
			if ep < 0 {
				t.Fatalf("path %q (%s) negative episode %d in %v", p, kind, ep, e.Value)
			}
			if i > 0 && ep <= e.Value[i-1] {
				t.Fatalf("path %q (%s) non-ascending episodes %v", p, kind, e.Value)
			}
		}
		if e.Confidence <= 0 || e.Confidence > 1 || e.Path == "" {
			t.Fatalf("path %q (%s) invalid episode evidence metadata: %+v", p, kind, e)
		}
	}

	for _, e := range r.AirDates {
		dt, err := time.Parse("2006-01-02", e.Value)
		if err != nil || dt.Format("2006-01-02") != e.Value || dt.Year() < 1900 {
			t.Fatalf("path %q (%s) emitted invalid calendar air date %q (err=%v)", p, kind, e.Value, err)
		}
	}

	for _, e := range r.Titles {
		if e.Confidence <= 0 || e.Confidence > 1 || e.Path == "" || e.Value == "" {
			t.Fatalf("path %q (%s) invalid title evidence: %+v", p, kind, e)
		}
	}
	for _, e := range r.Years {
		if e.Value < 1800 || e.Value > 2099 || e.Confidence <= 0 || e.Confidence > 1 {
			t.Fatalf("path %q (%s) invalid year evidence: %+v", p, kind, e)
		}
	}
	for _, e := range r.Parts {
		if e.Value <= 0 {
			t.Fatalf("path %q (%s) non-positive part %+v", p, kind, e)
		}
	}

	// PreferredTitle must never panic.
	_, _ = r.PreferredTitle()
}

type mediaPathGrammar struct {
	rng *rand.Rand
}

var (
	grammarTitles = []string{
		"Blade Runner 2049",
		"Café Society",
		"Amélie",
		"Naïve Melody",
		"Übermensch",
		"Pokémon",
		"千と千尋の神隠し",
		"進撃の巨人",
		"가을 동화",
		"ドラゴンボールZ",
		"8-Bit Christmas",
		"The Final Cut",
		"Extended Family",
		"Space 1999",
		"Björk Live",
		"Señorita",
		"Ångström",
	}
	grammarYears = []string{
		"", " (1984)", " (2017)", " (2024)", " [2019]", " 2021", " 2049", " (1999-2004)",
	}
	grammarEditions = []string{
		"",
		" {edition-Director's Cut}",
		" Extended Cut",
		" Unrated",
		" Remastered",
		" Theatrical Edition",
		" Special Edition",
		" Final Cut",
	}
	grammarCodecs = []string{
		"",
		" 1080p BluRay x264",
		" 2160p WEB-DL H.265 HDR10+",
		" 4K Remux HEVC Atmos",
		" 720p HDTV AAC 10-bit",
		" 1920x1080 Dual Audio",
		" [DEADBEEF]",
		" DD5.1 x265",
	}
	grammarProviders = []string{
		"", " {tmdb-12345}", " [imdb-tt1234567]", " {tvdb-98765}", " [anilist-5114]",
	}
	grammarSeasonFolders = []string{
		"Season 1", "Season 02", "Staffel 3", "Saison 04", "Specials", "Season 1 (2020)",
	}
	grammarEpisodes = []string{
		"S01E01",
		"S01E00",
		"S02E03-E06",
		"S01E01-S01E04",
		"S01E02E03E04",
		"S03E01-E12", // exceeds MaxEpisodeLinks -> diagnostic
		"S01E05E02",  // conflicting order -> diagnostic
		"S01E01 S02E02",
		"1x02-x04",
		"02x03 - x04 - x08",
		"S01E12.5",
		"S01E12.5.1.AAC",
		"S01E04v2",
		"2024-02-29", // valid leap date
		"2023-02-29", // invalid calendar date -> diagnostic
		"2022-13-45", // invalid calendar date -> diagnostic
		"31-04-2021", // invalid calendar date -> diagnostic
		"15-08-2020", // valid day-first date
	}
	grammarExts      = []string{".mkv", ".mp4", ".avi", ".m4v"}
	grammarAudioExts = []string{".flac", ".mp3", ".m4a", ".opus"}
)

func (g *mediaPathGrammar) pick(list []string) string {
	return list[g.rng.IntN(len(list))]
}

func (g *mediaPathGrammar) next(kind string) string {
	title := g.pick(grammarTitles)
	year := g.pick(grammarYears)
	ed := g.pick(grammarEditions)
	codec := g.pick(grammarCodecs)
	prov := g.pick(grammarProviders)
	sep := " "
	if g.rng.IntN(4) == 0 {
		sep = "."
	}

	switch kind {
	case "movie":
		part := ""
		if g.rng.IntN(5) == 0 {
			part = fmt.Sprintf(" - Part %d", 1+g.rng.IntN(4))
		}
		dir := title + year + prov
		file := strings.ReplaceAll(title+year+ed+codec+part, " ", sep) + g.pick(grammarExts)
		if g.rng.IntN(3) == 0 {
			return file
		}
		return dir + "/" + file

	case "tv":
		seasonDir := g.pick(grammarSeasonFolders)
		ep := g.pick(grammarEpisodes)
		epTitle := ""
		if g.rng.IntN(2) == 0 {
			epTitle = " - " + g.pick(grammarTitles)
		}
		file := title + " - " + ep + epTitle + codec + g.pick(grammarExts)
		if g.rng.IntN(4) == 0 {
			return title + year + "/" + file
		}
		return title + year + prov + "/" + seasonDir + "/" + file

	case "anime":
		if g.rng.IntN(2) == 0 {
			epNum := []string{"01", "12.5", "104", "480", "720", "1080", "12v2"}[g.rng.IntN(7)]
			file := "[SubGroup] " + title + " - " + epNum + codec + g.pick(grammarExts)
			return title + "/" + file
		}
		ep := g.pick(grammarEpisodes)
		return title + "/" + g.pick(grammarSeasonFolders) + "/" + title + " " + ep + codec + g.pick(grammarExts)

	case "music":
		artist := g.pick(grammarTitles)
		album := g.pick(grammarTitles) + year
		track := fmt.Sprintf("%02d - %s", 1+g.rng.IntN(20), g.pick(grammarTitles))
		if g.rng.IntN(3) == 0 {
			track = fmt.Sprintf("%d-%02d %s", 1+g.rng.IntN(3), 1+g.rng.IntN(15), g.pick(grammarTitles))
		}
		ext := g.pick(grammarAudioExts)
		if g.rng.IntN(2) == 0 {
			return artist + "/" + album + "/Disc " + fmt.Sprintf("%d", 1+g.rng.IntN(3)) + "/" + track + ext
		}
		return artist + "/" + album + "/" + track + ext

	default:
		return title + year + g.pick(grammarExts)
	}
}

func mixSlashes(rng *rand.Rand, p string) string {
	var b strings.Builder
	b.Grow(len(p))
	for i := 0; i < len(p); i++ {
		if p[i] == '/' && rng.IntN(2) == 0 {
			b.WriteByte('\\')
		} else {
			b.WriteByte(p[i])
		}
	}
	return b.String()
}

func TestNamingGrammarProperties(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x4a3149, 0x900d5eed))
	gen := &mediaPathGrammar{rng: rng}
	kinds := []string{"movie", "tv", "anime", "music"}

	for _, kind := range kinds {
		for iter := range 120 {
			p := gen.next(kind)
			r := Read(p, kind)
			assertReadingInvariants(t, p, kind, r)

			// 1. Determinism.
			r2 := Read(p, kind)
			if !reflect.DeepEqual(r, r2) {
				t.Fatalf("kind=%s iter=%d non-deterministic Read(%q)", kind, iter, p)
			}

			// 2. Cross-OS slash equivalence (/ vs \ and mixed separators).
			winPath := strings.ReplaceAll(p, "/", `\`)
			rWin := Read(winPath, kind)
			if !reflect.DeepEqual(r, rWin) {
				t.Fatalf("kind=%s slash mismatch:\n  posix=%q -> %+v\n  win  =%q -> %+v",
					kind, p, r, winPath, rWin)
			}
			mixed := mixSlashes(rng, p)
			if rMix := Read(mixed, kind); !reflect.DeepEqual(r, rMix) {
				t.Fatalf("kind=%s mixed-slash mismatch:\n  posix=%q\n  mixed=%q", kind, p, mixed)
			}

			// 3. NFD/NFC Unicode equivalence on extracted evidence values and PreferredTitle.
			nfcPath := norm.NFC.String(p)
			nfdPath := norm.NFD.String(p)
			rNFC := Read(nfcPath, kind)
			rNFD := Read(nfdPath, kind)
			assertReadingInvariants(t, nfcPath, kind, rNFC)
			assertReadingInvariants(t, nfdPath, kind, rNFD)

			nfcTitle, nfcYear := rNFC.PreferredTitle()
			nfdTitle, nfdYear := rNFD.PreferredTitle()
			if nfcTitle != nfdTitle || nfcYear != nfdYear {
				t.Fatalf("kind=%s NFD/NFC PreferredTitle mismatch for %q:\n  NFC=(%q,%d)\n  NFD=(%q,%d)",
					kind, p, nfcTitle, nfcYear, nfdTitle, nfdYear)
			}
			if !reflect.DeepEqual(normalizeReadingNFC(rNFC), normalizeReadingNFC(rNFD)) {
				t.Fatalf("kind=%s NFD/NFC Reading mismatch for %q:\n  NFC=%+v\n  NFD=%+v",
					kind, p, normalizeReadingNFC(rNFC), normalizeReadingNFC(rNFD))
			}

			// 4. IgnorePath / IgnorePathWithSize slash equivalence and size monotonicity.
			if IgnorePath(p, false) != IgnorePath(winPath, false) {
				t.Fatalf("IgnorePath slash mismatch for %q", p)
			}
			smallIgn := IgnorePathWithSize(p, false, 1024)
			bigIgn := IgnorePathWithSize(p, false, SampleLimitBytes)
			if bigIgn && !smallIgn {
				t.Fatalf("IgnorePathWithSize violated monotonicity for %q", p)
			}
			if IgnorePathWithSize(p, false, 1024) != IgnorePathWithSize(winPath, false, 1024) {
				t.Fatalf("IgnorePathWithSize slash mismatch for %q", p)
			}
		}
	}
}

func TestNamingUnsafePathSafetyProperty(t *testing.T) {
	rng := rand.New(rand.NewPCG(0xbad9a74, 0x1337))
	kinds := []string{"movie", "tv", "anime", "music"}

	unsafePaths := []string{
		".",
		"/",
		"..",
		"../Film (2020).mkv",
		`..\Film (2020).mkv`,
		"Show/../../etc/passwd",
		"a/b/../../../secret.mkv",
		"Film\x00(2020).mkv",
		"Dir/\x00/Show S01E01.mkv",
		strings.Repeat("a", MaxPathBytes+1),
		strings.Repeat("x/", MaxDepth) + "Film.mkv",
		strings.Repeat(`x\`, MaxDepth) + "Film.mkv",
	}

	// Add randomized traversal, NUL, depth, and byte-budget violations.
	for range 40 {
		prefix := strings.Repeat("../", 1+rng.IntN(4))
		unsafePaths = append(unsafePaths, prefix+grammarTitles[rng.IntN(len(grammarTitles))]+".mkv")
		mid := grammarTitles[rng.IntN(len(grammarTitles))]
		unsafePaths = append(unsafePaths, mid+"\x00"+grammarEpisodes[rng.IntN(len(grammarEpisodes))]+".mkv")
		unsafePaths = append(unsafePaths, strings.Repeat("d/", MaxDepth+rng.IntN(8))+"ep.mkv")
		unsafePaths = append(unsafePaths, strings.Repeat("z", MaxPathBytes+1+rng.IntN(256)))
	}

	for _, p := range unsafePaths {
		for _, kind := range kinds {
			r := Read(p, kind)
			if len(r.Diagnostics) == 0 {
				t.Fatalf("unsafe path %q (%s) produced zero diagnostics", p, kind)
			}
			assertEmptyEvidence(t, p, kind, r)
		}
		if d := DiscLayout(p); len(d) != 0 {
			t.Fatalf("unsafe path %q produced DiscLayout %+v", p, d)
		}
		if len(p) > MaxPathBytes || strings.IndexByte(p, 0) >= 0 || len(strings.Split(slash(p), "/")) > MaxDepth {
			if !IgnorePath(p, false) || !IgnorePathWithSize(p, false, SampleLimitBytes*2) {
				t.Fatalf("over-budget or NUL path %q was not ignored", p)
			}
		}
	}
}

func TestNamingIgnoreRulesAndSampleSizeProperties(t *testing.T) {
	// Sample size monotonicity across SampleLimitBytes boundary.
	samplePaths := []string{
		"Film (2020)/sample.mkv",
		"Film (2020)/Film.2020.sample.mkv",
		"Film (2020)/Sample/clip.mkv",
		`Film (2020)\Samples\preview.mp4`,
	}
	for _, p := range samplePaths {
		if !IgnorePathWithSize(p, false, 0) || !IgnorePathWithSize(p, false, SampleLimitBytes-1) {
			t.Fatalf("expected sample file %q < SampleLimitBytes to be ignored", p)
		}
		if IgnorePathWithSize(p, false, SampleLimitBytes) || IgnorePathWithSize(p, false, SampleLimitBytes+1) {
			t.Fatalf("expected file %q >= SampleLimitBytes to NOT be ignored", p)
		}
		if IgnorePathWithSize(p, false, -1) {
			t.Fatalf("expected unknown-size file %q (-1) to NOT be ignored", p)
		}
		if IgnorePathWithSize(p, true, 0) {
			t.Fatalf("expected directory %q to NOT be ignored by sample size", p)
		}
	}

	// ParseIgnore pattern budget + cross-OS slash equivalence on clean relative paths.
	var huge strings.Builder
	for i := range MaxIgnorePatterns + 64 {
		fmt.Fprintf(&huge, "pattern-%d-*.tmp\n", i)
	}
	rules, diags := ParseIgnore("Shows/Anime", huge.String(), true)
	if len(rules.patterns) > MaxIgnorePatterns {
		t.Fatalf("pattern count %d exceeded MaxIgnorePatterns %d", len(rules.patterns), MaxIgnorePatterns)
	}
	if len(diags) == 0 {
		t.Fatal("expected diagnostic when exceeding MaxIgnorePatterns")
	}

	rules2, _ := ParseIgnore("Shows/Anime", "*.nfo\nExtras/\nTemp/*.mkv\n", false)
	for _, rel := range []string{
		"Shows/Anime/info.nfo",
		"Shows/Anime/Extras/clip.mkv",
		"Shows/Anime/Temp/test.mkv",
		"Shows/Anime/Season 1/S01E01.mkv",
		"Other/info.nfo",
	} {
		win := strings.ReplaceAll(rel, "/", `\`)
		if rules2.Match(rel, false) != rules2.Match(win, false) {
			t.Fatalf("IgnoreRules.Match slash mismatch on %q", rel)
		}
	}
}

func FuzzNamingReadAllKinds(f *testing.F) {
	f.Add("Blade.Runner.2049.Directors.Cut.2017.1080p.mkv", uint8(0))
	f.Add("Café (2020)/Staffel 2/Cafe\u0301 - S02E01-E04.mkv", uint8(1))
	f.Add("[SubGroup] 進撃の巨人 - 1080v2 [DEADBEEF].mkv", uint8(2))
	f.Add("Björk/Homogenic (1997)/Disc 1/01 - Hunter.flac", uint8(3))
	f.Add("Show/2023-02-29.mkv", uint8(1))
	f.Add("../escape.mkv", uint8(0))
	f.Add("null\x00byte.mkv", uint8(1))

	kinds := []string{"movie", "tv", "anime", "music"}
	f.Fuzz(func(t *testing.T, raw string, kindIdx uint8) {
		kind := kinds[int(kindIdx)%len(kinds)]
		r := Read(raw, kind)
		assertReadingInvariants(t, raw, kind, r)

		// Slash equivalence whenever raw has no literal backslashes.
		if !strings.Contains(raw, `\`) {
			win := strings.ReplaceAll(raw, "/", `\`)
			if rWin := Read(win, kind); !reflect.DeepEqual(r, rWin) {
				t.Fatalf("slash mismatch on %q (%s)", raw, kind)
			}
		}

		// Over-budget or NUL inputs must always produce diagnostics and zero evidence.
		if len(raw) > MaxPathBytes || strings.IndexByte(raw, 0) >= 0 {
			if len(r.Diagnostics) == 0 {
				t.Fatalf("missing diagnostic for over-budget/NUL input")
			}
			assertEmptyEvidence(t, raw, kind, r)
		}
	})
}
