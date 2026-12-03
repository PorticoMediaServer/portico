package relayclient

import (
	"bytes"
	"context"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/hosted"
)

func TestDormantWhenDisabledMakesZeroNetworkCalls(t *testing.T) {
	var calls atomic.Int32
	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))

	mgr := New(Options{
		Enabled: false,
		FetchGrant: func(ctx context.Context, serverID string) (hosted.RelayGrantResult, error) {
			calls.Add(1)
			return hosted.RelayGrantResult{}, hosted.ErrRelayDormant
		},
		DormantRecheck: 20 * time.Millisecond,
		Log:            log,
	})
	mgr.Linked("srv_dormant")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		mgr.Run(ctx)
		close(done)
	}()

	time.Sleep(80 * time.Millisecond)
	cancel()
	<-done

	if calls.Load() != 0 {
		t.Fatalf("expected 0 FetchGrant calls when disabled, got %d", calls.Load())
	}
	if mgr.Status().State != "dormant" {
		t.Fatalf("status = %q, want dormant", mgr.Status().State)
	}
	if logBuf.Len() != 0 {
		t.Fatalf("expected zero warn/error logs when dormant, got %q", logBuf.String())
	}
}

func TestDormantOn404Or503HasZeroErrorSpam(t *testing.T) {
	var calls atomic.Int32
	var logBuf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))

	mgr := New(Options{
		Enabled: true,
		FetchGrant: func(ctx context.Context, serverID string) (hosted.RelayGrantResult, error) {
			calls.Add(1)
			return hosted.RelayGrantResult{RetryAfterMs: 25}, hosted.ErrRelayDormant
		},
		DormantRecheck: 25 * time.Millisecond,
		Log:            log,
	})
	mgr.Linked("srv_dormant404")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		mgr.Run(ctx)
		close(done)
	}()

	time.Sleep(90 * time.Millisecond)
	cancel()
	<-done

	if calls.Load() == 0 {
		t.Fatalf("expected at least 1 FetchGrant poll when enabled")
	}
	if mgr.Status().State != "dormant" {
		t.Fatalf("status = %q, want dormant", mgr.Status().State)
	}
	if logBuf.Len() != 0 {
		t.Fatalf("expected zero info/warn/error logs on dormant 404/503, got %q", logBuf.String())
	}
}
