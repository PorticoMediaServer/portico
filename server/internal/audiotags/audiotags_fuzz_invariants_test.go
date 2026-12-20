package audiotags

import (
	"bytes"
	"encoding/binary"
	"math"
	"math/rand/v2"
	"strconv"
	"strings"
	"testing"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

type boundedReaderAt struct {
	t         testing.TB
	r         *bytes.Reader
	totalRead int64
}

func (b *boundedReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		b.t.Fatalf("negative ReadAt offset: %d", off)
	}
	b.totalRead += int64(len(p))
	if b.totalRead > maxRead {
		b.t.Fatalf("read budget exceeded: %d > %d", b.totalRead, maxRead)
	}
	return b.r.ReadAt(p, off)
}

func assertAudioTagsInvariants(t testing.TB, raw []byte, got Tags, totalRead int64) {
	t.Helper()

	if totalRead > maxRead {
		t.Fatalf("total bytes read %d exceeds maxRead %d", totalRead, maxRead)
	}
	if len(got.Values) > maxValues {
		t.Fatalf("len(Values) = %d > maxValues (%d)", len(got.Values), maxValues)
	}
	for k, vals := range got.Values {
		if len(vals) > 64 {
			t.Fatalf("Values[%q] has %d entries > 64", k, len(vals))
		}
		for _, v := range vals {
			if len(v) == 0 || len(v) > 4096 {
				t.Fatalf("Values[%q] has invalid length %d", k, len(v))
			}
			if !utf8.ValidString(v) {
				t.Fatalf("Values[%q] contains invalid UTF-8: %x", k, v)
			}
			if strings.IndexFunc(v, func(r rune) bool {
				return unicode.IsControl(r) && r != '\n' && r != '\t'
			}) >= 0 {
				t.Fatalf("Values[%q] contains control character: %q", k, v)
			}
		}
	}

	if len(got.Pictures) > 8 {
		t.Fatalf("len(Pictures) = %d > 8", len(got.Pictures))
	}
	var picBytes int64
	for i, pic := range got.Pictures {
		if len(pic.Data) == 0 || len(pic.Data) > 4<<20 {
			t.Fatalf("Picture[%d] has invalid byte size %d", i, len(pic.Data))
		}
		picBytes += int64(len(pic.Data))
	}
	if picBytes > 8*(4<<20) {
		t.Fatalf("total picture memory %d exceeds bound", picBytes)
	}

	if len(got.Lyrics) > 12 {
		t.Fatalf("len(Lyrics) = %d > 12", len(got.Lyrics))
	}
	for i, l := range got.Lyrics {
		if len(l.Text) == 0 || len(l.Text) > 256<<10 {
			t.Fatalf("Lyrics[%d] invalid length %d", i, len(l.Text))
		}
		if !utf8.ValidString(l.Text) {
			t.Fatalf("Lyrics[%d] invalid UTF-8", i)
		}
	}

	if len(got.Warnings) > 16 {
		t.Fatalf("len(Warnings) = %d > 16", len(got.Warnings))
	}
	for i, w := range got.Warnings {
		if !utf8.ValidString(w) {
			t.Fatalf("Warnings[%d] invalid UTF-8", i)
		}
	}

	// Chapters must be chronologically sorted, non-negative, finite, and bounded.
	maxChaps := 4096
	if byLen := len(raw)/9 + 1; byLen > maxChaps {
		maxChaps = byLen
	}
	if len(got.Chapters) > maxChaps {
		t.Fatalf("len(Chapters) = %d exceeds bound %d", len(got.Chapters), maxChaps)
	}
	for i, ch := range got.Chapters {
		if math.IsNaN(ch.Start) || math.IsInf(ch.Start, 0) || ch.Start < 0 {
			t.Fatalf("Chapter[%d] invalid Start=%v", i, ch.Start)
		}
		if math.IsNaN(ch.End) || math.IsInf(ch.End, 0) || ch.End < 0 {
			t.Fatalf("Chapter[%d] invalid End=%v", i, ch.End)
		}
		if i > 0 && got.Chapters[i-1].Start > ch.Start {
			t.Fatalf("Chapters not sorted at %d: %v > %v", i, got.Chapters[i-1].Start, ch.Start)
		}
	}

	for i, ct := range got.CueTracks {
		if math.IsNaN(ct.Start) || math.IsInf(ct.Start, 0) || ct.Start < 0 {
			t.Fatalf("CueTrack[%d] invalid Start=%v", i, ct.Start)
		}
	}

	// JSONValues must never panic and all emitted values must be valid UTF-8.
	for k, v := range got.JSONValues() {
		if !utf8.ValidString(v) {
			t.Fatalf("JSONValues[%q] invalid UTF-8", k)
		}
	}
}

func assertFiniteRVA2ReplayGain(t testing.TB, rva2Payload []byte) {
	t.Helper()
	b := tag(frame("RVA2", rva2Payload, 4), 4)
	got := Read(bytes.NewReader(b), int64(len(b)))
	for _, key := range []string{"replaygain_track_gain", "replaygain_album_gain"} {
		for _, val := range got.Values[key] {
			trimmed := strings.TrimSpace(strings.TrimSuffix(val, " dB"))
			f, err := strconv.ParseFloat(trimmed, 64)
			if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
				t.Fatalf("RVA2 emitted non-finite %s = %q (err=%v)", key, val, err)
			}
		}
	}
	for _, key := range []string{"replaygain_track_peak", "replaygain_album_peak"} {
		for _, val := range got.Values[key] {
			f, err := strconv.ParseFloat(strings.TrimSpace(val), 64)
			if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
				t.Fatalf("RVA2 emitted invalid %s = %q (err=%v)", key, val, err)
			}
		}
	}
}

func buildAudioTagsCorpusSeeds() [][]byte {
	var seeds [][]byte

	// 1. ID3v2.2
	id3v22Frame := append([]byte{'T', 'T', '2', 0, 0, 5}, []byte{0, 'T', 'e', 's', 't'}...)
	id3v22Pic := append([]byte{'P', 'I', 'C', 0, 0, 10}, []byte{0, 'P', 'N', 'G', 3, 0, 1, 2, 3, 4}...)
	seeds = append(seeds, tag(append(id3v22Frame, id3v22Pic...), 2))

	// 2. ID3v2.3 with UTF-16 BOM, unsorted CHAP, RVA2, APIC, USLT, SYLT
	chap := func(id string, startMS, endMS uint32, title string) []byte {
		var body bytes.Buffer
		body.WriteString(id)
		body.WriteByte(0)
		_ = binary.Write(&body, binary.BigEndian, startMS)
		_ = binary.Write(&body, binary.BigEndian, endMS)
		_ = binary.Write(&body, binary.BigEndian, uint32(0xffffffff))
		_ = binary.Write(&body, binary.BigEndian, uint32(0xffffffff))
		body.Write(frame("TIT2", append([]byte{3}, []byte(title)...), 3))
		return frame("CHAP", body.Bytes(), 3)
	}
	id3v23Body := bytes.Buffer{}
	id3v23Body.Write(frame("TIT2", []byte{1, 0xff, 0xfe, 'H', 0, 'i', 0}, 3))
	id3v23Body.Write(chap("c2", 90000, 180000, "Second"))
	id3v23Body.Write(chap("c1", 0, 90000, "First"))
	id3v23Body.Write(frame("RVA2", append([]byte("track\x00"), []byte{1, 0xfc, 0x00, 16, 0x40, 0x00}...), 3))
	id3v23Body.Write(frame("USLT", append([]byte{3}, []byte("eng\x00[00:10.0]Line")...), 3))
	id3v23Body.Write(frame("SYLT", append([]byte{3, 'e', 'n', 'g', 2, 1, 0}, []byte("Hi\x00\x00\x00\x03\xe8")...), 3))
	seeds = append(seeds, tag(id3v23Body.Bytes(), 3))

	// 3. ID3v2.4 with multi-value UTF-8, album RVA2, TXXX, UFID
	id3v24Body := bytes.Buffer{}
	id3v24Body.Write(frame("TPE1", []byte("\x03Artist A\x00Artist B"), 4))
	id3v24Body.Write(frame("TRCK", []byte("\x033/12"), 4))
	id3v24Body.Write(frame("TXXX", []byte("\x03REPLAYGAIN_TRACK_GAIN\x00-6.25 dB"), 4))
	id3v24Body.Write(frame("RVA2", append([]byte("album\x00"), []byte{1, 0x02, 0x00, 24, 0x7f, 0xff, 0xff}...), 4))
	id3v24Body.Write(frame("UFID", []byte("http://musicbrainz.org\x00mbid-123"), 4))
	seeds = append(seeds, tag(id3v24Body.Bytes(), 4))

	// 4. FLAC with STREAMINFO + VORBIS_COMMENT + PICTURE
	streamInfo := make([]byte, 34)
	binary.BigEndian.PutUint64(streamInfo[10:18], uint64(44100)<<44)
	flacComments := comment("TITLE=Flac Song")
	flacBlock := func(typ byte, last bool, body []byte) []byte {
		if last {
			typ |= 0x80
		}
		n := len(body)
		return append([]byte{typ, byte(n >> 16), byte(n >> 8), byte(n)}, body...)
	}
	flacBuf := append([]byte("fLaC"), flacBlock(0, false, streamInfo)...)
	flacBuf = append(flacBuf, flacBlock(4, true, flacComments)...)
	seeds = append(seeds, flacBuf)

	// 5. Ogg/Opus & Ogg/Vorbis
	opusPacket := append([]byte("OpusTags"), comment("ARTIST=Opus Artist")...)
	oggHdr := make([]byte, 27)
	copy(oggHdr, "OggS")
	oggHdr[26] = 1
	seeds = append(seeds, append(append(append([]byte(nil), oggHdr...), byte(len(opusPacket))), opusPacket...))

	vorbisPacket := append([]byte{3, 'v', 'o', 'r', 'b', 'i', 's'}, comment("ALBUM=Vorbis Album")...)
	seeds = append(seeds, append(append(append([]byte(nil), oggHdr...), byte(len(vorbisPacket))), vorbisPacket...))

	// 6. MP4 with chpl + ilst (trkn, disk, covr, freeform ----)
	chpl := []byte{0, 0, 0, 0, 2}
	for i, title := range []string{"Part 2", "Part 1"} {
		st := make([]byte, 9)
		binary.BigEndian.PutUint64(st, uint64(2-i)*50_000_000)
		st[8] = byte(len(title))
		chpl = append(chpl, st...)
		chpl = append(chpl, []byte(title)...)
	}
	dataVal := append([]byte{0, 0, 0, 1, 0, 0, 0, 0}, []byte("-5.5 dB")...)
	freeform := box("----", append(box("name", append(make([]byte, 4), []byte("REPLAYGAIN_ALBUM_GAIN")...)), box("data", dataVal)...))
	trkn := box("trkn", box("data", append([]byte{0, 0, 0, 0, 0, 0, 0, 0}, 0, 0, 0, 4, 0, 10)))
	covr := box("covr", box("data", append([]byte{0, 0, 0, 14, 0, 0, 0, 0}, 0x89, 'P', 'N', 'G')))
	ilst := box("ilst", append(append(freeform, trkn...), covr...))
	mp4 := append(box("ftyp", []byte("M4A \x00\x00\x00\x00")),
		box("moov", box("udta", append(box("chpl", chpl), box("meta", append(make([]byte, 4), ilst...))...)))...)
	seeds = append(seeds, mp4)

	// 7. APEv2 + ID3v1 fallback
	apeEntry := make([]byte, 8)
	binary.LittleEndian.PutUint32(apeEntry, 6)
	apeEntry = append(apeEntry, []byte("REPLAYGAIN_TRACK_GAIN\x00-3.5dB")...)
	apeFooter := make([]byte, 32)
	copy(apeFooter, "APETAGEX")
	binary.LittleEndian.PutUint32(apeFooter[8:], 2000)
	binary.LittleEndian.PutUint32(apeFooter[12:], uint32(len(apeEntry)+32))
	binary.LittleEndian.PutUint32(apeFooter[16:], 1)
	id3v1 := make([]byte, 128)
	copy(id3v1[0:3], "TAG")
	copy(id3v1[3:], "Fallback Title")
	id3v1[126] = 5
	id3v1[127] = 17
	seeds = append(seeds, append(append(apeEntry, apeFooter...), id3v1...))

	// 8. ASF header with Content Description + Extended Content Description
	utf16LE := func(s string) []byte {
		u := utf16.Encode([]rune(s))
		out := make([]byte, (len(u)+1)*2)
		for i, c := range u {
			binary.LittleEndian.PutUint16(out[i*2:], c)
		}
		return out
	}
	asfHdr := make([]byte, 30)
	copy(asfHdr[:16], "\x30\x26\xb2\x75\x8e\x66\xcf\x11\xa6\xd9\x00\xaa\x00\x62\xce\x6c")
	titleU16 := utf16LE("ASF Title")
	contentBody := make([]byte, 10)
	binary.LittleEndian.PutUint16(contentBody[0:2], uint16(len(titleU16)))
	contentBody = append(contentBody, titleU16...)
	contentObj := make([]byte, 24+len(contentBody))
	copy(contentObj[:16], asfContent)
	binary.LittleEndian.PutUint64(contentObj[16:24], uint64(len(contentObj)))
	copy(contentObj[24:], contentBody)

	extName := utf16LE("WM/AlbumTitle")
	extVal := utf16LE("ASF Album")
	var extBody bytes.Buffer
	_ = binary.Write(&extBody, binary.LittleEndian, uint16(1))
	_ = binary.Write(&extBody, binary.LittleEndian, uint16(len(extName)))
	extBody.Write(extName)
	_ = binary.Write(&extBody, binary.LittleEndian, uint16(0))
	_ = binary.Write(&extBody, binary.LittleEndian, uint16(len(extVal)))
	extBody.Write(extVal)
	extObj := make([]byte, 24+extBody.Len())
	copy(extObj[:16], asfExtended)
	binary.LittleEndian.PutUint64(extObj[16:24], uint64(len(extObj)))
	copy(extObj[24:], extBody.Bytes())
	seeds = append(seeds, append(append(asfHdr, contentObj...), extObj...))

	// 9. RIFF/WAVE with LIST/INFO + embedded id3
	var infoSub bytes.Buffer
	infoSub.WriteString("INFO")
	infoSub.WriteString("INAM")
	_ = binary.Write(&infoSub, binary.LittleEndian, uint32(9))
	infoSub.WriteString("WaveSong\x00\x00") // padded to even
	riff := make([]byte, 12)
	copy(riff[:4], "RIFF")
	copy(riff[8:12], "WAVE")
	listHdr := make([]byte, 8)
	copy(listHdr[:4], "LIST")
	binary.LittleEndian.PutUint32(listHdr[4:8], uint32(infoSub.Len()))
	seeds = append(seeds, append(append(riff, listHdr...), infoSub.Bytes()...))

	// 10. AIFF (FORM) + EBML + WavPack headers
	aiff := append([]byte("FORM\x00\x00\x00\x14AIFFNAME\x00\x00\x00\x04Test"), []byte{}...)
	seeds = append(seeds, aiff)
	seeds = append(seeds, []byte("\x1a\x45\xdf\xa3\x84\x42\x86\x81\x01"))
	seeds = append(seeds, append([]byte("wvpk"), make([]byte, 28)...))

	return seeds
}

func FuzzReadAudioTags(f *testing.F) {
	for _, seed := range buildAudioTagsCorpusSeeds() {
		f.Add(seed)
	}
	f.Add([]byte{})
	f.Add([]byte("ID3\x04\x00\x80\x7f\x7f\x7f\x7f"))

	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 256*1024 {
			return
		}
		br := &boundedReaderAt{t: t, r: bytes.NewReader(data)}
		got := Read(br, int64(len(data)))
		assertAudioTagsInvariants(t, data, got, br.totalRead)

		// Exercise binary RVA2 ReplayGain parsing on fuzzed payloads as well.
		rvaPayload := data
		if len(rvaPayload) > 128 {
			rvaPayload = rvaPayload[:128]
		}
		assertFiniteRVA2ReplayGain(t, rvaPayload)
	})
}

func TestAudioTagsRandomizedMutationInvariants(t *testing.T) {
	seeds := buildAudioTagsCorpusSeeds()
	rng := rand.New(rand.NewPCG(0xa0d10, 0x7a65))

	for i, base := range seeds {
		br := &boundedReaderAt{t: t, r: bytes.NewReader(base)}
		got := Read(br, int64(len(base)))
		assertAudioTagsInvariants(t, base, got, br.totalRead)

		// Apply 40 deterministic mutations (flips, truncations, splices) per container seed.
		for m := range 40 {
			mut := append([]byte(nil), base...)
			switch m % 4 {
			case 0:
				for range 1 + rng.IntN(4) {
					if len(mut) > 0 {
						mut[rng.IntN(len(mut))] ^= byte(1 << uint(rng.IntN(8)))
					}
				}
			case 1:
				if len(mut) > 1 {
					mut = mut[:rng.IntN(len(mut))]
				}
			case 2:
				extra := make([]byte, 1+rng.IntN(64))
				for k := range extra {
					extra[k] = byte(rng.IntN(256))
				}
				pos := rng.IntN(len(mut) + 1)
				mut = append(mut[:pos], append(extra, mut[pos:]...)...)
			case 3:
				// Splice two container formats together to test multi-parser interactions.
				other := seeds[(i+1+rng.IntN(len(seeds)))%len(seeds)]
				mut = append(mut, other...)
			}
			mbr := &boundedReaderAt{t: t, r: bytes.NewReader(mut)}
			mgot := Read(mbr, int64(len(mut)))
			assertAudioTagsInvariants(t, mut, mgot, mbr.totalRead)
		}
	}

	// Randomized binary RVA2 ReplayGain fuzz property check.
	for range 200 {
		scope := "track\x00"
		if rng.IntN(2) == 1 {
			scope = "album\x00"
		}
		bits := byte(rng.IntN(40))
		nPeak := (int(bits) + 7) / 8
		payload := append([]byte(scope), 1, byte(rng.IntN(256)), byte(rng.IntN(256)), bits)
		for range nPeak {
			payload = append(payload, byte(rng.IntN(256)))
		}
		assertFiniteRVA2ReplayGain(t, payload)
	}
}
