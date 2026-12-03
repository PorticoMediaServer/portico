package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/backup"
	"github.com/PorticoMediaServer/portico/server-next/internal/datalock"
)

func runDecryptBackup(ctx context.Context, archivePath, outPath, passphraseFile string, stdin io.Reader, stdout, stderr io.Writer) error {
	if strings.TrimSpace(outPath) == "" {
		return errors.New("--decrypt-backup requires --out <file.tar.gz>")
	}
	inAbs, err := filepath.Abs(archivePath)
	if err != nil {
		return err
	}
	outAbs, err := filepath.Abs(outPath)
	if err != nil {
		return err
	}
	if inAbs == outAbs {
		return errors.New("--out must be a different path from --decrypt-backup")
	}
	phrase, err := readBackupPassphrase(passphraseFile, stdin, stderr)
	if err != nil {
		return err
	}
	if err := backup.Decrypt(ctx, inAbs, outAbs, phrase); err != nil {
		return err
	}
	_, err = fmt.Fprintf(stdout, "Decrypted backup written to %s\n", outAbs)
	return err
}

func runRestoreBackup(ctx context.Context, archivePath, dataDir, passphraseFile string, stdin io.Reader, stdout, stderr io.Writer) error {
	inAbs, err := filepath.Abs(archivePath)
	if err != nil {
		return err
	}
	if dataDir == "" {
		dataDir, err = defaultData()
		if err != nil {
			return err
		}
	}
	dataAbs, err := filepath.Abs(dataDir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dataAbs, 0o700); err != nil {
		return err
	}
	held, err := datalock.Hold(dataAbs)
	if err != nil {
		return fmt.Errorf("cannot restore while Portico is running: %w", err)
	}
	defer held.Release()
	encrypted, err := backup.IsEncrypted(inAbs)
	if err != nil {
		return err
	}
	phrase := ""
	if encrypted {
		phrase, err = readBackupPassphrase(passphraseFile, stdin, stderr)
		if err != nil {
			return err
		}
	}
	if err := backup.RestoreOffline(ctx, inAbs, dataAbs, phrase); err != nil {
		return err
	}
	_, err = fmt.Fprintf(stdout, "Restored backup %s into %s. Start Portico to complete recovery.\n", filepath.Base(inAbs), dataAbs)
	return err
}

// readBackupPassphrase reads the passphrase from --passphrase-file,
// PORTICO_BACKUP_PASSPHRASE, or a single line from stdin.
func readBackupPassphrase(passphraseFile string, stdin io.Reader, stderr io.Writer) (string, error) {
	if passphraseFile != "" {
		f, err := os.Open(passphraseFile)
		if err != nil {
			return "", fmt.Errorf("reading passphrase file: %w", err)
		}
		defer f.Close()
		raw, err := io.ReadAll(io.LimitReader(f, 4097))
		if err != nil {
			return "", fmt.Errorf("reading passphrase file: %w", err)
		}
		if len(raw) > 4096 {
			return "", errors.New("passphrase file is too large")
		}
		phrase := strings.TrimRight(string(raw), "\r\n")
		if phrase == "" {
			return "", errors.New("passphrase file is empty")
		}
		return phrase, nil
	}
	if phrase, ok := os.LookupEnv("PORTICO_BACKUP_PASSPHRASE"); ok {
		phrase = strings.TrimRight(phrase, "\r\n")
		if phrase == "" {
			return "", errors.New("PORTICO_BACKUP_PASSPHRASE is empty")
		}
		return phrase, nil
	}
	if stdin == nil {
		return "", errors.New("backup passphrase required: provide --passphrase-file, PORTICO_BACKUP_PASSPHRASE, or stdin")
	}
	if file, ok := stdin.(*os.File); ok {
		if info, err := file.Stat(); err == nil && info.Mode()&os.ModeCharDevice != 0 {
			_, _ = fmt.Fprint(stderr, "Backup passphrase: ")
		}
	}
	line, err := bufio.NewReader(io.LimitReader(stdin, 4097)).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", fmt.Errorf("reading passphrase from stdin: %w", err)
	}
	phrase := strings.TrimRight(line, "\r\n")
	if phrase == "" {
		return "", errors.New("backup passphrase required: provide --passphrase-file, PORTICO_BACKUP_PASSPHRASE, or stdin")
	}
	return phrase, nil
}
