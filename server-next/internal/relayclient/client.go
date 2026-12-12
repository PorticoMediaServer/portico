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
	"sync/atomic"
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
	defaultDrainTimeout   = 5 * time.Minute
	defaultIdleDrainGrace = 250 * time.Millisecond
	drainPollInterval     = 50 * time.Millisecond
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
	// DrainTimeout bounds how long a superseded relay session remains open during
	// make-before-break grant rotation so in-flight streams can finish. Zero uses
	// defaultDrainTimeout; negative closes superseded sessions immediately.
	DrainTimeout time.Duration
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

type managedSession struct {
	sess        *relayproto.Session
	res         hosted.RelayGrantResult
	acceptDone  chan struct{}
	activeConns atomic.Int64
	drainNotify chan struct{}
}

func (ms *managedSession) signalDrainCheck() {
	select {
	case ms.drainNotify <- struct{}{}:
	default:
	}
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
	active   *managedSession
	draining map[*managedSession]struct{}
	status   Status

	drainWG sync.WaitGroup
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
	if opts.DrainTimeout == 0 {
		opts.DrainTimeout = defaultDrainTimeout
	}
	return &Manager{
		opts:     opts,
		log:      opts.Log,
		now:      opts.Now,
		listener: newRelayListener(),
		wake:     make(chan struct{}, 1),
		enabled:  opts.Enabled,
		draining: make(map[*managedSession]struct{}),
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

// Unlinked informs the manager that this server is no longer linked, closing any active or draining tunnels.
func (m *Manager) Unlinked() {
	m.mu.Lock()
	m.serverID = ""
	sessions := m.detachAllSessionsLocked()
	m.status = Status{State: "dormant"}
	m.mu.Unlock()
	for _, ms := range sessions {
		_ = ms.sess.Close()
	}
	m.notify()
}

// SetEnabled toggles whether the manager may request relay grants and open tunnels.
func (m *Manager) SetEnabled(enabled bool) {
	m.mu.Lock()
	changed := m.enabled != enabled
	m.enabled = enabled
	var sessions []*managedSession
	if !enabled {
		sessions = m.detachAllSessionsLocked()
		m.status = Status{State: "dormant"}
	}
	m.mu.Unlock()
	for _, ms := range sessions {
		_ = ms.sess.Close()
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

// DrainingCount returns the number of superseded relay sessions currently draining in-flight streams.
func (m *Manager) DrainingCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.draining)
}

func (m *Manager) detachAllSessionsLocked() []*managedSession {
	var sessions []*managedSession
	if m.active != nil {
		sessions = append(sessions, m.active)
		m.active = nil
	}
	for ms := range m.draining {
		sessions = append(sessions, ms)
	}
	clear(m.draining)
	return sessions
}

func (m *Manager) closeAllSessions() {
	m.mu.Lock()
	sessions := m.detachAllSessionsLocked()
	m.mu.Unlock()
	for _, ms := range sessions {
		_ = ms.sess.Close()
	}
}

func (m *Manager) notify() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// Run drives the dormant/connect/reconnect loop until ctx is cancelled.
func (m *Manager) Run(ctx context.Context) {
	defer func() {
		_ = m.listener.Close()
		m.closeAllSessions()
		m.drainWG.Wait()
	}()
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

		outcome := m.runTunnel(ctx, res)
		if ctx.Err() != nil {
			return
		}
		if outcome.connected {
			attempt = 0
		}
		if outcome.dormant {
			m.setStatus(Status{State: "dormant"})
			waitFor := m.opts.DormantRecheck
			if outcome.retryAfterMs > 0 {
				waitFor = time.Duration(outcome.retryAfterMs) * time.Millisecond
			}
			m.wait(ctx, waitFor)
			continue
		}
		if outcome.quotaExceeded {
			m.setStatus(Status{State: "quota_exceeded"})
			m.wait(ctx, m.opts.DormantRecheck)
			continue
		}
		if outcome.err != nil {
			m.log.Debug("relay tunnel disconnected", "error", outcome.err)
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

func activeStatus(res hosted.RelayGrantResult) Status {
	return Status{
		State:                "active",
		PublicOrigin:         res.Relay.PublicOrigin,
		MaxStreamBitrateBps:  res.Relay.MaxStreamBitrateBps,
		MaxConcurrentStreams: res.Relay.MaxConcurrentStreams,
		MonthlyBytesQuota:    res.Relay.MonthlyBytesQuota,
		MonthlyBytesUsed:     res.Relay.MonthlyBytesUsed,
	}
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

type tunnelOutcome struct {
	connected     bool
	quotaExceeded bool
	dormant       bool
	retryAfterMs  int64
	err           error
}

type rotateResult uint8

const (
	rotateSuccess rotateResult = iota
	rotateDormant
	rotateQuotaExceeded
	rotateDisabled
	rotateCurClosed
)

func (m *Manager) dialAndAuth(ctx context.Context, res hosted.RelayGrantResult) (*relayproto.Session, bool, error) {
	tlsConn, err := m.dialTunnel(ctx, res.Relay.TunnelAddress)
	if err != nil {
		return nil, false, err
	}

	_ = tlsConn.SetDeadline(time.Now().Add(defaultDialTimeout))
	if err := relayproto.WriteHandshake(tlsConn, res.Grant); err != nil {
		_ = tlsConn.Close()
		return nil, false, err
	}
	status, msg, err := relayproto.ReadHandshakeReply(tlsConn)
	if err != nil {
		_ = tlsConn.Close()
		return nil, false, err
	}
	if status != relayproto.StatusOK {
		_ = tlsConn.Close()
		if status == relayproto.StatusQuotaExceeded {
			return nil, true, fmt.Errorf("%w: %s", hosted.ErrRelayQuotaExceeded, msg)
		}
		return nil, false, fmt.Errorf("%w: status=%d %s", relayproto.ErrHandshakeFailed, status, msg)
	}
	_ = tlsConn.SetDeadline(time.Time{})

	keepAlive := m.opts.KeepAlive
	if keepAlive < 0 {
		keepAlive = 0
	}
	sess := relayproto.NewServerSession(tlsConn, relayproto.MuxConfig{KeepAliveInterval: keepAlive})
	return sess, false, nil
}

func (m *Manager) startManagedSession(sess *relayproto.Session, res hosted.RelayGrantResult) *managedSession {
	ms := &managedSession{
		sess:        sess,
		res:         res,
		acceptDone:  make(chan struct{}),
		drainNotify: make(chan struct{}, 1),
	}
	go func() {
		defer close(ms.acceptDone)
		for {
			st, err := sess.AcceptStream()
			if err != nil {
				return
			}
			ms.activeConns.Add(1)
			rc := &RelayConn{
				Stream:               st,
				maxStreamBitrateBps:  res.Relay.MaxStreamBitrateBps,
				maxConcurrentStreams: res.Relay.MaxConcurrentStreams,
				onClose: func() {
					if ms.activeConns.Add(-1) == 0 {
						ms.signalDrainCheck()
					}
				},
			}
			if !m.listener.enqueue(rc) {
				_ = rc.Close()
				return
			}
		}
	}()
	return ms
}

func (m *Manager) refreshTimerFor(res hosted.RelayGrantResult) (<-chan time.Time, func()) {
	if res.Relay.ExpiresAt.IsZero() {
		return nil, func() {}
	}
	ttl := res.Relay.ExpiresAt.Sub(m.now())
	if ttl <= 0 {
		return nil, func() {}
	}
	renewIn := max(ttl*3/4, ttl-5*time.Minute)
	if renewIn <= 0 {
		return nil, func() {}
	}
	timer := time.NewTimer(renewIn)
	return timer.C, func() { timer.Stop() }
}

func (m *Manager) clearActive(ms *managedSession) {
	m.mu.Lock()
	if m.active == ms {
		m.active = nil
	}
	m.mu.Unlock()
}

func (m *Manager) runTunnel(ctx context.Context, res hosted.RelayGrantResult) tunnelOutcome {
	m.setStatus(Status{State: "connecting", PublicOrigin: res.Relay.PublicOrigin})
	sess, quotaExceeded, err := m.dialAndAuth(ctx, res)
	if err != nil {
		return tunnelOutcome{connected: false, quotaExceeded: quotaExceeded, err: err}
	}
	cur := m.startManagedSession(sess, res)

	m.mu.Lock()
	if !m.enabled || m.serverID == "" {
		m.mu.Unlock()
		_ = cur.sess.Close()
		<-cur.acceptDone
		return tunnelOutcome{}
	}
	m.active = cur
	m.status = activeStatus(res)
	m.mu.Unlock()

	for {
		refreshCh, stopRefresh := m.refreshTimerFor(cur.res)
		select {
		case <-cur.acceptDone:
			stopRefresh()
			m.clearActive(cur)
			_ = cur.sess.Close()
			return tunnelOutcome{connected: true, err: relayproto.ErrSessionClosed}
		case <-ctx.Done():
			stopRefresh()
			m.clearActive(cur)
			_ = cur.sess.Close()
			<-cur.acceptDone
			return tunnelOutcome{connected: true, err: ctx.Err()}
		case <-refreshCh:
			stopRefresh()
			next, kind, nextRes, rotErr := m.rotateSession(ctx, cur)
			switch kind {
			case rotateSuccess:
				cur = next
			case rotateDormant:
				m.clearActive(cur)
				_ = cur.sess.Close()
				<-cur.acceptDone
				return tunnelOutcome{connected: true, dormant: true, retryAfterMs: nextRes.RetryAfterMs}
			case rotateQuotaExceeded:
				m.clearActive(cur)
				_ = cur.sess.Close()
				<-cur.acceptDone
				return tunnelOutcome{connected: true, quotaExceeded: true}
			case rotateDisabled:
				m.clearActive(cur)
				_ = cur.sess.Close()
				<-cur.acceptDone
				return tunnelOutcome{connected: true}
			case rotateCurClosed:
				m.clearActive(cur)
				_ = cur.sess.Close()
				<-cur.acceptDone
				return tunnelOutcome{connected: true, err: rotErr}
			}
		}
	}
}

// rotateSession performs make-before-break grant rotation: it fetches a fresh grant and
// opens/authenticates the replacement session while cur remains live, then atomically swaps
// m.active to the replacement and hands cur off to graceful background draining.
func (m *Manager) rotateSession(ctx context.Context, cur *managedSession) (*managedSession, rotateResult, hosted.RelayGrantResult, error) {
	attempt := 0
	for {
		select {
		case <-ctx.Done():
			return nil, rotateCurClosed, hosted.RelayGrantResult{}, ctx.Err()
		case <-cur.acceptDone:
			return nil, rotateCurClosed, hosted.RelayGrantResult{}, relayproto.ErrSessionClosed
		default:
		}

		serverID, enabled := m.target()
		if !enabled || serverID == "" || m.opts.FetchGrant == nil {
			return nil, rotateDisabled, hosted.RelayGrantResult{}, nil
		}

		newRes, err := m.opts.FetchGrant(ctx, serverID)
		if err != nil {
			if ctx.Err() != nil {
				return nil, rotateCurClosed, hosted.RelayGrantResult{}, ctx.Err()
			}
			switch {
			case errors.Is(err, hosted.ErrRelayDormant):
				return nil, rotateDormant, newRes, nil
			case errors.Is(err, hosted.ErrRelayQuotaExceeded):
				return nil, rotateQuotaExceeded, hosted.RelayGrantResult{}, nil
			default:
				m.log.Debug("relay grant refresh failed; keeping active tunnel", "error", err)
				if !m.waitRotationRetry(ctx, cur, attempt) {
					return nil, rotateCurClosed, hosted.RelayGrantResult{}, relayproto.ErrSessionClosed
				}
				attempt++
				continue
			}
		}

		nextSess, quotaExceeded, err := m.dialAndAuth(ctx, newRes)
		if err != nil {
			if ctx.Err() != nil {
				return nil, rotateCurClosed, hosted.RelayGrantResult{}, ctx.Err()
			}
			if quotaExceeded {
				return nil, rotateQuotaExceeded, hosted.RelayGrantResult{}, nil
			}
			m.log.Debug("relay replacement dial failed; keeping active tunnel", "error", err)
			if !m.waitRotationRetry(ctx, cur, attempt) {
				return nil, rotateCurClosed, hosted.RelayGrantResult{}, relayproto.ErrSessionClosed
			}
			attempt++
			continue
		}

		next := m.startManagedSession(nextSess, newRes)

		m.mu.Lock()
		if !m.enabled || m.serverID != serverID {
			m.mu.Unlock()
			_ = next.sess.Close()
			<-next.acceptDone
			return nil, rotateDisabled, hosted.RelayGrantResult{}, nil
		}
		m.active = next
		m.status = activeStatus(newRes)
		shouldDrain := m.opts.DrainTimeout > 0
		if shouldDrain {
			m.draining[cur] = struct{}{}
		}
		m.mu.Unlock()

		if shouldDrain {
			m.drainWG.Add(1)
			go m.drainSession(ctx, cur)
		} else {
			_ = cur.sess.Close()
			<-cur.acceptDone
		}
		return next, rotateSuccess, hosted.RelayGrantResult{}, nil
	}
}

func (m *Manager) waitRotationRetry(ctx context.Context, cur *managedSession, attempt int) bool {
	delay := m.backoff(attempt)
	if !cur.res.Relay.ExpiresAt.IsZero() {
		if rem := cur.res.Relay.ExpiresAt.Sub(m.now()); rem > 0 && delay > rem/2 {
			delay = max(rem/2, 10*time.Millisecond)
		}
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-cur.acceptDone:
		return false
	case <-m.wake:
		return true
	case <-timer.C:
		return true
	}
}

func (m *Manager) drainSession(ctx context.Context, old *managedSession) {
	defer m.drainWG.Done()
	defer func() {
		_ = old.sess.Close()
		<-old.acceptDone
		m.mu.Lock()
		delete(m.draining, old)
		m.mu.Unlock()
	}()

	drainLimit := m.opts.DrainTimeout
	if !old.res.Relay.ExpiresAt.IsZero() {
		rem := old.res.Relay.ExpiresAt.Sub(m.now())
		if rem <= 0 {
			return
		}
		if drainLimit <= 0 || rem < drainLimit {
			drainLimit = rem
		}
	}
	drainTimer := time.NewTimer(drainLimit)
	defer drainTimer.Stop()

	// When no streams are currently open at swap time, allow a brief grace window for the
	// edge to close the superseded session (or for any already-in-flight FrameOpen to arrive).
	if old.activeConns.Load() == 0 && old.sess.NumStreams() == 0 {
		idleGrace := min(defaultIdleDrainGrace, drainLimit)
		idleTimer := time.NewTimer(idleGrace)
		defer idleTimer.Stop()
		select {
		case <-old.sess.Closed():
			return
		case <-ctx.Done():
			return
		case <-drainTimer.C:
			return
		case <-idleTimer.C:
			if old.activeConns.Load() == 0 && old.sess.NumStreams() == 0 {
				return
			}
		}
	}

	for {
		active := old.activeConns.Load()
		if active == 0 && old.sess.NumStreams() == 0 {
			return
		}
		var pollTimer *time.Timer
		var pollCh <-chan time.Time
		if active == 0 {
			// Local connections are all closed; wait briefly for peer FIN or session close.
			pollTimer = time.NewTimer(drainPollInterval)
			pollCh = pollTimer.C
		}
		select {
		case <-old.drainNotify:
			if pollTimer != nil {
				pollTimer.Stop()
			}
		case <-pollCh:
		case <-old.sess.Closed():
			if pollTimer != nil {
				pollTimer.Stop()
			}
			return
		case <-drainTimer.C:
			if pollTimer != nil {
				pollTimer.Stop()
			}
			return
		case <-ctx.Done():
			if pollTimer != nil {
				pollTimer.Stop()
			}
			return
		}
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
	closeOnce            sync.Once
	onClose              func()
}

// Close closes the underlying mux stream and notifies the owning relay session.
func (c *RelayConn) Close() error {
	err := c.Stream.Close()
	if c.onClose != nil {
		c.closeOnce.Do(c.onClose)
	}
	return err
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
