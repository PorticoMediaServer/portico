package api

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// What the owner and admins may do to other people's accounts. The owner manages admins
// and members; an admin manages members; nobody manages the owner, or themselves here.
// A member's profiles are managed through the profile routes with ?member=<account id>.

// resetCodeLife is how long a password reset code can be used: 15 minutes, a fixed value with
// no setting (definition area 1 rule 37, amended by the owner's ruling of 16 Nov 2026).
const resetCodeLife = 15 * time.Minute

// Member is an account as the owner and admins see it.
type Member struct {
	Account
	Disabled bool `json:"disabled"`
	// State is "active", or "waiting" to move after the kind of sign-in changed, "left" the
	// server, or "not_moved" when the owner finished the move without them.
	State     string    `json:"state"`
	CreatedAt time.Time `json:"createdAt"`
	// AllLibraries, or else Libraries, says what the member may see.
	AllLibraries     bool     `json:"allLibraries"`
	Libraries        []string `json:"libraries"`
	TwoFactorEnabled bool     `json:"twoFactorEnabled"`
	// Notes are the admins' private notes about the member. The member never sees them.
	Notes string `json:"notes,omitempty"`
	// AllowDownloads is the account's Downloads switch. Turned off, its devices remove
	// their downloads the next time they reach the server.
	AllowDownloads bool `json:"allowDownloads"`
	// LastActiveAt is when any of the account's sign-ins was last used. It is left out for an
	// account with no sign-in on record. It moves when a device renews its sign-in, so it is
	// right to within a few minutes.
	LastActiveAt *time.Time `json:"lastActiveAt,omitempty"`
	// Profiles are the names of the account's profiles in picker order, the main one first.
	Profiles []string `json:"profiles"`
	// Limits are what the whole account is held to.
	Limits MemberLimits `json:"limits"`
	// PorticoAccount says the account signs in with a Portico Account, not a local password.
	PorticoAccount bool `json:"porticoAccount"`
}

// MemberCreate makes an account directly, with a first password to pass on to its person.
type MemberCreate struct {
	Username string `json:"username"`
	Password string `json:"password"`
	// Role is member (the default) or admin.
	Role        string `json:"role,omitempty"`
	ProfileName string `json:"profileName,omitempty"`
}

// MemberEdit changes an account. Fields left out stay as they are.
type MemberEdit struct {
	Role         *string   `json:"role,omitempty"`
	Disabled     *bool     `json:"disabled,omitempty"`
	Notes        *string   `json:"notes,omitempty"`
	AllLibraries *bool     `json:"allLibraries,omitempty"`
	Libraries    *[]string `json:"libraries,omitempty"`
	// AllowDownloads turns downloads on or off for the whole account.
	AllowDownloads *bool `json:"allowDownloads,omitempty"`
	// Limits changes what the account is held to: only the fields it names.
	Limits *MemberLimitsEdit `json:"limits,omitempty"`
}

// PasswordResetCreate asks for a reset code for a member.
type PasswordResetCreate struct {
	// ResetTwoFactor also turns the member's two-step sign-in off when the code is used.
	ResetTwoFactor bool `json:"resetTwoFactor,omitempty"`
}

// PasswordResetCode is shown once, for the admin to pass on to the member.
type PasswordResetCode struct {
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// PasswordResetRequest is a member choosing a new password with the code they were given.
type PasswordResetRequest struct {
	Username    string `json:"username"`
	Code        string `json:"code"`
	NewPassword string `json:"newPassword"`
}

func memberOut(m db.Member) Member {
	libraries := m.Libraries
	if libraries == nil {
		libraries = []string{}
	}
	out := Member{Account: accountOut(m.Account), Disabled: m.Disabled, State: m.State, CreatedAt: m.CreatedAt.UTC(), AllLibraries: m.AllLibraries,
		Libraries: libraries, TwoFactorEnabled: m.TwoFactor, Notes: m.Notes, AllowDownloads: m.AllowDownloads, Profiles: m.Profiles,
		Limits: memberLimitsOut(m.Limits), PorticoAccount: m.PorticoAccount}
	if out.Profiles == nil {
		out.Profiles = []string{}
	}
	if !m.LastActiveAt.IsZero() {
		active := m.LastActiveAt.UTC()
		out.LastActiveAt = &active
	}
	return out
}

// memberError maps what the data layer says about a managed account to a refusal.
func memberError(err error) error {
	switch {
	case errors.Is(err, db.ErrNotFound):
		return ErrNotFound()
	case errors.Is(err, db.ErrNotPermitted):
		return ErrNotPermitted()
	case errors.Is(err, db.ErrUnknownLibrary):
		return ErrField("libraries", "One of these libraries does not exist.")
	case errors.Is(err, db.ErrUnknownLabel):
		return ErrField("limits.blockedLabels", "One of these labels does not exist.")
	case errors.Is(err, db.ErrConflict):
		return ErrConflict("username_taken", "That username is already in use.")
	case errors.Is(err, db.ErrKeyReused):
		return errKeyReused()
	}
	return err
}

func (s *Server) memberRoutes() {
	Handle(s, "GET /v1/admin/members", Admin, s.listMembers)
	Handle(s, "POST /v1/admin/members", Admin, s.createMember)
	Handle(s, "GET /v1/admin/members/{id}", Admin, s.getMember)
	Handle(s, "PATCH /v1/admin/members/{id}", Admin, s.editMember)
	Handle(s, "DELETE /v1/admin/members/{id}", Admin, s.deleteMember)
	// Passing a code that takes over an account is for a signed-in person, never a key.
	Handle(s, "POST /v1/admin/members/{id}/password-reset", Admin, s.issuePasswordReset).Scope = ScopeSession
	s.memberDeviceRoutes()
}

func (s *Server) listMembers(r *http.Request, _ None) (Page[Member], error) {
	members, err := s.db.MembersFor(r.Context(), CallerFrom(r.Context()).UserID)
	out := Page[Member]{Items: make([]Member, 0, len(members))}
	for _, m := range members {
		out.Items = append(out.Items, memberOut(m))
	}
	return out, err
}

func (s *Server) getMember(r *http.Request, _ None) (Member, error) {
	m, err := s.db.MemberFor(r.Context(), CallerFrom(r.Context()).UserID, r.PathValue("id"))
	return memberOut(m), memberError(err)
}

func validRole(role string) bool { return role == "member" || role == "admin" }

// newAccount checks the fields every way of creating an account shares, and hashes the password.
func (s *Server) newAccount(r *http.Request, username, password string, profileName *string) (stored, hash string, err error) {
	stored, ok := auth.Username(username)
	if !ok {
		return "", "", ErrField("username", "Choose a username of 3 to 64 characters with no spaces or @.")
	}
	if problem := auth.PasswordProblem(password); problem != "" {
		return "", "", ErrField("password", problem)
	}
	if *profileName == "" {
		*profileName = strings.TrimSpace(username)
	}
	if !auth.ValidName(*profileName) {
		return "", "", ErrField("profileName", "Give the profile a name of at most 120 characters.")
	}
	hash, err = s.passwords.Hash(r.Context(), password)
	return stored, hash, err
}

func (s *Server) createMember(r *http.Request, req MemberCreate) (Member, error) {
	caller := CallerFrom(r.Context())
	if req.Role == "" {
		req.Role = "member"
	}
	if !validRole(req.Role) {
		return Member{}, ErrField("role", "A role is member or admin.")
	}
	if req.Role != "member" && caller.SessionID == 0 {
		return Member{}, errKeyCannot("make an administrator")
	}
	if !db.Manages(caller.Role, req.Role) {
		return Member{}, ErrNotPermitted()
	}
	// On a server that uses Portico Accounts nobody has a password here: a person joins with
	// their Portico Account, through an invitation.
	if err := s.refuseOnPortico(r); err != nil {
		return Member{}, err
	}
	key, err := idempotencyKey(r)
	if err != nil {
		return Member{}, err
	}
	// The password is left out of what identifies the request: the hash is kept for 35 days
	// and a plain digest of a password is easy to reverse.
	withoutPassword := req
	withoutPassword.Password = ""
	username, hash, err := s.newAccount(r, req.Username, req.Password, &req.ProfileName)
	if err != nil {
		return Member{}, err
	}
	m, err := s.db.CreateMember(r.Context(), db.NewMember{ActorID: caller.UserID, ActorProfileID: caller.ProfileID, ActorRole: caller.Role, Username: username,
		PasswordHash: hash, Role: req.Role, ProfileName: req.ProfileName, IdempotencyKey: key, RequestHash: requestHashFor(r, withoutPassword), Now: s.now()})
	return memberOut(m), memberError(err)
}

func (s *Server) editMember(r *http.Request, req MemberEdit) (Member, error) {
	caller := CallerFrom(r.Context())
	switch {
	case req.Role != nil && caller.SessionID == 0:
		return Member{}, errKeyCannot("change who is an administrator")
	case req.Disabled != nil && s.keyMayNotRemoveAdmin(r, caller, "turn an administrator off or on") != nil:
		return Member{}, s.keyMayNotRemoveAdmin(r, caller, "turn an administrator off or on")
	case req.Role != nil && !validRole(*req.Role):
		return Member{}, ErrField("role", "A role is member or admin.")
	case req.Notes != nil && len(*req.Notes) > 4000:
		return Member{}, ErrField("notes", "Notes are at most 4,000 characters.")
	case req.Libraries != nil && len(*req.Libraries) > 1000:
		return Member{}, ErrField("libraries", "That is too many libraries.")
	}
	var limits func(db.AccountLimits) (db.AccountLimits, error)
	if req.Limits != nil {
		limits = req.Limits.over(caller.Role)
	}
	m, err := s.db.UpdateMember(r.Context(), db.MemberEdit{ActorID: caller.UserID, ActorRole: caller.Role, PublicID: r.PathValue("id"),
		Role: req.Role, Disabled: req.Disabled, Notes: req.Notes, AllLibraries: req.AllLibraries, Libraries: req.Libraries,
		AllowDownloads: req.AllowDownloads, Limits: limits, Now: s.now()})
	if err == nil && s.groups != nil {
		if m.Disabled || req.Limits != nil && !m.Limits.AllowWatchTogether {
			// Watch Together is off for the whole account or the account was disabled: its profiles
			// leave the groups they are in at once, as one profile does when its own switch is turned off.
			profiles, perr := s.db.Profiles(r.Context(), m.ID)
			if perr != nil {
				return Member{}, perr
			}
			for _, p := range profiles {
				s.groups.LeaveAll(p.ID)
			}
		} else if req.AllLibraries != nil || req.Libraries != nil || req.Limits != nil {
			// Account library, rating, or blocked-label limits changed: refresh group visibility.
			profiles, perr := s.db.Profiles(r.Context(), m.ID)
			if perr != nil {
				return Member{}, perr
			}
			seenGroups := map[string]bool{}
			for _, p := range profiles {
				for _, g := range s.groups.List(p.ID) {
					if !seenGroups[g.ID] {
						seenGroups[g.ID] = true
						s.checkCantSee(r.Context(), g)
					}
				}
			}
		}
	}
	if err == nil && (req.Disabled != nil || req.Role != nil || req.AllLibraries != nil || req.Libraries != nil || req.Limits != nil) {
		s.recheckPlaybackAccess(r.Context(), m.ID, 0)
		s.feeds.notify()
		if s.viewings != nil {
			s.viewings.Recheck(r.Context())
		}
	}
	return memberOut(m), memberError(err)
}

func (s *Server) deleteMember(r *http.Request, _ None) (None, error) {
	caller := CallerFrom(r.Context())
	if err := s.keyMayNotRemoveAdmin(r, caller, "remove an administrator"); err != nil {
		return None{}, err
	}
	var targetUserID int64
	var profileIDs []int64
	if m, err := s.db.Member(r.Context(), r.PathValue("id")); err == nil {
		targetUserID = m.ID
		if profiles, err := s.db.Profiles(r.Context(), m.ID); err == nil {
			for _, p := range profiles {
				profileIDs = append(profileIDs, p.ID)
			}
		}
	}
	if err := s.db.DeleteMember(r.Context(), caller.UserID, caller.Role, r.PathValue("id"), s.now()); err != nil {
		return None{}, memberError(err)
	}
	if s.groups != nil {
		for _, id := range profileIDs {
			s.groups.LeaveAll(id)
		}
	}
	s.recheckPlaybackAccess(r.Context(), targetUserID, 0)
	s.feeds.notify()
	if s.viewings != nil {
		s.viewings.Recheck(r.Context())
	}
	return None{}, nil
}

func resetHash(typed string) string { return auth.Hash("reset|" + auth.CodeKey(typed)) }

func (s *Server) issuePasswordReset(r *http.Request, req PasswordResetCreate) (PasswordResetCode, error) {
	caller, now := CallerFrom(r.Context()), s.now()
	if err := s.refuseOnPortico(r); err != nil {
		return PasswordResetCode{}, err
	}
	out := PasswordResetCode{Code: auth.NewCode(3), ExpiresAt: now.Add(resetCodeLife).UTC()}
	err := s.db.IssuePasswordReset(r.Context(), db.PasswordReset{ActorID: caller.UserID, ActorRole: caller.Role, PublicID: r.PathValue("id"),
		CodeHash: resetHash(out.Code), ResetTwoFactor: req.ResetTwoFactor, ExpiresAt: out.ExpiresAt, Now: now})
	return out, memberError(err)
}

// resetPassword does the one thing a reset code allows: choosing a new password. It answers
// a wrong code, a used code and a username nobody has the same way. Five wrong codes cancel
// the account's code, and every wrong one counts against the network it came from.
func (s *Server) resetPassword(r *http.Request, req PasswordResetRequest) (None, error) {
	ctx, now := r.Context(), s.now()
	if err := s.refuseOnPortico(r); err != nil {
		return None{}, err
	}
	if problem := auth.PasswordProblem(req.NewPassword); problem != "" {
		return None{}, ErrField("newPassword", problem)
	}
	key, _ := auth.Username(req.Username)
	limits := s.sourceLimit(r)
	if wait, err := s.db.LimitWait(ctx, now, limits...); err != nil {
		return None{}, err
	} else if wait > 0 {
		return None{}, errTooManyAttempts(wait)
	}
	// Verify a live reset code exists before running bcrypt so invalid unauthenticated requests
	// cannot tie up the global password-hashing semaphore.
	codeHash := resetHash(req.Code)
	var hash string
	if key == "" {
		codeHash = ""
	} else if _, err := s.db.PeekCode(ctx, "reset", codeHash, now); err == nil {
		hash, err = s.passwords.Hash(ctx, req.NewPassword)
		if err != nil {
			return None{}, err
		}
	} else if !errors.Is(err, db.ErrBadCredentials) {
		return None{}, err
	} else {
		codeHash = ""
	}
	err := s.db.RedeemPasswordReset(ctx, db.ResetRedemption{Username: key, CodeHash: codeHash, NewHash: hash, Limits: limits, Now: now})
	var limited *db.LimitedError
	switch {
	case errors.As(err, &limited):
		return None{}, errTooManyAttempts(limited.Wait)
	case errors.Is(err, db.ErrBadCredentials):
		return None{}, refusal(http.StatusUnauthorized, "unauthorized", "That username or reset code is not correct.", false)
	}
	return None{}, err
}

// errKeyCannot refuses, to a key, something only a signed-in person may do.
func errKeyCannot(what string) *Error {
	return refusal(http.StatusForbidden, "session_required", "A key cannot "+what+": sign in as a person to do this.", false)
}

// keyMayNotRemoveAdmin refuses a key that would delete, turn off or turn back on an
// administrator or the owner: that changes who administers the server, which only a
// signed-in person may do. A key may still remove members.
func (s *Server) keyMayNotRemoveAdmin(r *http.Request, caller Caller, what string) error {
	if caller.SessionID != 0 {
		return nil
	}
	m, err := s.db.Member(r.Context(), r.PathValue("id"))
	if err == nil && (m.Role == "admin" || m.Role == "owner") {
		return errKeyCannot(what)
	}
	return nil
}
