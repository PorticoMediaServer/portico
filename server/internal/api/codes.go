package api

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/auth"
	"github.com/PorticoMediaServer/portico/server/internal/db"
)

// Signing in on a TV without typing a password there: the TV shows a code, someone signed
// in on a phone approves it, and the TV is signed in to their account and asks who is
// watching. It never has more rights than whoever approved it.

const (
	tvCodeLife     = 10 * time.Minute
	tvPollInterval = 5 * time.Second
	// Per-IP per-minute token-bucket limits for public TV sign-in endpoints.
	tvCodeStartRate   = 20
	tvCodeCollectRate = 120
	// unnamedShare is how many times as much all connections without an address may ask
	// together: one waiting TV asks twelve times a minute.
	unnamedShare = 20
)

type codeRateBuckets struct {
	mu      sync.Mutex
	buckets map[string]*bucket
}

func (r *codeRateBuckets) take(key string, rate float64, now time.Time) time.Duration {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.buckets == nil {
		r.buckets = map[string]*bucket{}
	}
	b := r.buckets[key]
	if b == nil {
		if len(r.buckets) > 10_000 {
			clear(r.buckets)
		}
		b = &bucket{left: rate, at: now}
		r.buckets[key] = b
	}
	perSecond := rate / 60
	if dt := now.Sub(b.at).Seconds(); dt > 0 {
		b.left = min(rate, b.left+dt*perSecond)
		b.at = now
	}
	if b.left < 1 {
		return time.Duration((1 - b.left) / perSecond * float64(time.Second))
	}
	b.left--
	return 0
}

// codeRate spends one of the asks a network has for action, or says how long to wait.
func (s *Server) codeRate(r *http.Request, action string, rate float64) time.Duration {
	source := "unnamed"
	if addr, ok := s.networks().Client(r); ok {
		source = auth.SourceKey(addr)
	} else {
		rate *= unnamedShare
	}
	return s.tvCodeRates.take(s.id+"|"+action+"|"+source, rate, s.now())
}

// CodeStart is a TV asking for a code to show.
type CodeStart struct {
	Device DeviceInfo `json:"device"`
}

// CodeStarted is what the TV shows and keeps.
type CodeStarted struct {
	// Code is shown on screen for the person to type on their phone, such as "K7QP-2MXD".
	Code string `json:"code"`
	// DeviceSecret is kept by the TV and sent to POST /v1/auth/codes/{id}/redeem to collect the sign-in.
	DeviceSecret string    `json:"deviceSecret"`
	ExpiresAt    time.Time `json:"expiresAt"`
	// IntervalMs is how long to wait between asks.
	IntervalMs int64 `json:"intervalMs"`
	// VerificationURL is the web page where a signed-in person enters Code to approve this device.
	VerificationURL string `json:"verificationUrl,omitempty"`
	// VerificationURLComplete is VerificationURL with Code pre-filled as a fragment hint (suitable for a QR code).
	VerificationURLComplete string `json:"verificationUrlComplete,omitempty"`
}

// CodeReview is the device waiting behind a code, shown to the person before they approve it.
type CodeReview struct {
	Device    DeviceInfo `json:"device"`
	ExpiresAt time.Time  `json:"expiresAt"`
}

// CodeDecision approves the device behind a code, or with deny set, refuses it.
type CodeDecision struct {
	Deny bool `json:"deny,omitempty"`
}

// CodeCollect is the TV asking whether it has been signed in. The code in the path says
// which request; the secret is what proves the asker is the TV that made it.
type CodeCollect struct {
	DeviceSecret string `json:"deviceSecret"`
}

// CodeResult is "pending" with the wait before asking again, or "approved" with the sign-in.
type CodeResult struct {
	Status     string          `json:"status"`
	IntervalMs int64           `json:"intervalMs,omitempty"`
	SignIn     *SignInResponse `json:"signIn,omitempty"`
}

func errNoCode() *Error {
	return refusal(http.StatusNotFound, "code_not_found", "That code is not right, or it has expired.", false)
}

func (s *Server) codeRoutes() {
	Handle(s, "POST /v1/auth/codes", Public, s.startCode)
	// Approving a sign-in is for a signed-in person: a key never mints a session.
	Handle(s, "GET /v1/auth/codes/{id}", WithProfile, s.reviewCode).Scope = ScopeSession
	Handle(s, "POST /v1/auth/codes/{id}/approve", WithProfile, s.decideCode).Scope = ScopeSession
	Handle(s, "POST /v1/auth/codes/{id}/redeem", Public, s.collectCode)
}

func tvCodeHash(typed string) string { return auth.Hash("tv|" + auth.CodeKey(typed)) }

// requestOrigin returns this server's scheme and host as reached by r, or its published
// Portico HTTPS origin when r has no valid host.
func (s *Server) requestOrigin(r *http.Request) string {
	host := strings.TrimSpace(r.Host)
	if forwarded := r.Header.Get("X-Forwarded-Host"); forwarded != "" && s.fromTrustedProxy(r) {
		host, _, _ = strings.Cut(forwarded, ",")
		host = strings.TrimSpace(host)
	}
	if host != "" {
		scheme := "http"
		if s.secure(r) {
			scheme = "https"
		}
		if u, err := url.Parse(scheme + "://" + host); err == nil && u.Host != "" && u.User == nil && u.Path == "" && u.RawQuery == "" && u.Fragment == "" {
			return scheme + "://" + u.Host
		}
	}
	return s.publicPorticoOrigin()
}

func (s *Server) startCode(r *http.Request, req CodeStart) (CodeStarted, error) {
	ctx, now := r.Context(), s.now()
	limits := s.sourceLimit(r)
	if wait, err := s.db.LimitWait(ctx, now, limits...); err != nil {
		return CodeStarted{}, err
	} else if wait > 0 {
		return CodeStarted{}, errTooManyAttempts(wait)
	}
	if wait := s.codeRate(r, "start", tvCodeStartRate); wait > 0 {
		return CodeStarted{}, errTooManyAttempts(wait)
	}
	device, err := checkDevice(req.Device)
	if err != nil {
		return CodeStarted{}, err
	}
	code := auth.NewCode(2)
	verificationURL := s.requestOrigin(r) + "/device"
	out := CodeStarted{
		Code:                    code,
		DeviceSecret:            auth.NewSecret(),
		ExpiresAt:               now.Add(tvCodeLife).UTC(),
		IntervalMs:              tvPollInterval.Milliseconds(),
		VerificationURL:         verificationURL,
		VerificationURLComplete: verificationURL + "#code=" + code,
	}
	err = s.db.StartTVSignIn(ctx, db.TVRequest{CodeHash: tvCodeHash(out.Code), PollHash: auth.Hash(out.DeviceSecret),
		Device: device, ExpiresAt: out.ExpiresAt}, now)
	if errors.Is(err, db.ErrTVCodeLimit) {
		return CodeStarted{}, errTooManyAttempts(tvPollInterval)
	}
	return out, err
}

// wrongCode counts a code nobody issued and answers that it was not found.
func (s *Server) wrongCode(r *http.Request, limits []db.Limit) error {
	if err := s.db.RecordFailure(r.Context(), s.now(), limits...); err != nil {
		return err
	}
	return errNoCode()
}

func (s *Server) reviewCode(r *http.Request, _ None) (CodeReview, error) {
	if _, err := manager(r); err != nil {
		return CodeReview{}, err
	}
	limits := s.sourceLimit(r)
	if wait, err := s.db.LimitWait(r.Context(), s.now(), limits...); err != nil {
		return CodeReview{}, err
	} else if wait > 0 {
		return CodeReview{}, errTooManyAttempts(wait)
	}
	device, expires, err := s.db.TVSignIn(r.Context(), tvCodeHash(r.PathValue("id")), s.now())
	if errors.Is(err, db.ErrNotFound) {
		return CodeReview{}, s.wrongCode(r, limits)
	}
	return CodeReview{ExpiresAt: expires.UTC(), Device: DeviceInfo{InstallationID: device.InstallationID, Name: device.Name,
		Platform: device.Platform, App: device.App, AppVersion: device.AppVersion}}, err
}

func (s *Server) decideCode(r *http.Request, req CodeDecision) (None, error) {
	// Authorizing a new persistent account-wide TV session requires the account's primary
	// profile (matching /v1/devices, /v1/me/tokens, and /v1/me/app-passwords) so Kids or
	// restricted non-primary profiles cannot mint independent sessions outside their limits.
	caller, err := manager(r)
	if err != nil {
		return None{}, err
	}
	limits := s.sourceLimit(r)
	if wait, err := s.db.LimitWait(r.Context(), s.now(), limits...); err != nil {
		return None{}, err
	} else if wait > 0 {
		return None{}, errTooManyAttempts(wait)
	}
	// A TV approved here does not run two-step verification itself, so the sign-in that
	// approves it must have shown its own, and a remembered primary PIN must be re-entered.
	if !req.Deny {
		if err := s.pinStale(r, caller); err != nil {
			return None{}, err
		}
		if err := s.secondStepOwed(r); err != nil {
			return None{}, err
		}
	}
	err = s.db.DecideTVSignIn(r.Context(), tvCodeHash(r.PathValue("id")), caller.UserID, !caller.Manage, !req.Deny, s.now())
	if errors.Is(err, db.ErrNotFound) {
		return None{}, s.wrongCode(r, limits)
	}
	return None{}, err
}

func (s *Server) collectCode(r *http.Request, req CodeCollect) (CodeResult, error) {
	ctx, now := r.Context(), s.now()
	limits := s.sourceLimit(r)
	if wait, err := s.db.LimitWait(ctx, now, limits...); err != nil {
		return CodeResult{}, err
	} else if wait > 0 {
		return CodeResult{}, errTooManyAttempts(wait)
	}
	if wait := s.codeRate(r, "collect", tvCodeCollectRate); wait > 0 {
		return CodeResult{}, errTooManyAttempts(wait)
	}
	if s.ownerOnlyAway(r) {
		if code, err := s.db.PeekCode(ctx, "tv_poll", auth.Hash(req.DeviceSecret), now); err == nil && code.UserID != 0 {
			if err := s.refuseNonOwnerAway(r, code.UserID); err != nil {
				return CodeResult{}, err
			}
		}
	}
	session, refresh := s.mintSession(r, now)
	st, err := s.db.CollectTVSignIn(ctx, auth.Hash(req.DeviceSecret), session, now)
	switch {
	case errors.Is(err, db.ErrPending):
		return CodeResult{Status: "pending", IntervalMs: tvPollInterval.Milliseconds()}, nil
	case errors.Is(err, db.ErrDenied):
		return CodeResult{}, refusal(http.StatusForbidden, "sign_in_denied", "This sign-in was not approved.", false)
	case errors.Is(err, db.ErrNotFound), errors.Is(err, db.ErrBadCredentials):
		return CodeResult{}, refusal(http.StatusGone, "code_expired", "This code has expired. Start again.", false)
	case err != nil:
		return CodeResult{}, err
	}
	signIn, err := s.signedIn(ctx, st, now, refresh)
	return CodeResult{Status: "approved", SignIn: &signIn}, err
}
