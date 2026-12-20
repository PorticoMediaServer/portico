package db

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"
	"time"
)

// IsTransientDecoderDetail reports whether a failure detail describes a transient hardware
// decoder startup timeout or resource-starvation error rather than an unsupported codec/profile.
func IsTransientDecoderDetail(detail string) bool {
	if detail == "" {
		return false
	}
	lower := strings.ToLower(detail)
	for _, marker := range []string{
		"transient_decoder_timeout",
		"previous call to start exceeded timeout",
		"exceeded timeout",
		"resource_busy",
		"insufficient_resource",
		"error_insufficient_resource",
		"decoding_resources",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	if strings.Contains(lower, "timed out") || strings.Contains(lower, "timeout") {
		for _, ctx := range []string{"start", "starting", "codec", "decoder"} {
			if strings.Contains(lower, ctx) {
				return true
			}
		}
	}
	return false
}

// RouteFailure is one remembered "this way of playing this file failed on this device".
// When DeviceWide is true, the failure was promoted from repeated distinct-file codec failures
// under the same capability document revision (2-strike rule).
type RouteFailure struct {
	Player       string
	Route        string
	Strategy     string
	VideoCodec   string
	AudioCodec   string
	Container    string
	AudioTrackID string
	DocRevision  string
	Cause        string
	Code         string
	Detail       string
	DeviceWide   bool
	Strikes      int
	FailedAt     time.Time
	ExpiresAt    time.Time
}

// CodecDemotion is one device-wide codec demotion promoted after repeated distinct-file
// failures under the same capability document revision, for diagnostics.
type CodecDemotion struct {
	Player      string
	Kind        string // "video" or "audio"
	Codec       string
	Cause       string
	DocRevision string
	Strikes     int
	FailedAt    time.Time
	ExpiresAt   time.Time
}

// RecordRouteFailure remembers that a way of delivering a file failed on a device's player,
// until expires. A later failure of the same scoped key replaces the earlier one.
func (d *DB) RecordRouteFailure(ctx context.Context, deviceID, fileID int64, f RouteFailure) error {
	strategy := f.Strategy
	if strategy == "" {
		strategy = f.Route
	}
	cause := f.Cause
	if cause == "" {
		cause = f.Code
	}
	return d.write(ctx, User, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO playback_route_failures
			(public_id, device_id, file_id, player, route, strategy, video_codec, audio_codec, container, audio_track_id, doc_revision, cause, code, detail, failed_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, nullif(?, ''), ?, ?)
			ON CONFLICT (device_id, file_id, player, strategy, video_codec, audio_codec, container, audio_track_id, doc_revision) DO UPDATE SET
			route = excluded.route, cause = excluded.cause, code = excluded.code, detail = excluded.detail, failed_at = excluded.failed_at, expires_at = excluded.expires_at`,
			NewID("prf"), deviceID, fileID, f.Player, f.Route, strategy, f.VideoCodec, f.AudioCodec, f.Container, f.AudioTrackID, f.DocRevision,
			cause, f.Code, f.Detail, f.FailedAt.UnixMilli(), f.ExpiresAt.UnixMilli())
		return err
	})
}

// RouteFailures returns what is remembered now for one file on one device, for planning.
func (d *DB) RouteFailures(ctx context.Context, deviceID, fileID int64, now time.Time) ([]RouteFailure, error) {
	active, _, err := d.RouteFailureLookup(ctx, deviceID, fileID, now)
	return active, err
}

// RouteFailureLookup returns active route failures for planning and whether any expired
// failure row exists for the same device and file, avoiding a write lock on clean starts.
func (d *DB) RouteFailureLookup(ctx context.Context, deviceID, fileID int64, now time.Time) ([]RouteFailure, bool, error) {
	return d.RouteFailureLookupForRevision(ctx, deviceID, fileID, "", now)
}

// RouteFailureLookupForRevision returns active per-file route failures matching docRevision
// together with any 2-strike device-wide codec demotions under the same docRevision, plus
// whether any expired per-file failure row exists for the same device and file.
// Rows whose stored doc_revision is non-empty and differs from docRevision are ignored so
// capability document updates invalidate stale failure memory automatically.
func (d *DB) RouteFailureLookupForRevision(ctx context.Context, deviceID, fileID int64, docRevision string, now time.Time) ([]RouteFailure, bool, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT player, route, strategy, video_codec, audio_codec, container, audio_track_id, doc_revision, cause, code, ifnull(detail, ''), failed_at, expires_at
		FROM playback_route_failures WHERE device_id = ? AND file_id = ?
		ORDER BY failed_at DESC, id DESC LIMIT 500`, deviceID, fileID)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	nowMS := now.UnixMilli()
	var out []RouteFailure
	hasExpired := false
	for rows.Next() {
		var f RouteFailure
		var failed, expires int64
		if err := rows.Scan(&f.Player, &f.Route, &f.Strategy, &f.VideoCodec, &f.AudioCodec, &f.Container, &f.AudioTrackID, &f.DocRevision, &f.Cause, &f.Code, &f.Detail, &failed, &expires); err != nil {
			return nil, false, err
		}
		if f.DocRevision != "" && f.DocRevision != docRevision {
			continue
		}
		if f.Strategy == "" {
			f.Strategy = f.Route
		}
		if f.Cause == "" {
			f.Cause = f.Code
		}
		if expires <= nowMS {
			hasExpired = true
			continue
		}
		f.FailedAt, f.ExpiresAt = time.UnixMilli(failed), time.UnixMilli(expires)
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	demotions, err := d.DeviceCodecDemotions(ctx, deviceID, docRevision, now)
	if err != nil {
		return nil, false, err
	}
	for _, dem := range demotions {
		rf := RouteFailure{
			Player:      dem.Player,
			DocRevision: dem.DocRevision,
			Cause:       dem.Cause,
			Code:        dem.Cause,
			DeviceWide:  true,
			Strikes:     dem.Strikes,
			FailedAt:    dem.FailedAt,
			ExpiresAt:   dem.ExpiresAt,
		}
		if dem.Kind == "video" {
			rf.VideoCodec = dem.Codec
		} else {
			rf.AudioCodec = dem.Codec
		}
		out = append(out, rf)
	}
	return out, hasExpired, nil
}

// DeviceCodecDemotions returns codecs that failed on at least 2 distinct files for this
// device under the same capability document revision and have not yet expired.
// Transient hardware decoder timeouts/resource-starvation rows never count toward codec strikes.
func (d *DB) DeviceCodecDemotions(ctx context.Context, deviceID int64, docRevision string, now time.Time) ([]CodecDemotion, error) {
	nowMS := now.UnixMilli()
	rows, err := d.read.QueryContext(ctx, `
		SELECT player, file_id, code, video_codec, audio_codec, ifnull(detail, ''), failed_at, expires_at
		FROM playback_route_failures
		WHERE device_id = ? AND doc_revision = ? AND expires_at > ?
		  AND ((code = 'decode_error' AND video_codec != '' AND video_codec != 'h264')
		    OR (code = 'audio_decode_error' AND audio_codec != '' AND audio_codec != 'aac'))`,
		deviceID, docRevision, nowMS)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type groupKey struct{ kind, player, codec, cause string }
	type groupAgg struct {
		files   map[int64]struct{}
		failed  int64
		expires int64
	}
	groups := make(map[groupKey]*groupAgg)
	for rows.Next() {
		var player, code, videoCodec, audioCodec, detail string
		var fileID, failed, expires int64
		if err := rows.Scan(&player, &fileID, &code, &videoCodec, &audioCodec, &detail, &failed, &expires); err != nil {
			return nil, err
		}
		if IsTransientDecoderDetail(detail) {
			continue
		}
		var key groupKey
		if code == "decode_error" {
			key = groupKey{kind: "video", player: player, codec: videoCodec, cause: "decode_error"}
		} else {
			key = groupKey{kind: "audio", player: player, codec: audioCodec, cause: "audio_decode_error"}
		}
		agg := groups[key]
		if agg == nil {
			agg = &groupAgg{files: make(map[int64]struct{})}
			groups[key] = agg
		}
		agg.files[fileID] = struct{}{}
		if failed > agg.failed {
			agg.failed = failed
		}
		if expires > agg.expires {
			agg.expires = expires
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var out []CodecDemotion
	for key, agg := range groups {
		if len(agg.files) < 2 {
			continue
		}
		out = append(out, CodecDemotion{
			Player:      key.player,
			Kind:        key.kind,
			Codec:       key.codec,
			Cause:       key.cause,
			DocRevision: docRevision,
			Strikes:     len(agg.files),
			FailedAt:    time.UnixMilli(agg.failed),
			ExpiresAt:   time.UnixMilli(agg.expires),
		})
	}
	slices.SortFunc(out, func(a, b CodecDemotion) int {
		if c := cmp.Compare(a.Kind, b.Kind); c != 0 {
			return c
		}
		if c := cmp.Compare(a.Player, b.Player); c != 0 {
			return c
		}
		return cmp.Compare(a.Codec, b.Codec)
	})
	return out, nil
}

// DeviceCodecDemotionsForUser returns active 2-strike device-wide codec demotions for one
// of the user's devices, identified by its public id.
func (d *DB) DeviceCodecDemotionsForUser(ctx context.Context, userID int64, devicePublicID, docRevision string, now time.Time) ([]CodecDemotion, error) {
	var id int64
	err := d.read.QueryRowContext(ctx, `SELECT d.id FROM devices d WHERE d.public_id = ?
		AND EXISTS (SELECT 1 FROM sessions s WHERE s.device_id = d.id AND s.user_id = ?
			AND ifnull(s.revoked_reason, '') <> 'device_forgotten')`, devicePublicID, userID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return d.DeviceCodecDemotions(ctx, id, docRevision, now)
}

// ClearDeviceRouteFailures removes all remembered playback failures and device-wide codec
// demotions for one of the user's devices.
func (d *DB) ClearDeviceRouteFailures(ctx context.Context, userID int64, devicePublicID string) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		id, err := userDevice(tx, userID, devicePublicID)
		if err != nil {
			return err
		}
		_, err = tx.Exec(`DELETE FROM playback_route_failures WHERE device_id = ?`, id)
		return err
	})
}

// RetryRouteFailure consumes an expired failure only when its way is actually tried again.
// Expired rows never affect planning; keeping them until then lets Messages say it once,
// including after a restart.
func (d *DB) RetryRouteFailure(ctx context.Context, deviceID, fileID int64, player, route string, now time.Time) (bool, error) {
	nowMS := now.UnixMilli()
	var exists bool
	err := d.read.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM playback_route_failures
		WHERE device_id = ? AND file_id = ? AND player = ? AND (route = ? OR strategy = ?) AND expires_at <= ?)`,
		deviceID, fileID, player, route, route, nowMS).Scan(&exists)
	if err != nil || !exists {
		return false, err
	}
	retried := false
	err = d.write(ctx, User, func(tx *sql.Tx) error {
		r, err := tx.Exec(`DELETE FROM playback_route_failures WHERE device_id = ? AND file_id = ? AND player = ? AND (route = ? OR strategy = ?) AND expires_at <= ?`,
			deviceID, fileID, player, route, route, nowMS)
		if err != nil {
			return err
		}
		n, err := r.RowsAffected()
		retried = n > 0
		return err
	})
	return retried, err
}
