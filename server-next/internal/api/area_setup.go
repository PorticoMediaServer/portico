package api

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/certclient"
	"github.com/PorticoMediaServer/portico/server-next/internal/hosted"
	"github.com/PorticoMediaServer/portico/server-next/internal/portmap"
	"github.com/PorticoMediaServer/portico/server-next/internal/publicaddr"
	"github.com/PorticoMediaServer/portico/server-next/internal/relayclient"
	"github.com/PorticoMediaServer/portico/server-next/internal/strm"
	"github.com/PorticoMediaServer/portico/server-next/internal/tlsport"
)

// setupArea is what setup and remote access (area 2) keeps on the server. Add this area's fields here and its start-up
// to startSetup, in this file, so that building the area never edits server.go.
type setupArea struct {
	strm *strm.Client
	// networkLog is shared by network services and their API callbacks.
	networkLog *slog.Logger
	// portico gets a server linked to a Portico Account its Portico address and certificate,
	// in the background. It contacts nothing until the link's client says the server is
	// linked (portico.Linked, with the link's issue time), so a server with local sign-in
	// never does.
	portico atomic.Pointer[certclient.Client]
	// setupCode is what creating the owner needs. It is made at start while there is no
	// account, and written to the log and to setupFile, never sent to an app. See setup.go.
	setupCode, setupFile string
	// access is the owner's remote access settings. See remote_access.go.
	access remoteState
	// certs is the certificate for the owner's own address, read from the Keys folder.
	certs *tlsport.Store
	// ports asks the home router to open the public port. It asks nothing until
	// ServeNetwork runs it, which tests never do.
	ports  *portmap.Mapper
	ports6 *portmap.Mapper
	// public finds the server's public address from outside services; like ports, it asks
	// nothing until ServeNetwork runs it.
	public *publicaddr.Finder
	// hosted is what request handlers ask of Portico Services: approvals, and checking what
	// it signed. It is the link's client; tests put a client for a fake service here.
	hosted hosted.Service
	// link keeps this server's link to Portico Services up to date in the background. It
	// contacts nothing unless the server is linked to a Portico Account, so a server with
	// local sign-in never does. See portico_link.go.
	link *porticoLink
	// relay manages the dormant-by-default blind-TLS relay tunnel. See relay_limits.go.
	relay        *relayclient.Manager
	relayStreams relayStreamTracker
}

func (s *Server) porticoClient() *certclient.Client { return s.portico.Load() }

// startSetup builds this area's services and registers its routes and job kinds. New calls it
// once, after the job runner exists and before the jobs left from the last run are taken up.
func (s *Server) startSetup(ctx context.Context) error {
	s.networkLog = s.log.With("log_kind", "network")
	portico := certclient.New(certclient.Options{ServerID: s.id, Key: s.identity.key, Keys: filepath.Join(s.dataDir, "Keys"),
		Log: s.networkLog, Now: func() time.Time { return s.now() }, OnChange: s.porticoCertificate})
	s.portico.Store(portico)
	s.goBackground(func() { portico.Run(ctx) })
	if err := s.loadSetupCode(ctx, s.dataDir); err != nil {
		return err
	}
	if err := s.resetRemoteAccess(ctx, s.dataDir); err != nil {
		return err
	}
	if err := s.loadNetworks(ctx); err != nil {
		return err
	}
	s.certs = tlsport.NewStore(filepath.Join(s.dataDir, "Keys"), s.networkLog, func() time.Time { return s.now() })
	// Enhanced waits on the owner's own certificate until it is loaded and valid for the address.
	s.access.ownCertificateUsable = func() bool { return s.certs.Status().State == "ok" }
	s.access.homeKnown = func() bool { return len(s.networks().Home) > 0 }
	s.ports = portmap.New(s.networkLog, nil)
	s.ports.OnChange = s.addressesChanged
	s.ports6 = portmap.NewIPv6(s.networkLog, func() portmap.Router {
		s.access.mu.RLock()
		bound := s.access.listenIP
		s.access.mu.RUnlock()
		return portmap.DefaultIPv6Router(bound)
	})
	s.ports6.OnChange = s.addressesChanged
	s.public = publicaddr.New(s.networkLog)
	// A new public address, or a change of this machine's own, changes the addresses the
	// server publishes; the signed document is sent again through OnAddressesChange.
	s.public.OnChange = func(address string) {
		s.networkLog.Info("this server's public address changed", "address", address)
		s.addressesChanged()
	}
	s.public.OnLocalChange = func() {
		s.ports.Check()
		s.ports6.Check()
		s.addressesChanged()
	}
	if err := s.loadRemoteAccess(ctx); err != nil {
		return err
	}
	s.networkRoutes()
	s.remoteAccessRoutes()
	s.setupRoutes()
	s.signInKindRoutes()
	if err := s.startPortico(ctx); err != nil {
		return err
	}
	// Relay stays 100% dormant by default (zero background traffic unless explicitly enabled).
	s.relay = relayclient.New(relayclient.Options{
		Enabled:    os.Getenv("PORTICO_RELAY_ENABLED") == "1",
		FetchGrant: s.link.client.RelayGrant,
		Log:        s.networkLog,
		Now:        func() time.Time { return s.now() },
	})
	s.goBackground(func() { s.relay.Run(ctx) })
	// Whatever must hear that the server is linked, or no longer is, is set on s.link here
	// (onLinked, onUnlinked, published), above the line that starts its background work.
	// The certificate client asks for the server's address and certificate only between the
	// two: told of a link it begins, and told the link has ended it stops for good.
	s.link.onLinked = s.porticoLinked
	s.link.onUnlinked = s.porticoUnlinked
	// The server's document carries the addresses it publishes; a change of address is looked
	// at at once, and the link's own gap decides when it is sent.
	s.link.published = s.porticoPublished
	s.OnAddressesChange(s.porticoWake)
	s.link.run()
	return nil
}
