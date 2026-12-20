package db

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// idempotencyKeep is how long a key is remembered. Apps drop an unsent request after 30 days.
const idempotencyKeep = 35 * 24 * time.Hour

// createdBefore looks up an Idempotency-Key inside the transaction that would create
// something, scoped to the calling account and profile (0 for account-level or internal
// keys). It returns the public id of what the same request created earlier, or "" if the
// key is new (or absent). The same key with a different request is ErrKeyReused.
func createdBefore(tx *sql.Tx, userID, profileID int64, key, requestHash string) (string, error) {
	if key == "" {
		return "", nil
	}
	var hash, ref string
	err := tx.QueryRow(`SELECT request_hash, created_ref FROM idempotency_keys WHERE user_id = ? AND profile_id = ? AND key = ?`,
		userID, profileID, key).Scan(&hash, &ref)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err == nil && hash != requestHash {
		return "", ErrKeyReused
	}
	return ref, err
}

// rememberCreated records what a keyed request created, in the same transaction, and drops
// keys too old to be repeated.
func rememberCreated(tx *sql.Tx, userID, profileID int64, key, requestHash, createdRef string, now time.Time) error {
	if key == "" {
		return nil
	}
	// A list job can resume after a long shutdown. Its per-title keys live in the internal
	// profile_id = 0 namespace until the job is removed, even when ordinary client requests
	// have aged out of the retry window.
	if _, err := tx.Exec(`DELETE FROM idempotency_keys WHERE created_at < ? AND NOT EXISTS (
		SELECT 1 FROM jobs WHERE idempotency_keys.profile_id = 0 AND idempotency_keys.key GLOB 'list-view:*:*'
		AND jobs.public_id = substr(idempotency_keys.key, 11, instr(substr(idempotency_keys.key, 11), ':') - 1))`,
		now.Add(-idempotencyKeep).UnixMilli()); err != nil {
		return err
	}
	_, err := tx.Exec(`INSERT INTO idempotency_keys (user_id, profile_id, key, request_hash, created_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		userID, profileID, key, requestHash, createdRef, now.UnixMilli())
	return err
}

// CreatedBefore answers what an earlier request with the same Idempotency-Key created, for a
// creating request whose work is not a row of the database (a backup is files). "" is a new key.
func (d *DB) CreatedBefore(ctx context.Context, userID, profileID int64, key, requestHash string) (string, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	return createdBefore(tx, userID, profileID, key, requestHash)
}

// RememberCreated records what a keyed request created, for CreatedBefore.
func (d *DB) RememberCreated(ctx context.Context, userID, profileID int64, key, requestHash, ref string, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error { return rememberCreated(tx, userID, profileID, key, requestHash, ref, now) })
}
