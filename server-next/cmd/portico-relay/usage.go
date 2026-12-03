package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/relayproto"
)

func (e *Edge) triggerUsageFlush() {
	select {
	case e.usageNotify <- struct{}{}:
	default:
	}
}

func (e *Edge) usageLoop(ctx context.Context) {
	ticker := time.NewTicker(e.cfg.UsageInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			e.FlushUsage(ctx)
		case <-e.usageNotify:
			e.FlushUsage(ctx)
		}
	}
}

// FlushUsage sends accumulated per-server byte deltas and active stream counts to the
// control plane's POST /v1/relay/usage endpoint. Deltas are only cleared on a 2xx reply.
func (e *Edge) FlushUsage(ctx context.Context) {
	if strings.TrimSpace(e.cfg.ControlURL) == "" {
		return
	}
	reports, snapshot := e.collectUsageReports()
	if len(reports) == 0 {
		return
	}
	rollup := relayproto.UsageRollup{
		Node:    e.cfg.Node,
		Reports: reports,
	}
	body, err := json.Marshal(rollup)
	if err != nil {
		return
	}
	endpoint := strings.TrimRight(e.cfg.ControlURL, "/") + "/v1/relay/usage"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if e.cfg.NodeSecret != "" {
		req.Header.Set("Authorization", "Bearer "+e.cfg.NodeSecret)
	}
	resp, err := e.cfg.HTTPClient.Do(req)
	if err != nil {
		e.log.Warn("relay usage rollup failed", "error", err)
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
	_ = resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		e.log.Warn("relay usage rollup rejected", "status", resp.StatusCode)
		return
	}
	e.commitUsageReports(snapshot)
}

func (e *Edge) collectUsageReports() ([]relayproto.UsageReport, map[string]int64) {
	now := e.now().UTC()
	activeByServer := make(map[string]int)

	e.mu.RLock()
	for _, t := range e.tunnels {
		activeByServer[t.claims.ServerID] = int(t.active.Load())
	}
	usages := make([]*serverUsage, 0, len(e.usage))
	for _, u := range e.usage {
		usages = append(usages, u)
	}
	e.mu.RUnlock()

	var reports []relayproto.UsageReport
	snapshot := make(map[string]int64)
	for _, u := range usages {
		u.mu.Lock()
		delta := u.pendingDelta
		serverID := u.serverID
		u.mu.Unlock()
		active := activeByServer[serverID]
		if delta == 0 && active == 0 {
			continue
		}
		snapshot[serverID] = delta
		reports = append(reports, relayproto.UsageReport{
			ServerID:      serverID,
			Bytes:         delta,
			ActiveStreams: active,
			At:            now,
		})
	}
	return reports, snapshot
}

func (e *Edge) commitUsageReports(snapshot map[string]int64) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	for serverID, reported := range snapshot {
		if reported <= 0 {
			continue
		}
		if u, ok := e.usage[serverID]; ok {
			u.mu.Lock()
			u.pendingDelta -= reported
			if u.pendingDelta < 0 {
				u.pendingDelta = 0
			}
			u.mu.Unlock()
		}
	}
}
