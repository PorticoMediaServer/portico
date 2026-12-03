package api

import (
	"context"
	"net"
	"net/http"
	"sync"

	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/relayclient"
)

// relayBitrateHeadroom leaves ~12% overhead for audio, HLS manifests, and TLS framing
// when translating a relay stream ceiling into a video playback bitrate cap.
const relayBitrateHeadroom = 0.88

// RelayInfo describes the relay limits attached to an incoming HTTP request that arrived
// through portico-relay.
type RelayInfo struct {
	MaxStreamBitrateBps  int64
	MaxConcurrentStreams int
}

type relayContextKey struct{}

// WithRelayInfo attaches relay connection metadata to ctx.
func WithRelayInfo(ctx context.Context, info RelayInfo) context.Context {
	return context.WithValue(ctx, relayContextKey{}, info)
}

// RelayInfoFromContext returns the relay limits for requests arriving over a relay tunnel.
func RelayInfoFromContext(ctx context.Context) (RelayInfo, bool) {
	info, ok := ctx.Value(relayContextKey{}).(RelayInfo)
	return info, ok
}

type relayContextConn interface {
	RelayContext() (maxStreamBitrateBps int64, maxConcurrentStreams int, ok bool)
}

// ExtractRelayInfo unwraps layered net.Conn wrappers (such as *tls.Conn and tlsport's
// peeked wrapper) to recover RelayContext metadata from an underlying relayed stream.
func ExtractRelayInfo(c net.Conn) (RelayInfo, bool) {
	for depth := 0; c != nil && depth < 8; depth++ {
		if rc, ok := c.(relayContextConn); ok {
			bps, streams, present := rc.RelayContext()
			if present {
				return RelayInfo{MaxStreamBitrateBps: bps, MaxConcurrentStreams: streams}, true
			}
		}
		if nc, ok := c.(interface{ NetConn() net.Conn }); ok {
			next := nc.NetConn()
			if next == c {
				break
			}
			c = next
			continue
		}
		if uw, ok := c.(interface{ Unwrap() net.Conn }); ok {
			next := uw.Unwrap()
			if next == c {
				break
			}
			c = next
			continue
		}
		break
	}
	return RelayInfo{}, false
}

// ConnContext preserves relay metadata on http.Server connections so handlers and the
// playback planner can enforce relay bitrate and concurrent-stream ceilings cleanly.
func (s *Server) ConnContext(ctx context.Context, c net.Conn) context.Context {
	if info, ok := ExtractRelayInfo(c); ok {
		return WithRelayInfo(ctx, info)
	}
	return ctx
}

// RelayListener returns the auxiliary net.Listener serving blind-TLS relayed connections.
// While relay is dormant (default), Accept blocks harmlessly without any network activity.
func (s *Server) RelayListener() net.Listener {
	if s.relay == nil {
		return nil
	}
	return s.relay.Listener()
}

// RelayManager exposes the server's dormant-by-default relay tunnel manager.
func (s *Server) RelayManager() *relayclient.Manager { return s.relay }

// EffectiveRelayBitrateKbps computes the playback bitrate ceiling in kbps from a relay
// grant's maxStreamBitrateBps, reserving ~12% headroom for audio and container overhead.
func EffectiveRelayBitrateKbps(maxStreamBitrateBps int64) int {
	if maxStreamBitrateBps <= 0 {
		return 0
	}
	effectiveBps := int64(float64(maxStreamBitrateBps) * relayBitrateHeadroom)
	kbps := int(effectiveBps / 1000)
	if kbps < 1 {
		kbps = 1
	}
	return kbps
}

func (s *Server) relayMaxKbps(r *http.Request) int {
	info, ok := RelayInfoFromContext(r.Context())
	if !ok {
		return 0
	}
	return EffectiveRelayBitrateKbps(info.MaxStreamBitrateBps)
}

// relayStreamTracker tracks active playback sessions started over relayed connections so
// maxConcurrentStreams can be refused cleanly with HTTP 429 relay_stream_limit instead of
// letting the relay edge drop sockets mid-stream.
type relayStreamTracker struct {
	mu       sync.Mutex
	sessions map[string]int64 // sessionID -> signInID
}

func (s *Server) checkRelayStreamLimit(r *http.Request, signInID int64, moving string) error {
	info, ok := RelayInfoFromContext(r.Context())
	if !ok || info.MaxConcurrentStreams <= 0 {
		return nil
	}
	active := make(map[string]struct{})
	for _, sess := range s.playback.All() {
		if sess.State != playback.StateEnded {
			active[sess.ID] = struct{}{}
		}
	}

	s.relayStreams.mu.Lock()
	defer s.relayStreams.mu.Unlock()
	count := 0
	for id, ownerSignIn := range s.relayStreams.sessions {
		if _, live := active[id]; !live {
			delete(s.relayStreams.sessions, id)
			continue
		}
		if id == moving || (signInID != 0 && ownerSignIn == signInID) {
			continue
		}
		count++
	}
	if count >= info.MaxConcurrentStreams {
		return ErrTooMany("relay_stream_limit",
			"This server has reached its relay concurrent stream limit. Stop another stream or connect directly.", 0)
	}
	return nil
}

func (s *Server) noteRelayStreamStarted(r *http.Request, sessionID string, signInID int64) {
	if _, ok := RelayInfoFromContext(r.Context()); !ok || sessionID == "" {
		return
	}
	s.relayStreams.mu.Lock()
	if s.relayStreams.sessions == nil {
		s.relayStreams.sessions = make(map[string]int64)
	}
	s.relayStreams.sessions[sessionID] = signInID
	s.relayStreams.mu.Unlock()
}

func (s *Server) noteRelayStreamStopped(sessionID string) {
	if sessionID == "" {
		return
	}
	s.relayStreams.mu.Lock()
	delete(s.relayStreams.sessions, sessionID)
	s.relayStreams.mu.Unlock()
}
