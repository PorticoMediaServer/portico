package audiotags

import (
	"strconv"
	"strings"
)

// id3Genres maps standard ID3v1 / Winamp genre numbers (0..191) to canonical names.
var id3Genres = [...]string{
	"Blues", "Classic Rock", "Country", "Dance", "Disco", "Funk", "Grunge", "Hip-Hop", "Jazz", "Metal",
	"New Age", "Oldies", "Other", "Pop", "R&B", "Rap", "Reggae", "Rock", "Techno", "Industrial",
	"Alternative", "Ska", "Death Metal", "Pranks", "Soundtrack", "Euro-Techno", "Ambient", "Trip-Hop", "Vocal", "Jazz+Funk",
	"Fusion", "Trance", "Classical", "Instrumental", "Acid", "House", "Game", "Sound Clip", "Gospel", "Noise",
	"AlternRock", "Bass", "Soul", "Punk", "Space", "Meditative", "Instrumental Pop", "Instrumental Rock", "Ethnic", "Gothic",
	"Darkwave", "Techno-Industrial", "Electronic", "Pop-Folk", "Eurodance", "Dream", "Southern Rock", "Comedy", "Cult", "Gangsta",
	"Top 40", "Christian Rap", "Pop/Funk", "Jungle", "Native American", "Cabaret", "New Wave", "Psychedelic", "Rave", "Showtunes",
	"Trailer", "Lo-Fi", "Tribal", "Acid Punk", "Acid Jazz", "Polka", "Retro", "Musical", "Rock & Roll", "Hard Rock",
	"Folk", "Folk-Rock", "National Folk", "Swing", "Fast Fusion", "Bebop", "Latin", "Revival", "Celtic", "Bluegrass",
	"Avantgarde", "Gothic Rock", "Progressive Rock", "Psychedelic Rock", "Symphonic Rock", "Slow Rock", "Big Band", "Chorus", "Easy Listening", "Acoustic",
	"Humour", "Speech", "Chanson", "Opera", "Chamber Music", "Sonata", "Symphony", "Booty Bass", "Primus", "Porn Groove",
	"Satire", "Slow Jam", "Club", "Tango", "Samba", "Folklore", "Ballad", "Power Ballad", "Rhythmic Soul", "Freestyle",
	"Duet", "Punk Rock", "Drum Solo", "A capella", "Euro-House", "Dance Hall", "Goa", "Drum & Bass", "Club-House", "Hardcore Techno",
	"Terror", "Indie", "BritPop", "Negerpunk", "Polsk Punk", "Beat", "Christian Gangsta Rap", "Heavy Metal", "Black Metal", "Crossover",
	"Contemporary Christian", "Christian Rock", "Merengue", "Salsa", "Thrash Metal", "Anime", "Jpop", "Synthpop", "Abstract", "Art Rock",
	"Baroque", "Bhangra", "Big Beat", "Breakbeat", "Chillout", "Downtempo", "Dub", "EBM", "Eclectic", "Electro",
	"Electroclash", "Emo", "Experimental", "Garage", "Global", "IDM", "Illbient", "Industro-Goth", "Jam Band", "Krautrock",
	"Leftfield", "Lounge", "Math Rock", "New Romantic", "Nu-Breakz", "Post-Punk", "Post-Rock", "Psytrance", "Shoegaze", "Space Rock",
	"Trop Rock", "World Music", "Neoclassical", "Audiobook", "Audio Theatre", "Neue Deutsche Welle", "Podcast", "Indie-Rock", "G-Funk", "Dubstep",
	"Garage Rock", "Psybient",
}

func id3GenreName(code string) (string, bool) {
	switch code {
	case "RX":
		return "Remix", true
	case "CR":
		return "Cover", true
	}
	n, err := strconv.Atoi(code)
	if err != nil || n < 0 || n >= len(id3Genres) {
		return "", false
	}
	return id3Genres[n], true
}

// parseGenres expands ID3v1/ID3v2 numeric genre codes such as "17", "(17)", "(0)(17)",
// or "(17)Alt Rock" into canonical genre names. Unknown pure numeric codes are omitted.
func parseGenres(v string) []string {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	// Plain numeric code (ID3v2.4 TCON or MP4 gnre).
	if isASCIIInt(v) {
		if name, ok := id3GenreName(v); ok {
			return []string{name}
		}
		return nil
	}
	if !strings.HasPrefix(v, "(") {
		return []string{v}
	}
	if strings.HasPrefix(v, "((") {
		return []string{v[1:]}
	}
	var out []string
	rest := v
	for strings.HasPrefix(rest, "(") {
		if strings.HasPrefix(rest, "((") {
			rest = rest[1:]
			break
		}
		end := strings.IndexByte(rest, ')')
		if end < 0 {
			break
		}
		token := rest[1:end]
		if !isASCIIInt(token) && token != "RX" && token != "CR" {
			break
		}
		if name, ok := id3GenreName(token); ok {
			dup := false
			for _, existing := range out {
				if strings.EqualFold(existing, name) {
					dup = true
					break
				}
			}
			if !dup {
				out = append(out, name)
			}
		}
		rest = strings.TrimSpace(rest[end+1:])
	}
	if rest != "" {
		duplicate := false
		for _, existing := range out {
			if strings.EqualFold(existing, rest) {
				duplicate = true
				break
			}
		}
		if !duplicate {
			out = append(out, rest)
		}
	}
	if len(out) == 0 && !strings.HasPrefix(v, "(") {
		return []string{v}
	}
	return out
}

func isASCIIInt(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
