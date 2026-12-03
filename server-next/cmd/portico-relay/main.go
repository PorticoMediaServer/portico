// Command portico-relay runs Portico's stateless blind-TLS SNI relay edge.
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/PorticoMediaServer/portico/server-next/internal/relayproto"
)

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(log); err != nil {
		log.Error("portico-relay stopped with error", "error", err)
		os.Exit(1)
	}
}

func envOr(name, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return fallback
}

func run(log *slog.Logger) error {
	tunnelAddr := flag.String("tunnel-addr", envOr("PORTICO_RELAY_TUNNEL_ADDR", ":8443"), "TLS listen address for portico-server tunnels")
	publicAddr := flag.String("public-addr", envOr("PORTICO_RELAY_PUBLIC_ADDR", ":443"), "raw TCP listen address for blind-TLS public clients")
	tunnelCert := flag.String("tunnel-cert", envOr("PORTICO_RELAY_TUNNEL_CERT", ""), "PEM certificate file for the tunnel TLS listener")
	tunnelKey := flag.String("tunnel-key", envOr("PORTICO_RELAY_TUNNEL_KEY", ""), "PEM private key file for the tunnel TLS listener")
	controlPub := flag.String("control-pubkey", envOr("PORTICO_RELAY_CONTROL_PUBKEY", ""), "Ed25519 control-plane public key (file path or PEM/base64 string)")
	controlURL := flag.String("control-url", envOr("PORTICO_RELAY_CONTROL_URL", ""), "control plane base URL for POST /v1/relay/usage rollups")
	node := flag.String("node", envOr("PORTICO_RELAY_NODE", ""), "relay edge node identifier")
	nodeSecret := flag.String("node-secret", envOr("PORTICO_RELAY_NODE_SECRET", ""), "bearer secret for POST /v1/relay/usage")
	usageInterval := flag.Duration("usage-interval", defaultUsageInterval, "interval between background usage rollups")
	flag.Parse()

	pubKey, err := loadPublicKey(*controlPub)
	if err != nil {
		return fmt.Errorf("control-pubkey: %w", err)
	}
	if *tunnelCert == "" || *tunnelKey == "" {
		return errors.New("both -tunnel-cert and -tunnel-key are required")
	}
	cert, err := tls.LoadX509KeyPair(*tunnelCert, *tunnelKey)
	if err != nil {
		return fmt.Errorf("load tunnel TLS key pair: %w", err)
	}
	tlsCfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	}

	tunnelLn, err := tls.Listen("tcp", *tunnelAddr, tlsCfg)
	if err != nil {
		return fmt.Errorf("listen tunnel %s: %w", *tunnelAddr, err)
	}
	defer tunnelLn.Close()

	publicLn, err := net.Listen("tcp", *publicAddr)
	if err != nil {
		return fmt.Errorf("listen public %s: %w", *publicAddr, err)
	}
	defer publicLn.Close()

	edge, err := NewEdge(EdgeConfig{
		Node:          *node,
		ControlPubKey: pubKey,
		ControlURL:    *controlURL,
		NodeSecret:    *nodeSecret,
		UsageInterval: *usageInterval,
		Log:           log,
	})
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	log.Info("portico-relay listening", "node", *node, "tunnelAddr", tunnelLn.Addr().String(), "publicAddr", publicLn.Addr().String())
	return edge.Serve(ctx, tunnelLn, publicLn)
}

func loadPublicKey(spec string) (ed25519.PublicKey, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return nil, errors.New("empty value")
	}
	if raw, err := os.ReadFile(spec); err == nil {
		return relayproto.ParsePublicKey(raw)
	}
	return relayproto.ParsePublicKey([]byte(spec))
}
