// Package relayclient manages portico-server's dormant-by-default outbound blind-TLS
// relay tunnel to portico-relay and exposes accepted mux streams as a net.Listener.
package relayclient

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/hosted"
	"github.com/PorticoMediaServer/portico/server-next/internal/relayproto"
)

const (
	defaultBaseBackoff    = time.Second
	defaultMaxBackoff     = time.Minute
	defaultDormantRecheck = 15 * time.Minute
	defaultKeepAlive      = 30 * time.Second
	defaultDialTimeout    = 10 * time.Second
)

// Options configures a relayclient Manager.
type Options struct {
	// Enabled must be true before the manager ever contacts Portico Services or dials a relay.
	// False (the default) keeps the manager 100% dormant with zero network traffic.
	Enabled bool
	// FetchGrant retrieves a signed relay grant for serverID from Portico Services.
	FetchGrant func(ctx context.Context, serverID string) (hosted.RelayGrantResult, error)
	// TLSConfig optionally overrides TLS settings when dialing TunnelAddress (e.g. in tests).
	TLSConfig *tls.Config
	// DialContext optionally overrides the TCP dialer used before TLS handshaking.
	DialContext func(ctx context.Context, network, addr string) (net.Conn, error)
	// KeepAlive configures mux ping interval; negative disables keepalive pings.
	KeepAlive time.Duration
	// BaseBackoff and MaxBackoff bound jittered exponential reconnect backoff.
	BaseBackoff time.Duration
	MaxBackoff  time.Duration
	// DormantRecheck controls how long to wait after a 404/503 dormant answer when no
	// RetryAfterMs was specified.
	DormantRecheck time.Duration
	// Log receives internal diagnostic messages (never noisy on dormant 404/503).
	Log *slog.Logger
	// Now overrides the clock for tests.
	Now func() time.Time
}

// Status is an internal snapshot of the relay manager's state.
type Status struct {
	State                string
	PublicOrigin         string
	MaxStreamBitrateBps  int64
	MaxConcurrentStreams int
	MonthlyBytesQuota    int64
	MonthlyBytesUsed     int64
}

// Manager maintains the outbound relay tunnel when linked and enabled, and stays completely
// dormant otherwise.
type Manager struct {
	opts Options
	log  *slog.Logger
	now  func() time.Time

	listener *relayListener
	wake     chan struct{}

	mu       sync.Mutex
	enabled  bool
	serverID string
	active   *relayproto.Session
	status   Status
}

// New creates a Manager. Call Run(ctx) in a background goroutine and pass Listener() to tlsport.
func New(opts Options) *Manager {
	if opts.Log == nil {
		opts.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.BaseBackoff <= 0 {
		opts.BaseBackoff = defaultBaseBackoff
	}
	if opts.MaxBackoff <= 0 {
		opts.MaxBackoff = defaultMaxBackoff
	}
	if opts.DormantRecheck <= 0 {
		opts.DormantRecheck = defaultDormantRecheck
	}
	if opts.KeepAlive == 0 {
		opts.KeepAlive = defaultKeepAlive
	}
	return &Manager{
		opts:     opts,
		log:      opts.Log,
		now:      opts.Now,
		listener: newRelayListener(),
		wake:     make(chan struct{}, 1),
		enabled:  opts.Enabled,
		status:   Status{State: "dormant"},
	}
}

// Listener returns the net.Listener delivering relayed client connections.
// Each accepted net.Conn implements RelayContext() (int64, int, bool).
func (m *Manager) Listener() net.Listener { return m.listener }

// Linked informs the manager that this server is linked under serverID.
func (m *Manager) Linked(serverID string) {
	m.mu.Lock()
	changed := m.serverID != serverID
	m.serverID = serverID
	m.mu.Unlock()
	if changed {
		m.notify()
	}
}

// Unlinked informs the manager that this server is no longer linked, closing any active tunnel.
func (m *Manager) Unlinked() {
	m.mu.Lock()
	m.serverID = ""
	sess := m.active
	m.active = nil
	m.status = Status{State: "dormant"}
	m.mu.Unlock()
	if sess != nil {
		_ = sess.Close()
	}
	m.notify()
}

// SetEnabled toggles whether the manager may request relay grants and open tunnels.
func (m *Manager) SetEnabled(enabled bool) {
	m.mu.Lock()
	changed := m.enabled != enabled
	m.enabled = enabled
	var sess *relayproto.Session
	if !enabled {
		sess = m.active
		m.active = nil
		m.status = Status{State: "dormant"}
	}
	m.mu.Unlock()
	if sess != nil {
		_ = sess.Close()
	}
	if changed {
		m.notify()
	}
}

// Status returns a snapshot of the manager's current state.
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

func (m *Manager) notify() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// Run drives the dormant/connect/reconnect loop until ctx is cancelled.
func (m *Manager) Run(ctx context.Context) {
	defer m.listener.Close()
	attempt := 0
	for ctx.Err() == nil {
		serverID, enabled := m.target()
		if !enabled || serverID == "" || m.opts.FetchGrant == nil {
			attempt = 0
			m.setStatus(Status{State: "dormant"})
			if !m.wait(ctx, 0) {
				return
			}
			continue
		}

		res, err := m.opts.FetchGrant(ctx, serverID)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			switch {
			case errors.Is(err, hosted.ErrRelayDormant):
				attempt = 0
				m.setStatus(Status{State: "dormant"})
				waitFor := m.opts.DormantRecheck
				if res.RetryAfterMs > 0 {
					waitFor = time.Duration(res.RetryAfterMs) * time.Millisecond
				}
				m.wait(ctx, waitFor)
			case errors.Is(err, hosted.ErrRelayQuotaExceeded):
				attempt = 0
				m.setStatus(Status{State: "quota_exceeded"})
				m.wait(ctx, m.opts.DormantRecheck)
			default:
				m.setStatus(Status{State: "connecting"})
				m.wait(ctx, m.backoff(attempt))
				attempt++
			}
			continue
		}

		connected, quotaExceeded, err := m.runTunnel(ctx, res)
		if ctx.Err() != nil {
			return
		}
		if connected {
			attempt = 0
		}
		if quotaExceeded {
			m.setStatus(Status{State: "quota_exceeded"})
			m.wait(ctx, m.opts.DormantRecheck)
			continue
		}
		if err != nil {
			m.log.Debug("relay tunnel disconnected", "error", err)
			m.wait(ctx, m.backoff(attempt))
			attempt++
		}
	}
}

func (m *Manager) target() (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.serverID, m.enabled
}

func (m *Manager) setStatus(st Status) {
	m.mu.Lock()
	m.status = st
	m.mu.Unlock()
}

func (m *Manager) wait(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		select {
		case <-ctx.Done():
			return false
		case <-m.wake:
			return true
		}
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-m.wake:
		return true
	case <-timer.C:
		return true
	}
}

func (m *Manager) backoff(attempt int) time.Duration {
	if attempt < 0 {
		attempt = 0
	}
	shift := min(attempt, 10)
	d := m.opts.BaseBackoff << shift
	if d > m.opts.MaxBackoff {
		d = m.opts.MaxBackoff
	}
	// +/- 20% jitter so reconnecting servers do not synchronize.
	factor := 0.8 + rand.Float64()*0.4
	return max(time.Duration(float64(d)*factor), 10*time.Millisecond)
}

func (m *Manager) runTunnel(ctx context.Context, res hosted.RelayGrantResult) (connected bool, quotaExceeded bool, err error) {
	m.setStatus(Status{State: "connecting", PublicOrigin: res.Relay.PublicOrigin})
	tlsConn, err := m.dialTunnel(ctx, res.Relay.TunnelAddress)
	if err != nil {
		return false, false, err
	}

	_ = tlsConn.SetDeadline(time.Now().Add(defaultDialTimeout))
	if err := relayproto.WriteHandshake(tlsConn, res.Grant); err != nil {
		_ = tlsConn.Close()
		return false, false, err
	}
	status, msg, err := relayproto.ReadHandshakeReply(tlsConn)
	if err != nil {
		_ = tlsConn.Close()
		return false, false, err
	}
	if status != relayproto.StatusOK {
		_ = tlsConn.Close()
		if status == relayproto.StatusQuotaExceeded {
			return false, true, fmt.Errorf("%w: %s", hosted.ErrRelayQuotaExceeded, msg)
		}
		return false, false, fmt.Errorf("%w: status=%d %s", relayproto.ErrHandshakeFailed, status, msg)
	}
	_ = tlsConn.SetDeadline(time.Time{})

	keepAlive := m.opts.KeepAlive
	if keepAlive < 0 {
		keepAlive = 0
	}
	sess := relayproto.NewServerSession(tlsConn, relayproto.MuxConfig{KeepAliveInterval: keepAlive})

	m.mu.Lock()
	if !m.enabled || m.serverID == "" {
		m.mu.Unlock()
		_ = sess.Close()
		return false, false, nil
	}
	m.active = sess
	m.status = Status{
		State:                "active",
		PublicOrigin:         res.Relay.PublicOrigin,
		MaxStreamBitrateBps:  res.Relay.MaxStreamBitrateBps,
		MaxConcurrentStreams: res.Relay.MaxConcurrentStreams,
		MonthlyBytesQuota:    res.Relay.MonthlyBytesQuota,
		MonthlyBytesUsed:     res.Relay.MonthlyBytesUsed,
	}
	m.mu.Unlock()

	defer func() {
		m.mu.Lock()
		if m.active == sess {
			m.active = nil
		}
		m.mu.Unlock()
		_ = sess.Close()
	}()

	// Proactively rotate before the grant expires.
	var refreshTimer *time.Timer
	var refreshCh <-chan time.Time
	if !res.Relay.ExpiresAt.IsZero() {
		ttl := res.Relay.ExpiresAt.Sub(m.now())
		if ttl > 0 {
			renewIn := max(ttl*3/4, ttl-5*time.Minute)
			if renewIn > 0 {
				refreshTimer = time.NewTimer(renewIn)
				refreshCh = refreshTimer.C
				defer refreshTimer.Stop()
			}
		}
	}

	// Pump accepted mux streams into the listener until session ends or ctx/refresh triggers.
	acceptDone := make(chan error, 1)
	go func() {
		for {
			st, err := sess.AcceptStream()
			if err != nil {
				acceptDone <- err
				return
			}
			rc := &RelayConn{
				Stream:               st,
				maxStreamBitrateBps:  res.Relay.MaxStreamBitrateBps,
				maxConcurrentStreams: res.Relay.MaxConcurrentStreams,
			}
			if !m.listener.enqueue(rc) {
				_ = rc.Close()
				acceptDone <- net.ErrClosed
				return
			}
		}
	}()

	select {
	case err = <-acceptDone:
		return true, false, err
	case <-refreshCh:
		_ = sess.Close()
		<-acceptDone
		return true, false, nil
	case <-ctx.Done():
		_ = sess.Close()
		<-acceptDone
		return true, false, ctx.Err()
	}
}

func (m *Manager) dialTunnel(ctx context.Context, addr string) (*tls.Conn, error) {
	dialCtx, cancel := context.WithTimeout(ctx, defaultDialTimeout)
	defer cancel()

	var tlsCfg *tls.Config
	if m.opts.TLSConfig != nil {
		tlsCfg = m.opts.TLSConfig.Clone()
	} else {
		tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	if tlsCfg.ServerName == "" {
		if host, _, err := net.SplitHostPort(addr); err == nil {
			tlsCfg.ServerName = host
		}
	}

	var rawConn net.Conn
	var err error
	if m.opts.DialContext != nil {
		rawConn, err = m.opts.DialContext(dialCtx, "tcp", addr)
	} else {
		var d net.Dialer
		rawConn, err = d.DialContext(dialCtx, "tcp", addr)
	}
	if err != nil {
		return nil, err
	}
	tlsConn := tls.Client(rawConn, tlsCfg)
	if err := tlsConn.HandshakeContext(dialCtx); err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	return tlsConn, nil
}

// RelayConn wraps a mux stream accepted from portico-relay and exposes the relay's
// bitrate and concurrency limits via RelayContext().
type RelayConn struct {
	*relayproto.Stream
	maxStreamBitrateBps  int64
	maxConcurrentStreams int
}

// RelayContext reports the relay grant's stream bitrate cap and concurrent stream cap.
func (c *RelayConn) RelayContext() (maxStreamBitrateBps int64, maxConcurrentStreams int, ok bool) {
	return c.maxStreamBitrateBps, c.maxConcurrentStreams, true
}

// RemoteAddr returns a non-local relay address so relayed peers never match home networks.
func (c *RelayConn) RemoteAddr() net.Addr { return relayAddr("relay") }

// LocalAddr returns the relay listener address.
func (c *RelayConn) LocalAddr() net.Addr { return relayAddr("relay-local") }

type relayAddr string

func (a relayAddr) Network() string { return "relay" }
func (a relayAddr) String() string  { return string(a) }

type relayListener struct {
	ch        chan net.Conn
	done      chan struct{}
	closeOnce sync.Once
}

func newRelayListener() *relayListener {
	return &relayListener{
		ch:   make(chan net.Conn, 64),
		done: make(chan struct{}),
	}
}

func (l *relayListener) enqueue(c net.Conn) bool {
	select {
	case <-l.done:
		return false
	case l.ch <- c:
		return true
	}
}

func (l *relayListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ch:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *relayListener) Close() error {
	l.closeOnce.Do(func() {
		close(l.done)
		for {
			select {
			case c := <-l.ch:
				_ = c.Close()
			default:
				return
			}
		}
	})
	return nil
}

func (l *relayListener) Addr() net.Addr { return relayAddr("relay") }
