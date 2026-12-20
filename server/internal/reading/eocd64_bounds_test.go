package reading

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"testing"
)

type checkedReaderAt struct {
	t    *testing.T
	data []byte
}

func (c *checkedReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		c.t.Fatalf("ReadAt called with negative offset %d (size=%d)", off, len(c.data))
	}
	if off > int64(len(c.data)) {
		c.t.Fatalf("ReadAt called past EOF: off=%d size=%d", off, len(c.data))
	}
	return bytes.NewReader(c.data).ReadAt(p, off)
}

// Crafted 42..55 byte ZIP files carrying an EOCD64 locator must never trigger a uint64
// underflow in (size - end64Len) or pass negative/out-of-bounds offsets to ReadAt.
func TestCheckDirectoryRejectsShortEOCD64WithoutUnderflow(t *testing.T) {
	offsets := []uint64{
		0,
		1,
		0x7fffffffffffffff,
		0x8000000000000000,
		0xffffffffffffffff,
	}
	for size := 42; size <= 60; size++ {
		for _, off := range offsets {
			buf := make([]byte, size)
			eocd := size - 22
			loc := eocd - 20
			// EOCD64 locator signature + crafted 64-bit offset.
			copy(buf[loc:loc+4], "PK\x06\x07")
			binary.LittleEndian.PutUint64(buf[loc+8:loc+16], off)
			// EOCD signature + 0xffff entries / 0xffffffff directory size trigger.
			copy(buf[eocd:eocd+4], "PK\x05\x06")
			binary.LittleEndian.PutUint16(buf[eocd+10:eocd+12], 0xffff)
			binary.LittleEndian.PutUint32(buf[eocd+12:eocd+16], 0xffffffff)

			r := &checkedReaderAt{t: t, data: buf}
			err := checkDirectory(r, int64(len(buf)))
			if !errors.Is(err, errDamaged) {
				t.Fatalf("size=%d off=%#x: got %v, want errDamaged", size, off, err)
			}
			if _, err := openArchive(r, int64(len(buf))); !errors.Is(err, errDamaged) {
				t.Fatalf("openArchive size=%d off=%#x: got %v, want errDamaged", size, off, err)
			}
		}
	}
}

// A valid-length buffer whose EOCD64 locator offset overlaps the locator itself must also fail.
func TestCheckDirectoryRejectsOverlappingEOCD64Offset(t *testing.T) {
	buf := make([]byte, 128)
	eocd := len(buf) - 22
	loc := eocd - 20
	copy(buf[loc:loc+4], "PK\x06\x07")
	// Points into the locator (loc - 56 + 1), overlapping the locator record.
	binary.LittleEndian.PutUint64(buf[loc+8:loc+16], uint64(loc-55))
	copy(buf[eocd:eocd+4], "PK\x05\x06")
	binary.LittleEndian.PutUint16(buf[eocd+10:eocd+12], 0xffff)

	var r io.ReaderAt = &checkedReaderAt{t: t, data: buf}
	if err := checkDirectory(r, int64(len(buf))); !errors.Is(err, errDamaged) {
		t.Fatalf("overlapping EOCD64 offset: got %v, want errDamaged", err)
	}
}
