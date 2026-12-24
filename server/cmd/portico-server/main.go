// Command portico-server runs Portico's server.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/api"
	"github.com/PorticoMediaServer/portico/server/internal/backup"
	"github.com/PorticoMediaServer/portico/server/internal/buildinfo"
	"github.com/PorticoMediaServer/portico/server/internal/datalock"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/decoder"
	"github.com/PorticoMediaServer/portico/server/internal/hostlimits"
	"github.com/PorticoMediaServer/portico/server/internal/libraryfile"
	"github.com/PorticoMediaServer/portico/server/internal/mediaengine"
	"github.com/PorticoMediaServer/portico/server/internal/mediaexec"
	"github.com/PorticoMediaServer/portico/server/internal/metadata/titledata"
	"github.com/PorticoMediaServer/portico/server/internal/reading"
	"github.com/PorticoMediaServer/portico/server/internal/webapp"
)

func main() {
	useParentConsole()
	// The sandbox around ffmpeg and ffprobe, and the Windows restart waiter, start this same
	// binary again as a helper. That must be answered before anything else, flags included.
	for _, helper := range []func([]string) (bool, error){runRestartHelper, reading.RunHelper, decoder.RunHelper, mediaexec.RunHelper} {
		if handled, err := helper(os.Args[1:]); handled {
			if err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			os.Exit(0)
		}
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if stopped(log, run(log)) {
		os.Exit(1)
	}
}

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func run(log *slog.Logger) (err error) {
	data := flag.String("data", packaged(log, "PORTICO_DATA_DIR", "PORTICO_DATA", ""), "folder for the database and everything else the server keeps (PORTICO_DATA_DIR, or PORTICO_DATA)")
	listen := flag.String("listen", packaged(log, "PORTICO_BIND", "PORTICO_LISTEN", ":32500"), "address to serve the API on (PORTICO_BIND, or PORTICO_LISTEN)")
	web := flag.String("web", env("PORTICO_WEB_DIR", ""), "folder of the built web app to serve; without it, a folder named web beside this binary (PORTICO_WEB_DIR)")
	flag.Parse()
	if done, err := packagedStart(*listen, data); done || err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	ctx, stop = withPlatformShutdown(ctx, stop)
	defer stop()

	// The data folder is used from here on by its full path: the media tools' sandbox gives a
	// conversion only an absolute output folder, so a relative one (the default) made every
	// conversion fail.
	serverData, err := filepath.Abs(*data)
	if err != nil {
		return err
	}
	*data = serverData
	if err := os.MkdirAll(*data, 0o700); err != nil {
		return err
	}
	// One server to a data folder, taken before anything in the folder is written.
	held, err := datalock.Hold(serverData)
	if err != nil {
		return err
	}
	defer held.Release()
	// Nothing in the data folder is ever played as a library file.
	libraryfile.ServerData = serverData
	// Everything logged from here on is also kept in the data folder for Messages (console.go).
	serverLog, log, err := openServerLog(*data, logStderr())
	if err != nil {
		return err
	}
	defer closeServerLog(serverLog, log, &err)
	held.Warn(log)
	// Raise open-file limits and bind the Go runtime memory ceiling to the host or cgroup budget.
	hostlimits.Apply()
	// Bind child processes (ffmpeg, ffprobe, portico-disc, rclone) to this server's
	// lifetime so no orphaned tool survives exit or locks binaries during upgrades.
	adoptProcessTree(log)
	// Refused here, after the log has opened, so that the reason is in the log file: a service
	// under launchd, or the server Windows starts at sign-in, has no other place to say why.
	if err := oldServerData(*data); err != nil {
		held.Drop()
		return err
	}
	// Media tools are started through this binary as their helper. That lets a scan keep a
	// few confined workers going, where it would otherwise build a sandbox for every file.
	if _, err := mediaexec.Configure(mediaexec.Options{DataFolder: *data}); err != nil {
		return err
	}
	// PDF covers are drawn by PDFium in WebAssembly, compiled once and kept here.
	reading.UsePDFCache(filepath.Join(*data, "pdf-renderer"))
	// The database, after a restore the owner staged, if there is one: see backup.OpenData.
	// Every sign-in a restore brought back is ended before anything is served.
	d, err := backup.OpenData(ctx, *data, log, time.Now)
	if err != nil {
		if errors.Is(err, db.ErrOldTestFolder) {
			return oldTestFolder(ctx, *listen, log)
		}
		return err
	}
	defer d.Close()
	d.StartSearch(filepath.Join(*data, "search.db"), log)
	handler, err := api.New(ctx, d, *data, buildinfo.Version, log)
	if err != nil {
		return err
	}
	useTMDBStandIn(handler)
	// rclone, which remote sources run, stops with the server.
	defer handler.RemoteSources().Close()
	// Work of the program's own that uses the database or runtime services, waited for before
	// the database closes.
	var background sync.WaitGroup
	goBackground := func(run func()) {
		background.Add(1)
		go func() {
			defer background.Done()
			run()
		}()
	}
	// Scans start by themselves from here on: watched folders and rescan intervals.
	goBackground(func() { handler.RunSchedules(ctx) })
	// No outbound webhook, live TV source, or .strm fetch may call Portico's own API.
	if _, port, err := net.SplitHostPort(*listen); err == nil {
		if n, err := strconv.Atoi(port); err == nil {
			handler.Webhooks().ListensOn(n)
			handler.LiveSources().ListensOn(n)
			handler.STRMSources().ListensOn(n)
			handler.Updates().ListensOn(n)
		}
	}
	// While the owner has DLNA on, TVs at home are told the server is here.
	goBackground(func() { handler.AnnounceDLNA(ctx, *listen) })
	// The media engine plans and runs the streams. Its conversions folder is emptied at start:
	// no stream outlives a restart.
	conversions := conversionFolder(*data, log)
	engine, err := mediaengine.New(ctx, d, mediaengine.Options{Folder: conversions, Log: log.With("log_kind", "playback"),
		SubtitleDir: filepath.Join(*data, "subtitles"),
		Kept:        filepath.Join(*data, "ffmpeg-abilities.json"), Remote: handler.RemoteSources().Open, STRM: handler.STRMSources(), Settings: handler.Settings()})
	if err != nil {
		return err
	}
	handler.Playback().SetEngine(engine, engine)
	handler.StartScrubPreviews(ctx)
	handler.ServeMediaWith(engine.ServeMedia)
	handler.LiveHLSWith(engine)
	// The web app is served by this same server, at every address that is not the API's, so
	// an install needs no web server in front of it.
	dir := webapp.Find(*web)
	if dir != "" && webapp.Holds(dir, *data) {
		// Everything in the web folder is handed to anyone who can reach the server, signed
		// in or not. The data folder holds the database, the token keys and the setup code.
		log.Error("the web folder is the server's data folder, or holds it, so the web app is NOT served: only the API is answered. "+
			"Give the web app a folder of its own", "web", dir, "data", *data)
		dir = ""
	} else if dir != "" {
		// A library inside the web folder would be handed out unsigned-in the same way, file
		// by file. Libraries change while the server runs, so this is said once, at start.
		if folders, err := d.LibraryFolders(ctx); err == nil {
			for _, folder := range folders {
				if webapp.Holds(dir, folder) || webapp.Holds(folder, dir) {
					log.Warn("the web folder and a library folder overlap: files of the library under the web folder can be fetched by anyone who "+
						"can reach the server, without signing in. Give the web app a folder of its own", "web", dir, "library", folder)
				}
			}
		}
	}
	if dir != "" {
		handler.ServeWebWith(webapp.Handler(dir))
		log.Info("serving the web app", "folder", dir)
	} else if webapp.Find(*web) == "" {
		log.Warn("no web app to serve: only the API is answered. Give its folder with -web, or put it in a folder named web beside this binary")
	}
	goBackground(func() { engine.Run(ctx) })
	goBackground(func() { handler.Totals().Run(ctx) })
	// The list of changes behind the events feed is kept short. A reader further behind than
	// what is kept is told to read everything again.
	goBackground(func() {
		tick := time.NewTicker(5 * time.Minute)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				if _, err := d.PruneChanges(ctx); err != nil && ctx.Err() == nil {
					log.Error("pruning the list of changes failed", "error", err)
				}
			}
		}
	})
	// Moods and similar titles: the published title data file, checked weekly. Nothing is
	// downloaded until a release is signed, or while the owner has it switched off.
	titleData := &titledata.Updater{DB: d, Dir: filepath.Join(*data, "title-data"), Settings: handler.Settings(), Log: log}
	// A test publication, signed with a throwaway key and served from this machine, for trying
	// the title data before a release is signed. A release never sets these.
	if key := os.Getenv("PORTICO_TITLE_DATA_KEY"); key != "" {
		if titleData.Key, err = titledata.ParseKey(key); err != nil {
			return fmt.Errorf("PORTICO_TITLE_DATA_KEY: %w", err)
		}
		titleData.Address = os.Getenv("PORTICO_TITLE_DATA_ADDRESS")
		log.Warn("Enhanced Recommendations data comes from a test publication", "address", titleData.Address)
	}
	goBackground(func() { titleData.Run(ctx) })
	// Mood rows on Home are chosen in the background, so a Home request only reads them.
	goBackground(func() { d.KeepMoodRows(ctx, log) })
	goBackground(func() { handler.KeepTrending(ctx) })
	// No write timeout: media and the events feed are long replies, and the handler itself lets
	// go of a client that has stopped taking or sending anything. Slow request headers are
	// bounded, and a connection left open with no request on it is closed after two minutes, so
	// anyone who can reach the port cannot hold connections open for nothing.
	// Messages read the log kept in the data folder.
	handler.UseLog(serverLog)
	srv := &http.Server{Addr: *listen, Handler: handler, ConnContext: handler.ConnContext, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	failed := make(chan error, 1)
	// The port, its certificates, the announcement to apps at home and the router's port mapping.
	mapped := serveNetwork(ctx, srv, handler, failed)
	localURL := localServerURL(*listen)
	log.Info("portico-server is serving", "url", localURL, "listen", *listen, "data", *data, "version", buildinfo.Version)
	if code, file, pending := handler.SetupPending(); pending {
		log.Info("first-run setup: open Portico in your browser and enter the setup code", "url", localURL, "setupCode", code, "setupCodeFile", file)
	}

	restart := false
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	case <-handler.RestartRequested():
		restart = true
		log.Info("portico-server is restarting, as the owner asked")
	case <-handler.ShutdownRequested():
		log.Info("portico-server is stopping to complete an update")
	}
	// Let requests in flight finish, then close the database. The replies held open for every
	// open app (the change feed) are ended first, or each stop would wait here its whole time.
	// What is still being sent when the time is up, a film to a player, is cut off.
	handler.EndHeldReplies()
	inFlight, cancelInFlight := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelInFlight()
	if err := srv.Shutdown(inFlight); errors.Is(err, context.DeadlineExceeded) {
		srv.Close()
	} else if err != nil {
		return err
	}
	// The work below has its own time, whatever the requests took.
	wait, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// Everything the server does by itself stops and is waited for before the database closes:
	// jobs in hand are put back to waiting, the webhook sender records the attempt it was
	// making, playback saves where everyone had got to. A restart the owner asked for has not
	// ended the context yet, so it is ended here.
	stop()
	handler.Wait(wait)
	waitFor(wait, &background)
	<-mapped
	// Where everyone had got to is saved before the database closes, and every converter stopped.
	handler.Playback().Save(wait, db.User)
	// Today's statistics so far are added to the day's totals.
	handler.Totals().Flush(wait)
	if err := engine.Shutdown(wait); err != nil {
		log.Error("stopping the streams failed", "error", err)
	}
	if wait.Err() != nil {
		log.Warn("portico-server stopped, but took too long over it, so some of its work may not have been saved")
	} else {
		log.Info("portico-server stopped cleanly")
	}
	if restart {
		return errRestart
	}
	return nil
}

// localServerURL formats a clickable local HTTP URL for the server's listen address.
func localServerURL(listen string) string {
	host, port, err := net.SplitHostPort(listen)
	if err != nil || port == "" {
		return "http://127.0.0.1:32500/"
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port) + "/"
}

// waitFor waits for a group of goroutines, or until ctx ends.
func waitFor(ctx context.Context, group *sync.WaitGroup) {
	done := make(chan struct{})
	go func() {
		group.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}
