package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
)

var (
	// ErrNotPermitted: the caller's role does not reach this far.
	ErrNotPermitted = errors.New("not permitted")
	// ErrUnknownLibrary: a library named in the request does not exist.
	ErrUnknownLibrary = errors.New("unknown library")
)

// Manages reports whether an account with actorRole may manage one with targetRole: the
// owner manages admins and members, an admin manages members, a member manages nobody.
// Nobody manages the owner, and nobody manages themselves through the member routes.
func Manages(actorRole, targetRole string) bool {
	switch actorRole {
	case "owner":
		return targetRole == "admin" || targetRole == "member"
	case "admin":
		return targetRole == "member"
	}
	return false
}

// audit records an admin or security action in the owner's log, in the same commit.
func audit(tx *sql.Tx, actorID int64, action, target, detail string, now time.Time) error {
	_, err := tx.Exec(`INSERT INTO audit_log (at, actor_user_id, actor_name, action, target, detail)
		SELECT ?, id, username, ?, nullif(?, ''), nullif(?, '') FROM users WHERE id = ?`, now.UnixMilli(), action, target, detail, actorID)
	return err
}

// Member is an account as an admin sees it.
type Member struct {
	Account
	AllLibraries bool
	// Libraries are the public ids of the libraries the member may see when AllLibraries is false.
	Libraries []string
	Notes     string
	TwoFactor bool
	// AllowDownloads is the account's Downloads switch.
	AllowDownloads bool
	// AllowDVR is the account's recording switch (owner-managed).
	AllowDVR bool
	// LastActiveAt is when any of the account's sign-ins was last used; zero if none is kept.
	LastActiveAt time.Time
	// Profiles are the account's profile names, in the order its picker shows them.
	Profiles []string
	Limits   AccountLimits
	// PorticoAccount says the account signs in with a Portico Account, not a local password.
	PorticoAccount bool
}

// AccountLimits are what the owner or an admin holds a whole account to: every profile of
// it, the main one included. The account's own person cannot change them. Which libraries
// the account is given is beside them on the member.
type AccountLimits struct {
	// HomeOnly: the account can be used on the owner's home networks only.
	HomeOnly bool
	// Hours are the times of the week the account may be used; nil is any time.
	Hours *auth.ViewingHours
	// MaxRatingAge is the highest age rating any profile is shown, or nil for no limit.
	// Under a limit a title with no rating is hidden unless AllowUnrated is set.
	MaxRatingAge *int
	AllowUnrated bool
	// BlockedLabels are the public ids of labels whose titles no profile is shown.
	BlockedLabels []string
	// MaxProfiles is how many profiles the account may have, or nil for the server's MaxProfiles.
	MaxProfiles *int
	// What the account may do at all; a profile's own switch can only narrow these. The
	// Downloads switch is beside the limits on the member.
	AllowWatchTogether, AllowTokens bool
	// AllowLiveTV: the account may watch Live TV at all (Live TV and DVR read it).
	AllowLiveTV bool
}

const memberColumns = `u.id, u.public_id, u.username, ifnull(u.email, ''), u.role, u.disabled_at IS NOT NULL, u.state, u.created_at,
	u.all_libraries, ifnull(u.notes, ''), u.two_factor_enabled_at IS NOT NULL, u.allow_downloads,
	ifnull((SELECT group_concat(l.public_id, ' ') FROM library_access a JOIN libraries l ON l.id = a.library_id WHERE a.user_id = u.id), ''),
	ifnull((SELECT max(s.last_used_at) FROM sessions s WHERE s.user_id = u.id), 0),
	(SELECT json_group_array(name) FROM (SELECT p.name FROM profiles p WHERE p.user_id = u.id ORDER BY p.is_primary DESC, p.position, p.id)),
	u.home_only, u.viewing_hours, u.max_rating_age, u.allow_unrated, u.max_profiles,
	u.allow_watch_together, u.allow_tokens, u.allow_live_tv,
	ifnull((SELECT group_concat(t.public_id, ' ') FROM account_restrictions r JOIN tags t ON t.id = r.tag_id WHERE r.user_id = u.id), ''),
	u.portico_account_id IS NOT NULL, u.allow_dvr`

func scanMember(row interface{ Scan(...any) error }) (Member, error) {
	var m Member
	var created, active int64
	var libraries, profiles, labels string
	var hours sql.NullString
	l := &m.Limits
	err := row.Scan(&m.ID, &m.PublicID, &m.Username, &m.Email, &m.Role, &m.Disabled, &m.State, &created, &m.AllLibraries, &m.Notes, &m.TwoFactor, &m.AllowDownloads, &libraries,
		&active, &profiles,
		&l.HomeOnly, &hours, &l.MaxRatingAge, &l.AllowUnrated, &l.MaxProfiles,
		&l.AllowWatchTogether, &l.AllowTokens, &l.AllowLiveTV, &labels, &m.PorticoAccount, &m.AllowDVR)
	if errors.Is(err, sql.ErrNoRows) {
		return m, ErrNotFound
	}
	if err != nil {
		return m, err
	}
	if active != 0 {
		m.LastActiveAt = time.UnixMilli(active)
	}
	if err := json.Unmarshal([]byte(profiles), &m.Profiles); err != nil {
		return m, err
	}
	m.CreatedAt, m.Libraries, l.BlockedLabels = time.UnixMilli(created), strings.Fields(libraries), strings.Fields(labels)
	if hours.Valid {
		l.Hours = &auth.ViewingHours{}
		err = json.Unmarshal([]byte(hours.String), l.Hours)
	}
	return m, err
}

// Members lists every account, the owner first, then by name. It is one statement however
// many people there are.
func (d *DB) Members(ctx context.Context) ([]Member, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT `+memberColumns+` FROM users u ORDER BY u.role = 'owner' DESC, u.username`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Member
	for rows.Next() {
		m, err := scanMember(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// MembersFor lists every account, redacting library IDs a library-restricted admin cannot see.
func (d *DB) MembersFor(ctx context.Context, actorID int64) ([]Member, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	actor, err := scanMember(tx.QueryRowContext(ctx, `SELECT `+memberColumns+` FROM users u WHERE u.id = ?`, actorID))
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, `SELECT `+memberColumns+` FROM users u ORDER BY u.role = 'owner' DESC, u.username`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Member
	for rows.Next() {
		m, err := scanMember(rows)
		if err != nil {
			return nil, err
		}
		if actor.Role != "owner" && !actor.AllLibraries {
			m.Libraries = filterVisibleLibraries(m.Libraries, actor.Libraries)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// Member returns one account by public id.
func (d *DB) Member(ctx context.Context, publicID string) (Member, error) {
	return scanMember(d.read.QueryRowContext(ctx, `SELECT `+memberColumns+` FROM users u WHERE u.public_id = ?`, publicID))
}

// MemberFor returns one account by public id, redacting library IDs hidden from a restricted admin.
func (d *DB) MemberFor(ctx context.Context, actorID int64, publicID string) (Member, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return Member{}, err
	}
	defer tx.Rollback()
	actor, err := scanMember(tx.QueryRowContext(ctx, `SELECT `+memberColumns+` FROM users u WHERE u.id = ?`, actorID))
	if err != nil {
		return Member{}, err
	}
	m, err := scanMember(tx.QueryRowContext(ctx, `SELECT `+memberColumns+` FROM users u WHERE u.public_id = ?`, publicID))
	if err != nil {
		return Member{}, err
	}
	if actor.Role != "owner" && !actor.AllLibraries {
		m.Libraries = filterVisibleLibraries(m.Libraries, actor.Libraries)
	}
	return m, nil
}

// MemberByID returns one account by internal id.
func (d *DB) MemberByID(ctx context.Context, id int64) (Member, error) {
	return scanMember(d.read.QueryRowContext(ctx, `SELECT `+memberColumns+` FROM users u WHERE u.id = ?`, id))
}

// loadActor loads the acting account for delegation checks. An internal/test owner call
// with actorID == 0 and actorRole == "owner" has no user row and stays unrestricted; every
// non-owner call and every call with actorID != 0 verifies the live account in SQLite.
func loadActor(q queryer, actorID int64, actorRole string) (Member, error) {
	if actorRole == "owner" && actorID == 0 {
		return Member{Account: Account{Role: "owner"}}, nil
	}
	actor, err := scanMember(q.QueryRowContext(context.Background(), `SELECT `+memberColumns+` FROM users u WHERE u.id = ?`, actorID))
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return Member{}, ErrNotPermitted
		}
		return Member{}, err
	}
	return actor, nil
}

// managedWithActor finds an account the actor may manage and returns both. An unknown id is
// ErrNotFound; the actor themself, the owner, a peer, or an account whose capabilities exceed
// a non-owner actor's own is ErrNotPermitted.
func managedWithActor(q queryer, actorID int64, actorRole, publicID string) (Member, Member, error) {
	m, err := scanMember(q.QueryRowContext(context.Background(), `SELECT `+memberColumns+` FROM users u WHERE u.public_id = ?`, publicID))
	if err != nil {
		return m, Member{}, err
	}
	if m.ID == actorID || !Manages(actorRole, m.Role) {
		return m, Member{}, ErrNotPermitted
	}
	actor, err := loadActor(q, actorID, actorRole)
	if err != nil {
		return m, Member{}, err
	}
	if !Manages(actor.Role, m.Role) {
		return m, actor, ErrNotPermitted
	}
	if actor.Role != "owner" && !CapsWithin(m.Caps(), actor.Caps()) {
		return m, actor, ErrNotPermitted
	}
	return m, actor, nil
}

// managed finds an account the actor may manage. An unknown id is ErrNotFound; the actor
// themself, the owner, a peer, or a higher-privileged account is ErrNotPermitted.
func managed(q queryer, actorID int64, actorRole, publicID string) (Member, error) {
	m, _, err := managedWithActor(q, actorID, actorRole, publicID)
	return m, err
}

// ManagedMember returns an account the actor may manage, for acting on its profiles.
func (d *DB) ManagedMember(ctx context.Context, actorID int64, actorRole, publicID string) (Member, error) {
	return managed(d.read, actorID, actorRole, publicID)
}

// NewMember is an account an admin creates directly, with a first password to pass on.
type NewMember struct {
	ActorID   int64
	ActorRole string
	// Username is already in its stored form: see auth.Username.
	Username     string
	PasswordHash string
	Role         string
	ProfileName  string
	// IdempotencyKey and RequestHash make a repeated request return what it made the first time.
	ActorProfileID int64
	IdempotencyKey string
	RequestHash    string
	Now            time.Time
}

// CreateMember creates an account. A taken username is ErrConflict; a role the actor may
// not hand out is ErrNotPermitted. Accounts created by a non-owner administrator inherit
// that administrator's capability ceiling rather than unrestricted defaults.
func (d *DB) CreateMember(ctx context.Context, n NewMember) (Member, error) {
	var out Member
	err := d.write(ctx, User, func(tx *sql.Tx) error {
		if !Manages(n.ActorRole, n.Role) {
			return ErrNotPermitted
		}
		actor, err := loadActor(tx, n.ActorID, n.ActorRole)
		if err != nil {
			return err
		}
		if !Manages(actor.Role, n.Role) {
			return ErrNotPermitted
		}
		ref, err := createdBefore(tx, n.ActorID, n.ActorProfileID, n.IdempotencyKey, n.RequestHash)
		if err != nil {
			return err
		}
		if ref != "" {
			out, err = scanMember(tx.QueryRow(`SELECT `+memberColumns+` FROM users u WHERE u.public_id = ?`, ref))
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			if err == nil && actor.Role != "owner" && !CapsWithin(out.Caps(), actor.Caps()) {
				return ErrNotPermitted
			}
			return err
		}
		id, err := insertUser(tx, n.Username, n.PasswordHash, n.Role, n.ProfileName, n.Now)
		if err != nil {
			return err
		}
		if actor.Role != "owner" {
			if _, err := tx.Exec(`UPDATE users SET all_libraries = ?, allow_downloads = ? WHERE id = ?`,
				actor.AllLibraries, actor.AllowDownloads, id); err != nil {
				return err
			}
			if !actor.AllLibraries {
				if _, err := tx.Exec(`INSERT INTO library_access (library_id, user_id) SELECT library_id, ? FROM library_access WHERE user_id = ?`,
					id, actor.ID); err != nil {
					return err
				}
			}
			if err := setAccountLimits(tx, id, actor.Limits); err != nil {
				return err
			}
		}
		if out, err = scanMember(tx.QueryRow(`SELECT `+memberColumns+` FROM users u WHERE u.id = ?`, id)); err != nil {
			return err
		}
		if err := audit(tx, n.ActorID, "member.create", out.PublicID, out.Username+" as "+n.Role, n.Now); err != nil {
			return err
		}
		return rememberCreated(tx, n.ActorID, n.ActorProfileID, n.IdempotencyKey, n.RequestHash, out.PublicID, n.Now)
	})
	return out, err
}

// MemberEdit changes an account. A nil field is left as it is.
type MemberEdit struct {
	ActorID   int64
	ActorRole string
	PublicID  string
	// Role is admin or member. Only the owner can make or unmake an admin.
	Role     *string
	Disabled *bool
	Notes    *string
	// AllLibraries and Libraries say what the member may see.
	AllLibraries *bool
	Libraries    *[]string
	// AllowDownloads lets the account's profiles download, each within its own switch.
	AllowDownloads *bool
	// Limits, when set, is given what the account is held to now and returns what it is to
	// be held to; an error it returns refuses the edit.
	Limits func(AccountLimits) (AccountLimits, error)
	Now    time.Time
}

// libraryIDs resolves public library ids, refusing any that does not exist.
func libraryIDs(tx *sql.Tx, publicIDs []string) ([]int64, error) {
	ids := make([]int64, 0, len(publicIDs))
	for _, publicID := range publicIDs {
		var id int64
		err := tx.QueryRow(`SELECT id FROM libraries WHERE public_id = ?`, publicID).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrUnknownLibrary
		}
		if err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// UpdateMember edits an account the actor may manage. Disabling it ends every session of
// that account in the same commit; changing its role or what it may see makes its devices
// fetch fresh tokens, so no old token keeps a right that was taken away.
func (d *DB) UpdateMember(ctx context.Context, e MemberEdit) (Member, error) {
	var out Member
	err := d.writeSessions(ctx, func(tx *sql.Tx, c *changes) error {
		m, actor, err := managedWithActor(tx, e.ActorID, e.ActorRole, e.PublicID)
		if err != nil {
			return err
		}
		if e.Role != nil && *e.Role != m.Role && (!Manages(e.ActorRole, *e.Role) || !Manages(actor.Role, *e.Role)) {
			return ErrNotPermitted
		}
		nextCaps := m.Caps()
		nextCaps.Limits = cloneAccountLimits(m.Limits)
		if e.AllLibraries != nil {
			nextCaps.AllLibraries = *e.AllLibraries
		}
		if e.Libraries != nil {
			nextCaps.Libraries = *e.Libraries
		}
		if e.AllowDownloads != nil {
			nextCaps.AllowDownloads = *e.AllowDownloads
		}
		var nextLimits AccountLimits
		if e.Limits != nil {
			nextLimits, err = e.Limits(cloneAccountLimits(m.Limits))
			if err != nil {
				return err
			}
			nextCaps.Limits = nextLimits
		}
		if actor.Role != "owner" && !CapsWithin(nextCaps, actor.Caps()) {
			return ErrNotPermitted
		}
		at := e.Now.UnixMilli()
		var did []string
		accessMoved := false
		if e.Role != nil && *e.Role != m.Role {
			if _, err := tx.Exec(`UPDATE users SET role = ? WHERE id = ?`, *e.Role, m.ID); err != nil {
				return err
			}
			did = append(did, "role "+*e.Role)
			accessMoved = true
		}
		if e.Disabled != nil && *e.Disabled != m.Disabled {
			var disabledAt any
			if *e.Disabled {
				disabledAt = at
				if err := revoke(tx, c, e.Now, "account_disabled", `user_id = ?`, m.ID); err != nil {
					return err
				}
				did = append(did, "disabled")
			} else {
				did = append(did, "enabled")
			}
			if _, err := tx.Exec(`UPDATE users SET disabled_at = ? WHERE id = ?`, disabledAt, m.ID); err != nil {
				return err
			}
		}
		if e.Notes != nil {
			if _, err := tx.Exec(`UPDATE users SET notes = nullif(?, '') WHERE id = ?`, *e.Notes, m.ID); err != nil {
				return err
			}
		}
		if e.AllLibraries != nil || e.Libraries != nil {
			if e.AllLibraries != nil {
				if _, err := tx.Exec(`UPDATE users SET all_libraries = ? WHERE id = ?`, *e.AllLibraries, m.ID); err != nil {
					return err
				}
			}
			if e.Libraries != nil {
				ids, err := libraryIDs(tx, *e.Libraries)
				if err != nil {
					return err
				}
				if _, err := tx.Exec(`DELETE FROM library_access WHERE user_id = ?`, m.ID); err != nil {
					return err
				}
				for _, id := range ids {
					if _, err := tx.Exec(`INSERT INTO library_access (library_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING`, id, m.ID); err != nil {
						return err
					}
				}
			}
			did = append(did, "libraries")
			accessMoved = true
		}
		if e.AllowDownloads != nil {
			if _, err := tx.Exec(`UPDATE users SET allow_downloads = ? WHERE id = ?`, *e.AllowDownloads, m.ID); err != nil {
				return err
			}
			did = append(did, map[bool]string{true: "downloads on", false: "downloads off"}[*e.AllowDownloads])
		}
		if e.Limits != nil {
			if err := setAccountLimits(tx, m.ID, nextLimits); err != nil {
				return err
			}
			did = append(did, "limits")
			accessMoved = true
		}
		if accessMoved {
			if err := accessChanged(tx, e.Now, `user_id = ?`, m.ID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`UPDATE users SET updated_at = ?, revision = revision + 1 WHERE id = ?`, at, m.ID); err != nil {
			return err
		}
		if err := markStale(tx, c, `user_id = ?`, m.ID); err != nil {
			return err
		}
		if len(did) > 0 {
			if err := audit(tx, e.ActorID, "member.update", m.PublicID, m.Username+": "+strings.Join(did, ", "), e.Now); err != nil {
				return err
			}
		}
		out, err = scanMember(tx.QueryRow(`SELECT `+memberColumns+` FROM users u WHERE u.id = ?`, m.ID))
		return err
	})
	return out, err
}

// setAccountLimits replaces what an account is held to. An unknown label is ErrUnknownLabel.
func setAccountLimits(tx *sql.Tx, userID int64, l AccountLimits) error {
	var hours any
	if l.Hours != nil && len(l.Hours.Windows) > 0 {
		encoded, err := json.Marshal(l.Hours)
		if err != nil {
			return err
		}
		hours = string(encoded)
	}
	labels, err := labelIDs(tx, l.BlockedLabels)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE users SET home_only = ?, viewing_hours = ?, max_rating_age = ?, allow_unrated = ?,
		max_profiles = ?, allow_watch_together = ?, allow_tokens = ?, allow_live_tv = ? WHERE id = ?`,
		l.HomeOnly, hours, l.MaxRatingAge, l.AllowUnrated, l.MaxProfiles,
		l.AllowWatchTogether, l.AllowTokens, l.AllowLiveTV, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM account_restrictions WHERE user_id = ?`, userID); err != nil {
		return err
	}
	for _, tag := range labels {
		if _, err := tx.Exec(`INSERT INTO account_restrictions (user_id, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING`, userID, tag); err != nil {
			return err
		}
	}
	return nil
}

// DeleteMember removes an account the actor may manage, with its profiles and everything
// saved for them, and ends its sessions. Large per-user tables and play-history references
// are cleared in background batches before the final row delete. Removing one that is already
// gone changes nothing.
func (d *DB) DeleteMember(ctx context.Context, actorID int64, actorRole, publicID string, now time.Time) error {
	var userID int64
	var profiles []int64
	found := false
	// First disable the account and end its sessions so it cannot keep writing while its
	// large tables are cleared in background batches.
	if err := d.writeSessions(ctx, func(tx *sql.Tx, c *changes) error {
		found = false
		m, err := managed(tx, actorID, actorRole, publicID)
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		userID = m.ID
		if _, err := tx.Exec(`UPDATE users SET disabled_at = ifnull(disabled_at, ?) WHERE id = ?`, now.UnixMilli(), m.ID); err != nil {
			return err
		}
		if err := revoke(tx, c, now, "account_removed", `user_id = ?`, m.ID); err != nil {
			return err
		}
		profiles, err = ids(context.Background(), tx, `SELECT id FROM profiles WHERE user_id = ?`, m.ID)
		return err
	}); err != nil || !found {
		return err
	}
	if err := d.clearMemberData(ctx, userID, profiles); err != nil {
		return err
	}
	return d.writeSessions(ctx, func(tx *sql.Tx, c *changes) error {
		m, err := managed(tx, actorID, actorRole, publicID)
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := revoke(tx, c, now, "account_removed", `user_id = ?`, m.ID); err != nil {
			return err
		}
		// Each profile's bookings pass to the next person who asked, exactly as a cancel does.
		currentProfiles, err := ids(context.Background(), tx, `SELECT id FROM profiles WHERE user_id = ?`, m.ID)
		if err != nil {
			return err
		}
		for _, id := range currentProfiles {
			if err := letGoOfBookings(tx, id, now); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`DELETE FROM users WHERE id = ?`, m.ID); err != nil {
			return err
		}
		return audit(tx, actorID, "member.remove", m.PublicID, m.Username, now)
	})
}

// clearMemberData clears play_history references and deletes the account's large
// profile-owned tables in background chunks before the final DELETE FROM users.
func (d *DB) clearMemberData(ctx context.Context, userID int64, profiles []int64) error {
	if err := d.runBatched(ctx, `UPDATE play_history SET user_id = NULL WHERE id IN (
		SELECT id FROM play_history WHERE user_id = ? LIMIT ?)`, userID); err != nil {
		return err
	}
	for _, pid := range profiles {
		if err := d.runBatched(ctx, `UPDATE play_history SET profile_id = NULL WHERE id IN (
			SELECT id FROM play_history WHERE profile_id = ? LIMIT ?)`, pid); err != nil {
			return err
		}
		if err := d.runBatched(ctx, `DELETE FROM user_item_state WHERE profile_id = ? AND item_id IN (
			SELECT item_id FROM user_item_state WHERE profile_id = ? LIMIT ?)`, pid, pid); err != nil {
			return err
		}
		if err := d.runBatched(ctx, `DELETE FROM list_entries WHERE id IN (
			SELECT e.id FROM list_entries e JOIN lists l ON l.id = e.list_id
			WHERE l.owner_profile_id = ? LIMIT ?)`, pid); err != nil {
			return err
		}
		if err := d.runBatched(ctx, `DELETE FROM annotations WHERE id IN (
			SELECT id FROM annotations WHERE profile_id = ? LIMIT ?)`, pid); err != nil {
			return err
		}
		if err := d.runBatched(ctx, `DELETE FROM queue_entries WHERE id IN (
			SELECT e.id FROM queue_entries e JOIN play_queues q ON q.id = e.queue_id
			WHERE q.profile_id = ? LIMIT ?)`, pid); err != nil {
			return err
		}
		if err := d.runBatched(ctx, `DELETE FROM profile_channels WHERE profile_id = ? AND channel_id IN (
			SELECT channel_id FROM profile_channels WHERE profile_id = ? LIMIT ?)`, pid, pid); err != nil {
			return err
		}
		if err := d.runBatched(ctx, `DELETE FROM download_items WHERE (download_id, item_id) IN (
			SELECT di.download_id, di.item_id FROM download_items di JOIN downloads dl ON dl.id = di.download_id
			WHERE dl.profile_id = ? LIMIT ?)`, pid); err != nil {
			return err
		}
	}
	return nil
}

// PasswordReset is a code an admin makes for a member who cannot sign in.
type PasswordReset struct {
	ActorID   int64
	ActorRole string
	PublicID  string
	CodeHash  string
	// ResetTwoFactor also turns the member's two-step sign-in off when the code is used,
	// for someone who lost their phone as well.
	ResetTwoFactor bool
	ExpiresAt      time.Time
	Now            time.Time
}

// resetAttempts is how many wrong guesses a reset code survives.
const resetAttempts = 5

// IssuePasswordReset stores a reset code for an account the actor may manage, replacing any
// earlier one. In the same commit the member is signed out everywhere and the old password
// stops working: a code is made because the password is lost or has leaked, and waiting
// for it to be used would leave the leak open. Two-step sign-in is turned off only when the
// code is used.
func (d *DB) IssuePasswordReset(ctx context.Context, p PasswordReset) error {
	return d.writeSessions(ctx, func(tx *sql.Tx, c *changes) error {
		m, err := managed(tx, p.ActorID, p.ActorRole, p.PublicID)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM auth_codes WHERE user_id = ? AND kind = 'reset'`, m.ID); err != nil {
			return err
		}
		payload := ""
		if p.ResetTwoFactor {
			payload = "two_factor"
		}
		if err := insertCode(tx, Code{Kind: "reset", Hash: p.CodeHash, UserID: m.ID, Payload: payload, ExpiresAt: p.ExpiresAt}, p.Now); err != nil {
			return err
		}
		at := p.Now.UnixMilli()
		if _, err := tx.Exec(`UPDATE users SET password_hash = NULL, password_changed_at = ?, updated_at = ? WHERE id = ?`, at, at, m.ID); err != nil {
			return err
		}
		if err := revoke(tx, c, p.Now, "password_reset", `user_id = ?`, m.ID); err != nil {
			return err
		}
		return audit(tx, p.ActorID, "member.password_reset", m.PublicID, m.Username, p.Now)
	})
}

// ResetRedemption is a member choosing a new password with a reset code.
type ResetRedemption struct {
	Username string
	CodeHash string
	NewHash  string
	Limits   []Limit
	Now      time.Time
}

// RedeemPasswordReset does the one thing a reset code allows: it sets the new password, if
// the code is this account's and unused. Five wrong codes for an account cancel its code.
// Every refusal is ErrBadCredentials or a *LimitedError, whether or not the account exists.
func (d *DB) RedeemPasswordReset(ctx context.Context, r ResetRedemption) error {
	var refused error
	err := d.writeSessions(ctx, func(tx *sql.Tx, c *changes) error {
		refused = nil
		if wait, err := limitWait(ctx, tx, r.Now, r.Limits); err != nil {
			return err
		} else if wait > 0 {
			refused = &LimitedError{Wait: wait}
			return nil
		}
		at := r.Now.UnixMilli()
		// The account's pending code, whatever was typed.
		var userID int64
		var pending, payload string
		var attempts int
		err := tx.QueryRow(`SELECT u.id, c.code_hash, ifnull(c.payload, ''), c.attempts FROM users u JOIN auth_codes c ON c.user_id = u.id
			WHERE u.username = ? AND u.disabled_at IS NULL AND c.kind = 'reset' AND c.used_at IS NULL AND c.expires_at > ?`,
			r.Username, at).Scan(&userID, &pending, &payload, &attempts)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err != nil || pending != r.CodeHash {
			refused = ErrBadCredentials
			if err == nil {
				query := `UPDATE auth_codes SET attempts = attempts + 1 WHERE code_hash = ?`
				if attempts+1 >= resetAttempts {
					query = `DELETE FROM auth_codes WHERE code_hash = ?`
				}
				if _, err := tx.Exec(query, pending); err != nil {
					return err
				}
			}
			return limitFail(tx, r.Now, r.Limits)
		}
		if _, err := redeemCode(tx, "reset", r.CodeHash, r.Now); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE users SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ?`, r.NewHash, at, at, userID); err != nil {
			return err
		}
		if payload == "two_factor" {
			if err := clearTwoFactor(tx, userID, r.Now); err != nil {
				return err
			}
		}
		// Nothing should be signed in since the code was made; make sure of it.
		return revoke(tx, c, r.Now, "password_reset", `user_id = ?`, userID)
	})
	if err == nil {
		err = refused
	}
	return err
}
