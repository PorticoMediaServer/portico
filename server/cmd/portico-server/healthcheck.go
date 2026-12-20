package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"time"
)

// healthCheck asks the server already running on this machine, at the address this one would
// listen on, whether it is ready. A container's health check runs the server's own program
// for this, so the image needs no other tool. It asks without signing in.
func healthCheck(listen string) error {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return fmt.Errorf("the listening address is not host:port: %w", err)
	}
	// An address of every interface says where the server listens, not where to reach it.
	// Try IPv4 loopback first, then IPv6 loopback for IPv6-only hosts and containers.
	var hosts []string
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		if host == "0.0.0.0" {
			hosts = []string{"127.0.0.1"}
		} else {
			hosts = []string{"127.0.0.1", "::1"}
		}
	} else {
		hosts = []string{host}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 2 * time.Second}
	var lastErr error
	for _, candidate := range hosts {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+net.JoinHostPort(candidate, port)+"/v1/health/ready", nil)
		if reqErr != nil {
			return fmt.Errorf("the server is not answering: %w", reqErr)
		}
		response, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return fmt.Errorf("the server is not ready: it answered %d", response.StatusCode)
		}
		return nil
	}
	return fmt.Errorf("the server is not answering: %w", lastErr)
}
