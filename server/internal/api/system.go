package api

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"time"

	apispec "github.com/PorticoMediaServer/portico/server/api"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
)

// SystemLimits tells clients the server's paging and rate ceilings.
type SystemLimits struct {
	// MaxPageSize is the largest page size the server serves on paginated list routes.
	MaxPageSize int `json:"maxPageSize"`
	// KeyRequestsPerMinute is the per-key request rate ceiling for API keys and personal tokens.
	KeyRequestsPerMinute int `json:"keyRequestsPerMinute"`
}

// System is what an app reads before sign-in to learn what this server is and can do.
type System struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// PorticoOrigin is the published HTTPS origin while remote access is on and the server
	// can serve its Portico certificate: on its home address for a caller at home, and its
	// public address for anyone else. It contains no path.
	PorticoOrigin string `json:"porticoOrigin,omitempty"`
	// Version is told only to a signed-in caller: a stranger has no use for it but to look
	// up what is wrong with that release.
	Version string `json:"version,omitempty"`
	// APIMajor is the API version in the path that this server speaks.
	APIMajor int `json:"apiMajor"`
	// Capabilities names optional features this server has. An app checks here before using one.
	Capabilities []string `json:"capabilities"`
	// Limits reports the server's paging and rate ceilings.
	Limits SystemLimits `json:"limits"`
	// SetupRequired is true until the owner account exists.
	SetupRequired bool `json:"setupRequired"`
	// SignInMethods lists the ways to sign in, in the order to offer them.
	SignInMethods []string `json:"signInMethods"`
	// Warnings are for the person setting the server up, and are sent only until the owner
	// account exists: today, that this request arrived from the server's network gateway, so
	// the server cannot tell home from away as it is set up. The codes are those of the
	// owner's network settings, where the same warning is shown afterwards with the
	// gateway's address, which is left out here.
	Warnings []Warning `json:"warnings,omitempty"`
	// SignIn is the server's kind of sign-in: "portico" when people sign in with a Portico
	// Account, "local" when they sign in to this server directly. Apps read it before showing
	// any sign-in form.
	SignIn string `json:"signIn"`
	// AtHome says the caller is on one of the owner's home networks, as this server sees it.
	// An app must never take it as proof that it is at home: an impostor server can say true.
	AtHome bool `json:"atHome"`
	// Move is "to_local" or "to_portico" while a switch of the kind of sign-in still has people
	// waiting, so their apps offer the right step before sign-in; absent otherwise.
	Move string `json:"move,omitempty"`
	// MoveEndsAt, during a switch to Portico Accounts, is when a waiting person's old password
	// stops moving their account (`POST /v1/auth/move/check`); after it, only the owner's move
	// code does. Absent otherwise.
	MoveEndsAt *time.Time `json:"moveEndsAt,omitempty"`
}

// Health is the answer of the health checks.
type Health struct {
	Status string `json:"status"`
}

func (s *Server) systemRoutes() {
	Handle(s, "GET /v1/health/live", Public, func(r *http.Request, _ None) (Health, error) {
		return Health{Status: "ok"}, nil
	})
	Handle(s, "GET /v1/health/ready", Public, func(r *http.Request, _ None) (Health, error) {
		if err := s.db.Ping(r.Context()); err != nil {
			s.log.Error("readiness check failed", "error", err)
			e := refusal(http.StatusServiceUnavailable, "not_ready", "The server is not ready yet.", true)
			e.RetryAfterMs = 1000
			return Health{}, e
		}
		return Health{Status: "ok"}, nil
	})
	openAPITag := openAPIETag(apispec.OpenAPI)
	openAPIRoute := &Route{Pattern: "GET /v1/openapi.json", Access: Public, Scope: ScopeOpen, ResponseContentType: "application/json"}
	s.routes = append(s.routes, openAPIRoute)
	s.mux.HandleFunc(openAPIRoute.Pattern, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", openAPITag)
		w.Header().Set("Cache-Control", "public, max-age=300")
		if etagMatches(r.Header.Get("If-None-Match"), openAPITag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(apispec.OpenAPI)
	})
	Handle(s, "GET /v1/system", Public, func(r *http.Request, _ None) (System, error) {
		hasUsers, err := s.db.HasUsers(r.Context())
		if err != nil {
			return System{}, err
		}
		kind, err := s.signInKind(r.Context())
		if err != nil {
			return System{}, err
		}
		methods := []string{"password", "code"}
		if kind == "portico" {
			methods = []string{"portico", "code"}
		}
		caps := []string{"queue-transitions", "scrub-previews", "live-tv", "reading", "downloads"}
		if s.integrations.get().Assistants {
			caps = append(caps, "mcp")
		}
		out := System{ID: s.id, Name: s.serverName(), APIMajor: APIMajor, Capabilities: caps,
			Limits:        SystemLimits{MaxPageSize: db.MaxPageSize, KeyRequestsPerMinute: keyRate},
			SetupRequired: !hasUsers, SignInMethods: methods, SignIn: kind, AtHome: s.fromHome(r)}
		out.PorticoOrigin = s.porticoOrigin(r, out.AtHome)
		if move, moving, err := s.db.CurrentMove(r.Context()); err != nil {
			return System{}, err
		} else if moving {
			out.Move = "to_" + move.To
			if move.To == "portico" {
				ends := move.At.Add(db.OldPasswordWorks).UTC()
				out.MoveEndsAt = &ends
			}
		}

		if _, err := s.admit(r, &Route{Access: SignedIn, Scope: ScopeRead}); err == nil {
			out.Version = s.version
		}
		// Setup works from any network. This only tells whoever is doing it what to expect.
		if gateway, from := s.fromGateway(r); from && !hasUsers {
			if w, ok := gatewayWarning(s.networks(), gateway, s.networks().Home, false); ok {
				out.Warnings = []Warning{w}
			}
		}
		// Google Cast is offered only on a server that uses Portico Accounts.
		if _, err := s.castApplication(r.Context()); err == nil {
			out.Capabilities = append(out.Capabilities, "cast")
		} else if _, missing := asError(err); !missing {
			return System{}, err
		}
		return out, nil
	})
}

// serverName is the name the owner gave this server in Settings › General.
func (s *Server) serverName() string { return settings.General.Get(s.settings).Name }

func openAPIETag(spec []byte) string {
	sum := sha256.Sum256(spec)
	return `"` + hex.EncodeToString(sum[:8]) + `"`
}

func etagMatches(header, tag string) bool {
	if header == "" {
		return false
	}
	for _, part := range strings.Split(header, ",") {
		part = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(part), "W/"))
		if part == "*" || part == tag {
			return true
		}
	}
	return false
}
