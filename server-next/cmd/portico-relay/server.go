package main

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/relayproto"
)

const (
	defaultHandshakeTimeout  = 10 * time.Second
	defaultSNIPeekTimeout    = 5 * time.Second
	defaultStreamOpenTimeout = 5 * time.Second
	defaultKeepAlive         = 30 * time.Second
	defaultUsageInterval     = 60 * time.Second
	defaultDrainTimeout      = 5 * time.Minute
	defaultMaxGlobalBuffer   = 256 * 1024 * 1024 // 256 MiB across all tunnels on an edge
	maxDrainingPerSNI        = 2
)

var relayCopyBufPool = sync.Pool{
	New: func() any { return new([relayproto.MaxFramePayload]byte) },
}

// EdgeConfig configures the stateless blind-TLS SNI relay edge.
type EdgeConfig struct {
	Node             string
	ControlPubKey    ed25519.PublicKey
	ControlURL       string
	NodeSecret       string
	HTTPClient       *http.Client
	UsageInterval    time.Duration
	KeepAlive        time.Duration
	DrainTimeout     time.Duration // 0 uses defaultDrainTimeout; < 0 closes replaced tunnels immediately
	StreamWindow     int           // 0 uses relayproto.DefaultStreamWindow
	MaxSessionBuffer int           // 0 uses a bounded per-tunnel default
	MaxGlobalBuffer  int64         // 0 uses defaultMaxGlobalBuffer; < 0 disables global cap
	Log              *slog.Logger
	Now              func() time.Time
}

// Edge accepts authenticated tunnel connections from portico-server instances and blindly
// forwards public TLS connections matched by ClientHello SNI without terminating client TLS.
type Edge struct {
	cfg          EdgeConfig
	log          *slog.Logger
	now          func() time.Time
	globalBuffer *relayproto.BufferBudget

	mu       sync.RWMutex
	tunnels  map[string]*tunnelEntry   // keyed by lowercase SNI hostname (newest active session)
	draining map[string][]*tunnelEntry // replaced sessions draining in-flight streams per SNI
	usage    map[string]*serverUsage   // keyed by serverId

	usageNotify chan struct{}
	wg          sync.WaitGroup
}

type tunnelEntry struct {
	sni         string
	claims      relayproto.GrantClaims
	session     *relayproto.Session
	usage       *serverUsage
	active      atomic.Int64
	replaceOnce sync.Once
	replacedCh  chan struct{}
	drainNotify chan struct{}
}

func (t *tunnelEntry) startDrain() {
	t.replaceOnce.Do(func() {
		close(t.replacedCh)
	})
}

func (t *tunnelEntry) signalDrainCheck() {
	select {
	case t.drainNotify <- struct{}{}:
	default:
	}
}

type serverUsage struct {
	mu            sync.Mutex
	serverID      string
	lastIssuedAt  time.Time
	quotaBytes    int64
	baseUsed      int64
	localUsed     int64
	pendingDelta  int64
	quotaResets   time.Time
	activeStreams atomic.Int64 // active streams across active + draining sessions for this server
}

// syncGrant applies the limits from claims unless an even newer grant was already accepted
// for this server (which rejects replayed older grants trying to roll back downgrades).
func (u *serverUsage) syncGrant(claims relayproto.GrantClaims) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	if !u.lastIssuedAt.IsZero() && claims.IssuedAt.Before(u.lastIssuedAt) {
		return false
	}
	u.lastIssuedAt = claims.IssuedAt
	u.quotaBytes = claims.MonthlyBytesQuota
	if !claims.QuotaResetsAt.IsZero() && claims.QuotaResetsAt.After(u.quotaResets) {
		// Control plane rolled over to a new billing window.
		u.quotaResets = claims.QuotaResetsAt
		u.baseUsed = claims.MonthlyBytesUsed
		u.localUsed = 0
		return true
	}
	if u.quotaResets.IsZero() && !claims.QuotaResetsAt.IsZero() {
		u.quotaResets = claims.QuotaResetsAt
	}
	if claims.MonthlyBytesUsed > u.baseUsed+u.localUsed {
		u.baseUsed = claims.MonthlyBytesUsed
		u.localUsed = 0
	}
	return true
}

func (u *serverUsage) quotaExceeded() bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.quotaBytes > 0 && u.baseUsed+u.localUsed >= u.quotaBytes
}

func (u *serverUsage) addBytes(delta int64) error {
	if delta <= 0 {
		return nil
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	u.localUsed += delta
	u.pendingDelta += delta
	if u.quotaBytes > 0 && u.baseUsed+u.localUsed > u.quotaBytes {
		return relayproto.ErrQuotaExceeded
	}
	return nil
}

// NewEdge creates a stateless blind-TLS relay edge server.
func NewEdge(cfg EdgeConfig) (*Edge, error) {
	if len(cfg.ControlPubKey) != ed25519.PublicKeySize {
		return nil, errors.New("portico-relay: control plane Ed25519 public key is required")
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	}
	if cfg.UsageInterval <= 0 {
		cfg.UsageInterval = defaultUsageInterval
	}
	if cfg.KeepAlive == 0 {
		cfg.KeepAlive = defaultKeepAlive
	}
	if cfg.DrainTimeout == 0 {
		cfg.DrainTimeout = defaultDrainTimeout
	}
	var globalBuf *relayproto.BufferBudget
	switch {
	case cfg.MaxGlobalBuffer > 0:
		globalBuf = relayproto.NewBufferBudget(cfg.MaxGlobalBuffer)
	case cfg.MaxGlobalBuffer == 0:
		globalBuf = relayproto.NewBufferBudget(defaultMaxGlobalBuffer)
	}
	return &Edge{
		cfg:          cfg,
		log:          cfg.Log,
		now:          cfg.Now,
		globalBuffer: globalBuf,
		tunnels:      make(map[string]*tunnelEntry),
		draining:     make(map[string][]*tunnelEntry),
		usage:        make(map[string]*serverUsage),
		usageNotify:  make(chan struct{}, 1),
	}, nil
}

// Serve runs the tunnel listener, public SNI passthrough listener, and periodic usage
// reporter until ctx is cancelled. tunnelLn must already speak TLS (e.g. via tls.Listen).
func (e *Edge) Serve(ctx context.Context, tunnelLn, publicLn net.Listener) error {
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	go func() {
		<-runCtx.Done()
		_ = tunnelLn.Close()
		_ = publicLn.Close()
	}()

	errCh := make(chan error, 2)
	e.wg.Add(3)
	go func() {
		defer e.wg.Done()
		e.usageLoop(runCtx)
	}()
	go func() {
		defer e.wg.Done()
		if err := e.acceptTunnels(runCtx, tunnelLn); err != nil && runCtx.Err() == nil {
			errCh <- err
			cancel()
		}
	}()
	go func() {
		defer e.wg.Done()
		if err := e.acceptPublic(runCtx, publicLn); err != nil && runCtx.Err() == nil {
			errCh <- err
			cancel()
		}
	}()

	var serveErr error
	select {
	case serveErr = <-errCh:
	case <-ctx.Done():
	}
	cancel()
	e.closeAllTunnels()
	e.wg.Wait()

	// Final best-effort usage rollup on shutdown.
	flushCtx, flushCancel := context.WithTimeout(context.Background(), 5*time.Second)
	e.FlushUsage(flushCtx)
	flushCancel()
	return serveErr
}

// TunnelCount returns the number of currently registered active server tunnels.
func (e *Edge) TunnelCount() int {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return len(e.tunnels)
}

// DrainingCount returns the number of replaced tunnels currently draining in-flight streams.
func (e *Edge) DrainingCount() int {
	e.mu.RLock()
	defer e.mu.RUnlock()
	n := 0
	for _, list := range e.draining {
		n += len(list)
	}
	return n
}

func (e *Edge) acceptTunnels(ctx context.Context, ln net.Listener) error {
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return nil
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				time.Sleep(10 * time.Millisecond)
				continue
			}
			return err
		}
		e.wg.Add(1)
		go func(c net.Conn) {
			defer e.wg.Done()
			e.handleTunnel(ctx, c)
		}(conn)
	}
}

func (e *Edge) muxConfigForGrant(claims relayproto.GrantClaims) relayproto.MuxConfig {
	keepAlive := e.cfg.KeepAlive
	if keepAlive < 0 {
		keepAlive = 0
	}
	streamWin := e.cfg.StreamWindow
	if streamWin <= 0 {
		streamWin = relayproto.DefaultStreamWindow
	}
	sessionBuf := e.cfg.MaxSessionBuffer
	if sessionBuf <= 0 {
		sessionBuf = relayproto.DefaultMaxSessionBuffer
		if claims.MaxConcurrentStreams > 0 {
			scaled := claims.MaxConcurrentStreams * streamWin * 2
			if scaled < streamWin*2 {
				scaled = streamWin * 2
			}
			if scaled < sessionBuf {
				sessionBuf = scaled
			}
		}
	}
	muxCfg := relayproto.MuxConfig{
		StreamWindow:      streamWin,
		MaxSessionBuffer:  sessionBuf,
		GlobalBuffer:      e.globalBuffer,
		AcceptBacklog:     -1, // relay edge initiates all streams; reject peer FrameOpen
		KeepAliveInterval: keepAlive,
	}
	if claims.MaxConcurrentStreams > 0 {
		muxCfg.MaxStreams = max(claims.MaxConcurrentStreams*2, 16)
	}
	return muxCfg
}

func (e *Edge) handleTunnel(ctx context.Context, conn net.Conn) {
	if tc, ok := conn.(*tls.Conn); ok {
		_ = tc.SetDeadline(time.Now().Add(defaultHandshakeTimeout))
		if err := tc.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return
		}
	}
	_ = conn.SetDeadline(time.Now().Add(defaultHandshakeTimeout))
	token, err := relayproto.ReadHandshake(conn)
	if err != nil {
		_ = conn.Close()
		return
	}
	claims, err := relayproto.VerifyGrant(token, e.cfg.ControlPubKey, e.now())
	if err != nil {
		status := relayproto.StatusInvalidGrant
		if errors.Is(err, relayproto.ErrExpiredGrant) {
			status = relayproto.StatusExpiredGrant
		}
		_ = relayproto.WriteHandshakeReply(conn, status, err.Error())
		_ = conn.Close()
		return
	}
	if e.cfg.Node != "" && claims.Node != "" && !strings.EqualFold(e.cfg.Node, claims.Node) {
		_ = relayproto.WriteHandshakeReply(conn, relayproto.StatusWrongNode, "grant issued for another relay node")
		_ = conn.Close()
		return
	}
	usage, fresh := e.getOrCreateUsage(claims)
	if !fresh {
		_ = relayproto.WriteHandshakeReply(conn, relayproto.StatusInvalidGrant, "grant superseded by a newer grant")
		_ = conn.Close()
		return
	}
	if usage.quotaExceeded() {
		_ = relayproto.WriteHandshakeReply(conn, relayproto.StatusQuotaExceeded, "monthly relay quota exceeded")
		_ = conn.Close()
		return
	}
	if err := relayproto.WriteHandshakeReply(conn, relayproto.StatusOK, ""); err != nil {
		_ = conn.Close()
		return
	}
	_ = conn.SetDeadline(time.Time{})

	sess := relayproto.NewClientSession(conn, e.muxConfigForGrant(claims))
	sni := claims.SNI()
	entry := &tunnelEntry{
		sni:         sni,
		claims:      claims,
		session:     sess,
		usage:       usage,
		replacedCh:  make(chan struct{}),
		drainNotify: make(chan struct{}, 1),
	}

	var replaced *tunnelEntry
	var closeNow []*tunnelEntry
	e.mu.Lock()
	if prev, ok := e.tunnels[sni]; ok {
		if claims.IssuedAt.Before(prev.claims.IssuedAt) {
			e.mu.Unlock()
			_ = sess.Close()
			return
		}
		if e.cfg.DrainTimeout > 0 && prev.claims.ServerID == claims.ServerID {
			replaced = prev
			list := append(e.draining[sni], prev)
			for len(list) > maxDrainingPerSNI {
				closeNow = append(closeNow, list[0])
				list = list[1:]
			}
			e.draining[sni] = list
		} else {
			closeNow = append(closeNow, prev)
		}
	}
	e.tunnels[sni] = entry
	e.mu.Unlock()

	for _, old := range closeNow {
		_ = old.session.Close()
	}
	if replaced != nil {
		replaced.startDrain()
	}

	e.log.Info("relay tunnel registered", "serverId", claims.ServerID, "sni", sni,
		"maxBitrateBps", claims.MaxStreamBitrateBps, "maxStreams", claims.MaxConcurrentStreams)

	ttl := claims.ExpiresAt.Sub(e.now())
	if ttl <= 0 {
		_ = sess.Close()
	} else {
		expTimer := time.NewTimer(ttl)
		defer expTimer.Stop()
		select {
		case <-sess.Closed():
		case <-entry.replacedCh:
			e.waitForDrain(ctx, entry, expTimer)
			_ = sess.Close()
		case <-expTimer.C:
			_ = sess.Close()
		case <-ctx.Done():
			_ = sess.Close()
		}
	}

	e.mu.Lock()
	if e.tunnels[sni] == entry {
		delete(e.tunnels, sni)
	}
	e.removeDrainingLocked(sni, entry)
	e.mu.Unlock()

	e.log.Info("relay tunnel closed", "serverId", claims.ServerID, "sni", sni)
	e.triggerUsageFlush()
}

func (e *Edge) waitForDrain(ctx context.Context, entry *tunnelEntry, expTimer *time.Timer) {
	if entry.active.Load() == 0 {
		return
	}
	drainTimer := time.NewTimer(e.cfg.DrainTimeout)
	defer drainTimer.Stop()
	for {
		if entry.active.Load() == 0 {
			return
		}
		select {
		case <-entry.drainNotify:
		case <-entry.session.Closed():
			return
		case <-drainTimer.C:
			return
		case <-expTimer.C:
			return
		case <-ctx.Done():
			return
		}
	}
}

func (e *Edge) removeDrainingLocked(sni string, target *tunnelEntry) {
	list := e.draining[sni]
	for i, t := range list {
		if t == target {
			list = append(list[:i], list[i+1:]...)
			if len(list) == 0 {
				delete(e.draining, sni)
			} else {
				e.draining[sni] = list
			}
			return
		}
	}
}

func (e *Edge) getOrCreateUsage(claims relayproto.GrantClaims) (*serverUsage, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	u, ok := e.usage[claims.ServerID]
	if !ok {
		u = &serverUsage{serverID: claims.ServerID}
		e.usage[claims.ServerID] = u
	}
	if !u.syncGrant(claims) {
		return nil, false
	}
	return u, true
}

func (e *Edge) lookupTunnel(sni string) *tunnelEntry {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.tunnels[sni]
}

// acquireTunnelStream atomically looks up the active tunnel for sni and reserves a stream slot
// under e.mu.RLock so tunnel rotation swaps under e.mu.Lock never race with stream opens.
func (e *Edge) acquireTunnelStream(sni string) (*tunnelEntry, bool) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	entry := e.tunnels[sni]
	if entry == nil || !e.now().Before(entry.claims.ExpiresAt) {
		return nil, false
	}
	if entry.usage.quotaExceeded() {
		return nil, false
	}
	maxStreams := int64(entry.claims.MaxConcurrentStreams)
	if maxStreams > 0 {
		for {
			cur := entry.usage.activeStreams.Load()
			if cur >= maxStreams {
				return nil, false
			}
			if entry.usage.activeStreams.CompareAndSwap(cur, cur+1) {
				break
			}
		}
	} else {
		entry.usage.activeStreams.Add(1)
	}
	entry.active.Add(1)
	return entry, true
}

func (e *Edge) closeAllTunnels() {
	e.mu.Lock()
	all := make([]*tunnelEntry, 0, len(e.tunnels))
	for _, t := range e.tunnels {
		all = append(all, t)
	}
	for _, list := range e.draining {
		all = append(all, list...)
	}
	clear(e.tunnels)
	clear(e.draining)
	e.mu.Unlock()
	for _, t := range all {
		_ = t.session.Close()
	}
}

func (e *Edge) acceptPublic(ctx context.Context, ln net.Listener) error {
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return nil
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				time.Sleep(10 * time.Millisecond)
				continue
			}
			return err
		}
		e.wg.Add(1)
		go func(c net.Conn) {
			defer e.wg.Done()
			e.handlePublicConn(ctx, c)
		}(conn)
	}
}

func (e *Edge) handlePublicConn(ctx context.Context, rawConn net.Conn) {
	defer rawConn.Close()
	sni, replayConn, err := relayproto.PeekClientHelloSNI(rawConn, defaultSNIPeekTimeout)
	if err != nil {
		return
	}
	entry, ok := e.acquireTunnelStream(sni)
	if !ok {
		return
	}
	defer func() {
		entry.active.Add(-1)
		entry.usage.activeStreams.Add(-1)
		if entry.active.Load() == 0 {
			entry.signalDrainCheck()
		}
	}()

	openCtx, cancel := context.WithTimeout(ctx, defaultStreamOpenTimeout)
	stream, err := entry.session.OpenStream(openCtx)
	cancel()
	if err != nil {
		return
	}
	defer stream.Close()

	pipeCtx, pipeCancel := context.WithCancel(ctx)
	defer pipeCancel()

	// Egress (server -> public client) is paced by MaxStreamBitrateBps and metered.
	limiter := relayproto.NewRateLimiter(entry.claims.MaxStreamBitrateBps, 0)
	egressMeter := relayproto.NewMeter(func(delta int64) error {
		return entry.usage.addBytes(delta)
	})
	ingressMeter := relayproto.NewMeter(func(delta int64) error {
		return entry.usage.addBytes(delta)
	})

	egressWriter := &relayproto.LimitedWriter{
		W:       replayConn,
		Ctx:     pipeCtx,
		Limiter: limiter,
		Meter:   egressMeter,
	}
	ingressReader := &relayproto.LimitedReader{
		R:       replayConn,
		Ctx:     pipeCtx,
		Limiter: nil,
		Meter:   ingressMeter,
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		bp := relayCopyBufPool.Get().(*[relayproto.MaxFramePayload]byte)
		defer relayCopyBufPool.Put(bp)
		_, _ = io.CopyBuffer(egressWriter, stream, bp[:])
		pipeCancel()
		_ = replayConn.Close()
		_ = stream.Close()
	}()
	go func() {
		defer wg.Done()
		bp := relayCopyBufPool.Get().(*[relayproto.MaxFramePayload]byte)
		defer relayCopyBufPool.Put(bp)
		_, _ = io.CopyBuffer(stream, ingressReader, bp[:])
		pipeCancel()
		_ = stream.Close()
		_ = replayConn.Close()
	}()
	wg.Wait()
}
