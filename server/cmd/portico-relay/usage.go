package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/relayproto"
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

// FlushUsage sends accumulated per-server byte deltas and open connection counts to the
// control plane's POST /v1/relay/usage endpoint. Bytes that were not answered with a 2xx are
// sent again as the same report, so the control plane can tell it has already counted them.
func (e *Edge) FlushUsage(ctx context.Context) {
	if strings.TrimSpace(e.cfg.ControlURL) == "" {
		e.forgetIdleServers()
		return
	}
	defer e.forgetIdleServers()
	reports := e.collectUsageReports()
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
	e.commitUsageReports(reports)
}

// usageBatch is bytes sent under one report ID. It is kept, unchanged, until the control plane
// answers that it has them; bytes counted meanwhile go in the next one.
type usageBatch struct {
	id    string
	bytes int64
}

func (e *Edge) collectUsageReports() []relayproto.UsageReport {
	now := e.now().UTC()

	e.mu.RLock()
	usages := make([]*serverUsage, 0, len(e.usage))
	for _, u := range e.usage {
		usages = append(usages, u)
	}
	e.mu.RUnlock()

	var reports []relayproto.UsageReport
	for _, u := range usages {
		active := u.conns.count()
		u.mu.Lock()
		if u.unconfirmed.id == "" && u.pendingDelta > 0 {
			u.unconfirmed = usageBatch{id: rand.Text(), bytes: u.pendingDelta}
			u.pendingDelta = 0
		}
		batch := u.unconfirmed
		u.mu.Unlock()
		if batch.id == "" {
			if active == 0 {
				continue
			}
			batch.id = rand.Text() // no bytes, so nothing to count twice
		}
		reports = append(reports, relayproto.UsageReport{
			ID:            batch.id,
			ServerID:      u.serverID,
			Bytes:         batch.bytes,
			ActiveStreams: active,
			At:            now,
		})
	}
	return reports
}

func (e *Edge) commitUsageReports(reports []relayproto.UsageReport) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	for _, report := range reports {
		if u, ok := e.usage[report.ServerID]; ok {
			u.mu.Lock()
			if u.unconfirmed.id == report.ID {
				u.unconfirmed = usageBatch{}
			}
			u.mu.Unlock()
		}
	}
}

// forgetIdleServers drops what is held for servers that have gone: no connection, nothing left
// to report, and every grant they were given expired. Until then the entry is what refuses an
// older grant used again.
func (e *Edge) forgetIdleServers() {
	now := e.now()
	reported := strings.TrimSpace(e.cfg.ControlURL) != ""
	e.mu.Lock()
	defer e.mu.Unlock()
	for id, u := range e.usage {
		u.mu.Lock()
		unsent := reported && (u.pendingDelta > 0 || u.unconfirmed.id != "")
		gone := !unsent && !now.Before(u.expiresAt)
		u.mu.Unlock()
		if gone && u.conns.count() == 0 {
			delete(e.usage, id)
		}
	}
}
