package api

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/auth"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/opds"
)

func (s *Server) opdsRoutes() {
	s.opds = &opds.Server{
		DB:           s.db,
		Artwork:      s.artwork,
		Remote:       s.remote.Open,
		Authenticate: s.authenticateOPDS,
		ServerID:     func() string { return s.id },
		Name:         s.serverName,
		Now:          s.now,
		Log:          s.log.With("log_kind", "opds"),
	}
}

// authenticateOPDS authenticates an OPDS client via Authorization: Bearer, X-Portico-Key, or
// HTTP Basic Auth (API key / personal access token in either field, app password, or local
// account username and password). Every refusal preserves Portico's rate limits, account
// limits, two-step sign-in policy and profile isolation.
func (s *Server) authenticateOPDS(r *http.Request) (db.Viewer, error) {
	if authz := r.Header.Get("Authorization"); strings.HasPrefix(authz, "Bearer ") {
		c, err := s.opdsBearerCaller(r)
		if err != nil {
			return db.Viewer{}, s.opdsError(r, err)
		}
		return db.Viewer{UserID: c.UserID, ProfileID: c.ProfileID}, nil
	}
	if key := strings.TrimSpace(r.Header.Get("X-Portico-Key")); key != "" {
		c, err := s.opdsKeyCaller(r, key)
		if err != nil {
			return db.Viewer{}, s.opdsError(r, err)
		}
		return db.Viewer{UserID: c.UserID, ProfileID: c.ProfileID}, nil
	}
	if user, pass, ok := r.BasicAuth(); ok {
		c, err := s.opdsBasicCaller(r, user, pass)
		if err != nil {
			return db.Viewer{}, s.opdsError(r, err)
		}
		return db.Viewer{UserID: c.UserID, ProfileID: c.ProfileID}, nil
	}
	return db.Viewer{}, &opds.HTTPError{
		Status:    http.StatusUnauthorized,
		Message:   "Authentication required.",
		Challenge: true,
	}
}

func (s *Server) opdsBearerCaller(r *http.Request) (Caller, error) {
	admitted, err := s.admit(r, &Route{Pattern: "GET /opds", Access: WithProfile, Scope: ScopeRead})
	if err != nil {
		return Caller{}, err
	}
	c := CallerFrom(admitted.Context())
	if !c.Key {
		if err := s.playbackAccountOpen(r, c.UserID); err != nil {
			return Caller{}, err
		}
	}
	return c, nil
}

func (s *Server) opdsKeyCaller(r *http.Request, secret string) (Caller, error) {
	if !strings.HasPrefix(secret, keyPrefix) {
		return s.keyCheck(r, db.KeyCaller{}, db.ErrNotFound, ScopeRead)
	}
	key, err := s.db.KeyCaller(r.Context(), keyHash(secret), s.now())
	return s.keyCheck(r, key, err, ScopeRead)
}

func (s *Server) opdsBasicCaller(r *http.Request, user, pass string) (Caller, error) {
	// API keys and personal access tokens are accepted in either Basic Auth field so clients
	// that require a username (for example "api-key" or the user's name) and clients that
	// pass the token as the username with an empty password both work seamlessly.
	switch {
	case strings.HasPrefix(pass, keyPrefix):
		return s.opdsKeyCaller(r, pass)
	case strings.HasPrefix(user, keyPrefix):
		return s.opdsKeyCaller(r, user)
	}

	ctx, now := r.Context(), s.now()
	if user == "" || pass == "" || len(pass) > 200 {
		return Caller{}, ErrUnauthorized()
	}

	// Check source and password rate limits before validating credentials.
	normalized, _ := auth.Username(user)
	limits := s.passwordLimits(r, normalized)
	if wait, err := s.db.LimitWait(ctx, now, limits...); err != nil {
		return Caller{}, err
	} else if wait > 0 {
		return Caller{}, errTooManyAttempts(wait)
	}

	// Accept app passwords on both local and Portico Accounts servers, including accounts
	// protected by two-step sign-in.
	if appKey, err := s.db.AppPasswordCaller(ctx, user, auth.Hash(auth.CodeKey(pass)), now); err == nil || errors.Is(err, db.ErrAccountUnavailable) {
		return s.keyCheck(r, appKey, err, "")
	} else if !errors.Is(err, db.ErrNotFound) {
		return Caller{}, err
	}

	// Local password authentication. On a Portico Accounts server passwords are not accepted;
	// still perform a dummy hash check and record the failure to keep timing uniform.
	kind, err := s.signInKind(ctx)
	if err != nil {
		return Caller{}, err
	}
	var creds db.Credentials
	if kind != "portico" {
		creds, err = s.db.CredentialsByUsername(ctx, normalized)
		if err != nil {
			return Caller{}, err
		}
	}
	ok, err := s.passwords.Check(ctx, creds.PasswordHash, pass)
	if err != nil {
		return Caller{}, err
	}
	if !ok || creds.UserID == 0 {
		if err := s.db.RecordFailure(ctx, now, limits...); err != nil {
			return Caller{}, err
		}
		return Caller{}, ErrUnauthorized()
	}

	account, err := s.db.Account(ctx, creds.UserID)
	if err != nil {
		return Caller{}, err
	}
	if account.Disabled || account.State != "active" {
		return Caller{}, refusal(http.StatusForbidden, "account_unavailable", "This account is turned off.", false)
	}
	tf, err := s.db.TwoFactor(ctx, creds.UserID)
	if err != nil {
		return Caller{}, err
	}
	if tf.Enabled {
		return Caller{}, refusal(http.StatusForbidden, "two_step_required",
			"Two-step sign-in is enabled for this account. Use a personal access token or app password for OPDS.", false)
	}
	if req := s.signInSettings().TwoStepRequired; req != nil && req(account.Role) {
		return Caller{}, refusal(http.StatusForbidden, "two_step_setup_required",
			"Set up two-step sign-in and use a personal access token or app password for OPDS.", false)
	}
	if err := s.db.AccountOpen(ctx, creds.UserID, s.fromHome(r), now); err != nil {
		return Caller{}, err
	}
	if err := s.refuseNonOwnerAway(r, creds.UserID); err != nil {
		return Caller{}, err
	}
	profiles, err := s.db.Profiles(ctx, creds.UserID)
	if err != nil {
		return Caller{}, err
	}
	for _, p := range profiles {
		if p.Primary {
			return Caller{UserID: creds.UserID, ProfileID: p.ID, Role: account.Role, Manage: true}, nil
		}
	}
	return Caller{}, ErrUnauthorized()
}

func (s *Server) opdsError(r *http.Request, err error) error {
	err = s.accountLimitRefusal(r, err)
	if e, ok := asError(err); ok {
		return &opds.HTTPError{
			Status:     e.Status,
			Message:    e.Message,
			RetryAfter: time.Duration(e.RetryAfterMs) * time.Millisecond,
			Challenge:  e.Status == http.StatusUnauthorized,
		}
	}
	return err
}
