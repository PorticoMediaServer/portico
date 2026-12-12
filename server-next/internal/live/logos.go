package live

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/dialguard"
	"github.com/PorticoMediaServer/portico/server-next/internal/metadata/fetch"
)

const (
	logoWorkers   = 6
	logoBatchSize = 100
)

// The owner chose the source's own host, which may be on their LAN (e.g. HDHomeRun),
// so it still passes through dialguard (blocking loopback, link-local, 0.0.0.0/8,
// multicast, and Portico's own listen port). Every other logo/redirect destination
// must additionally resolve to a public Internet address at the actual dial.
func logoClient(kind string, cfg LiveSourceConfig) *http.Client {
	return logoClientWith(kind, cfg, nil)
}

func (s *Service) logoClient(kind string, cfg LiveSourceConfig) *http.Client {
	if s == nil {
		return logoClientWith(kind, cfg, nil)
	}
	return logoClientWith(kind, cfg, s.control)
}

func logoClientWith(kind string, cfg LiveSourceConfig, control func(network, address string, c syscall.RawConn) error) *http.Client {
	if control == nil {
		var guard dialguard.Guard
		control = guard.Control
	}
	origin := cfg.PlaylistURL
	if kind == "xtream" {
		origin = cfg.ServerURL
	}
	if kind == "hdhomerun" {
		origin = cfg.TunerURL
	}
	source, _ := url.Parse(origin)
	own := ""
	if source != nil {
		own = strings.ToLower(strings.TrimSuffix(source.Hostname(), "."))
	}
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second, Control: control}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		if strings.Contains(host, "%") {
			return nil, fmt.Errorf("%s is not on the Internet", host)
		}
		if own != "" && strings.ToLower(strings.TrimSuffix(host, ".")) == own {
			return dialer.DialContext(ctx, network, address)
		}
		addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
		if err != nil {
			return nil, err
		}
		for _, a := range addresses {
			if a.Zone != "" || !fetch.PublicAddress(a.IP) {
				return nil, fmt.Errorf("%s is not on the Internet", host)
			}
		}
		for _, a := range addresses {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(a.IP.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			err = dialErr
		}
		if err == nil {
			err = fmt.Errorf("%s has no address", host)
		}
		return nil, err
	}
	client := newClient(5*time.Second, control)
	client.Transport = transport
	return client
}

type logoFetchOutcome struct {
	address string
	hash    string
	err     error
}

// fetchUniqueLogos fetches unique logo URLs with a bounded worker pool while
// limiting unproven or failing hosts to 1 in-flight request until a fetch from
// that host succeeds. This avoids hammering dead/rate-limiting CDNs and honors
// strict budget cancellation without queuing extra requests behind a hanging host.
func (s *Service) fetchUniqueLogos(ctx context.Context, client *http.Client, urls []string) map[string]logoFetchOutcome {
	results := make(map[string]logoFetchOutcome, len(urls))
	if len(urls) == 0 {
		return results
	}
	hostOf := func(raw string) string {
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			return strings.ToLower(u.Host)
		}
		return ""
	}
	workers := min(logoWorkers, len(urls))
	var mu sync.Mutex
	cond := sync.NewCond(&mu)
	healthyHost := map[string]bool{}
	inFlightHost := map[string]int{}
	next := 0

	// Wake any workers waiting on per-host serialization if the budget expires.
	stopWake := context.AfterFunc(ctx, func() {
		mu.Lock()
		cond.Broadcast()
		mu.Unlock()
	})
	defer stopWake()

	var wg sync.WaitGroup
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				var address, host string
				for {
					if ctx.Err() != nil || !Document.Get(s.Settings).ImportImages || next >= len(urls) {
						mu.Unlock()
						return
					}
					candidate := urls[next]
					h := hostOf(candidate)
					if healthyHost[h] || inFlightHost[h] == 0 {
						address, host = candidate, h
						next++
						inFlightHost[host]++
						break
					}
					cond.Wait()
				}
				mu.Unlock()

				hash, err := s.channelLogo(ctx, client, address)

				mu.Lock()
				inFlightHost[host]--
				if err == nil {
					healthyHost[host] = true
				}
				results[address] = logoFetchOutcome{address: address, hash: hash, err: err}
				cond.Broadcast()
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return results
}

// refreshLogos runs only after the guide and channel facts are committed. Its
// budget includes reads/writes; unattempted URLs wait for the next refresh.
func (s *Service) refreshLogos(ctx context.Context, src db.LiveSource, cfg LiveSourceConfig, rows []db.SourceChannel, seen map[string]string) {
	if !Document.Get(s.Settings).ImportImages {
		return
	}
	// Refresh serializes each source. Keep recent failures and current pending
	// URLs; URLs removed from a playlist age out after their one-day cooldown.
	s.mu.Lock()
	failed := s.logoFailures[src.PublicID]
	s.mu.Unlock()
	remaining := map[string]time.Time{}
	for address, at := range failed {
		if s.now().Before(at.Add(24 * time.Hour)) {
			remaining[address] = at
		}
	}
	for _, row := range rows {
		if at, ok := failed[row.Logo]; ok && row.BroughtIn && row.LogoHash == "" {
			remaining[row.Logo] = at
		}
	}
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.logoFailures == nil {
			s.logoFailures = map[string]map[string]time.Time{}
		}
		s.logoFailures[src.PublicID] = remaining
	}()
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	client := s.logoClient(src.Kind, cfg)
	defer client.CloseIdleConnections()
	// New URLs go first; yesterday's failures cannot consume their budget.
	for _, retry := range []bool{false, true} {
		if ctx.Err() != nil || !Document.Get(s.Settings).ImportImages {
			return
		}
		var passRows []db.SourceChannel
		var toFetch []string
		queued := map[string]bool{}
		for _, row := range rows {
			if !row.BroughtIn || row.Logo == "" || row.LogoHash != "" {
				continue
			}
			at, failedBefore := failed[row.Logo]
			if failedBefore != retry || failedBefore && s.now().Before(at.Add(24*time.Hour)) {
				continue
			}
			passRows = append(passRows, row)
			if _, tried := seen[row.Logo]; !tried && !queued[row.Logo] {
				queued[row.Logo] = true
				toFetch = append(toFetch, row.Logo)
			}
		}
		if len(passRows) == 0 {
			continue
		}
		outcomes := s.fetchUniqueLogos(ctx, client, toFetch)
		for _, address := range toFetch {
			out, attempted := outcomes[address]
			if !attempted {
				continue
			}
			// An empty entry remembers a failure for this refresh, too.
			seen[address] = out.hash
			if out.err != nil {
				remaining[address] = s.now()
				s.log.Warn("channel logo unavailable", "source", src.PublicID, "error", out.err)
			} else {
				delete(remaining, address)
			}
		}
		var batch []db.SourceChannelLogoUpdate
		flush := func() bool {
			if len(batch) == 0 {
				return true
			}
			if err := s.db.SourceChannelLogos(ctx, src.ID, batch, s.now()); err != nil {
				s.log.Warn("storing channel logo", "source", src.PublicID, "error", err)
				return false
			}
			batch = batch[:0]
			return true
		}
		for _, row := range passRows {
			if hash := seen[row.Logo]; hash != "" {
				batch = append(batch, db.SourceChannelLogoUpdate{Key: row.Key, Address: row.Logo, Hash: hash})
				if len(batch) >= logoBatchSize && !flush() {
					return
				}
			}
		}
		if !flush() {
			return
		}
	}
}

// channelLogo brings a source's picture into the ordinary artwork store. Only
// its content hash leaves the server; an unavailable logo never loses a channel.
func (s *Service) channelLogo(ctx context.Context, client *http.Client, address string) (string, error) {
	if !validLocator(address) {
		return "", fmt.Errorf("invalid logo address")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return "", err
	}
	request.Header.Set("User-Agent", Document.Get(s.Settings).IdentifyAs())
	response, err := client.Do(request)
	if err != nil {
		return "", fmt.Errorf("the logo address could not be reached")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("the picture answered %d", response.StatusCode)
	}
	const limit = 4 << 20
	data, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return "", err
	}
	if len(data) > limit {
		return "", fmt.Errorf("the picture is too large")
	}
	hash, err := s.pictures.Hash(data)
	if err != nil {
		return "", err
	}
	if isSVG(data) {
		if data, err = drawSVG(data); err != nil {
			return "", err
		}
	}
	if err := s.pictures.Put(hash, data); err != nil {
		return "", err
	}
	return hash, nil
}

var ErrSourceRefreshing = errors.New("wait for the source to finish refreshing")

// LiveLogoResult reports actual outcomes, including skipped held, failed or unattempted logos.
type LiveLogoResult struct {
	Requested int `json:"requested"`
	Imported  int `json:"imported"`
	Skipped   int `json:"skipped"`
}

func (s *Service) ImportLogos(ctx context.Context, src db.LiveSource, replace bool) (LiveLogoResult, error) {
	s.mu.Lock()
	if s.running[src.ID] != nil {
		s.mu.Unlock()
		return LiveLogoResult{}, ErrSourceRefreshing
	}
	done := make(chan struct{})
	s.running[src.ID] = done
	s.mu.Unlock()
	defer func() { s.mu.Lock(); delete(s.running, src.ID); s.mu.Unlock(); close(done) }()
	rows, err := s.db.LiveSourceLogoTargets(ctx, src.ID)
	if err != nil {
		return LiveLogoResult{}, err
	}
	result := LiveLogoResult{Requested: len(rows)}
	var cfg LiveSourceConfig
	if err := json.Unmarshal([]byte(src.Config), &cfg); err != nil {
		return LiveLogoResult{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	client := s.logoClient(src.Kind, cfg)
	defer client.CloseIdleConnections()
	var targets []db.LiveSourceLogoTarget
	var toFetch []string
	queued := map[string]bool{}
	for _, row := range rows {
		if row.Hash != "" && !replace {
			continue
		}
		targets = append(targets, row)
		if !queued[row.Address] {
			queued[row.Address] = true
			toFetch = append(toFetch, row.Address)
		}
	}
	outcomes := s.fetchUniqueLogos(ctx, client, toFetch)
	var batch []db.SourceChannelLogoUpdate
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		if err := s.db.SourceChannelLogos(ctx, src.ID, batch, s.now()); err != nil {
			return err
		}
		result.Imported += len(batch)
		batch = batch[:0]
		return nil
	}
	for _, row := range targets {
		if out := outcomes[row.Address]; out.hash != "" {
			batch = append(batch, db.SourceChannelLogoUpdate{Key: row.Key, Address: row.Address, Hash: out.hash})
			if len(batch) >= logoBatchSize {
				if err := flush(); err != nil {
					result.Skipped = result.Requested - result.Imported
					return result, err
				}
			}
		}
	}
	if err := flush(); err != nil {
		result.Skipped = result.Requested - result.Imported
		return result, err
	}
	result.Skipped = result.Requested - result.Imported
	return result, nil
}
