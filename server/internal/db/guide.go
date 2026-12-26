package db

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// guide.db holds the TV guide: every source's programmes and a copy of each Library Channel's
// schedule, so the guide reads one way. It can be deleted at any time; it is filled again from
// the sources and from channel_schedule. It has its own single writer, so a guide refresh
// never waits behind the main database's writes or holds them up.
const guideSchema = `
CREATE TABLE programmes (
  source_id INTEGER NOT NULL, guide_key TEXT NOT NULL,
  starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
  programme_key TEXT NOT NULL, series_key TEXT,
  title TEXT NOT NULL, episode_title TEXT, season_number INTEGER, episode_number INTEGER,
  summary TEXT, rating TEXT, rating_age INTEGER, flags INTEGER, image_url TEXT,
  item_id INTEGER,
  gen INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source_id, guide_key, starts_at)
) WITHOUT ROWID;
CREATE INDEX programmes_key ON programmes (source_id, guide_key, programme_key);
CREATE INDEX programmes_series ON programmes (series_key, starts_at) WHERE series_key IS NOT NULL;
CREATE INDEX programmes_title ON programmes (title, starts_at);
`

const guideStagingSchema = `
CREATE TABLE IF NOT EXISTS programmes_staging (
  source_id INTEGER NOT NULL, guide_key TEXT NOT NULL,
  starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
  programme_key TEXT NOT NULL, series_key TEXT,
  title TEXT NOT NULL, episode_title TEXT, season_number INTEGER, episode_number INTEGER,
  summary TEXT, rating TEXT, rating_age INTEGER, flags INTEGER, image_url TEXT,
  PRIMARY KEY (source_id, guide_key, starts_at)
) WITHOUT ROWID;
`

const guideChunkSize = 5000

// LibraryGuideSource is the source_id of Library Channel programmes; their guide_key is the
// channel's public id.
const LibraryGuideSource = 0

type guideDB struct {
	write   *sql.DB
	read    *sql.DB
	mu      sync.Mutex // one guide write batch at a time
	gen     atomic.Int64
	nowNext nowNextCache
}

func openGuide(ctx context.Context, path string) (*guideDB, error) {
	return openGuideWithProfile(ctx, path, currentMemoryProfile())
}

func openGuideWithProfile(ctx context.Context, path string, profile memoryProfile) (*guideDB, error) {
	g, err := openGuideOnce(ctx, path, profile)
	if err == nil {
		return g, nil
	}
	// A guide file that cannot be read is thrown away and made again.
	for _, suffix := range []string{"", "-wal", "-shm"} {
		os.Remove(path + suffix)
	}
	return openGuideOnce(ctx, path, profile)
}

func openGuideOnce(ctx context.Context, path string, profile memoryProfile) (*guideDB, error) {
	write, err := openWithLimit(path, "rwc", 1, profile.guideWriteCacheKiB, profile.keptStatements)
	if err != nil {
		return nil, err
	}
	var tables int
	if err := write.QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'programmes'`).Scan(&tables); err != nil {
		write.Close()
		return nil, err
	}
	if tables == 0 {
		if _, err := write.ExecContext(ctx, guideSchema); err != nil {
			write.Close()
			return nil, err
		}
	}
	// The source summary reads its first covered instant without walking every programme.
	// IF NOT EXISTS also upgrades an existing guide cache, without waiting for a refresh.
	if _, err := write.ExecContext(ctx, `CREATE INDEX IF NOT EXISTS programmes_start ON programmes (source_id, starts_at)`); err != nil {
		write.Close()
		return nil, err
	}
	// Ensure gen column and staging table exist for chunked guide replacement on upgraded guide.db.
	hasGen := false
	if cols, err := write.QueryContext(ctx, `PRAGMA table_info(programmes)`); err == nil {
		for cols.Next() {
			var cid int
			var name, ctype string
			var notnull, pk int
			var dflt sql.NullString
			if cols.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk) == nil && name == "gen" {
				hasGen = true
			}
		}
		cols.Close()
	}
	if !hasGen {
		if _, err := write.ExecContext(ctx, `ALTER TABLE programmes ADD COLUMN gen INTEGER NOT NULL DEFAULT 0`); err != nil {
			write.Close()
			return nil, err
		}
	}
	if _, err := write.ExecContext(ctx, guideStagingSchema); err != nil {
		write.Close()
		return nil, err
	}
	// The guide file is never checkpointed by a helper: let SQLite do it as it goes.
	write.ExecContext(ctx, `PRAGMA wal_autocheckpoint = 1000`)
	read, err := openWithLimit(path, "ro", profile.guideReadConns, profile.guideReadCacheKiB, profile.keptStatements)
	if err != nil {
		write.Close()
		return nil, err
	}
	g := &guideDB{write: write, read: read}
	g.gen.Store(time.Now().UnixNano())
	return g, nil
}

func guidePath(mainPath string) string { return filepath.Join(filepath.Dir(mainPath), "guide.db") }

func (g *guideDB) close() error {
	if g == nil {
		return nil
	}
	return errors.Join(g.read.Close(), g.write.Close())
}

// GuideProgramme is one programme of the guide.
type GuideProgramme struct {
	SourceID     int64
	GuideKey     string
	StartsAt     time.Time
	EndsAt       time.Time
	ProgrammeKey string
	SeriesKey    string
	Title        string
	EpisodeTitle string
	Season       *int
	Episode      *int
	Summary      string
	Rating       string
	RatingAge    *int
	Flags        int
	ImageURL     string
	ItemID       int64 // a Library Channel's title, or 0
}

// CopyChannelGuide replaces a Library Channel's programmes in the guide from from on with
// rows, and drops those that ended before forget, in one guide transaction.
func (d *DB) CopyChannelGuide(ctx context.Context, channelPublicID string, from, forget time.Time, rows []GuideProgramme) error {
	g := d.guide
	g.mu.Lock()
	defer g.mu.Unlock()
	tx, err := g.write.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM programmes WHERE source_id = ? AND guide_key = ? AND (starts_at >= ? OR ends_at < ?)`,
		LibraryGuideSource, channelPublicID, from.UnixMilli(), forget.UnixMilli()); err != nil {
		return err
	}
	insert, err := tx.PrepareContext(ctx, `INSERT OR REPLACE INTO programmes (source_id, guide_key, starts_at, ends_at, programme_key, series_key,
		title, episode_title, season_number, episode_number, summary, rating, rating_age, flags, image_url, item_id)
		VALUES (?, ?, ?, ?, ?, nullif(?, ''), ?, nullif(?, ''), ?, ?, nullif(?, ''), nullif(?, ''), ?, ?, nullif(?, ''), nullif(?, 0))`)
	if err != nil {
		return err
	}
	defer insert.Close()
	for _, p := range rows {
		if _, err := insert.ExecContext(ctx, LibraryGuideSource, channelPublicID, p.StartsAt.UnixMilli(), p.EndsAt.UnixMilli(), p.ProgrammeKey,
			p.SeriesKey, p.Title, p.EpisodeTitle, p.Season, p.Episode, p.Summary, p.Rating, p.RatingAge, p.Flags, p.ImageURL, p.ItemID); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	g.gen.Add(1)
	return nil
}

// DropChannelGuide removes a channel's programmes from the guide, or with guideKey "" every
// programme of a source.
func (d *DB) DropChannelGuide(ctx context.Context, sourceID int64, guideKey string) error {
	g := d.guide
	g.mu.Lock()
	defer g.mu.Unlock()
	_, err := g.write.ExecContext(ctx, `DELETE FROM programmes WHERE source_id = ? AND (? = '' OR guide_key = ?)`, sourceID, guideKey, guideKey)
	if err == nil {
		g.gen.Add(1)
	}
	return err
}

// GuideCopyMatches says whether the guide's copy of a Library Channel's schedule has the
// same programmes and item references from since on as channel_schedule (detecting item_id
// nullification on library deletion as well as schedule changes).
func (d *DB) GuideCopyMatches(ctx context.Context, channelID int64, channelPublicID string, since time.Time) (bool, error) {
	var mainCount, mainEnd, mainItems, mainItemSum, mainStartSum, mainEndSum int64
	if err := d.read.QueryRowContext(ctx, `SELECT count(*), ifnull(max(ends_at), 0), count(item_id),
		ifnull(sum(item_id), 0), ifnull(sum(starts_at), 0), ifnull(sum(ends_at), 0)
		FROM channel_schedule WHERE channel_id = ? AND starts_at >= ?`,
		channelID, since.UnixMilli()).Scan(&mainCount, &mainEnd, &mainItems, &mainItemSum, &mainStartSum, &mainEndSum); err != nil {
		return false, err
	}
	var guideCount, guideEnd, guideItems, guideItemSum, guideStartSum, guideEndSum int64
	if err := d.guide.read.QueryRowContext(ctx, `SELECT count(*), ifnull(max(ends_at), 0), count(item_id),
		ifnull(sum(item_id), 0), ifnull(sum(starts_at), 0), ifnull(sum(ends_at), 0)
		FROM programmes WHERE source_id = ? AND guide_key = ? AND starts_at >= ?`,
		LibraryGuideSource, channelPublicID, since.UnixMilli()).Scan(&guideCount, &guideEnd, &guideItems, &guideItemSum, &guideStartSum, &guideEndSum); err != nil {
		return false, err
	}
	return mainCount == guideCount && mainEnd == guideEnd &&
		mainItems == guideItems && mainItemSum == guideItemSum &&
		mainStartSum == guideStartSum && mainEndSum == guideEndSum, nil
}

// GuideStart is the earliest programme held for a source, read through its start index.
// An empty guide returns the zero time.
func (d *DB) GuideStart(ctx context.Context, sourceID int64) (time.Time, error) {
	var start sql.NullInt64
	if err := d.guide.read.QueryRowContext(ctx, `SELECT min(starts_at) FROM programmes WHERE source_id = ?`, sourceID).Scan(&start); err != nil {
		return time.Time{}, err
	}
	if !start.Valid {
		return time.Time{}, nil
	}
	return time.UnixMilli(start.Int64).UTC(), nil
}

const guideProgrammesQuery = `SELECT starts_at, ends_at, programme_key, ifnull(series_key, ''), title, ifnull(episode_title, ''),
		season_number, episode_number, ifnull(summary, ''), ifnull(rating, ''), rating_age, ifnull(flags, 0), ifnull(image_url, ''), ifnull(item_id, 0)
		FROM programmes WHERE source_id = ? AND guide_key = ? AND starts_at > ? AND starts_at < ? AND ends_at > ? ORDER BY starts_at LIMIT ?`

// GuideProgrammes reads one channel's programmes that end after from and start before to.
// It reads the channel's own key range, however large the guide.
func (d *DB) GuideProgrammes(ctx context.Context, sourceID int64, guideKey string, from, to time.Time, limit int) ([]GuideProgramme, error) {
	rows, err := d.guide.read.QueryContext(ctx, guideProgrammesQuery,
		sourceID, guideKey, from.Add(-48*time.Hour).UnixMilli(), to.UnixMilli(), from.UnixMilli(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []GuideProgramme
	for rows.Next() {
		p := GuideProgramme{SourceID: sourceID, GuideKey: guideKey}
		var starts, ends int64
		if err := rows.Scan(&starts, &ends, &p.ProgrammeKey, &p.SeriesKey, &p.Title, &p.EpisodeTitle, &p.Season, &p.Episode, &p.Summary,
			&p.Rating, &p.RatingAge, &p.Flags, &p.ImageURL, &p.ItemID); err != nil {
			return nil, err
		}
		p.StartsAt, p.EndsAt = time.UnixMilli(starts), time.UnixMilli(ends)
		out = append(out, p)
	}
	return out, rows.Err()
}

// ReplaceSourceGuide replaces one source's programmes in bounded transactions via a staging
// table + generation swap so guide.db-wal stays small and g.mu is never held across an
// entire multi-million-row XMLTV parse. If fill fails, the existing guide stays intact.
func (d *DB) ReplaceSourceGuide(ctx context.Context, sourceID int64, fill func(add func(GuideProgramme) error) error) error {
	g := d.guide
	clearStaging := func(c context.Context) error {
		for {
			var deleted int64
			err := func() error {
				g.mu.Lock()
				defer g.mu.Unlock()
				tx, err := g.write.BeginTx(c, nil)
				if err != nil {
					return err
				}
				defer tx.Rollback()
				res, err := tx.ExecContext(c, `DELETE FROM programmes_staging WHERE source_id = ? AND (guide_key, starts_at) IN (
					SELECT guide_key, starts_at FROM programmes_staging WHERE source_id = ? LIMIT ?)`, sourceID, sourceID, guideChunkSize)
				if err != nil {
					return err
				}
				deleted, _ = res.RowsAffected()
				return tx.Commit()
			}()
			if err != nil || deleted < guideChunkSize {
				return err
			}
		}
	}
	if err := clearStaging(ctx); err != nil {
		return err
	}

	batch := make([]GuideProgramme, 0, guideChunkSize)
	flushStage := func() error {
		if len(batch) == 0 {
			return nil
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		tx, err := g.write.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		insert, err := tx.PrepareContext(ctx, `INSERT OR REPLACE INTO programmes_staging (source_id, guide_key, starts_at, ends_at, programme_key, series_key,
			title, episode_title, season_number, episode_number, summary, rating, rating_age, flags, image_url)
			VALUES (?, ?, ?, ?, ?, nullif(?, ''), ?, nullif(?, ''), ?, ?, nullif(?, ''), nullif(?, ''), ?, ?, nullif(?, ''))`)
		if err != nil {
			return err
		}
		defer insert.Close()
		for _, p := range batch {
			if _, err := insert.ExecContext(ctx, sourceID, p.GuideKey, p.StartsAt.UnixMilli(), p.EndsAt.UnixMilli(), p.ProgrammeKey, p.SeriesKey,
				p.Title, p.EpisodeTitle, p.Season, p.Episode, p.Summary, p.Rating, p.RatingAge, p.Flags, p.ImageURL); err != nil {
				return err
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		batch = batch[:0]
		return nil
	}

	err := fill(func(p GuideProgramme) error {
		batch = append(batch, p)
		if len(batch) >= guideChunkSize {
			return flushStage()
		}
		return nil
	})
	if err == nil {
		err = flushStage()
	}
	if err != nil {
		_ = clearStaging(context.WithoutCancel(ctx))
		return err
	}

	newGen := g.gen.Add(1)
	defer func() { _ = clearStaging(context.WithoutCancel(ctx)) }()
	// However this ends, what was read from a half-replaced guide is not kept: chunks already
	// committed stay when a later one fails.
	defer g.gen.Add(1)

	// Promote staged rows into programmes in bounded chunks so WAL stays small and other
	// guide writers (Library Channels, other sources) can interleave cleanly.
	var lastKey string
	var lastStart int64 = -1 << 62
	hasCursor := false
	for {
		var copied int
		var nextKey string
		var nextStart int64
		err := func() error {
			g.mu.Lock()
			defer g.mu.Unlock()
			tx, err := g.write.BeginTx(ctx, nil)
			if err != nil {
				return err
			}
			defer tx.Rollback()
			var query string
			var args []any
			if !hasCursor {
				query = `SELECT guide_key, starts_at, ends_at, programme_key, series_key, title, episode_title,
					season_number, episode_number, summary, rating, rating_age, flags, image_url
					FROM programmes_staging WHERE source_id = ? ORDER BY guide_key, starts_at LIMIT ?`
				args = []any{sourceID, guideChunkSize}
			} else {
				query = `SELECT guide_key, starts_at, ends_at, programme_key, series_key, title, episode_title,
					season_number, episode_number, summary, rating, rating_age, flags, image_url
					FROM programmes_staging WHERE source_id = ? AND (guide_key, starts_at) > (?, ?)
					ORDER BY guide_key, starts_at LIMIT ?`
				args = []any{sourceID, lastKey, lastStart, guideChunkSize}
			}
			rows, err := tx.QueryContext(ctx, query, args...)
			if err != nil {
				return err
			}
			type stagedRow struct {
				guideKey, progKey, title                    string
				startsAt, endsAt                            int64
				seriesKey, epTitle, summary, rating, imgURL sql.NullString
				season, episode, ratingAge, flags           sql.NullInt64
			}
			chunk := make([]stagedRow, 0, guideChunkSize)
			for rows.Next() {
				var r stagedRow
				if err := rows.Scan(&r.guideKey, &r.startsAt, &r.endsAt, &r.progKey, &r.seriesKey, &r.title, &r.epTitle,
					&r.season, &r.episode, &r.summary, &r.rating, &r.ratingAge, &r.flags, &r.imgURL); err != nil {
					rows.Close()
					return err
				}
				chunk = append(chunk, r)
			}
			if err := rows.Err(); err != nil {
				rows.Close()
				return err
			}
			rows.Close()
			if len(chunk) == 0 {
				return nil
			}
			upsert, err := tx.PrepareContext(ctx, `INSERT OR REPLACE INTO programmes (source_id, guide_key, starts_at, ends_at, programme_key, series_key,
				title, episode_title, season_number, episode_number, summary, rating, rating_age, flags, image_url, gen)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			if err != nil {
				return err
			}
			defer upsert.Close()
			for _, r := range chunk {
				if _, err := upsert.ExecContext(ctx, sourceID, r.guideKey, r.startsAt, r.endsAt, r.progKey, r.seriesKey,
					r.title, r.epTitle, r.season, r.episode, r.summary, r.rating, r.ratingAge, r.flags, r.imgURL, newGen); err != nil {
					return err
				}
			}
			copied = len(chunk)
			nextKey, nextStart = chunk[len(chunk)-1].guideKey, chunk[len(chunk)-1].startsAt
			return tx.Commit()
		}()
		if err != nil {
			return err
		}
		if copied == 0 {
			break
		}
		lastKey, lastStart, hasCursor = nextKey, nextStart, true
		if copied < guideChunkSize {
			break
		}
	}

	// Remove stale rows from prior generations in bounded chunks.
	for {
		var deleted int64
		err := func() error {
			g.mu.Lock()
			defer g.mu.Unlock()
			tx, err := g.write.BeginTx(ctx, nil)
			if err != nil {
				return err
			}
			defer tx.Rollback()
			res, err := tx.ExecContext(ctx, `DELETE FROM programmes WHERE source_id = ? AND (guide_key, starts_at) IN (
				SELECT guide_key, starts_at FROM programmes WHERE source_id = ? AND gen <> ? LIMIT ?)`,
				sourceID, sourceID, newGen, guideChunkSize)
			if err != nil {
				return err
			}
			deleted, _ = res.RowsAffected()
			return tx.Commit()
		}()
		if err != nil {
			return err
		}
		if deleted < guideChunkSize {
			break
		}
	}
	return nil
}
