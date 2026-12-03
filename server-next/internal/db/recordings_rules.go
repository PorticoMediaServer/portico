package db

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

// ChannelsForListings lists the channels in use whose listings are a guide key of a source,
// for booking a programme found in the guide, deterministically preferring HD then channel number.
func (d *DB) ChannelsForListings(ctx context.Context, guideSource int64, guideKey string) ([]LiveChannel, error) {
	m, err := d.ChannelsForListingsBatch(ctx, []GuideKeyPair{{SourceID: guideSource, GuideKey: guideKey}})
	if err != nil {
		return nil, err
	}
	return m[GuideKeyPair{SourceID: guideSource, GuideKey: guideKey}], nil
}

// ChannelsForListingsBatch loads channels in use for many (guide_source_id, guide_key) pairs
// in batched queries, sorted deterministically (HD preferred, then channel number, then ID).
func (d *DB) ChannelsForListingsBatch(ctx context.Context, keys []GuideKeyPair) (map[GuideKeyPair][]LiveChannel, error) {
	out := make(map[GuideKeyPair][]LiveChannel, len(keys))
	if len(keys) == 0 {
		return out, nil
	}
	for start := 0; start < len(keys); start += 100 {
		part := keys[start:min(start+100, len(keys))]
		vals := make([]string, len(part))
		args := make([]any, 0, len(part)*2)
		for i, k := range part {
			vals[i] = "(?, ?)"
			args = append(args, k.SourceID, k.GuideKey)
		}
		rows, err := d.read.QueryContext(ctx, `WITH wanted(src, gk) AS (VALUES `+strings.Join(vals, ",")+`)
			SELECT c.id, c.public_id, c.name, c.number, ifnull(c.source_id, 0), c.guide_source_id, c.guide_key
			FROM wanted w JOIN channels c ON c.guide_source_id = w.src AND c.guide_key = w.gk
			WHERE c.state = 1 AND c.missing_since_at IS NULL`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var c LiveChannel
			if err := rows.Scan(&c.ID, &c.PublicID, &c.Name, &c.Number, &c.SourceID, &c.GuideSource, &c.GuideKey); err != nil {
				rows.Close()
				return nil, err
			}
			c.Kind = ChannelFromSource
			key := GuideKeyPair{SourceID: c.GuideSource, GuideKey: c.GuideKey}
			out[key] = append(out[key], c)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	for k := range out {
		sortPreferredChannels(out[k])
	}
	return out, nil
}

// AiringRecordingsBatch returns the state of any existing recordings for the given
// (channel_id, programme_key) pairs in batched queries.
func (d *DB) AiringRecordingsBatch(ctx context.Context, keys []AiringKey) (map[AiringKey]string, error) {
	out := make(map[AiringKey]string, len(keys))
	if len(keys) == 0 {
		return out, nil
	}
	for start := 0; start < len(keys); start += 100 {
		part := keys[start:min(start+100, len(keys))]
		vals := make([]string, len(part))
		args := make([]any, 0, len(part)*2)
		for i, k := range part {
			vals[i] = "(?, ?)"
			args = append(args, k.ChannelID, k.ProgrammeKey)
		}
		rows, err := d.read.QueryContext(ctx, `WITH wanted(ch, pk) AS (VALUES `+strings.Join(vals, ",")+`)
			SELECT r.channel_id, r.programme_key, r.state
			FROM wanted w JOIN recordings r ON r.channel_id = w.ch AND r.programme_key = w.pk`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var ch int64
			var pk, state string
			if err := rows.Scan(&ch, &pk, &state); err != nil {
				rows.Close()
				return nil, err
			}
			out[AiringKey{ChannelID: ch, ProgrammeKey: pk}] = state
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// ItemForFile finds the title a library file plays, by the file's folder and name: how a
// recording finds the title the scan made of it.
func (d *DB) ItemForFile(ctx context.Context, libraryID int64, dir, name string) (int64, error) {
	var id int64
	err := d.read.QueryRowContext(ctx, `SELECT m.item_id FROM files f JOIN directories dr ON dr.id = f.directory_id
		JOIN library_paths p ON p.id = dr.library_path_id JOIN media_parts mp ON mp.file_id = f.id JOIN media m ON m.id = mp.media_id
		WHERE p.library_id = ? AND dr.rel_path = ? AND f.name = ? LIMIT 1`, libraryID, dir, name).Scan(&id)
	return id, notFound(err)
}

// ProfileName is a profile's public id and name, for saying who booked a recording.
type ProfileName struct{ PublicID, Name string }

// ProfileNames reads a profile's public id and name.
func (d *DB) ProfileNames(ctx context.Context, profileID int64) (ProfileName, error) {
	var p ProfileName
	err := d.read.QueryRowContext(ctx, `SELECT public_id, name FROM profiles WHERE id = ?`, profileID).Scan(&p.PublicID, &p.Name)
	return p, notFound(err)
}

// ChannelName reads a channel's name by its row id.
func (d *DB) ChannelName(ctx context.Context, id int64) (string, error) {
	var name string
	err := d.read.QueryRowContext(ctx, `SELECT name FROM channels WHERE id = ?`, id).Scan(&name)
	return name, notFound(err)
}

// Reminder is "Remind me" on one upcoming airing.
type Reminder struct {
	ChannelID    int64
	ProgrammeKey string
	Title        string
	StartsAt     time.Time
	EndsAt       time.Time
}

// SetReminder keeps a reminder for a profile; setting one again changes nothing.
func (d *DB) SetReminder(ctx context.Context, profileID int64, r Reminder, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO reminders (profile_id, channel_id, programme_key, title, starts_at, ends_at, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (profile_id, channel_id, programme_key) DO UPDATE SET starts_at = excluded.starts_at,
			ends_at = excluded.ends_at, title = excluded.title`, profileID, r.ChannelID, r.ProgrammeKey, r.Title, r.StartsAt.UnixMilli(),
			r.EndsAt.UnixMilli(), now.UnixMilli())
		return err
	})
}

// DeleteReminder removes one; removing one that is gone succeeds.
func (d *DB) DeleteReminder(ctx context.Context, profileID, channelID int64, programmeKey string) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		_, err := tx.Exec(`DELETE FROM reminders WHERE profile_id = ? AND channel_id = ? AND programme_key = ?`, profileID, channelID, programmeKey)
		return err
	})
}

// Reminders lists a profile's reminders whose programme has not ended, soonest first. A
// profile keeps a few.
func (d *DB) Reminders(ctx context.Context, profileID int64, now time.Time) ([]Reminder, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT channel_id, programme_key, title, starts_at, ends_at FROM reminders
		WHERE profile_id = ? AND ends_at > ? ORDER BY starts_at LIMIT 500`, profileID, now.UnixMilli())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Reminder
	for rows.Next() {
		var r Reminder
		var starts, ends int64
		if err := rows.Scan(&r.ChannelID, &r.ProgrammeKey, &r.Title, &starts, &ends); err != nil {
			return nil, err
		}
		r.StartsAt, r.EndsAt = time.UnixMilli(starts), time.UnixMilli(ends)
		out = append(out, r)
	}
	return out, rows.Err()
}

// ForgetEndedReminders removes reminders whose programme has ended.
func (d *DB) ForgetEndedReminders(ctx context.Context, now time.Time) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.Exec(`DELETE FROM reminders WHERE ends_at < ?`, now.UnixMilli())
		return err
	})
}

// HasReminder and AiringRecording answer a programme page's two questions.
func (d *DB) HasReminder(ctx context.Context, profileID, channelID int64, programmeKey string) (bool, error) {
	var n int
	err := d.read.QueryRowContext(ctx, `SELECT count(*) FROM reminders WHERE profile_id = ? AND channel_id = ? AND programme_key = ?`,
		profileID, channelID, programmeKey).Scan(&n)
	return n > 0, err
}

// AiringRecording is the booking or recording of an airing, if any.
func (d *DB) AiringRecording(ctx context.Context, channelID int64, programmeKey string) (Recording, error) {
	r, err := scanRecording(d.read.QueryRowContext(ctx, `SELECT `+recordingColumns+` FROM recordings r WHERE r.channel_id = ? AND r.programme_key = ?`,
		channelID, programmeKey))
	return r, notFound(err)
}

// ChannelPublicID reads a channel's public id by its row id.
func (d *DB) ChannelPublicID(ctx context.Context, id int64) (string, error) {
	var public string
	err := d.read.QueryRowContext(ctx, `SELECT public_id FROM channels WHERE id = ?`, id).Scan(&public)
	return public, notFound(err)
}

// RuleRecordings lists a rule's recorded titles that Keep does not protect, newest first: what
// its keep choice may delete. A rule has as many as it recorded.
func (d *DB) RuleRecordings(ctx context.Context, ruleID int64) ([]Recording, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT `+recordingColumns+` FROM recordings r WHERE r.rule_id = ? AND r.state IN ('recorded', 'partial')
		AND r.keep = 0 ORDER BY r.starts_at DESC`, ruleID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Recording
	for rows.Next() {
		r, err := scanRecording(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ChannelListings says which listings in the guide are a channel's.
func (d *DB) ChannelListings(ctx context.Context, channelID int64) (source int64, key string, err error) {
	err = d.read.QueryRowContext(ctx, `SELECT ifnull(guide_source_id, 0), ifnull(guide_key, '') FROM channels WHERE id = ?`, channelID).
		Scan(&source, &key)
	return source, key, notFound(err)
}

// GuideProgrammeByKey finds where a booked programme of a channel's listings airs now. By the
// guide's own id when it gives one; in an ordinary guide, whose programmes carry none (their
// key is the channel and the start, so a moved programme has a new key), by the same title and
// episode details within three hours either side of the booked time: a schedule change moves
// a programme within its evening, and the window never reaches the same show's airing of the
// next day. An airing already over is never taken.
func (d *DB) GuideProgrammeByKey(ctx context.Context, source int64, guideKey, programmeKey string, booking Recording, now time.Time) (GuideProgramme, error) {
	title, booked := booking.Title, booking.StartsAt
	var p GuideProgramme
	var starts, ends int64
	// A guide may give one id to every airing of an episode: the airing nearest the booked
	// time, and not yet over, is the booking's.
	err := d.guide.read.QueryRowContext(ctx, `SELECT starts_at, ends_at, title, programme_key FROM programmes WHERE source_id = ? AND guide_key = ?
		AND programme_key = ? AND ends_at > ? ORDER BY abs(starts_at - ?) LIMIT 1`, source, guideKey, programmeKey, now.UnixMilli(),
		booked.UnixMilli()).Scan(&starts, &ends, &p.Title, &p.ProgrammeKey)
	if errors.Is(err, sql.ErrNoRows) && !strings.HasPrefix(programmeKey, "id:") {
		// The guide gives no ids: its key is the channel and the start, so a moved programme
		// has a new key. The one programme of the same title that overlaps the booked time is
		// it; none or several, and the booking stays unresolved.
		var n int
		err = d.guide.read.QueryRowContext(ctx, `SELECT count(*), ifnull(max(starts_at), 0), ifnull(max(ends_at), 0), ifnull(max(title), ''), ifnull(max(programme_key), '') FROM programmes
			WHERE source_id = ? AND guide_key = ? AND title = ? AND starts_at < ? AND ends_at > ? AND ends_at > ?
			AND (? = '' OR ifnull(episode_title, '') = ?) AND (? IS NULL OR season_number = ?) AND (? IS NULL OR episode_number = ?)`,
			source, guideKey, title, booked.Add(3*time.Hour).UnixMilli(), booked.Add(-3*time.Hour).UnixMilli(), now.UnixMilli(),
			booking.EpisodeTitle, booking.EpisodeTitle, booking.Season, booking.Season, booking.Episode, booking.Episode).
			Scan(&n, &starts, &ends, &p.Title, &p.ProgrammeKey)
		if err == nil && n != 1 {
			err = sql.ErrNoRows
		}
	}
	p.StartsAt, p.EndsAt = time.UnixMilli(starts), time.UnixMilli(ends)
	return p, notFound(err)
}

// MoveBooking follows a booking's programme where the guide has moved it, or says it is no
// longer in the guide (inGuide false), when nothing is recording it yet.
func (d *DB) MoveBooking(ctx context.Context, id int64, key string, starts, ends time.Time, inGuide bool, now time.Time) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE recordings SET programme_key = CASE WHEN ? THEN ? ELSE programme_key END,
			starts_at = CASE WHEN ? THEN ? ELSE starts_at END, ends_at = CASE WHEN ? THEN ? ELSE ends_at END,
			in_guide = ?, updated_at = ? WHERE id = ? AND state = ?`, inGuide, key, inGuide, starts.UnixMilli(), inGuide, ends.UnixMilli(), inGuide,
			now.UnixMilli(), id, RecordingScheduled)
		if err != nil && strings.Contains(err.Error(), "UNIQUE") {
			// Someone booked the moved airing already: that booking records it.
			_, err = tx.Exec(`UPDATE recordings SET in_guide = 0, updated_at = ? WHERE id = ? AND state = ?`, now.UnixMilli(), id, RecordingScheduled)
		}
		return err
	})
}

// RecordedBytes is how much the recordings in a library take, for the owner's space cap. It
// adds up the library's files, as many as there are recordings.
func (d *DB) RecordedBytes(ctx context.Context, libraryID int64) (int64, error) {
	var n int64
	err := d.read.QueryRowContext(ctx, `SELECT ifnull(sum(f.size), 0) FROM files f JOIN directories dr ON dr.id = f.directory_id
		JOIN library_paths p ON p.id = dr.library_path_id WHERE p.library_id = ?`, libraryID).Scan(&n)
	return n, err
}

// KeepCandidates lists the recorded titles the owner's default keep rule decides on: not
// protected by Keep, and not from a series rule with its own keep choice (a rule with NULL
// keep_newest and NULL keep_days inherits the owner's default), by show and newest first.
func (d *DB) KeepCandidates(ctx context.Context) ([]Recording, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT `+recordingColumns+` FROM recordings r LEFT JOIN recording_rules u ON u.id = r.rule_id
		WHERE r.state IN ('recorded', 'partial') AND r.keep = 0
		  AND (u.id IS NULL OR (u.keep_newest IS NULL AND u.keep_days IS NULL))
		ORDER BY coalesce(r.series_key, r.title), r.starts_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Recording
	for rows.Next() {
		r, err := scanRecording(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
