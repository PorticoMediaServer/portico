package db

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

// Recording states.
const (
	RecordingScheduled = "scheduled"
	RecordingRecording = "recording"
	RecordingRecorded  = "recorded"
	RecordingPartial   = "partial"
	RecordingFailed    = "failed"
	RecordingCancelled = "cancelled"
	RecordingSkipped   = "skipped"
)

// Recording is one airing someone asked to record.
type Recording struct {
	ID           int64
	PublicID     string
	ChannelID    int64
	ChannelName  string
	RuleID       int64
	ProfileID    int64 // the booker; 0 once nobody is left
	BookedBy     string
	AlsoWantedBy []string // profile public ids, in the order they asked
	ItemID       int64
	ProgrammeKey string
	SeriesKey    string
	Title        string
	EpisodeTitle string
	Season       *int
	Episode      *int
	Details      string
	// Rating and RatingAge are the guide's rating of the programme, copied with its facts: who
	// may see a booking or a recording follows it, and the recorded title carries it.
	Rating    string
	RatingAge *int
	StartsAt  time.Time
	EndsAt    time.Time
	PadBefore time.Duration
	PadAfter  time.Duration
	Priority  int
	State     string
	Reason    string
	Choice    string
	InGuide   bool
	Keep      bool
	CreatedAt time.Time
	UpdatedAt time.Time
}

const recordingColumns = `r.id, r.public_id, ifnull(r.channel_id, 0), r.channel_name, ifnull(r.rule_id, 0), ifnull(r.profile_id, 0), r.booked_by,
	ifnull(r.also_wanted_by, '[]'), ifnull(r.item_id, 0), r.programme_key, ifnull(r.series_key, ''), r.title, ifnull(r.episode_title, ''),
	r.season_number, r.episode_number, ifnull(r.details, ''), r.starts_at, r.ends_at, r.pad_before_ms, r.pad_after_ms, r.priority, r.state,
	ifnull(r.reason, ''), ifnull(r.choice, ''), r.in_guide, r.keep, r.created_at, r.updated_at`

func scanRecording(row interface{ Scan(...any) error }) (Recording, error) {
	return scanRecordingWithPrefix(row)
}

func scanRecordingWithPrefix(row rowScanner, prefix ...any) (Recording, error) {
	var r Recording
	var also string
	var starts, ends, before, after, created, updated int64
	fields := []any{&r.ID, &r.PublicID, &r.ChannelID, &r.ChannelName, &r.RuleID, &r.ProfileID, &r.BookedBy, &also, &r.ItemID, &r.ProgrammeKey,
		&r.SeriesKey, &r.Title, &r.EpisodeTitle, &r.Season, &r.Episode, &r.Details, &starts, &ends, &before, &after, &r.Priority, &r.State,
		&r.Reason, &r.Choice, &r.InGuide, &r.Keep, &created, &updated}
	err := row.Scan(append(prefix, fields...)...)
	json.Unmarshal([]byte(also), &r.AlsoWantedBy)
	r.Details, r.Rating, r.RatingAge = readDetails(r.Details)
	r.StartsAt, r.EndsAt, r.CreatedAt, r.UpdatedAt = time.UnixMilli(starts), time.UnixMilli(ends), time.UnixMilli(created), time.UnixMilli(updated)
	r.PadBefore, r.PadAfter = time.Duration(before)*time.Millisecond, time.Duration(after)*time.Millisecond
	return r, err
}

// programmeDetails is what recordings.details holds: the programme's summary and the guide's
// rating, copied when it is booked.
type programmeDetails struct {
	Summary   string `json:"summary,omitempty"`
	Rating    string `json:"rating,omitempty"`
	RatingAge *int   `json:"ratingAge,omitempty"`
}

func writeDetails(summary, rating string, age *int) string {
	raw, _ := json.Marshal(programmeDetails{summary, rating, age})
	return string(raw)
}

func readDetails(stored string) (summary, rating string, age *int) {
	var d programmeDetails
	if json.Unmarshal([]byte(stored), &d) != nil {
		return stored, "", nil
	}
	return d.Summary, d.Rating, d.RatingAge
}

// Booking is one airing a profile asks to record, with the programme's facts copied.
type Booking struct {
	ProfileID    int64
	ProfileName  string
	ProfilePub   string
	RuleID       int64
	ChannelID    int64
	ChannelName  string
	ProgrammeKey string
	SeriesKey    string
	Title        string
	EpisodeTitle string
	Season       *int
	Episode      *int
	Details      string
	Rating       string
	RatingAge    *int
	StartsAt     time.Time
	EndsAt       time.Time
	PadBefore    time.Duration
	PadAfter     time.Duration
	Priority     int
	Now          time.Time
}

// BookAiring records an airing, once however many ask. An airing already booked by someone else
// answers that booking, with this profile added to the people who asked, so it is still
// recorded if the booker cancels. created is false for such an airing.
func (d *DB) BookAiring(ctx context.Context, b Booking) (Recording, bool, error) {
	var publicID string
	created := false
	err := d.write(ctx, User, func(tx *sql.Tx) error {
		r, err := scanRecording(tx.QueryRow(`SELECT `+recordingColumns+` FROM recordings r WHERE r.channel_id = ? AND r.programme_key = ?`,
			b.ChannelID, b.ProgrammeKey))
		switch {
		case err == nil && (r.State == RecordingScheduled || r.State == RecordingRecording):
			publicID = r.PublicID
			if r.ProfileID == b.ProfileID || slices.Contains(r.AlsoWantedBy, b.ProfilePub) {
				return nil
			}
			if r.ProfileID == 0 {
				_, err = tx.Exec(`UPDATE recordings SET profile_id = ?, booked_by = ?, updated_at = ? WHERE id = ?`,
					b.ProfileID, b.ProfileName, b.Now.UnixMilli(), r.ID)
				return err
			}
			also, _ := json.Marshal(append(r.AlsoWantedBy, b.ProfilePub))
			_, err = tx.Exec(`UPDATE recordings SET also_wanted_by = ?, updated_at = ? WHERE id = ?`, string(also), b.Now.UnixMilli(), r.ID)
			return err
		case err == nil && r.ItemID != 0:
			publicID = r.PublicID // recorded already (stopped by hand while still on): that recording answers
			return nil
		case err == nil:
			// A failed, cancelled or skipped row of the same airing is booked again.
			if _, err := tx.Exec(`DELETE FROM recordings WHERE id = ?`, r.ID); err != nil {
				return err
			}
		case !errors.Is(err, sql.ErrNoRows):
			return err
		}
		created, publicID = true, NewID("rec")
		now := b.Now.UnixMilli()
		_, err = tx.Exec(`INSERT INTO recordings (public_id, channel_id, rule_id, profile_id, booked_by, channel_name, programme_key, series_key,
			title, episode_title, season_number, episode_number, details, starts_at, ends_at, pad_before_ms, pad_after_ms, priority, created_at, updated_at)
			VALUES (?, ?, nullif(?, 0), ?, ?, ?, ?, nullif(?, ''), ?, nullif(?, ''), ?, ?, nullif(?, ''), ?, ?, ?, ?, ?, ?, ?)`,
			publicID, b.ChannelID, b.RuleID, b.ProfileID, b.ProfileName, b.ChannelName, b.ProgrammeKey, b.SeriesKey, b.Title, b.EpisodeTitle,
			b.Season, b.Episode, writeDetails(b.Details, b.Rating, b.RatingAge), b.StartsAt.UnixMilli(), b.EndsAt.UnixMilli(), b.PadBefore.Milliseconds(), b.PadAfter.Milliseconds(),
			b.Priority, now, now)
		return err
	})
	if err != nil {
		return Recording{}, false, err
	}
	r, err := d.Recording(ctx, publicID)
	return r, created, err
}

// Recording reads one recording.
func (d *DB) Recording(ctx context.Context, publicID string) (Recording, error) {
	r, err := scanRecording(d.read.QueryRowContext(ctx, `SELECT `+recordingColumns+` FROM recordings r WHERE r.public_id = ?`, publicID))
	return r, notFound(err)
}

// RecordingQuery is a page of recordings: upcoming (by start) or history (newest first),
// the profile's own or everyone's.
type RecordingQuery struct {
	Upcoming   bool
	ProfileID  int64 // 0 for everyone's
	ProfilePub string
	After      int64 // the start (upcoming and made) or update time (history) the page goes on from
	AfterID    int64
	// Made reads the recordings that were made, by title; AfterTitle is the title the page goes on from.
	Made       bool
	AfterTitle string
	Limit      int
	Group      *string             // an exact Recorded group title, including an empty title
	Scope      *RecordingReadScope // viewer visibility, applied before paging
	// OnlyIDs restricts results to the specified recording row ids (e.g. for conflicts=true).
	OnlyIDs []int64
}

// Recordings reads a page. Upcoming reads recordings_upcoming in start order; history reads
// recordings_finished; made reads the recordings that were made, by title and then newest
// first, so one show's are together (it sorts every made recording: as many as the library of
// recordings, an accepted cost on the Recorded tab). A profile's own are the ones it booked or
// also asked for.
func (d *DB) Recordings(ctx context.Context, q RecordingQuery) ([]Recording, error) {
	where, order := `r.state IN ('scheduled', 'recording') AND (r.starts_at, r.id) > (@after, @after_id)`, `r.starts_at, r.id`
	switch {
	case q.Made:
		where, order = `r.state IN ('partial', 'recorded')`, `r.title, r.starts_at DESC, r.id DESC`
		if q.AfterID != 0 {
			where += ` AND (r.title > @after_title OR r.title = @after_title AND (r.starts_at < @after OR r.starts_at = @after AND r.id < @after_id))`
		}
	case !q.Upcoming:
		where, order = `r.state IN ('failed', 'cancelled', 'skipped', 'partial', 'recorded') AND (r.updated_at, r.id) < (@after, @after_id)`, `r.updated_at DESC, r.id DESC`
		if q.After == 0 {
			q.After, q.AfterID = 1<<62, 1<<62
		}
	}
	args := []any{sql.Named("after", q.After), sql.Named("after_id", q.AfterID), sql.Named("after_title", q.AfterTitle), sql.Named("limit", q.Limit)}
	if q.ProfileID != 0 {
		where += ` AND (r.profile_id = @booker OR EXISTS (SELECT 1 FROM json_each(r.also_wanted_by) w WHERE w.value = @booker_public))`
		args = append(args, sql.Named("booker", q.ProfileID), sql.Named("booker_public", q.ProfilePub))
	}
	if q.Group != nil {
		where += ` AND r.title = @group_title`
		args = append(args, sql.Named("group_title", *q.Group))
	}
	if q.OnlyIDs != nil {
		if len(q.OnlyIDs) == 0 {
			return nil, nil
		}
		where += ` AND r.id IN ` + intList(q.OnlyIDs)
	}
	from, read := "recordings r", d.read.QueryContext
	if q.Scope != nil {
		tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		a, err := loadAccess(ctx, tx, q.Scope.Viewer)
		if err != nil {
			return nil, err
		}
		var visible string
		var scopedArgs []any
		from, visible, scopedArgs = recordingReadSQL(a, *q.Scope)
		where += ` AND ` + visible
		args = append(args, scopedArgs...)
		read = tx.QueryContext
	}
	rows, err := read(ctx, `SELECT `+recordingColumns+` FROM `+from+` WHERE `+where+` ORDER BY `+order+` LIMIT @limit`, args...)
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

// Upcoming lists the bookings that start before until, in start order, for the recorder
// and for working out clashes. It reads one range of recordings_upcoming.
func (d *DB) Upcoming(ctx context.Context, until time.Time) ([]Recording, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT `+recordingColumns+` FROM recordings r WHERE r.state IN ('scheduled', 'recording')
		AND r.starts_at < ? ORDER BY r.starts_at, r.id`, until.UnixMilli())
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

// passOn gives a booking to the next profile that asked for it, or cancels it when nobody is
// left. Every way a booker lets go of a booking (a cancel, a deleted profile or account) goes
// through it, in the transaction that lets go.
func passOn(tx *sql.Tx, r Recording, now time.Time) error {
	for len(r.AlsoWantedBy) > 0 {
		next := r.AlsoWantedBy[0]
		r.AlsoWantedBy = r.AlsoWantedBy[1:]
		var id int64
		var name string
		err := tx.QueryRow(`SELECT id, name FROM profiles WHERE public_id = ?`, next).Scan(&id, &name)
		if errors.Is(err, sql.ErrNoRows) {
			continue // a profile that has gone since it asked
		}
		if err != nil {
			return err
		}
		also, _ := json.Marshal(r.AlsoWantedBy)
		_, err = tx.Exec(`UPDATE recordings SET profile_id = ?, booked_by = ?, also_wanted_by = ?, updated_at = ? WHERE id = ?`,
			id, name, string(also), now.UnixMilli(), r.ID)
		return err
	}
	if r.State == RecordingRecording {
		// Being recorded already: what is captured is kept, for the library's sake.
		_, err := tx.Exec(`UPDATE recordings SET profile_id = NULL, also_wanted_by = NULL, updated_at = ? WHERE id = ?`, now.UnixMilli(), r.ID)
		return err
	}
	_, err := tx.Exec(`UPDATE recordings SET profile_id = NULL, also_wanted_by = NULL, state = ?, reason = 'Cancelled', updated_at = ?
		WHERE id = ?`, RecordingCancelled, now.UnixMilli(), r.ID)
	return err
}

// letGoOfBookings passes on every upcoming booking a profile made, and takes it out of the
// bookings it also asked for, before the profile is deleted.
func letGoOfBookings(tx *sql.Tx, profileID int64, now time.Time) error {
	var public string
	if err := tx.QueryRow(`SELECT public_id FROM profiles WHERE id = ?`, profileID).Scan(&public); err != nil {
		return notFound(err)
	}
	rows, err := tx.Query(`SELECT `+recordingColumns+` FROM recordings r WHERE r.state IN ('scheduled', 'recording')
		AND (r.profile_id = ? OR EXISTS (SELECT 1 FROM json_each(r.also_wanted_by) w WHERE w.value = ?))`, profileID, public)
	if err != nil {
		return err
	}
	var held []Recording
	for rows.Next() {
		r, err := scanRecording(rows)
		if err != nil {
			rows.Close()
			return err
		}
		held = append(held, r)
	}
	rows.Close()
	for _, r := range held {
		r.AlsoWantedBy = slices.DeleteFunc(r.AlsoWantedBy, func(p string) bool { return p == public })
		if r.ProfileID == profileID {
			if err := passOn(tx, r, now); err != nil {
				return err
			}
			continue
		}
		also, _ := json.Marshal(r.AlsoWantedBy)
		if _, err := tx.Exec(`UPDATE recordings SET also_wanted_by = ? WHERE id = ?`, string(also), r.ID); err != nil {
			return err
		}
	}
	return nil
}

// CancelRecording lets a profile go of an upcoming booking. The booker passes it on to the
// next who asked; someone else who asked is taken off it; everyone, for the owner or an
// administrator.
func (d *DB) CancelRecording(ctx context.Context, publicID string, profileID int64, profilePub string, everyone bool, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		r, err := scanRecording(tx.QueryRow(`SELECT `+recordingColumns+` FROM recordings r WHERE r.public_id = ?`, publicID))
		if err != nil {
			return notFound(err)
		}
		if r.State != RecordingScheduled {
			return nil
		}
		switch {
		case everyone:
			r.AlsoWantedBy = nil
			return passOn(tx, r, now)
		case r.ProfileID == profileID:
			return passOn(tx, r, now)
		}
		also, _ := json.Marshal(slices.DeleteFunc(r.AlsoWantedBy, func(p string) bool { return p == profilePub }))
		_, err = tx.Exec(`UPDATE recordings SET also_wanted_by = ?, updated_at = ? WHERE id = ?`, string(also), now.UnixMilli(), r.ID)
		return err
	})
}

// RecordingChange is a change to one booking or recording: only what is set changes.
type RecordingChange struct {
	PadBefore, PadAfter *time.Duration
	Priority            *int
	Keep                *bool
	Choice              *string // record or skip, the answer to a tuner clash
}

// ChangeRecording applies a change.
func (d *DB) ChangeRecording(ctx context.Context, publicID string, c RecordingChange, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		set := func(column string, value any) error {
			_, err := tx.Exec(`UPDATE recordings SET `+column+` = ?, updated_at = ? WHERE public_id = ?`, value, now.UnixMilli(), publicID)
			return err
		}
		for _, f := range []struct {
			ok     bool
			column string
			value  func() any
		}{
			{c.PadBefore != nil, "pad_before_ms", func() any { return c.PadBefore.Milliseconds() }},
			{c.PadAfter != nil, "pad_after_ms", func() any { return c.PadAfter.Milliseconds() }},
			{c.Priority != nil, "priority", func() any { return *c.Priority }},
			{c.Keep != nil, "keep", func() any { return *c.Keep }},
			{c.Choice != nil, "choice", func() any { return nullable(*c.Choice) }},
		} {
			if f.ok {
				if err := set(f.column, f.value()); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// RecordingStarted, RecordingProgress and RecordingFinished are the recorder's writes.
func (d *DB) RecordingStarted(ctx context.Context, id int64, reason string, now time.Time) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE recordings SET state = ?, reason = coalesce(nullif(?, ''), reason), updated_at = ? WHERE id = ?`,
			RecordingRecording, reason, now.UnixMilli(), id)
		return err
	})
}

// RecordingTitle links a recording to the title the scan made of its file; 0 unlinks it.
func (d *DB) RecordingTitle(ctx context.Context, id, itemID int64) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE recordings SET item_id = nullif(?, 0) WHERE id = ?`, itemID, id)
		return err
	})
}

// RecordingFinished ends a recording or a booking with its state and the reason.
func (d *DB) RecordingFinished(ctx context.Context, id int64, state, reason string, now time.Time) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE recordings SET state = ?, reason = coalesce(nullif(?, ''), reason), updated_at = ? WHERE id = ?`,
			state, reason, now.UnixMilli(), id)
		return err
	})
}

// RecordingNote keeps a reason on a recording without changing its state: started late, or
// interrupted by a restart, makes the result Partly recorded.
func (d *DB) RecordingNote(ctx context.Context, id int64, reason string, now time.Time) error {
	return d.RecordingStarted(ctx, id, reason, now)
}

// ForgetOldHistory removes failed, cancelled and skipped rows older than 30 days.
func (d *DB) ForgetOldHistory(ctx context.Context, now time.Time) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.Exec(`DELETE FROM recordings WHERE state IN ('failed', 'cancelled', 'skipped') AND updated_at < ?`,
			now.AddDate(0, 0, -30).UnixMilli())
		return err
	})
}

const recordedHistorySetting = "dvr.recorded_history"
const maxRecordedHistory = 50_000

// EpisodeKey identifies one season/episode pair for duplicate detection.
type EpisodeKey struct {
	Season, Episode int
}

func recordedHistoryKey(seriesKey, title string, season, episode int) string {
	if seriesKey != "" {
		return fmt.Sprintf("s:%s:S%dE%d", seriesKey, season, episode)
	}
	return fmt.Sprintf("t:%s:S%dE%d", strings.ToLower(strings.TrimSpace(title)), season, episode)
}

func loadRecordedHistory(ctx context.Context, q queryer) map[string]bool {
	var raw string
	if err := q.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, recordedHistorySetting).Scan(&raw); err != nil || raw == "" {
		return map[string]bool{}
	}
	var keys []string
	if json.Unmarshal([]byte(raw), &keys) != nil {
		return map[string]bool{}
	}
	out := make(map[string]bool, len(keys))
	for _, k := range keys {
		out[k] = true
	}
	return out
}

func rememberRecordedHistory(tx *sql.Tx, seriesKey, title string, season, episode int, now time.Time) error {
	var raw string
	var keys []string
	if err := tx.QueryRow(`SELECT value FROM settings WHERE key = ?`, recordedHistorySetting).Scan(&raw); err == nil && raw != "" {
		_ = json.Unmarshal([]byte(raw), &keys)
	}
	add := func(k string) {
		if k != "" && !slices.Contains(keys, k) {
			keys = append(keys, k)
		}
	}
	if seriesKey != "" {
		add(recordedHistoryKey(seriesKey, "", season, episode))
	}
	if strings.TrimSpace(title) != "" {
		add(recordedHistoryKey("", title, season, episode))
	}
	if len(keys) > maxRecordedHistory {
		keys = keys[len(keys)-maxRecordedHistory:]
	}
	encoded, _ := json.Marshal(keys)
	_, err := tx.Exec(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
		ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		recordedHistorySetting, string(encoded), now.UnixMilli())
	return err
}

// DeleteRecording removes a recording's row; its file is removed by the caller.
// When a recorded/partial episode is deleted or pruned, its episode key is remembered
// so series rules do not unexpectedly re-record reruns of it.
func (d *DB) DeleteRecording(ctx context.Context, id int64) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		var state, seriesKey, title string
		var season, episode sql.NullInt64
		err := tx.QueryRow(`SELECT state, ifnull(series_key, ''), title, season_number, episode_number FROM recordings WHERE id = ?`, id).
			Scan(&state, &seriesKey, &title, &season, &episode)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil && (state == RecordingRecorded || state == RecordingPartial) && season.Valid && episode.Valid {
			if err := rememberRecordedHistory(tx, seriesKey, title, int(season.Int64), int(episode.Int64), time.Now()); err != nil {
				return err
			}
		}
		_, err = tx.Exec(`DELETE FROM recordings WHERE id = ?`, id)
		return err
	})
}

// RecordingCounts are the Recordings header's numbers for a profile, or everyone's.
type RecordingCounts struct {
	Upcoming, Recorded, Unwatched int
}

// RecordingCounts counts the recorded titles the viewer may see, by the one condition every
// list uses, and of those the ones it has not watched; upcoming bookings are counted by the
// caller from the list it may see. It reads the recordings table, which is as large as the
// library of recordings: an accepted cost on the Recordings page.
func (d *DB) RecordingCounts(ctx context.Context, v Viewer) (RecordingCounts, error) {
	var c RecordingCounts
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return c, err
	}
	defer tx.Rollback()
	acc, err := loadAccess(ctx, tx, v)
	if err != nil {
		return c, err
	}
	err = tx.QueryRowContext(ctx, `SELECT count(*), ifnull(sum(NOT EXISTS (SELECT 1 FROM user_item_state s WHERE s.profile_id = @viewer_profile
		AND s.item_id = i.id AND s.played = 1)), 0) FROM recordings r JOIN items i ON i.id = r.item_id
		WHERE r.state IN ('recorded', 'partial') AND `+acc.visible("i"), v.args()...).Scan(&c.Recorded, &c.Unwatched)
	return c, err
}

// RecordedEpisode says whether an episode of a series was already recorded (active, kept, or
// previously pruned), so a series rule never records one it has.
func (d *DB) RecordedEpisode(ctx context.Context, seriesKey string, season, episode int) (bool, error) {
	var n int
	err := d.read.QueryRowContext(ctx, `SELECT count(*) FROM recordings WHERE series_key = ? AND season_number = ? AND episode_number = ?
		AND state IN ('scheduled', 'recording', 'recorded', 'partial')`, seriesKey, season, episode).Scan(&n)
	if err != nil || n > 0 {
		return n > 0, err
	}
	history := loadRecordedHistory(ctx, d.read)
	return history[recordedHistoryKey(seriesKey, "", season, episode)], nil
}

// RecordedEpisodes returns all episodes of a series/show that are already scheduled,
// recorded, present in any TV library in items, or remembered from previously pruned
// recordings, in O(1) batched queries.
func (d *DB) RecordedEpisodes(ctx context.Context, seriesKey, title string) (map[EpisodeKey]bool, error) {
	out := map[EpisodeKey]bool{}
	var rows *sql.Rows
	var err error
	if seriesKey != "" {
		rows, err = d.read.QueryContext(ctx, `SELECT DISTINCT season_number, episode_number FROM recordings
			WHERE series_key = ? AND season_number IS NOT NULL AND episode_number IS NOT NULL
			AND state IN ('scheduled', 'recording', 'recorded', 'partial')`, seriesKey)
	} else if title != "" {
		rows, err = d.read.QueryContext(ctx, `SELECT DISTINCT season_number, episode_number FROM recordings
			WHERE lower(title) = lower(?) AND season_number IS NOT NULL AND episode_number IS NOT NULL
			AND state IN ('scheduled', 'recording', 'recorded', 'partial')`, title)
	}
	if err != nil {
		return nil, err
	}
	if rows != nil {
		for rows.Next() {
			var s, e int
			if err := rows.Scan(&s, &e); err != nil {
				rows.Close()
				return nil, err
			}
			out[EpisodeKey{Season: s, Episode: e}] = true
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	// Also check existing TV libraries in items so reruns of already-owned episodes are skipped.
	if title != "" {
		itemRows, err := d.read.QueryContext(ctx, `SELECT DISTINCT e.parent_index, e.index_number
			FROM items e JOIN items s ON s.id = e.root_id
			WHERE e.kind = ? AND e.available = 1 AND s.kind = ? AND s.available = 1
			  AND lower(s.title) = lower(?)
			  AND e.parent_index IS NOT NULL AND e.index_number IS NOT NULL`,
			KindEpisode, KindShow, title)
		if err != nil {
			return nil, err
		}
		for itemRows.Next() {
			var s, e int
			if err := itemRows.Scan(&s, &e); err != nil {
				itemRows.Close()
				return nil, err
			}
			out[EpisodeKey{Season: s, Episode: e}] = true
		}
		err = itemRows.Err()
		itemRows.Close()
		if err != nil {
			return nil, err
		}
	}
	// Check remembered history of pruned/deleted recorded episodes.
	history := loadRecordedHistory(ctx, d.read)
	sPrefix := ""
	if seriesKey != "" {
		sPrefix = "s:" + seriesKey + ":S"
	}
	tPrefix := ""
	if strings.TrimSpace(title) != "" {
		tPrefix = "t:" + strings.ToLower(strings.TrimSpace(title)) + ":S"
	}
	for k := range history {
		var rest string
		switch {
		case sPrefix != "" && strings.HasPrefix(k, sPrefix):
			rest = strings.TrimPrefix(k, sPrefix)
		case tPrefix != "" && strings.HasPrefix(k, tPrefix):
			rest = strings.TrimPrefix(k, tPrefix)
		default:
			continue
		}
		var s, e int
		if _, err := fmt.Sscanf(rest, "%dE%d", &s, &e); err == nil {
			out[EpisodeKey{Season: s, Episode: e}] = true
		}
	}
	return out, nil
}

// RecordingRule is a series rule.
type RecordingRule struct {
	ID, SourceID, ChannelID, ProfileID int64
	PublicID                           string
	SeriesKey, Title                   string
	RatingAge                          *int // the creating programme, used only after its guide entries are gone
	NewOnly, Paused                    bool
	KeepNewest, KeepDays               *int
	Priority                           int
	PadBefore, PadAfter                *time.Duration
}

const ruleColumns = `id, public_id, profile_id, source_id, ifnull(channel_id, 0), ifnull(series_key, ''), title, new_only, keep_newest, keep_days,
	priority, pad_before_ms, pad_after_ms, paused, rating_age`

func scanRule(row interface{ Scan(...any) error }) (RecordingRule, error) {
	var r RecordingRule
	var before, after *int64
	err := row.Scan(&r.ID, &r.PublicID, &r.ProfileID, &r.SourceID, &r.ChannelID, &r.SeriesKey, &r.Title, &r.NewOnly, &r.KeepNewest,
		&r.KeepDays, &r.Priority, &before, &after, &r.Paused, &r.RatingAge)
	if before != nil {
		d := time.Duration(*before) * time.Millisecond
		r.PadBefore = &d
	}
	if after != nil {
		d := time.Duration(*after) * time.Millisecond
		r.PadAfter = &d
	}
	return r, err
}

func durationMS(d *time.Duration) any {
	if d == nil {
		return nil
	}
	return d.Milliseconds()
}

// SaveRule makes a rule (r.PublicID "") or replaces one. A profile's rule for the same series
// (or title) on the same channel choice is answered instead of a second one being made.
func (d *DB) SaveRule(ctx context.Context, r RecordingRule, now time.Time) (RecordingRule, error) {
	err := d.write(ctx, User, func(tx *sql.Tx) error {
		if r.PublicID == "" {
			err := tx.QueryRow(`SELECT public_id FROM recording_rules WHERE profile_id = ? AND source_id = ? AND ifnull(channel_id, 0) = ?
				AND ifnull(series_key, '') = ? AND title = ?`, r.ProfileID, r.SourceID, r.ChannelID, r.SeriesKey, r.Title).Scan(&r.PublicID)
			if err == nil || !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			r.PublicID = NewID("rul")
			_, err = tx.Exec(`INSERT INTO recording_rules (public_id, profile_id, source_id, channel_id, series_key, title, new_only, keep_newest,
				keep_days, priority, pad_before_ms, pad_after_ms, paused, created_at, updated_at, rating_age) VALUES (?, ?, ?, nullif(?, 0), nullif(?, ''), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				r.PublicID, r.ProfileID, r.SourceID, r.ChannelID, r.SeriesKey, r.Title, r.NewOnly, r.KeepNewest, r.KeepDays, r.Priority,
				durationMS(r.PadBefore), durationMS(r.PadAfter), r.Paused, now.UnixMilli(), now.UnixMilli(), r.RatingAge)
			return err
		}
		res, err := tx.Exec(`UPDATE recording_rules SET channel_id = nullif(?, 0), series_key = nullif(?, ''), title = ?, new_only = ?, keep_newest = ?,
			keep_days = ?, priority = ?, pad_before_ms = ?, pad_after_ms = ?, paused = ?, updated_at = ? WHERE public_id = ?`,
			r.ChannelID, r.SeriesKey, r.Title, r.NewOnly, r.KeepNewest, r.KeepDays, r.Priority, durationMS(r.PadBefore), durationMS(r.PadAfter),
			r.Paused, now.UnixMilli(), r.PublicID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrNotFound
		}
		return nil
	})
	if err != nil {
		return RecordingRule{}, err
	}
	return d.Rule(ctx, r.PublicID)
}

// Rule reads one rule.
func (d *DB) Rule(ctx context.Context, publicID string) (RecordingRule, error) {
	r, err := scanRule(d.read.QueryRowContext(ctx, `SELECT `+ruleColumns+` FROM recording_rules WHERE public_id = ?`, publicID))
	return r, notFound(err)
}

// Rules lists a profile's rules, or everyone's with profileID 0. Tens of rows.
func (d *DB) Rules(ctx context.Context, profileID int64) ([]RecordingRule, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT `+ruleColumns+` FROM recording_rules WHERE ? = 0 OR profile_id = ? ORDER BY title, id`,
		profileID, profileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []RecordingRule
	for rows.Next() {
		r, err := scanRule(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// DeleteRule removes a rule; its upcoming bookings are kept, or cancelled with cancel.
func (d *DB) DeleteRule(ctx context.Context, publicID string, cancel bool, now time.Time) error {
	return d.write(ctx, User, func(tx *sql.Tx) error {
		var id int64
		if err := tx.QueryRow(`SELECT id FROM recording_rules WHERE public_id = ?`, publicID).Scan(&id); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			return err
		}
		if cancel {
			// Each booking the rule made passes to the next person who also asked for it, as a
			// cancel by its booker does, and is cancelled only when nobody is left.
			rows, err := tx.Query(`SELECT `+recordingColumns+` FROM recordings r WHERE r.rule_id = ? AND r.state = ?`, id, RecordingScheduled)
			if err != nil {
				return err
			}
			var held []Recording
			for rows.Next() {
				r, err := scanRecording(rows)
				if err != nil {
					rows.Close()
					return err
				}
				held = append(held, r)
			}
			rows.Close()
			for _, r := range held {
				if err := passOn(tx, r, now); err != nil {
					return err
				}
			}
		}
		_, err := tx.Exec(`DELETE FROM recording_rules WHERE id = ?`, id)
		return err
	})
}

// GuideAirings reads up to limit of a series' or a title's airings in the guide from from to
// until: by the guide's series id through its index, or by title through the title index.
func (d *DB) GuideAirings(ctx context.Context, seriesKey, title string, from, until time.Time, limit int) ([]GuideProgramme, error) {
	column, value := "series_key", seriesKey
	if seriesKey == "" {
		column, value = "title", title
	}
	rows, err := d.guide.read.QueryContext(ctx, `SELECT source_id, guide_key, starts_at, ends_at, programme_key, ifnull(series_key, ''), title,
		ifnull(episode_title, ''), season_number, episode_number, ifnull(summary, ''), ifnull(rating, ''), rating_age, ifnull(flags, 0)
		FROM programmes WHERE `+column+` = ? AND starts_at >= ? AND starts_at < ? AND source_id <> 0 ORDER BY starts_at LIMIT ?`,
		value, from.UnixMilli(), until.UnixMilli(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []GuideProgramme
	for rows.Next() {
		var p GuideProgramme
		var starts, ends int64
		if err := rows.Scan(&p.SourceID, &p.GuideKey, &starts, &ends, &p.ProgrammeKey, &p.SeriesKey, &p.Title, &p.EpisodeTitle, &p.Season,
			&p.Episode, &p.Summary, &p.Rating, &p.RatingAge, &p.Flags); err != nil {
			return nil, err
		}
		p.StartsAt, p.EndsAt = time.UnixMilli(starts), time.UnixMilli(ends)
		out = append(out, p)
	}
	return out, rows.Err()
}

// GuideKeyPair names one source's guide channel key.
type GuideKeyPair struct {
	SourceID int64
	GuideKey string
}

// AiringKey names one channel airing.
type AiringKey struct {
	ChannelID    int64
	ProgrammeKey string
}

func isHDChannelName(name string) bool {
	upper := " " + strings.ToUpper(name) + " "
	for _, token := range []string{" HD ", " 1080", " 4K ", " UHD ", "-HD ", "(HD)", "[HD]"} {
		if strings.Contains(upper, token) {
			return true
		}
	}
	return strings.HasSuffix(strings.ToUpper(strings.TrimSpace(name)), "HD")
}

func sortPreferredChannels(channels []LiveChannel) {
	slices.SortFunc(channels, func(a, b LiveChannel) int {
		aHD, bHD := isHDChannelName(a.Name), isHDChannelName(b.Name)
		if aHD != bHD {
			if aHD {
				return -1
			}
			return 1
		}
		if c := cmp.Compare(a.Number, b.Number); c != 0 {
			return c
		}
		return cmp.Compare(a.ID, b.ID)
	})
}
