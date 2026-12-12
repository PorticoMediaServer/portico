package reading

import (
	"archive/tar"
	"archive/zip"
	"errors"
	"io"
	"strings"
)

// FormatCBT is a comic stored in a tar archive, read in pure Go through the same image pipeline
// as CBZ.
const FormatCBT = "cbt"

// openTarArchive reads a CBT tar archive's list of regular-file entries without unpacking
// their payloads into memory. Non-regular entries (symlinks, hardlinks, devices, FIFOs,
// directories), unsafe paths (traversal, absolute paths, backslashes, control characters) and
// duplicate names are excluded. Entries past maxEntries or total declared size past
// maxArchiveSize fail with errDamaged.
func openTarArchive(r io.ReaderAt, size int64) (*archive, error) {
	if size <= 0 || size > maxArchiveSize {
		return nil, errDamaged
	}
	sr := io.NewSectionReader(r, 0, size)
	tr := tar.NewReader(sr)
	a := &archive{entries: map[string]*archiveEntry{}, close: func() {}}
	var seen int
	var total uint64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, errDamaged
		}
		seen++
		if seen > maxEntries {
			return nil, errDamaged
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
			continue
		}
		if hdr.Size < 0 || uint64(hdr.Size) > maxArchiveSize-total {
			return nil, errDamaged
		}
		total += uint64(hdr.Size)
		off, err := sr.Seek(0, io.SeekCurrent)
		if err != nil || off < 0 || off+hdr.Size > size {
			return nil, errDamaged
		}
		name := hdr.Name
		for strings.HasPrefix(name, "./") {
			name = strings.TrimPrefix(name, "./")
		}
		if !safeName(name) {
			continue
		}
		if _, dup := a.entries[name]; dup {
			continue
		}
		entryOff, entrySize := off, hdr.Size
		a.entries[name] = &archiveEntry{
			UncompressedSize64: uint64(entrySize),
			Open: func() (io.ReadCloser, error) {
				if uint64(entrySize) > maxPartSize {
					return nil, errDamaged
				}
				return io.NopCloser(io.NewSectionReader(r, entryOff, entrySize)), nil
			},
		}
		a.names = append(a.names, name)
	}
	if len(a.names) == 0 {
		return nil, errDamaged
	}
	return a, nil
}

// writeCBZ writes a comic archive's pages and ComicInfo.xml into a stored CBZ for offline
// downloads. Every member is checked against comicEntry and maxPartSize.
func writeCBZ(out io.Writer, a *archive) error {
	z := zip.NewWriter(out)
	pages := 0
	for _, name := range a.names {
		if !comicEntry(name) {
			continue
		}
		entry := a.entries[name]
		if entry == nil || entry.UncompressedSize64 > maxPartSize {
			return errDamaged
		}
		body, err := entry.Open()
		if err != nil {
			return err
		}
		err = copyMember(z, name, body, int64(entry.UncompressedSize64))
		body.Close()
		if err != nil {
			return err
		}
		if !strings.EqualFold(name, "ComicInfo.xml") {
			pages++
		}
	}
	if pages == 0 {
		return errDamaged
	}
	return z.Close()
}
