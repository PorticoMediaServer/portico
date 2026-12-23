package hosted

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/relayproto"
)

func TestClientRelayGrant(t *testing.T) {
	_, srvKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_, ctlKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)

	t.Run("active grant", func(t *testing.T) {
		claims := relayproto.GrantClaims{
			Version:              1,
			ServerID:             "srv_abc",
			Namespace:            "ptc-abcdefghijklmnopqrst",
			Node:                 "us-east-1",
			TunnelAddress:        "relay-us-east-1.getportico.tv:8443",
			PublicOrigin:         "https://relay.ptc-abcdefghijklmnopqrst.portico.direct",
			MaxStreamBitrateBps:  4_000_000,
			MaxConcurrentStreams: 2,
			MonthlyBytesQuota:    50 << 30,
			MonthlyBytesUsed:     1 << 20,
			IssuedAt:             now,
			ExpiresAt:            now.Add(time.Hour),
		}
		tok, err := relayproto.SignGrant(ctlKey, claims)
		if err != nil {
			t.Fatal(err)
		}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost || r.URL.Path != "/v1/servers/srv_abc/relay/grant" {
				t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(RelayGrantResult{Grant: tok, Relay: claims, RetryAfterMs: 30_000})
		}))
		defer srv.Close()

		c := New(Options{Origin: srv.URL, HTTP: srv.Client(), ServerID: "srv_abc", Key: srvKey, Now: func() time.Time { return now }})
		res, err := c.RelayGrant(context.Background(), "srv_abc")
		if err != nil {
			t.Fatalf("RelayGrant: %v", err)
		}
		if res.Grant != tok || res.Relay.MaxStreamBitrateBps != 4_000_000 || res.Relay.MaxConcurrentStreams != 2 {
			t.Fatalf("unexpected grant result: %+v", res)
		}
	})

	t.Run("404 returns ErrRelayDormant", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"not_found","message":"relay disabled"}}`))
		}))
		defer srv.Close()
		c := New(Options{Origin: srv.URL, HTTP: srv.Client(), ServerID: "srv_abc", Key: srvKey})
		if _, err := c.RelayGrant(context.Background(), "srv_abc"); !errors.Is(err, ErrRelayDormant) {
			t.Fatalf("expected ErrRelayDormant, got %v", err)
		}
	})

	t.Run("503 returns BusyError with its wait, not ErrRelayDormant", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Retry-After", "120")
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer srv.Close()
		c := New(Options{Origin: srv.URL, HTTP: srv.Client(), ServerID: "srv_abc", Key: srvKey})
		_, err := c.RelayGrant(context.Background(), "srv_abc")
		var busy *BusyError
		if !errors.As(err, &busy) || errors.Is(err, ErrRelayDormant) {
			t.Fatalf("expected BusyError alone, got %v", err)
		}
		if busy.Wait != 2*time.Minute {
			t.Fatalf("Wait = %v, want 2m", busy.Wait)
		}
	})

	t.Run("403 quota_exceeded returns ErrRelayQuotaExceeded with quotaResetsAt", func(t *testing.T) {
		resetAt := now.Add(48 * time.Hour)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"quota_exceeded","message":"monthly relay quota exhausted"},"quotaResetsAt":"` + resetAt.Format(time.RFC3339) + `"}`))
		}))
		defer srv.Close()
		c := New(Options{Origin: srv.URL, HTTP: srv.Client(), ServerID: "srv_abc", Key: srvKey})
		res, err := c.RelayGrant(context.Background(), "srv_abc")
		if !errors.Is(err, ErrRelayQuotaExceeded) {
			t.Fatalf("expected ErrRelayQuotaExceeded, got %v", err)
		}
		if !res.Relay.QuotaResetsAt.Equal(resetAt) {
			t.Fatalf("QuotaResetsAt = %v, want %v", res.Relay.QuotaResetsAt, resetAt)
		}
	})

	t.Run("409 name_space_missing returns ErrRelayDormant", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"name_space_missing","message":"no namespace"}}`))
		}))
		defer srv.Close()
		c := New(Options{Origin: srv.URL, HTTP: srv.Client(), ServerID: "srv_abc", Key: srvKey})
		if _, err := c.RelayGrant(context.Background(), "srv_abc"); !errors.Is(err, ErrRelayDormant) {
			t.Fatalf("expected ErrRelayDormant, got %v", err)
		}
	})

	t.Run("404 server_unknown returns ErrRelayDormant", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"server_unknown","message":"unknown server"}}`))
		}))
		defer srv.Close()
		c := New(Options{Origin: srv.URL, HTTP: srv.Client(), ServerID: "srv_abc", Key: srvKey})
		if _, err := c.RelayGrant(context.Background(), "srv_abc"); !errors.Is(err, ErrRelayDormant) {
			t.Fatalf("expected ErrRelayDormant, got %v", err)
		}
	})
}
