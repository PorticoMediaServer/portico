//go:build !windows

package main

import (
	"log/slog"

	"github.com/PorticoMediaServer/portico/server-next/internal/childprocess"
)

func adoptProcessTree(log *slog.Logger) {
	if err := childprocess.AdoptTree(); err != nil {
		log.Warn("could not adopt child process tree", "error", err)
	}
}
