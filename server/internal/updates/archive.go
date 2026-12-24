package updates

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const (
	maxExtractedBytes = 1 << 30 // 1 GiB limit across all extracted files
	maxExtractedFiles = 20_000
)

func safeArchiveTarget(destDir, rawName string) (string, error) {
	if strings.Contains(rawName, "\\") || strings.ContainsRune(rawName, 0) {
		return "", fmt.Errorf("archive entry %q contains forbidden characters", rawName)
	}
	trimmed := strings.TrimPrefix(rawName, "./")
	if trimmed == "" || trimmed == "." {
		return "", nil
	}
	if strings.HasPrefix(trimmed, "/") {
		return "", fmt.Errorf("archive entry %q is absolute", rawName)
	}
	cleaned := filepath.Clean(filepath.FromSlash(trimmed))
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(os.PathSeparator)) {
		return "", fmt.Errorf("archive entry %q escapes destination", rawName)
	}
	full := filepath.Join(destDir, cleaned)
	rel, err := filepath.Rel(destDir, full)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", fmt.Errorf("archive entry %q escapes destination", rawName)
	}
	return full, nil
}

func extractTarGz(archivePath, destDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("opening tar.gz archive: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	var totalBytes int64
	fileCount := 0
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("reading tar.gz archive: %w", err)
		}
		fileCount++
		if fileCount > maxExtractedFiles {
			return errors.New("archive exceeds maximum entry count")
		}
		target, err := safeArchiveTarget(destDir, hdr.Name)
		if err != nil {
			return err
		}
		if target == "" {
			continue
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			mode := fs.FileMode(hdr.Mode) & 0o777
			if mode == 0 {
				mode = 0o644
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			remaining := maxExtractedBytes - totalBytes
			n, copyErr := io.Copy(out, io.LimitReader(tr, remaining+1))
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
			totalBytes += n
			if totalBytes > maxExtractedBytes {
				return errors.New("archive exceeds maximum extracted size")
			}
		case tar.TypeSymlink:
			if filepath.IsAbs(hdr.Linkname) || strings.Contains(hdr.Linkname, "\\") {
				return fmt.Errorf("archive symlink %q has disallowed target %q", hdr.Name, hdr.Linkname)
			}
			resolved := filepath.Clean(filepath.Join(filepath.Dir(target), filepath.FromSlash(hdr.Linkname)))
			rel, err := filepath.Rel(destDir, resolved)
			if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
				return fmt.Errorf("archive symlink %q escapes destination", hdr.Name)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			if err := os.Symlink(hdr.Linkname, target); err != nil {
				return err
			}
		default:
			return fmt.Errorf("archive entry %q has unsupported type %d", hdr.Name, hdr.Typeflag)
		}
	}
	return nil
}

func extractZip(archivePath, destDir string) error {
	zr, err := zip.OpenReader(archivePath)
	if err != nil {
		return fmt.Errorf("opening zip archive: %w", err)
	}
	defer zr.Close()

	if len(zr.File) > maxExtractedFiles {
		return errors.New("zip archive exceeds maximum entry count")
	}
	var totalBytes int64
	for _, zf := range zr.File {
		if zf.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("zip archive contains disallowed symlink %q", zf.Name)
		}
		target, err := safeArchiveTarget(destDir, zf.Name)
		if err != nil {
			return err
		}
		if target == "" {
			continue
		}
		if zf.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := zf.Open()
		if err != nil {
			return err
		}
		mode := zf.Mode() & 0o777
		if mode == 0 {
			mode = 0o644
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			_ = rc.Close()
			return err
		}
		remaining := maxExtractedBytes - totalBytes
		n, copyErr := io.Copy(out, io.LimitReader(rc, remaining+1))
		closeOut := out.Close()
		closeIn := rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeOut != nil {
			return closeOut
		}
		if closeIn != nil {
			return closeIn
		}
		totalBytes += n
		if totalBytes > maxExtractedBytes {
			return errors.New("zip archive exceeds maximum extracted size")
		}
	}
	return nil
}

var renameFile = os.Rename

// swapInstallDir stages extractedDir onto the same filesystem as installDir and atomically
// swaps every top-level entry with rollback on failure.
func swapInstallDir(installDir, extractedDir, requiredBinary string) error {
	binInfo, err := os.Stat(filepath.Join(extractedDir, requiredBinary))
	if err != nil || !binInfo.Mode().IsRegular() || binInfo.Size() == 0 {
		return fmt.Errorf("extracted update is missing valid %s", requiredBinary)
	}

	stageNew := filepath.Join(installDir, ".portico-update-new")
	backupDir := filepath.Join(installDir, ".portico-update-prev")
	_ = os.RemoveAll(stageNew)
	_ = os.RemoveAll(backupDir)
	if err := os.MkdirAll(stageNew, 0o700); err != nil {
		return fmt.Errorf("creating update staging folder: %w", err)
	}
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		_ = os.RemoveAll(stageNew)
		return fmt.Errorf("creating update backup folder: %w", err)
	}
	if err := copyTree(extractedDir, stageNew); err != nil {
		_ = os.RemoveAll(stageNew)
		_ = os.RemoveAll(backupDir)
		return fmt.Errorf("staging new files: %w", err)
	}

	entries, err := os.ReadDir(stageNew)
	if err != nil {
		_ = os.RemoveAll(stageNew)
		_ = os.RemoveAll(backupDir)
		return err
	}

	var backedUp []string
	var installed []string
	rollback := func() {
		for i := len(installed) - 1; i >= 0; i-- {
			_ = os.RemoveAll(filepath.Join(installDir, installed[i]))
		}
		for i := len(backedUp) - 1; i >= 0; i-- {
			name := backedUp[i]
			_ = os.Rename(filepath.Join(backupDir, name), filepath.Join(installDir, name))
		}
		_ = os.RemoveAll(stageNew)
		_ = os.RemoveAll(backupDir)
	}

	for _, e := range entries {
		name := e.Name()
		if name == ".portico-update-new" || name == ".portico-update-prev" {
			continue
		}
		dst := filepath.Join(installDir, name)
		bak := filepath.Join(backupDir, name)
		src := filepath.Join(stageNew, name)
		if _, statErr := os.Lstat(dst); statErr == nil {
			if err := renameFile(dst, bak); err != nil {
				rollback()
				return fmt.Errorf("backing up %s: %w", name, err)
			}
			backedUp = append(backedUp, name)
		}
		if err := renameFile(src, dst); err != nil {
			rollback()
			return fmt.Errorf("installing %s: %w", name, err)
		}
		installed = append(installed, name)
	}

	_ = os.RemoveAll(stageNew)
	_ = os.RemoveAll(backupDir)
	return nil
}

func copyTree(src, dst string) error {
	return filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		target := filepath.Join(dst, rel)
		info, err := d.Info()
		if err != nil {
			return err
		}
		mode := info.Mode()
		switch {
		case mode&os.ModeSymlink != 0:
			link, err := os.Readlink(path)
			if err != nil {
				return err
			}
			return os.Symlink(link, target)
		case d.IsDir():
			return os.MkdirAll(target, mode.Perm()|0o700)
		case mode.IsRegular():
			return copyRegularFile(path, target, mode.Perm())
		default:
			return fmt.Errorf("unsupported file mode %v for %s", mode, rel)
		}
	})
}

func copyRegularFile(src, dst string, perm fs.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}
