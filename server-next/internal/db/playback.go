package db

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"
)

// SessionDevice is the device a sign-in is on.
type SessionDevice struct {
	ID       int64
	PublicID string
	Name     string
	// UserPublicID is the account the sign-in belongs to.
	UserPublicID string
	// Platform is what the app said the device is: ios, android, tvos, web.
	Platform string
	// SignInPublicID is the sign-in's own id. Another device names it when it remembers
	// which sign-ins it let control it.
	SignInPublicID string
}

// SessionDevice returns the device of a live sign-in.
func (d *DB) SessionDevice(ctx context.Context, sessionID int64) (SessionDevice, error) {
	var out SessionDevice
	err := d.read.QueryRowContext(ctx, `SELECT d.id, d.public_id, d.name, u.public_id, ifnull(d.platform, ''), s.public_id FROM sessions s
		JOIN devices d ON d.id = s.device_id JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.revoked_at IS NULL`, sessionID).
		Scan(&out.ID, &out.PublicID, &out.Name, &out.UserPublicID, &out.Platform, &out.SignInPublicID)
	if errors.Is(err, sql.ErrNoRows) {
		return out, ErrNotFound
	}
	return out, err
}

// PutDeviceCapabilities stores the capability document one of the user's devices published.
// The document is kept as it was sent: it can describe more than one player on the device.
func (d *DB) PutDeviceCapabilities(ctx context.Context, userID int64, devicePublicID, document string, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		id, err := userDevice(tx, userID, devicePublicID)
		if err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO device_capabilities (device_id, document, updated_at) VALUES (?, ?, ?)
			ON CONFLICT (device_id) DO UPDATE SET document = excluded.document, updated_at = excluded.updated_at`, id, document, now.UnixMilli())
		return err
	})
}

// DeviceCapabilities returns the document one of the user's devices last published.
// A device that has published none is ErrNotFound.
func (d *DB) DeviceCapabilities(ctx context.Context, userID int64, devicePublicID string) (document string, updatedAt time.Time, err error) {
	var at int64
	err = d.read.QueryRowContext(ctx, `SELECT c.document, c.updated_at FROM device_capabilities c JOIN devices d ON d.id = c.device_id
		WHERE d.public_id = ? AND EXISTS (SELECT 1 FROM sessions s WHERE s.device_id = d.id AND s.user_id = ?
			AND ifnull(s.revoked_reason, '') <> 'device_forgotten')`, devicePublicID, userID).Scan(&document, &at)
	if errors.Is(err, sql.ErrNoRows) {
		return "", time.Time{}, ErrNotFound
	}
	return document, time.UnixMilli(at), err
}

// PlaybackItem is what starting playback of one title needs to know about it.
type PlaybackItem struct {
	ID         int64
	PublicID   string
	Kind       ItemKind
	Title      string
	DurationMS int64
	LibraryID  int64
	// OriginalLanguage is the language the title (an episode's show) was made in, from its
	// provider; "" when unknown.
	OriginalLanguage string
	// Parent and Root are what the title sits in: an episode's season and show, a song's
	// album and artist.
	Parent *ItemRef
	Root   *ItemRef
	// PositionMS is where the viewer stopped, 0 for the start.
	PositionMS int64
	// AudioPick and SubtitlePick are the track choices remembered for this title and profile;
	// for an episode with none of its own, the one made on another episode of the show.
	// Empty means no choice was made. See RememberTracks for the notation.
	AudioPick    string
	SubtitlePick string
	// SubtitleOffsetMS is the timing nudge the profile gave this title's subtitles.
	SubtitleOffsetMS int64
	Versions         []PlaybackVersion
}

// PlaybackVersion is one playable version with every track that can be chosen for it.
type PlaybackVersion struct {
	Version
	// FileID is the file of the version's first part: what a remembered playback failure is about.
	FileID int64
	Tracks []Track
}

// Track is one video, audio or subtitle track of a version: in its own file, in a subtitle
// file beside it, or a subtitle someone downloaded for it.
type Track struct {
	Stream
	FileID int64
	Index  int
	// Sidecar is true for a track in a file beside the video.
	Sidecar bool
	// Downloaded is a downloaded subtitle's id, and DownloadedHash names its text file in
	// the data folder. Both are empty for every other track.
	Downloaded     string
	DownloadedHash string
}

// PlaybackItem returns a title the viewer may see with its versions and tracks, where the
// viewer stopped and the track choices remembered for it. Anything else is ErrNotFound.
func (d *DB) PlaybackItem(ctx context.Context, v Viewer, publicID string) (PlaybackItem, error) {
	var out PlaybackItem
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return out, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return out, err
	}
	var parentID, rootID int64
	err = tx.QueryRowContext(ctx, `SELECT i.id, i.public_id, i.kind, i.title, ifnull(i.duration_ms, 0), i.library_id,
		ifnull(i.parent_id, 0), ifnull(i.root_id, 0), ifnull(s.position_ms, 0), ifnull(s.audio_language, ''), ifnull(s.subtitle_language, ''),
		ifnull(s.subtitle_offset_ms, 0), coalesce(i.extra ->> '$.originalLanguage',
			(SELECT r.extra ->> '$.originalLanguage' FROM items r WHERE r.id = i.root_id), '')
		FROM items i LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id
		WHERE i.public_id = @id AND `+acc.visible("i"), append(v.args(), sql.Named("id", publicID))...).
		Scan(&out.ID, &out.PublicID, &out.Kind, &out.Title, &out.DurationMS, &out.LibraryID, &parentID, &rootID,
			&out.PositionMS, &out.AudioPick, &out.SubtitlePick, &out.SubtitleOffsetMS, &out.OriginalLanguage)
	if errors.Is(err, sql.ErrNoRows) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	for _, ref := range []struct {
		id   int64
		into **ItemRef
	}{{parentID, &out.Parent}, {rootID, &out.Root}} {
		if ref.id == 0 {
			continue
		}
		r := &ItemRef{}
		err := tx.QueryRowContext(ctx, `SELECT r.public_id, r.kind, r.title, r.index_number FROM items r WHERE r.id = ? AND `+acc.visible("r"), ref.id).
			Scan(&r.PublicID, &r.Kind, &r.Title, &r.Index)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return out, err
		}
		*ref.into = r
	}
	// A pick made on another episode stands for the whole show, each kind of track on its own.
	if out.Kind == KindEpisode && rootID != 0 && (out.AudioPick == "" || out.SubtitlePick == "") {
		var audio, subtitle string
		err := tx.QueryRowContext(ctx, `SELECT ifnull(audio_language, ''), ifnull(subtitle_language, '') FROM user_item_state
			WHERE profile_id = ? AND item_id = ?`, v.ProfileID, rootID).Scan(&audio, &subtitle)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return out, err
		}
		if out.AudioPick == "" {
			out.AudioPick = audio
		}
		if out.SubtitlePick == "" {
			out.SubtitlePick = subtitle
		}
	}
	list, err := versions(ctx, tx, out.ID)
	if err != nil {
		return out, err
	}
	for _, version := range list {
		pv := PlaybackVersion{Version: version}
		if len(version.Parts) > 0 {
			pv.FileID = version.Parts[0].FileID
			if pv.Tracks, err = tracks(ctx, tx, pv.FileID, false); err != nil {
				return out, err
			}
		}
		// An IDX names one DVD subtitle only while its SUB companion exists.
		// Filtering here also hides duplicate packet tracks from older scans.
		sidecars, err := ids(ctx, tx, `SELECT f.id FROM files f WHERE f.media_id = ? AND f.role = ? AND f.missing_since_at IS NULL
			AND lower(substr(f.name, -4)) != '.sub'
			AND (lower(substr(f.name, -4)) != '.idx' OR EXISTS (
				SELECT 1 FROM files c WHERE c.directory_id = f.directory_id AND c.role = f.role AND c.missing_since_at IS NULL
				AND lower(c.name) = lower(substr(f.name, 1, length(f.name)-4) || '.sub')))
			ORDER BY f.name`, version.id, FileSubtitle)
		if err != nil {
			return out, err
		}
		for _, fileID := range sidecars {
			more, err := tracks(ctx, tx, fileID, true)
			if err != nil {
				return out, err
			}
			pv.Tracks = append(pv.Tracks, more...)
		}
		downloaded, err := downloadedTracks(ctx, tx, version.id)
		if err != nil {
			return out, err
		}
		pv.Tracks = append(pv.Tracks, downloaded...)
		out.Versions = append(out.Versions, pv)
	}
	if out.Kind == KindAudiobook && len(out.Versions) > 0 {
		out.DurationMS = out.Versions[0].DurationMS
	}
	return out, nil
}

func tracks(ctx context.Context, tx *sql.Tx, fileID int64, sidecar bool) ([]Track, error) {
	return queryAll(ctx, tx, `SELECT stream_index, kind, ifnull(codec, ''), ifnull(profile, ''), ifnull(language, ''), ifnull(title, ''),
		is_default, is_forced, is_hearing_impaired, ifnull(bitrate, 0), ifnull(width, 0), ifnull(height, 0), ifnull(frame_rate, 0),
		ifnull(bit_depth, 0), ifnull(hdr, ''), ifnull(channels, 0), ifnull(channel_layout, ''), ifnull(sample_rate, 0),
		ifnull(json_extract(extra, '$.commentary'), 0), ifnull(json_extract(extra, '$.objectAudio'), '')
		FROM media_streams WHERE file_id = ? ORDER BY stream_index`, []any{fileID},
		func(t *Track) []any {
			t.FileID, t.Sidecar = fileID, sidecar
			s := &t.Stream
			return []any{&t.Index, &s.Kind, &s.Codec, &s.Profile, &s.Language, &s.Title, &s.Default, &s.Forced, &s.HearingImpaired,
				&s.Bitrate, &s.Width, &s.Height, &s.FrameRate, &s.BitDepth, &s.HDR, &s.Channels, &s.ChannelLayout, &s.SampleRate, &s.Commentary, &s.ObjectAudio}
		})
}

// SubtitlesOff is the remembered subtitle pick of someone who turned subtitles off.
const SubtitlesOff = "off"

// RememberTracks records the audio or subtitle track a person picked in the player, for this
// title and profile on every device. A pick is a language, optionally followed by a space and
// what set the track apart ("eng", "eng sdh", "eng commentary"), or SubtitlesOff. A pick made
// on an episode is also kept on its show, where it stands for the other episodes until a pick
// on another episode replaces it. A nil pick leaves that choice as it was.
func (d *DB) RememberTracks(ctx context.Context, v Viewer, itemID int64, audio, subtitle *string, now time.Time) error {
	if audio == nil && subtitle == nil {
		return nil
	}
	return d.write(ctx, User, func(tx *sql.Tx) error {
		var kind ItemKind
		var rootID int64
		err := tx.QueryRow(`SELECT kind, ifnull(root_id, 0) FROM items WHERE id = ?`, itemID).Scan(&kind, &rootID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil // the title was removed while it played
		}
		if err != nil {
			return err
		}
		targets := []int64{itemID}
		if kind == KindEpisode && rootID != 0 {
			targets = append(targets, rootID)
		}
		for _, id := range targets {
			if _, err := tx.Exec(`INSERT INTO user_item_state (profile_id, item_id, audio_language, subtitle_language, updated_at, item_kind)
				VALUES (?1, ?2, ?3, ?4, ?5, (SELECT kind FROM items WHERE id = ?2)) ON CONFLICT (profile_id, item_id) DO UPDATE SET
				audio_language = ifnull(?3, audio_language), subtitle_language = ifnull(?4, subtitle_language), updated_at = ?5`,
				v.ProfileID, id, audio, subtitle, now.UnixMilli()); err != nil {
				return err
			}
		}
		return nil
	})
}

// SetSubtitleOffset keeps the timing nudge a profile gave one title's subtitles. It belongs to
// that title and does not carry to the next. A title the viewer may not see is ErrNotFound.
func (d *DB) SetSubtitleOffset(ctx context.Context, v Viewer, itemPublicID string, offsetMS int64, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		acc, err := loadAccess(ctx, tx, v)
		if err != nil {
			return err
		}
		var id int64
		err = tx.QueryRow(`SELECT i.id FROM items i WHERE i.public_id = @id AND `+acc.visible("i"),
			append(v.args(), sql.Named("id", itemPublicID))...).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO user_item_state (profile_id, item_id, subtitle_offset_ms, updated_at, item_kind)
			VALUES (?1, ?2, nullif(?3, 0), ?4, (SELECT kind FROM items WHERE id = ?2))
			ON CONFLICT (profile_id, item_id) DO UPDATE SET subtitle_offset_ms = nullif(?3, 0)`, v.ProfileID, id, offsetMS, now.UnixMilli())
		return err
	})
}

// LyricFile is a lyrics file found beside a song.
type LyricFile struct {
	FileID int64
	Name   string
	// Path is where the file is on disk.
	Path   string
	Folder string
}

// LyricFiles returns the lyrics files beside a song the viewer may see, by name.
func (d *DB) LyricFiles(ctx context.Context, v Viewer, itemPublicID string) ([]LyricFile, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	var id int64
	err = tx.QueryRowContext(ctx, `SELECT i.id FROM items i WHERE i.public_id = @id AND `+acc.visible("i"),
		append(v.args(), sql.Named("id", itemPublicID))...).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return queryAll(ctx, tx, `SELECT f.id, f.name, lp.path, rtrim(lp.path, '/') || '/' || CASE WHEN dir.rel_path = '' THEN '' ELSE dir.rel_path || '/' END || f.name
		FROM media m JOIN files f ON f.media_id = m.id JOIN directories dir ON dir.id = f.directory_id
		JOIN library_paths lp ON lp.id = dir.library_path_id
		WHERE m.item_id = ? AND f.role = ? AND f.missing_since_at IS NULL AND lp.remote_source_id IS NULL ORDER BY f.name`,
		[]any{id, FileLyrics}, func(l *LyricFile) []any { return []any{&l.FileID, &l.Name, &l.Folder, &l.Path} })
}

// Visible reports whether the viewer may see an item now.
func (d *DB) Visible(ctx context.Context, v Viewer, itemID int64) (bool, error) {
	titles, err := d.VisibleTitles(ctx, v, []int64{itemID})
	return len(titles) == 1, err
}

// VisibleTitles returns the titles of those of the items the viewer may see, by id. An
// episode or a song is named with what it belongs to ("Show: Episode").
func (d *DB) VisibleTitles(ctx context.Context, v Viewer, itemIDs []int64) (map[int64]string, error) {
	out := map[int64]string{}
	if len(itemIDs) == 0 {
		return out, nil
	}
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, `SELECT i.id, i.title, i.kind, ifnull((SELECT r.title FROM items r WHERE r.id = i.root_id AND `+acc.visible("r")+`), '')
		FROM items i WHERE i.id IN `+intList(itemIDs)+` AND `+acc.visible("i"), v.args()...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var title, root string
		var kind ItemKind
		if err := rows.Scan(&id, &title, &kind, &root); err != nil {
			return nil, err
		}
		if root != "" && (kind == KindEpisode || kind == KindTrack) {
			title = root + ": " + title
		}
		out[id] = title
	}
	return out, rows.Err()
}

// Preferences returns a profile's settings for everywhere and those it saved for one device,
// as stored: key to JSON value. Where both hold a key, the device's wins. What the profile
// saved for a kind of device is not read here: nothing that decides playback is saved that way.
func (d *DB) Preferences(ctx context.Context, profileID, deviceID int64) (map[string]string, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT key, value FROM preferences
		WHERE profile_id = ?1 AND (device_id = ?2 OR device_id IS NULL AND device_class = '') AND value <> '`+clearedValue+`'
		ORDER BY device_id IS NOT NULL`, profileID, deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return nil, err
		}
		out[key] = value
	}
	return out, rows.Err()
}

// SetProfilePreference stores one of a profile's settings as a JSON value.
func (d *DB) SetProfilePreference(ctx context.Context, profileID int64, key, value string, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO preferences (profile_id, key, value, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT (profile_id, device_class, ifnull(device_id, 0), key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
			profileID, key, value, now.UnixMilli())
		return err
	})
}

// PlayRecord is one finished play as the owner's play record has it.
type PlayRecord struct {
	Title             string
	HiddenFromProfile bool
	// ProfileName and AccountName are the profile and the account as they were named at
	// the play. They outlive both.
	ProfileName string
	AccountName string
}

// PlayRecords lists a profile's plays, newest first, for the owner (a playing short of the
// watched point included): it includes
// plays made while the profile had its history paused. Anything shown to the profile itself
// must leave out the rows with HiddenFromProfile.
func (d *DB) PlayRecords(ctx context.Context, profileID int64, limit int) ([]PlayRecord, error) {
	return d.playRecords(ctx, `WHERE profile_id = ?`, profileID, limit)
}

// ServerPlayRecords lists the plays of the whole server (a playing short of the watched point
// included), newest first, for the
// owner and admins. It is kept for good: a play is still here, under the names its title, its
// profile and its account had, after any of them has been deleted.
func (d *DB) ServerPlayRecords(ctx context.Context, limit int) ([]PlayRecord, error) {
	return d.playRecords(ctx, `WHERE ? = 0`, 0, limit)
}

func (d *DB) playRecords(ctx context.Context, where string, arg int64, limit int) ([]PlayRecord, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT title, hidden_from_profile, profile_name, account_name FROM play_history `+where+`
		ORDER BY played_at DESC, id DESC LIMIT ?`, arg, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PlayRecord
	for rows.Next() {
		var r PlayRecord
		if err := rows.Scan(&r.Title, &r.HiddenFromProfile, &r.ProfileName, &r.AccountName); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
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
func (d *DB) DeviceCodecDemotions(ctx context.Context, deviceID int64, docRevision string, now time.Time) ([]CodecDemotion, error) {
	nowMS := now.UnixMilli()
	rows, err := d.read.QueryContext(ctx, `
		SELECT player, 'video' AS kind, video_codec AS codec, 'decode_error' AS cause, max(failed_at), max(expires_at), count(DISTINCT file_id) AS strikes
		FROM playback_route_failures
		WHERE device_id = ? AND doc_revision = ? AND expires_at > ?
		  AND code IN ('decode_error', 'source_not_supported')
		  AND video_codec != '' AND video_codec != 'h264'
		GROUP BY player, video_codec
		HAVING count(DISTINCT file_id) >= 2
		UNION ALL
		SELECT player, 'audio' AS kind, audio_codec AS codec, 'audio_decode_error' AS cause, max(failed_at), max(expires_at), count(DISTINCT file_id) AS strikes
		FROM playback_route_failures
		WHERE device_id = ? AND doc_revision = ? AND expires_at > ?
		  AND code = 'audio_decode_error'
		  AND audio_codec != '' AND audio_codec != 'aac'
		GROUP BY player, audio_codec
		HAVING count(DISTINCT file_id) >= 2
		ORDER BY kind, player, codec`,
		deviceID, docRevision, nowMS,
		deviceID, docRevision, nowMS)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CodecDemotion
	for rows.Next() {
		var dem CodecDemotion
		var failed, expires int64
		if err := rows.Scan(&dem.Player, &dem.Kind, &dem.Codec, &dem.Cause, &failed, &expires, &dem.Strikes); err != nil {
			return nil, err
		}
		dem.DocRevision = docRevision
		dem.FailedAt, dem.ExpiresAt = time.UnixMilli(failed), time.UnixMilli(expires)
		out = append(out, dem)
	}
	return out, rows.Err()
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

// Progress is where one playback had got to when its device last said.
type Progress struct {
	// ProfilePublicID, when set, prevents a late observation from following a reused row id.
	ProfilePublicID string
	Viewer          Viewer
	ItemID          string
	DeviceID        int64 // 0 when no device made the play, as for a seeded library
	// PlayID names this playing of the title. A finished play is counted once per PlayID,
	// however often it is saved.
	PlayID     string
	PositionMS int64
	// At is when the device was at that position.
	At time.Time
	// WatchedMS is how long the title has actually played in this playing.
	WatchedMS int64
	// Away is true for a play from outside the home networks, and Delivery how it reached the
	// device: both are for the owner's Play history.
	Away     bool
	Delivery PlayDelivery
	// OwnerOnly saves no place and no watched mark: a finished play goes into the owner's
	// Play history only, as a Library Channel's plays do.
	OwnerOnly bool
	// Opening is where this playing began and the furthest it reached, when the server saw it
	// played; nil for progress a device sends from what it played out of reach.
	Opening *Opening
}

// Opening is how a playing began and how far it went, in milliseconds of the title.
type Opening struct {
	FromMS     int64
	FurthestMS int64
	// StartedAtMS is when the playing began, in Unix milliseconds.
	StartedAtMS int64
	// Exact says FurthestMS is what the server saw. Without it, FurthestMS is a bound that
	// cannot see a seek (a final position sent after the server let the session go).
	Exact bool
}

// Settings a profile can change that decide what a position means. Values are percentages.
const (
	PrefWatchedAt    = "playback.playedThresholdPercent"  // 50 to 100; the default is 95
	PrefStartedAt    = "playback.startedThresholdPercent" // 1 to 25; the default is 5
	PrefPauseHistory = "privacy.pauseWatchHistory"
)

// How a library decides a video is finished, in its options as "videoCompletion": at the
// percentage or when trusted credits start, whichever comes first (the default); at the
// percentage only; or when trusted credits start, falling back to the percentage for a
// title that has none.
const (
	VideoCompletionEarliest  = "earliest"
	VideoCompletionThreshold = "threshold"
	VideoCompletionCredits   = "credits"
)

// progressStep is how many positions one background transaction saves. The periodic save
// holds every stream's position; written in one transaction, eighty of them kept the writer
// for a twentieth of a second and a person's tap waited behind it. In steps, a waiting
// person's write goes between two of them.
const progressStep = 8

// SaveProgress saves a batch of playback positions, and reports for each whether that playing
// has now reached the end and been counted. A person's own save (User) is one transaction.
// Background work saves progressStep positions to a transaction; if a step fails, the steps
// before it are saved and the error is returned, and saving the same positions again is safe.
//
// A position past the profile's "Mark as watched at", or at trusted credits where the library
// goes by them, marks the title watched, clears the resume point, adds one to the play count
// and writes one history row: once per PlayID. An audiobook is finished when 30 seconds or 5%
// remains, whichever is less. Before that, the position becomes the resume point once the
// title counts as started. Songs keep no resume point and no watched mark, only plays. Every
// write goes through the state rules, so a position never undoes a watched or unwatched mark
// made after it. While a profile has history paused nothing of its own is saved, but a
// finished play is still recorded for the owner, hidden from the profile.
func (d *DB) SaveProgress(ctx context.Context, p Priority, batch []Progress) ([]bool, error) {
	finished := make([]bool, len(batch))
	step := len(batch)
	if p == Background {
		step = progressStep
	}
	for from := 0; from < len(batch); from += step {
		to := min(from+step, len(batch))
		if err := d.saveProgressStep(ctx, p, batch[from:to], finished[from:to], nil); err != nil {
			return finished, err
		}
	}
	return finished, nil
}

// playsWritten is how many plays one write of SavePlays saves: a few hundred titles, as a
// batch of state edits is written, so a device's offline plays never hold up other people.
const playsWritten = 300

// SavePlays saves plays a device made while out of reach, as SaveProgress saves them, a few
// hundred to a write. It reports for each whether it reached the end and was counted, and
// whether its title is gone (or no longer this profile's to see), in which case it changed
// nothing. If a write fails, the plays before it stand and the error is returned.
func (d *DB) SavePlays(ctx context.Context, p Priority, batch []Progress) (finished, gone []bool, err error) {
	finished, gone = make([]bool, len(batch)), make([]bool, len(batch))
	for start := 0; start < len(batch); start += playsWritten {
		end := min(start+playsWritten, len(batch))
		if err := d.saveProgressStep(ctx, p, batch[start:end], finished[start:end], gone[start:end]); err != nil {
			return finished, gone, err
		}
	}
	return finished, gone, nil
}

// saveProgressStep saves some positions in one transaction.
func (d *DB) saveProgressStep(ctx context.Context, p Priority, batch []Progress, finished, gone []bool) error {
	return d.write(ctx, p, func(tx *sql.Tx) error {
		writers := map[Viewer]*stateWriter{}
		defer func() {
			for _, w := range writers {
				w.close()
			}
		}()
		prefs := map[int64]map[string]string{}
		for n, sample := range batch {
			finished[n] = false
			if gone != nil {
				gone[n] = false
			}
			if sample.ProfilePublicID != "" {
				var exists bool
				if err := tx.QueryRow(`SELECT EXISTS (SELECT 1 FROM profiles WHERE id = ? AND user_id = ? AND public_id = ?)`,
					sample.Viewer.ProfileID, sample.Viewer.UserID, sample.ProfilePublicID).Scan(&exists); err != nil {
					return err
				}
				if !exists {
					if gone != nil {
						gone[n] = true
					}
					continue
				}
			}
			w := writers[sample.Viewer]
			if w == nil {
				var err error
				if w, err = newStateWriter(ctx, tx, sample.Viewer); err != nil {
					return err
				}
				writers[sample.Viewer] = w
				if prefs[sample.Viewer.ProfileID], err = profilePreferences(tx, sample.Viewer.ProfileID); err != nil {
					return err
				}
			}
			done, err := w.saveProgress(sample, prefs[sample.Viewer.ProfileID])
			if errors.Is(err, ErrNotFound) {
				if gone != nil {
					gone[n] = true
				}
				continue
			}
			if err != nil {
				return err
			}
			finished[n] = done
		}
		// A play that reached the end may have finished a season or a show.
		for _, w := range writers {
			if err := w.settleMarks(); err != nil {
				return err
			}
		}
		return nil
	})
}

func profilePreferences(tx *sql.Tx, profileID int64) (map[string]string, error) {
	rows, err := tx.Query(`SELECT key, value FROM preferences WHERE profile_id = ? AND device_class = '' AND device_id IS NULL AND value <> '`+clearedValue+`' AND key IN (?, ?, ?)`,
		profileID, PrefWatchedAt, PrefStartedAt, PrefPauseHistory)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return nil, err
		}
		out[key] = strings.Trim(value, `"`)
	}
	return out, rows.Err()
}

func percent(prefs map[string]string, key string, fallback, low, high int64) int64 {
	n, ok := int64(0), false
	for _, c := range prefs[key] {
		if c < '0' || c > '9' || n > 1000 {
			return fallback
		}
		n, ok = n*10+int64(c-'0'), true
	}
	if !ok || n < low || n > high {
		return fallback
	}
	return n
}

func (w *stateWriter) saveProgress(sample Progress, prefs map[string]string) (finished bool, err error) {
	paused := prefs[PrefPauseHistory] == "true" || sample.OwnerOnly
	var id, duration int64
	var kind ItemKind
	var title, holder, completion string
	var resumeAt, credits, pointAt sql.NullInt64
	// Only a trusted credits marker can finish a title: see MarkerSource.Trusted.
	err = w.queryRow(`SELECT i.id, i.kind, ifnull(i.duration_ms, 0), i.title,
		ifnull((SELECT r.title FROM items r WHERE r.id = ifnull(i.root_id, i.parent_id)), ''), s.position_ms, s.position_at,
		ifnull((SELECT json_extract(l.options, '$.videoCompletion') FROM libraries l WHERE l.id = i.library_id), ''),
		(SELECT min(k.start_ms) FROM media m JOIN media_markers k ON k.media_id = m.id
			WHERE m.item_id = i.id AND k.dismissed = 0 AND k.kind = `+itoa(int64(MarkerCredits))+` AND k.source <> `+itoa(int64(MarkerFromAnalysis))+`)
		FROM items i LEFT JOIN user_item_state s ON s.profile_id = @viewer_profile AND s.item_id = i.id
		WHERE i.public_id = @item AND `+w.access.visible("i"), w.named(sql.Named("item", sample.ItemID))...).
		Scan(&id, &kind, &duration, &title, &holder, &resumeAt, &pointAt, &completion, &credits)
	if errors.Is(err, sql.ErrNoRows) {
		return false, ErrNotFound // removed, or no longer this profile's to see
	}
	if err != nil {
		return false, err
	}
	position := max(sample.PositionMS, 0)
	if duration > 0 {
		position = min(position, duration)
	}
	ago := max(time.Duration(w.now-sample.At.UnixMilli())*time.Millisecond, 0)

	done := duration > 0 && position >= duration*percent(prefs, PrefWatchedAt, 95, 50, 100)/100
	video := kind == KindMovie || kind == KindEpisode
	switch {
	case kind == KindAudiobook:
		done = duration > 0 && position > 0 && duration-position <= min(30_000, duration/20)
	case video && completion != VideoCompletionThreshold && credits.Valid:
		// The library finishes a video when its credits start: instead of the percentage
		// ("credits"), or whichever comes first (the default).
		atCredits := position >= credits.Int64
		done = atCredits || done && completion != VideoCompletionCredits
	}
	if done {
		// A play never claims more time than the title lasts, whatever a device reports: the
		// owner's record and every total built from it stay honest.
		if duration > 0 {
			sample.WatchedMS = min(max(sample.WatchedMS, 0), duration)
		}
		// The profile's and the account's names are copied: the play stays in the owner's
		// record after either is deleted.
		// The account, the library, the device's name, home or away and how it was delivered
		// are for the owner's Play history and its filters.
		res, err := w.exec(`INSERT INTO play_history (profile_id, profile_name, account_name, item_id, device_id, client_event_id, played_at,
			watched_ms, item_kind, title, subtitle, hidden_from_profile, user_id, library_id, device_name, away, delivery, holder_id)
			SELECT p.id, p.name, u.username, ?1, ?2, ?3, ?4, ?5, ?6, ?7, nullif(?8, ''), ?9, u.id,
				(SELECT library_id FROM items WHERE id = ?1), ifnull((SELECT name FROM devices WHERE id = ?2), ''), ?11, ?12,
				(SELECT ifnull(root_id, parent_id) FROM items WHERE id = ?1)
			FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.id = ?10
			ON CONFLICT (profile_id, client_event_id) DO NOTHING`,
			id, nz(sample.DeviceID), sample.PlayID, sample.At.UnixMilli(), sample.WatchedMS, kind, title, holder, paused, w.viewer.ProfileID,
			sample.Away, sample.Delivery)
		if err != nil {
			return false, err
		}
		// The owner's record of this playing so far is replaced by the finished play, and a
		// finished play that goes on (the credits) keeps its watched time growing.
		if err := w.playedThrough(sample, id); err != nil {
			return false, err
		}
		if n, _ := res.RowsAffected(); n == 0 || paused {
			// Already counted; or history is paused, and the play is the owner's record only.
			return true, nil
		}
		if kind != KindTrack {
			yes := true
			if _, _, err := w.apply(sample.ItemID, StateEdit{Watched: &yes, Ago: ago}); err != nil && !errors.Is(err, ErrNotFound) {
				return false, err
			}
		}
		_, err = w.exec(`INSERT INTO user_item_state (profile_id, item_id, play_count, last_played_at, updated_at, item_kind)
			VALUES (?1, ?2, 1, ?3, ?4, (SELECT kind FROM items WHERE id = ?2))
			ON CONFLICT (profile_id, item_id) DO UPDATE SET play_count = play_count + 1,
			last_played_at = max(ifnull(last_played_at, 0), ?3), updated_at = ?4`, w.viewer.ProfileID, id, sample.At.UnixMilli(), w.now)
		if err != nil {
			return false, err
		}
		return true, appendChange(w.tx, Change{At: w.now, Topic: TopicState, Op: OpUpdated, RefID: id, ProfileID: w.viewer.ProfileID})
	}
	if err := w.recordPlaying(sample, id, kind, title, holder, duration); err != nil {
		return false, err
	}
	if kind == KindTrack || paused {
		return false, nil
	}
	// A resume point is kept once the title counts as started, and from then on is wherever
	// the person stopped, even after seeking back to the first minute. A title of unknown
	// length counts as started after thirty seconds, and an audiobook after one.
	started := int64(30_000)
	switch {
	case kind == KindAudiobook:
		started = 1000
	case duration > 0:
		started = duration * percent(prefs, PrefStartedAt, 5, 1, 25) / 100
	}
	if position < started && !resumeAt.Valid {
		return false, nil
	}
	if position < started && misStart(sample.Opening, started, resumeAt.Int64, pointAt.Int64, w.began(sample, ago)) {
		// Opened under the started mark and clearly before the resume point (Play from the start
		// instead of Resume, or the other copy of a show) and stopped before reaching the mark:
		// the earlier resume point stays (owner, 22 Nov, on rule 8). A playing that began from
		// the resume point, wherever it is, keeps rule 8 exactly: a stop moves the point. The
		// title still counts as played now, so one taken off Continue Watching comes back to it
		// (rule 13).
		return false, w.touchPlayed(id, w.now-ago.Milliseconds(), w.began(sample, ago))
	}
	_, _, err = w.apply(sample.ItemID, StateEdit{PositionMS: &position, Ago: ago})
	if errors.Is(err, ErrNotFound) || errors.Is(err, ErrInvalid) {
		err = nil
	}
	return false, err
}

// The owner's Play history lists every play on the server (console rule 16), a profile's own
// History only the finished ones (personal state rule 18). A playing that has not reached the
// watched point is in the owner's record as its own row: client_event_id is the PlayID with
// playingSuffix, hidden from the profile, unaffected by Pause history, its watched time raised
// at each save. Since every save writes it, it is there however the playing ends: a stop, a
// stop from the Dashboard, a device that goes quiet, or the server stopping. When the playing
// reaches the watched point the finished row (the PlayID itself) takes its place, so a play
// is listed once.
const playingSuffix = "~playing"

// PlayedOne is how long a playing must have played to be listed: one that never played a
// second leaves nothing. The Dashboard's daily totals count a play at the same moment, so the
// two never disagree about how many plays there were.
const PlayedOne = 1000

// recordPlaying writes or updates the owner's row for a playing short of the watched point.
func (w *stateWriter) recordPlaying(sample Progress, id int64, kind ItemKind, title, holder string, duration int64) error {
	watched := max(sample.WatchedMS, 0)
	if duration > 0 {
		watched = min(watched, duration)
	}
	if watched < PlayedOne {
		return nil
	}
	// A playing that finished and was then sought back is the finished play; only its time grows.
	res, err := w.exec(`UPDATE play_history SET watched_ms = max(ifnull(watched_ms, 0), ?3) WHERE profile_id = ?1 AND client_event_id = ?2`,
		w.viewer.ProfileID, sample.PlayID, watched)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		return nil
	}
	_, err = w.exec(`INSERT INTO play_history (profile_id, profile_name, account_name, item_id, device_id, client_event_id, played_at,
		watched_ms, item_kind, title, subtitle, hidden_from_profile, user_id, library_id, device_name, away, delivery, holder_id)
		SELECT p.id, p.name, u.username, ?1, ?2, ?3, ?4, ?5, ?6, ?7, nullif(?8, ''), 1, u.id,
			(SELECT library_id FROM items WHERE id = ?1), ifnull((SELECT name FROM devices WHERE id = ?2), ''), ?10, ?11,
			(SELECT ifnull(root_id, parent_id) FROM items WHERE id = ?1)
		FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.id = ?9
		ON CONFLICT (profile_id, client_event_id) DO UPDATE SET watched_ms = max(ifnull(watched_ms, 0), excluded.watched_ms)`,
		id, nz(sample.DeviceID), sample.PlayID+playingSuffix, sample.At.UnixMilli(), watched, kind, title, holder, w.viewer.ProfileID,
		sample.Away, sample.Delivery)
	return err
}

// playedThrough removes the owner's row for a playing that has now finished, and raises the
// finished row's watched time to what has played.
func (w *stateWriter) playedThrough(sample Progress, id int64) error {
	if _, err := w.exec(`DELETE FROM play_history WHERE profile_id = ? AND client_event_id = ?`, w.viewer.ProfileID, sample.PlayID+playingSuffix); err != nil {
		return err
	}
	_, err := w.exec(`UPDATE play_history SET watched_ms = max(ifnull(watched_ms, 0), ?3) WHERE profile_id = ?1 AND client_event_id = ?2`,
		w.viewer.ProfileID, sample.PlayID, max(sample.WatchedMS, 0))
	return err
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

// FileOnDisk is where a file is and what the scanner recorded of it.
type FileOnDisk struct {
	Path       string
	Size       int64
	ModifiedNS int64
	// Read says a scan has read the file's facts and tracks.
	Read bool
	// AudioExact is a music file's exact measurement as KeepAudioExact kept it, or "".
	AudioExact string
	// DurationMS is the file's length as its probe stored it, 0 while it has not been probed:
	// the same length a book's part shows as its own on the title's page.
	DurationMS int64
	// AudioShape is the codec, sample rate, channels and channel layout of the file's first
	// sound track as the probe stored them, "" while it has not been probed. Two files can be
	// joined as they are only when theirs are the same.
	AudioShape     string
	PacketLengthUS int64
	Container      string
	Bitrate        int64
	PlaybackFacts  string
}

// KeepAudioExact keeps a music file's exact measurement with the file, if the file is still
// the size and age it was measured at.
func (d *DB) KeepAudioExact(ctx context.Context, fileID int64, file FileOnDisk, exact string) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE files SET audio_exact = ? WHERE id = ? AND size = ? AND modified_ns = ?`, exact, fileID, file.Size, file.ModifiedNS)
		return err
	})
}

// KeepPlaybackFacts stores full playback-planning facts in files.extra without a schema change.
func (d *DB) KeepPlaybackFacts(ctx context.Context, fileID int64, file FileOnDisk, raw string) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE files SET extra = json_set(CASE WHEN json_valid(extra) THEN extra ELSE '{}' END, '$.playbackFacts', json(?))
			WHERE id = ? AND size = ? AND modified_ns = ?`, raw, fileID, file.Size, file.ModifiedNS)
		return err
	})
}

// FilePlaybackFacts reads probed summary metadata and persisted playback facts for a file.
func (d *DB) FilePlaybackFacts(ctx context.Context, fileID int64) (read bool, container string, bitrate int64, raw string, err error) {
	err = d.read.QueryRowContext(ctx, `SELECT probed_at IS NOT NULL, ifnull(container, ''), ifnull(bitrate, 0),
		ifnull(json_extract(extra, '$.playbackFacts'), '') FROM files WHERE id = ? AND missing_since_at IS NULL`,
		fileID).Scan(&read, &container, &bitrate, &raw)
	if errors.Is(err, sql.ErrNoRows) {
		return false, "", 0, "", ErrNotFound
	}
	return read, container, bitrate, raw, err
}

// soundShape is FileOnDisk.AudioShape read from a file's first sound track (kind bound by the caller).
const soundShape = `ifnull((SELECT ifnull(s.codec, '') || '|' || ifnull(s.sample_rate, 0) || '|' || ifnull(s.channels, 0) || '|' || ifnull(s.channel_layout, '')
			FROM media_streams s WHERE s.file_id = f.id AND s.kind = ? ORDER BY s.stream_index LIMIT 1), '')`

// FileOnDisk returns where a local file is on disk. A file of remote storage, or one that
// has gone missing, is ErrNotFound.
func (d *DB) FileOnDisk(ctx context.Context, fileID int64) (FileOnDisk, error) {
	var out FileOnDisk
	err := d.read.QueryRowContext(ctx, `SELECT rtrim(lp.path, '/') || '/' || CASE WHEN dir.rel_path = '' THEN '' ELSE dir.rel_path || '/' END || f.name,
		f.size, f.modified_ns, f.probed_at IS NOT NULL, ifnull(f.audio_exact, ''), ifnull(f.duration_ms, 0), ifnull(json_extract(f.extra, '$.packets.lengthUs'), 0),
		ifnull(f.container, ''), ifnull(f.bitrate, 0), ifnull(json_extract(f.extra, '$.playbackFacts'), ''), `+soundShape+`
		FROM files f JOIN directories dir ON dir.id = f.directory_id
		JOIN library_paths lp ON lp.id = dir.library_path_id
		WHERE f.id = ? AND f.missing_since_at IS NULL AND lp.remote_source_id IS NULL`, StreamAudio, fileID).Scan(&out.Path, &out.Size, &out.ModifiedNS, &out.Read, &out.AudioExact,
		&out.DurationMS, &out.PacketLengthUS, &out.Container, &out.Bitrate, &out.PlaybackFacts, &out.AudioShape)
	if errors.Is(err, sql.ErrNoRows) {
		return out, ErrNotFound
	}
	return out, err
}

// LibraryFolders lists every local library folder.
func (d *DB) LibraryFolders(ctx context.Context) ([]string, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT path FROM library_paths WHERE remote_source_id IS NULL ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var path string
		if err := rows.Scan(&path); err != nil {
			return nil, err
		}
		out = append(out, path)
	}
	return out, rows.Err()
}
