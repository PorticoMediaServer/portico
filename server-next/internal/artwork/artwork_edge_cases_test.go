package artwork

import (
	"bytes"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"testing"
)

func TestPutSizedRejectsDimensionOverflow(t *testing.T) {
	s := New(t.TempDir())
	// Craft PNG IHDR claiming 1,000,000,000 x 1,000,000,000 pixels (passes png.DecodeConfig
	// without failing the header check, then tests PutSized's overflow-safe maxPixels guard).
	var b bytes.Buffer
	b.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	var ihdr [13]byte
	binary.BigEndian.PutUint32(ihdr[0:4], 1_000_000_000)
	binary.BigEndian.PutUint32(ihdr[4:8], 1_000_000_000)
	ihdr[8] = 8
	ihdr[9] = 2
	binary.Write(&b, binary.BigEndian, uint32(len(ihdr)))
	b.WriteString("IHDR")
	b.Write(ihdr[:])
	crc := crc32.ChecksumIEEE(append([]byte("IHDR"), ihdr[:]...))
	binary.Write(&b, binary.BigEndian, crc)

	if _, _, err := s.PutSized("0011223344556677", b.Bytes(), Artwork); !errors.Is(err, ErrNotAPicture) {
		t.Fatalf("PutSized with huge PNG dimensions = %v, want ErrNotAPicture", err)
	}
}
