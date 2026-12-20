package audiotags

import (
	"bytes"
	"encoding/binary"
	"reflect"
	"testing"
)

func TestGenreParsingID3AndMP4(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{"17", []string{"Rock"}},
		{"(17)", []string{"Rock"}},
		{"(0)(17)", []string{"Blues", "Rock"}},
		{"(17)Alt Rock", []string{"Rock", "Alt Rock"}},
		{"(RX)", []string{"Remix"}},
		{"(CR)", []string{"Cover"}},
		{"Synthwave", []string{"Synthwave"}},
		{"(17)(17)", []string{"Rock"}},
	}
	for _, tc := range cases {
		if got := parseGenres(tc.in); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("parseGenres(%q) = %#v, want %#v", tc.in, got, tc.want)
		}
	}

	// ID3v2 TCON with numeric code "(0)(17)"
	b := tag(frame("TCON", []byte("\x03(0)(17)"), 4), 4)
	got := Read(bytes.NewReader(b), int64(len(b)))
	if !reflect.DeepEqual(got.Values["genre"], []string{"Blues", "Rock"}) {
		t.Fatalf("ID3v2 TCON genres = %#v, want [Blues Rock]", got.Values["genre"])
	}

	// ID3v1 fallback genre byte (17 = Rock)
	v1 := make([]byte, 128)
	copy(v1[0:3], "TAG")
	copy(v1[3:33], "Track One")
	v1[127] = 17
	got = Read(bytes.NewReader(v1), int64(len(v1)))
	if !reflect.DeepEqual(got.Values["genre"], []string{"Rock"}) {
		t.Fatalf("ID3v1 genre = %#v, want [Rock]", got.Values["genre"])
	}

	// MP4 gnre atom (1-based: 18 -> ID3v1 index 17 = Rock)
	mp4Box := func(kind string, body []byte) []byte {
		out := make([]byte, 8+len(body))
		binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
		copy(out[4:8], kind)
		copy(out[8:], body)
		return out
	}
	dataAtom := mp4Box("data", []byte{0, 0, 0, 0, 0, 0, 0, 0, 0, 18})
	gnre := mp4Box("gnre", dataAtom)
	ilst := mp4Box("ilst", gnre)
	metaBody := append([]byte{0, 0, 0, 0}, ilst...)
	moov := mp4Box("moov", mp4Box("udta", mp4Box("meta", metaBody)))
	ftyp := mp4Box("ftyp", []byte("M4A \x00\x00\x00\x00M4A "))
	m4a := append(ftyp, moov...)
	got = Read(bytes.NewReader(m4a), int64(len(m4a)))
	if !reflect.DeepEqual(got.Values["genre"], []string{"Rock"}) {
		t.Fatalf("MP4 gnre = %#v, want [Rock]", got.Values["genre"])
	}
}
