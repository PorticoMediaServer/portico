package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"

	"github.com/PorticoMediaServer/portico/server-next/internal/buildinfo"
)

// What the packaged program needs at its start: the names the release packages give its
// settings, the questions it answers without serving, and a data folder when given none.

var (
	showVersion    = flag.Bool("version", false, "print the version and stop")
	check          = flag.Bool("health-check", false, "ask the server running at the listening address whether it is ready, and stop: exit status 0 when it is")
	decryptBackup  = flag.String("decrypt-backup", "", "decrypt an encrypted Portico backup archive to --out and stop (reads passphrase from --passphrase-file, PORTICO_BACKUP_PASSPHRASE, or stdin)")
	restoreBackup  = flag.String("restore-backup", "", "verify and restore a Portico backup archive (plain or encrypted) into the data folder while Portico is stopped, then stop")
	backupOut      = flag.String("out", "", "output .tar.gz path for --decrypt-backup")
	passphraseFile = flag.String("passphrase-file", "", "file holding the backup passphrase for --decrypt-backup or --restore-backup")
)

// packagedStart answers --version, --health-check, --decrypt-backup and --restore-backup,
// after which the program is done, and otherwise fills in the data folder when none was given.
func packagedStart(listen string, data *string) (done bool, err error) {
	if *showVersion {
		return true, json.NewEncoder(os.Stdout).Encode(buildinfo.Info())
	}
	if *check {
		// The check says only what it found. It is not the server, and "the server stopped"
		// in a container's health log would be wrong about a server that is still starting.
		if err := healthCheck(listen); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return true, nil
	}
	if *decryptBackup != "" && *restoreBackup != "" {
		return true, errors.New("use either --decrypt-backup or --restore-backup, not both")
	}
	if *decryptBackup != "" {
		return true, runDecryptBackup(context.Background(), *decryptBackup, *backupOut, *passphraseFile, os.Stdin, os.Stdout, os.Stderr)
	}
	if *restoreBackup != "" {
		return true, runRestoreBackup(context.Background(), *restoreBackup, *data, *passphraseFile, os.Stdin, os.Stdout, os.Stderr)
	}
	if *data == "" {
		folder, err := defaultData()
		if err != nil {
			return false, err
		}
		*data = folder
	}
	return false, nil
}

// packaged reads a setting that the release packages name one way and this server named
// another. The packaged name wins where both are set and differ, and the log says so: a
// server that started on an empty data folder in the wrong place would look like a lost one.
func packaged(log *slog.Logger, packagedName, name, fallback string) string {
	v, other := os.Getenv(packagedName), os.Getenv(name)
	if v == "" {
		return env(name, fallback)
	}
	if other != "" && other != v {
		log.Warn("two settings name the same thing and differ; the first is used", "used", packagedName, "value", v, "ignored", name, "ignoredValue", other)
	}
	return v
}

// logStderr is where the log goes besides its files. A package whose service manager keeps no
// output says so (PORTICO_LOG_STDERR=off): the files are then the only log.
func logStderr() io.Writer {
	if os.Getenv("PORTICO_LOG_STDERR") == "off" {
		return io.Discard
	}
	return os.Stderr
}
