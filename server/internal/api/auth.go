package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/auth"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/settings"
)

// DeviceInfo is what an app says about the install it runs on when it signs in.
type DeviceInfo struct {
	// InstallationID is an id the app makes once and keeps: 8 to 128 letters, digits, "_" or "-".
	InstallationID string `json:"installationId"`
	Name           string `json:"name"`
	Platform       string `json:"platform,omitempty"`
	App            string `json:"app,omitempty"`
	AppVersion     string `json:"appVersion,omitempty"`
}

// SignInRequest is a password sign-in.
type SignInRequest struct {
	Username string     `json:"username"`
	Password string     `json:"password"`
	Device   DeviceInfo `json:"device"`
}

// RefreshRequest renews a sign-in. The app saves RequestID before sending and sends the
// same one again if the reply is lost, and is then given the same tokens again.
type RefreshRequest struct {
	RefreshToken   string `json:"refreshToken"`
	InstallationID string `json:"installationId"`
	RequestID      string `json:"requestId"`
}

// PasswordRequest changes the caller's password.
type PasswordRequest struct {
	CurrentPassword string `json:"currentPassword"`
	NewPassword     string `json:"newPassword"`
	// Code is the authenticator or recovery code, needed when the account has two-step sign-in.
	Code string `json:"code,omitempty"`
}

// Session is the tokens of one sign-in on one device.
type Session struct {
	// AccessToken goes in "Authorization: Bearer" and works until ExpiresAt, 15 minutes at most.
	AccessToken string    `json:"accessToken"`
	ExpiresAt   time.Time `json:"expiresAt"`
	// RefreshToken renews the session and is replaced by every renewal. Selecting a profile
	// does not replace it, so that reply leaves it out.
	RefreshToken string `json:"refreshToken,omitempty"`
	SessionID    string `json:"sessionId"`
	// TokenGeneration counts renewals, as a decimal string. A renewed session's is always higher.
	TokenGeneration string `json:"tokenGeneration"`
	// SessionExpiresAt is when the sign-in ends if it is not renewed again.
	SessionExpiresAt time.Time `json:"sessionExpiresAt"`
	DeviceID         string    `json:"deviceId"`
	InstallationID   string    `json:"installationId"`
	Viewer           Viewer    `json:"viewer"`
	// PINToken is present after choosing a profile with its PIN and rememberPin: this device
	// sends it in place of the PIN while this sign-in and the owner's remembering policy
	// still allow it, and while the PIN is unchanged.
	PINToken string `json:"pinToken,omitempty"`
	// TwoStepSetupRequired says the owner requires two-step sign-in and this account has not
	// set it up: until it has, the session can use only the two-step setup routes and
	// GET /v1/me. Once set up, the app renews and carries on.
	TwoStepSetupRequired bool `json:"twoStepSetupRequired,omitempty"`
}

// Viewer is who a session acts for.
type Viewer struct {
	AccountID string `json:"accountId"`
	// ProfileID is absent until a profile has been selected.
	ProfileID string `json:"profileId,omitempty"`
	ServerID  string `json:"serverId"`
	// Role is owner, admin or member, or account before a profile has been selected.
	Role string `json:"role"`
}

// Account is a person's account on this server.
type Account struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	Email    string `json:"email,omitempty"`
	// Role is the account's own role. A session's role can be lower: see Viewer.
	Role string `json:"role"`
	// HostedAccountID is the Portico Account this account signs in with, on a server that
	// uses Portico Accounts. Only GET /v1/me sends it, to the account's own person: a member
	// list never shows anyone else's.
	HostedAccountID string `json:"hostedAccountId,omitempty"`
}

// SignInResponse is the answer to a sign-in: the new session, the account and its profiles.
// For an account with two-step sign-in the password gets a challenge instead, and
// POST /v1/auth/two-factor with the challenge and a code gets the session.
type SignInResponse struct {
	Session   Session    `json:"session,omitzero"`
	Account   Account    `json:"account,omitzero"`
	Profiles  []Profile  `json:"profiles,omitempty"`
	Challenge *Challenge `json:"challenge,omitempty"`
	// RememberProfiles tells the picker to offer remembering on this device.
	RememberProfiles bool `json:"rememberProfiles"`
	// PINRememberDays is -1 for the sign-in's lifetime, 0 for always ask, or the idle limit in days.
	PINRememberDays int `json:"pinRememberDays"`
}

// Challenge is a password sign-in waiting for its second step.
type Challenge struct {
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// Me is who the caller is.
type Me struct {
	Account Account `json:"account"`
	// Profile is absent until one has been selected.
	Profile *Profile `json:"profile,omitempty"`
	// Role is what this session may do on the server; see Viewer.
	Role string `json:"role"`
	// CanManageAccount says this session is on the account's main profile, and so may change
	// the account's profiles, devices, sessions and password.
	CanManageAccount bool `json:"canManageAccount"`
	// RememberProfiles and PINRememberDays give the current policy after reconnecting.
	RememberProfiles bool `json:"rememberProfiles"`
	PINRememberDays  int  `json:"pinRememberDays"`
}

func errBadSignIn() *Error {
	return refusal(http.StatusUnauthorized, "unauthorized", "The username or password is not correct.", false)
}

func errSignInEnded() *Error {
	return refusal(http.StatusUnauthorized, "unauthorized", "This sign-in has ended. Sign in again.", false)
}

func errTooManyAttempts(wait time.Duration) *Error {
	return ErrTooMany("rate_limited", "Too many attempts. Wait a moment, then try again.", wait)
}

func (s *Server) authRoutes() {
	Handle(s, "POST /v1/auth/sign-in", Public, s.signIn)
	Handle(s, "POST /v1/auth/refresh", Public, s.refresh)
	Handle(s, "DELETE /v1/auth/session", Public, s.signOut)
	Handle(s, "POST /v1/auth/password", SignedIn, s.changePassword)
	// A tool with a key can ask who it is acting for.
	me := Handle(s, "GET /v1/me", SignedIn, s.me)
	me.Scope, me.Enrolling = ScopeRead, true
	Handle(s, "POST /v1/auth/password-reset/confirm", Public, s.resetPassword)
	s.ownerResetRoutes()
	s.twoFactorRoutes()
	s.codeRoutes()
}

// session mints the tokens that say what st says. issued is when they count from.
// claimsOf is what a token for a session says, from what the database says of it now.
func claimsOf(st db.SessionState) auth.Claims {
	// Before a profile is selected the session can only choose one. Only the main profile
	// carries the account's role and may manage the account; any other profile is a member,
	// whoever owns the account. So is a TV that was approved from one of those profiles.
	role, manage := "account", false
	switch {
	case st.Cast:
		// A Cast receiver plays for its one profile and does nothing else. See cast.go.
		role = roleCast
	case st.ProfileID != 0:
		role = "member"
		if st.ProfilePrimary && !st.MemberOnly {
			role, manage = st.UserRole, true
		}
	}
	if st.Enrol {
		// Held back until two-step sign-in is set up: no role and nothing to manage.
		role, manage = "account", false
	}
	var typedUntil int64
	if manage && !st.ManageUntil.IsZero() {
		typedUntil = st.ManageUntil.UnixMilli()
	}
	return auth.Claims{SessionID: st.ID, UserID: st.UserID, ProfileID: st.ProfileID, Role: role, Manage: manage, ManageUntil: typedUntil, Enrol: st.Enrol,
		Boot: st.Stamp.Boot, Seq: st.Stamp.Seq}
}

// stillTrue reports whether a token minted before the server last started says what the
// database says now: its sign-in has not ended, and its account, profile and role are the
// same. Such a token is as good as one renewed this moment, so a restart signs nobody out
// and makes no app renew. It costs one read for each request until the token runs out, a
// quarter of an hour after the restart at most.
func (s *Server) stillTrue(ctx context.Context, claims auth.Claims) bool {
	st, err := s.db.SessionState(ctx, claims.SessionID, s.now())
	if err != nil {
		return false
	}
	// Everything a token says is compared, so a claim added later is compared too. Where
	// the token sits in the order of changes and when it runs out are its own.
	now := claimsOf(st)
	now.Boot, now.Seq, now.ExpiresAt = claims.Boot, claims.Seq, claims.ExpiresAt
	return now == claims
}

func (s *Server) session(st db.SessionState, issued time.Time, refreshToken string) Session {
	claims := claimsOf(st)
	role := claims.Role
	access, expires := s.tokens.Access(claims, issued, st.ExpiresAt)
	return Session{
		AccessToken: access, ExpiresAt: expires.UTC(), RefreshToken: refreshToken,
		SessionID: st.PublicID, TokenGeneration: strconv.FormatInt(st.Generation, 10), SessionExpiresAt: st.ExpiresAt.UTC(),
		DeviceID: st.DevicePublicID, InstallationID: st.InstallationID,
		Viewer:               Viewer{AccountID: st.UserPublicID, ProfileID: st.ProfilePublicID, ServerID: s.id, Role: role},
		TwoStepSetupRequired: st.Enrol,
	}
}

// checkDevice checks what an app said about the install it runs on.
func checkDevice(device DeviceInfo) (db.DeviceInfo, error) {
	switch {
	case !auth.ValidToken(device.InstallationID, 8):
		return db.DeviceInfo{}, ErrField("device.installationId", "Send the id this app made for itself: 8 to 128 letters, digits, _ or -.")
	case !auth.ValidName(device.Name):
		return db.DeviceInfo{}, ErrField("device.name", "Give the device a name of at most 120 characters.")
	case len(device.Platform) > 64 || len(device.App) > 64 || len(device.AppVersion) > 64:
		return db.DeviceInfo{}, ErrField("device", "Platform, app and version are at most 64 characters each.")
	}
	return db.DeviceInfo{InstallationID: device.InstallationID, Name: device.Name, Platform: device.Platform, App: device.App, AppVersion: device.AppVersion}, nil
}

// signInSettings are the owner's sign-in settings as they are now.
func (s *Server) signInSettings() settings.SignInSettings { return settings.SignIn.Get(s.settings) }

// sessionIdle is how long a sign-in lasts without being used. Each renewal starts it again.
func (s *Server) sessionIdle() time.Duration {
	return time.Duration(s.signInSettings().StaySignedInDays) * 24 * time.Hour
}

// mintSession prepares a session and its first refresh token. The device is filled in by
// the caller, or by the stored request the session answers.
func (s *Server) mintSession(r *http.Request, now time.Time) (db.NewSession, string) {
	id := db.NewSessionID()
	refresh := s.tokens.FirstRefresh(id)
	return db.NewSession{ID: id, RefreshHash: auth.Hash(refresh), ExpiresAt: now.Add(s.sessionIdle()), RemoteAddr: s.remoteHost(r),
		AtHome: s.fromHome(r)}, refresh
}

// newSession checks what the app said about its device and prepares a session for it.
func (s *Server) newSession(r *http.Request, device DeviceInfo, now time.Time) (db.NewSession, string, error) {
	checked, err := checkDevice(device)
	if err != nil {
		return db.NewSession{}, "", err
	}
	session, refresh := s.mintSession(r, now)
	session.Device = checked
	return session, refresh, nil
}

// remoteHost is the address a request came from, as the owner's network settings read it.
// It is empty for a request passed on by a proxy the owner has not listed, and for one from
// a listed proxy that passed on no visitor's address: the only address known is the proxy's,
// and keeping that would list the device as on the home network.
func (s *Server) remoteHost(r *http.Request) string {
	networks := s.networks()
	addr, ok := networks.Client(r)
	if !ok || networks.ThroughUnlistedProxy(r) || networks.ProxyGaveNoAddress(r) {
		return ""
	}
	return addr.String()
}

// unnamedBucket counts what connections without an address get wrong.
const unnamedBucket = "source_unnamed"

// sourceLimit counts everything one network away from home gets wrong: passwords, PINs and
// codes of every kind. At 30 the network is blocked for 15 minutes, then for twice as long
// each time it happens again, up to a day. Every proof takes it, so a block refuses them
// all. The home network is never blocked.
//
// A connection which says no address (one through a relay) shares its count with every other
// such, so it is slowed but never blocked for long: one visitor must not keep out the rest.
func (s *Server) sourceLimit(r *http.Request) []db.Limit {
	networks := s.networks()
	addr, ok := networks.Client(r)
	if !ok {
		return []db.Limit{{Bucket: unnamedBucket, Delay: auth.UnnamedDelay}}
	}
	if s.fromHome(r) {
		return nil
	}
	return []db.Limit{{Bucket: db.SourceBucket, Key: auth.SourceKey(addr), Delay: auth.SourceDelay, Doubling: true, Shown: true}}
}

// passwordLimits are the counts a wrong password adds to. The wait belongs to the network
// it came from, whichever username was tried, so the same account can still be signed in
// to from elsewhere. Wrong guesses at one account from many networks are also counted
// against the account, and each new network that guesses wrong starts from that count; a
// right password from a new network still works at once.
func (s *Server) passwordLimits(r *http.Request, account string) []db.Limit {
	source := "unnamed|" + account // without an address, only guesses at the same account wait
	if addr, ok := s.networks().Client(r); ok {
		source = auth.SourceKey(addr)
	}
	return append([]db.Limit{{Bucket: "password", Key: source, FloorKey: "account|" + account, Delay: auth.StandardPasswords.Delay}}, s.sourceLimit(r)...)
}

// passwordProof compares the caller's current password and returns the proof for the
// transaction that will act on it, with the two-step code for that transaction to check
// if the account needs one. A wait already in force is refused here.
func (s *Server) passwordProof(r *http.Request, password, code string) (db.PasswordProof, error) {
	ctx, caller := r.Context(), CallerFrom(r.Context())
	p := db.PasswordProof{UserID: caller.UserID, Limits: s.passwordLimits(r, "user:"+strconv.FormatInt(caller.UserID, 10)),
		Second: secondProof(caller.UserID, code, s.now())}
	if wait, err := s.db.LimitWait(ctx, s.now(), p.Limits...); err != nil {
		return p, err
	} else if wait > 0 {
		return p, errTooManyAttempts(wait)
	}
	creds, err := s.db.CredentialsByID(ctx, caller.UserID)
	if err != nil {
		return p, err
	}
	p.CheckedHash = creds.PasswordHash
	p.OK, err = s.passwords.Check(ctx, creds.PasswordHash, password)
	return p, err
}

// proofError turns the refusals of a password proof into their answers.
func proofError(err error) error {
	var limited *db.LimitedError
	switch {
	case errors.As(err, &limited):
		return errTooManyAttempts(limited.Wait)
	case errors.Is(err, db.ErrBadCredentials):
		return refusal(http.StatusForbidden, "current_password_incorrect", "The current password is not correct.", false)
	case errors.Is(err, db.ErrBadSecondStep):
		return errBadSecondStep()
	}
	return err
}

// signedIn builds the sign-in answer for a session that has just started.
func (s *Server) signedIn(ctx context.Context, st db.SessionState, now time.Time, refresh string) (SignInResponse, error) {
	account, err := s.db.Account(ctx, st.UserID)
	if err != nil {
		return SignInResponse{}, err
	}
	profiles, err := s.db.Profiles(ctx, st.UserID)
	if err != nil {
		return SignInResponse{}, err
	}
	days := s.signInSettings().PINRememberDays
	s.emitMemberSignedIn(account, st)
	return SignInResponse{Session: s.session(st, now, refresh), Account: accountOut(account), Profiles: profilesOut(profiles),
		RememberProfiles: days != 0, PINRememberDays: days}, nil
}

func accountOut(a db.Account) Account {
	return Account{ID: a.PublicID, Username: a.Username, Email: a.Email, Role: a.Role}
}

func (s *Server) signIn(r *http.Request, req SignInRequest) (SignInResponse, error) {
	ctx, now := r.Context(), s.now()
	session, refresh, err := s.newSession(r, req.Device, now)
	if err != nil {
		return SignInResponse{}, err
	}
	// From here on, a username nobody has is treated exactly like one with a wrong password:
	// the same work, the same counting, the same answer.
	key, _ := auth.Username(req.Username)
	limits := s.passwordLimits(r, key)
	if wait, err := s.db.LimitWait(ctx, now, limits...); err != nil {
		return SignInResponse{}, err
	} else if wait > 0 {
		return SignInResponse{}, errTooManyAttempts(wait)
	}
	creds, err := s.db.CredentialsByUsername(ctx, key)
	if err != nil {
		return SignInResponse{}, err
	}
	ok, err := s.passwords.Check(ctx, creds.PasswordHash, req.Password)
	if err != nil {
		return SignInResponse{}, err
	}
	// Only once the password is right does this say who may sign in from here.
	if ok {
		if err := s.refuseNonOwnerAway(r, creds.UserID); err != nil {
			return SignInResponse{}, err
		}
	}
	// A server using Portico Accounts signs nobody in with a password. The one thing an old
	// password still does there, for a while after the switch, is tell a waiting person what
	// to do next (the transaction answers that); any other right password counts as wrong.
	if kind, err := s.signInKind(ctx); err != nil {
		return SignInResponse{}, err
	} else if kind == "portico" && ok {
		account, err := s.db.Account(ctx, creds.UserID)
		if err != nil {
			return SignInResponse{}, err
		}
		ok = account.State == "waiting"

	}
	session.TwoStepRequired = s.signInSettings().TwoStepRequired
	// If the account has two-step sign-in, this challenge is stored in place of a session.
	device, _ := json.Marshal(session.Device)
	challenge := Challenge{Token: auth.NewSecret(), ExpiresAt: now.Add(challengeLife).UTC()}
	st, challenged, err := s.db.SignIn(ctx, db.SignInAttempt{UserID: creds.UserID, CheckedHash: creds.PasswordHash, PasswordOK: ok,
		Limits: limits, Session: session, Now: now,
		Challenge: db.Code{Kind: "two_factor", Hash: auth.Hash(challenge.Token), Payload: string(device), ExpiresAt: challenge.ExpiresAt}})
	var limited *db.LimitedError
	switch {
	case errors.As(err, &limited):
		return SignInResponse{}, errTooManyAttempts(limited.Wait)
	case errors.Is(err, db.ErrBadCredentials):
		return SignInResponse{}, errBadSignIn()
	case errors.Is(err, db.ErrAccountWaiting):
		name := s.serverName()
		return SignInResponse{}, ErrConflict("account_waiting", name+" now uses Portico Accounts. Sign in or create one to keep your profiles.")
	case err != nil:
		return SignInResponse{}, err
	case challenged:
		return SignInResponse{Challenge: &challenge}, nil
	}
	return s.signedIn(ctx, st, now, refresh)
}

func (s *Server) refresh(r *http.Request, req RefreshRequest) (Session, error) {
	now := s.now()
	if !auth.ValidToken(req.InstallationID, 8) {
		return Session{}, ErrField("installationId", "Send the id this app made for itself.")
	}
	if !auth.ValidToken(req.RequestID, 1) {
		return Session{}, ErrField("requestId", "Send the request id saved for this renewal: 1 to 128 letters, digits, _ or -.")
	}
	ref, err := s.tokens.CheckRefresh(req.RefreshToken)
	if err != nil {
		return Session{}, errSignInEnded()
	}
	if s.ownerOnlyAway(r) {
		if cur, err := s.db.SessionState(r.Context(), ref.SessionID, now); err == nil {
			if err := s.refuseNonOwnerAway(r, cur.UserID); err != nil {
				return Session{}, err
			}
		}
	}
	next := s.tokens.NextRefresh(req.RefreshToken, ref, req.RequestID)
	rememberFor := time.Duration(s.signInSettings().PINRememberDays) * 24 * time.Hour
	st, replayed, err := s.db.RenewSession(r.Context(), db.Renewal{SessionID: ref.SessionID, Generation: ref.Generation,
		Hash: auth.Hash(req.RefreshToken), NextHash: auth.Hash(next), RequestID: req.RequestID, InstallationID: req.InstallationID,
		ExpiresAt: now.Add(s.sessionIdle()), PINRememberFor: rememberFor, RemoteAddr: s.remoteHost(r), AtHome: s.fromHome(r), Now: now})
	if errors.Is(err, db.ErrBadCredentials) {
		return Session{}, errSignInEnded()
	}
	if err != nil {
		return Session{}, err
	}
	// The same renewal sent again gets the same answer: the same refresh token, and an
	// access token counted from the first time, even if that one has run out by now.
	issued := now
	if replayed {
		issued = st.RenewedAt
	}
	return s.session(st, issued, next), nil
}

// signOut ends the session of the token it is sent with. It is safe to repeat, and it takes
// a token that has run out, so an app that was closed for a while can still sign out.
func (s *Server) signOut(r *http.Request, _ None) (None, error) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return None{}, ErrUnauthorized()
	}
	claims, err := s.tokens.ExpiredAccess(token)
	if err != nil {
		return None{}, ErrUnauthorized()
	}
	return None{}, s.db.RevokeSession(r.Context(), claims.SessionID, "signed_out", s.now())
}

// changePassword needs the main profile, the current password and, for an account with
// two-step sign-in, its code. The account's other devices are signed out; this one stays.
func (s *Server) changePassword(r *http.Request, req PasswordRequest) (None, error) {
	ctx, now := r.Context(), s.now()
	if err := s.refuseOnPortico(r); err != nil {
		return None{}, err
	}
	caller, err := manager(r)
	if err != nil {
		return None{}, err
	}
	if problem := auth.PasswordProblem(req.NewPassword); problem != "" {
		return None{}, ErrField("newPassword", problem)
	}
	proof, err := s.passwordProof(r, req.CurrentPassword, req.Code)
	if err != nil {
		return None{}, err
	}
	var hash string
	if proof.OK {
		if hash, err = s.passwords.Hash(ctx, req.NewPassword); err != nil {
			return None{}, err
		}
	}
	return None{}, proofError(s.db.ChangePassword(ctx, proof, hash, caller.SessionID, now))
}

func (s *Server) me(r *http.Request, _ None) (Me, error) {
	ctx, caller := r.Context(), CallerFrom(r.Context())
	account, err := s.db.Account(ctx, caller.UserID)
	if err != nil {
		return Me{}, err
	}
	days := s.signInSettings().PINRememberDays
	out := Me{Account: accountOut(account), Role: caller.Role, CanManageAccount: caller.Manage, RememberProfiles: days != 0, PINRememberDays: days}
	if out.Account.HostedAccountID, err = s.db.PorticoAccountID(ctx, caller.UserID); err != nil {
		return Me{}, err
	}
	if caller.ProfileID != 0 {
		p, err := s.db.ProfileByID(ctx, caller.UserID, caller.ProfileID)
		if err != nil {
			return Me{}, err
		}
		profile := profileOut(p)
		out.Profile = &profile
	}
	return out, nil
}
