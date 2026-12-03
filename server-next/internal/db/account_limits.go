package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
)

// Where the limits an account is held to (AccountLimits) are applied to signing in and to
// playing. What they hide from browsing is in viewer.go.

var (
	// ErrOutsideHours: the account has viewing hours and this is not one of them. Nothing was
	// changed: a sign-in already held is kept for later.
	ErrOutsideHours = errors.New("outside the account's viewing hours")
	// ErrAwayFromHome: the account is limited to the home network and the request came from
	// somewhere else. Nothing was changed: a sign-in already held is kept for later.
	ErrAwayFromHome = errors.New("the account is limited to the home network")
)

// accountOpen says whether an account may be used now from where the request came:
// ErrAwayFromHome, ErrOutsideHours or nil. Every way of getting a token asks it (a new
// sign-in, a renewal, choosing a profile) and so does every request made with a key.
func accountOpen(ctx context.Context, q queryer, userID int64, atHome bool, now time.Time) error {
	var homeOnly bool
	var stored sql.NullString
	if err := q.QueryRowContext(ctx, `SELECT home_only, viewing_hours FROM users WHERE id = ?`, userID).Scan(&homeOnly, &stored); err != nil {
		return err
	}
	if homeOnly && !atHome {
		return ErrAwayFromHome
	}
	if stored.Valid {
		var hours auth.ViewingHours
		if err := json.Unmarshal([]byte(stored.String), &hours); err != nil {
			return err
		}
		if open, _ := hours.Open(now); !open {
			return ErrOutsideHours
		}
	}
	return nil
}

// AccountOpen checks that the account is active and enabled and may be used now from where
// the request came (ErrAccountUnavailable, ErrAwayFromHome, ErrOutsideHours, or nil).
func (d *DB) AccountOpen(ctx context.Context, userID int64, atHome bool, now time.Time) error {
	var usable bool
	if err := d.read.QueryRowContext(ctx, `SELECT disabled_at IS NULL AND state = 'active' FROM users WHERE id = ?`, userID).Scan(&usable); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAccountUnavailable
		}
		return err
	}
	if !usable {
		return ErrAccountUnavailable
	}
	return accountOpen(ctx, d.read, userID, atHome, now)
}

// KeyStillActive re-verifies a key-backed caller live against SQLite: the key must not be
// revoked or expired, its account must be active and enabled (and allowed tokens for non-API
// keys), and its bound profile (when profileID > 0) must still exist. It returns the key's
// current effective role ("owner", "admin", or "member") and whether the key is still valid.
func (d *DB) KeyStillActive(ctx context.Context, keyID, userID, profileID int64, now time.Time) (role string, ok bool, err error) {
	if keyID <= 0 || userID <= 0 {
		return "", false, nil
	}
	err = d.read.QueryRowContext(ctx, `SELECT CASE WHEN p.is_primary = 1 THEN u.role ELSE 'member' END
		FROM api_keys k
		JOIN users u ON u.id = k.user_id
		JOIN profiles p ON p.user_id = u.id AND (p.id = k.profile_id OR k.profile_id IS NULL AND p.is_primary = 1)
		WHERE k.id = ? AND k.user_id = ?
			AND k.revoked_at IS NULL
			AND (k.expires_at IS NULL OR k.expires_at > ?)
			AND u.state = 'active' AND u.disabled_at IS NULL
			AND (k.kind = 'api_key' OR u.allow_tokens = 1)
			AND (? = 0 OR p.id = ?)`,
		keyID, userID, now.UnixMilli(), profileID, profileID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return role, true, nil
}
