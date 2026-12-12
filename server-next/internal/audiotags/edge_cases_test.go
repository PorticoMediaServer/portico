package audiotags

import (
	"bytes"
	"encoding/binary"
	"testing"
	"unicode/utf16"
)

func TestLatinWindows1252PunctuationPreservedInID3(t *testing.T) {
	// ISO-8859-1 (enc=0) ID3v2 frame containing Windows-1252 curly apostrophe (0x92),
	// en-dash (0x96), and ellipsis (0x85) must be decoded to Unicode, not dropped.
	rawTitle := []byte{0, 'D', 'o', 'n', 0x92, 't', ' ', 'S', 't', 'o', 'p', ' ', 0x96, ' ', 'N', 'o', 'w', 0x85}
	b := tag(frame("TIT2", rawTitle, 3), 3)
	got := Read(bytes.NewReader(b), int64(len(b)))
	if len(got.Values["title"]) != 1 || got.Values["title"][0] != "Don’t Stop – Now…" {
		t.Fatalf("Windows-1252 ID3v2 title = %+v, want [Don’t Stop – Now…]", got.Values["title"])
	}
}

func TestID3ChaptersSortedChronologically(t *testing.T) {
	chap := func(id string, startMS, endMS uint32, title string) []byte {
		var body bytes.Buffer
		body.WriteString(id)
		body.WriteByte(0)
		binary.Write(&body, binary.BigEndian, startMS)
		binary.Write(&body, binary.BigEndian, endMS)
		binary.Write(&body, binary.BigEndian, uint32(0xffffffff))
		binary.Write(&body, binary.BigEndian, uint32(0xffffffff))
		body.Write(frame("TIT2", append([]byte{3}, []byte(title)...), 3))
		return frame("CHAP", body.Bytes(), 3)
	}
	// Write Chapter 2 before Chapter 1 in the tag payload.
	b := tag(append(chap("ch2", 60000, 120000, "Chapter Two"), chap("ch1", 0, 60000, "Chapter One")...), 3)
	got := Read(bytes.NewReader(b), int64(len(b)))
	if len(got.Chapters) != 2 || got.Chapters[0].Title != "Chapter One" || got.Chapters[1].Title != "Chapter Two" {
		t.Fatalf("chapters = %+v, want sorted [Chapter One, Chapter Two]", got.Chapters)
	}
}

func TestMP4ChapterVersion0CompactAndShortTrknDisk(t *testing.T) {
	// Version 0 compact Nero chpl atom: version=0, flags=0, count at byte 4, entries at byte 5.
	ch := []byte{0, 0, 0, 0, 2}
	for i, title := range []string{"Intro", "Main"} {
		stamp := make([]byte, 9)
		binary.BigEndian.PutUint64(stamp, uint64(i)*50_000_000)
		stamp[8] = byte(len(title))
		ch = append(ch, stamp...)
		ch = append(ch, []byte(title)...)
	}
	// 4-byte trkn & disk atoms without total count.
	trknData := append([]byte{0, 0, 0, 0, 0, 0, 0, 0}, 0, 0, 0, 7)
	diskData := append([]byte{0, 0, 0, 0, 0, 0, 0, 0}, 0, 0, 0, 2)
	ilst := box("ilst", append(box("trkn", box("data", trknData)), box("disk", box("data", diskData))...))
	meta := box("meta", append([]byte{0, 0, 0, 0}, ilst...))
	udta := box("udta", append(box("chpl", ch), meta...))
	b := append(box("ftyp", []byte("M4B \x00\x00\x00\x00")), box("moov", udta)...)

	got := Read(bytes.NewReader(b), int64(len(b)))
	if len(got.Chapters) != 2 || got.Chapters[0].Title != "Intro" || got.Chapters[0].End != 5 || got.Chapters[1].Title != "Main" {
		t.Fatalf("v0 compact chpl chapters = %+v", got.Chapters)
	}
	if len(got.Values["track"]) != 1 || got.Values["track"][0] != "7" {
		t.Fatalf("4-byte trkn = %+v, want [7]", got.Values["track"])
	}
	if len(got.Values["disc"]) != 1 || got.Values["disc"][0] != "2" {
		t.Fatalf("4-byte disk = %+v, want [2]", got.Values["disc"])
	}
}

func TestCanonicalAndASFDiscAndCompilationTags(t *testing.T) {
	if got := canonical("ITUNESCOMPILATION"); got != "compilation" {
		t.Fatalf("canonical(ITUNESCOMPILATION) = %q, want compilation", got)
	}
	if got := canonical("WM/PartOfSet"); got != "wm/partofset" {
		// ASF strips WM/ before calling add(); PartOfSet itself maps to disc.
		if got2 := canonical("PartOfSet"); got2 != "disc" {
			t.Fatalf("canonical(PartOfSet) = %q, want disc", got2)
		}
	}

	// Build minimal ASF Metadata Library Object containing WM/PartOfSet = "2/3".
	utf16LE := func(s string) []byte {
		u := utf16.Encode([]rune(s))
		out := make([]byte, (len(u)+1)*2)
		for i, c := range u {
			binary.LittleEndian.PutUint16(out[i*2:], c)
		}
		return out
	}
	nameBytes := utf16LE("WM/PartOfSet")
	valBytes := utf16LE("2/3")
	var rec bytes.Buffer
	binary.Write(&rec, binary.LittleEndian, uint16(1)) // 1 record
	binary.Write(&rec, binary.LittleEndian, uint16(0)) // language index
	binary.Write(&rec, binary.LittleEndian, uint16(0)) // stream number
	binary.Write(&rec, binary.LittleEndian, uint16(len(nameBytes)))
	binary.Write(&rec, binary.LittleEndian, uint16(0)) // type 0 = UTF-16 string
	binary.Write(&rec, binary.LittleEndian, uint32(len(valBytes)))
	rec.Write(nameBytes)
	rec.Write(valBytes)

	p := &reader{out: Tags{Values: map[string][]string{}}}
	p.asfMetadata(rec.Bytes())
	if len(p.out.Values["disc"]) != 1 || p.out.Values["disc"][0] != "2/3" {
		t.Fatalf("ASF WM/PartOfSet disc = %+v, want [2/3]", p.out.Values["disc"])
	}
	if len(p.out.Values["total_discs"]) != 1 || p.out.Values["total_discs"][0] != "3" {
		t.Fatalf("ASF WM/PartOfSet total_discs = %+v, want [3]", p.out.Values["total_discs"])
	}
}
