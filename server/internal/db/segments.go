package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// SegmentEntry is a measured version and the source snapshot it was read from.
type SegmentEntry struct {
	VersionID, VersionName                                                  string
	MediaID, FileID, Size, ModifiedNS, DurationMS, StartMS, EndMS, RemoteID int64
	ItemID, Title, Kind, TopID, TopTitle, LibraryID, Root, Relative         string
	Season, Number, Parts                                                   int
	Video, Audio                                                            bool
	Width, Height                                                           int
	HDR, Mode, State, Problem, SourceKey                                    string
	Evidence                                                                []byte
	Revision, UpdatedAt                                                     int64
}

func (e SegmentEntry) Key() string {
	return fmt.Sprintf("%d:%d:%d:%d:%d:%d:%d:%s", e.FileID, e.Size, e.ModifiedNS, e.StartMS, e.EndMS, e.Parts, e.DurationMS, e.HDR)
}
func (e SegmentEntry) Path() string { return filepath.Join(e.Root, filepath.FromSlash(e.Relative)) }

const segmentJoins = ` FROM media m JOIN items i ON i.id=m.item_id JOIN libraries l ON l.id=i.library_id
 LEFT JOIN items p ON p.id=i.parent_id LEFT JOIN items g ON g.id=p.parent_id
 JOIN media_parts mp ON mp.media_id=m.id AND mp.position=0 JOIN files f ON f.id=mp.file_id
 JOIN directories dir ON dir.id=f.directory_id JOIN library_paths lp ON lp.id=dir.library_path_id
 LEFT JOIN segment_analysis a ON a.media_id=m.id `
const segmentTop = `coalesce(g.public_id,p.public_id,i.public_id)`

// segmentWalkJoins are segmentJoins for a walk through a whole library a page at a time, by
// version id: CROSS JOIN makes SQLite read versions in id order from the cursor and stop at
// the page's end. Joined as segmentJoins are, it would read and sort every title of the
// library for every page, so a walk over 180,000 episodes cost half an hour of a processor.
var segmentWalkJoins = strings.Replace(segmentJoins, " JOIN items i ON", " CROSS JOIN items i ON", 1)

// segmentTitleItems are a title's versions, read from the title itself: everything under a show,
// or the one item that is a title of its own. It takes the title's public id twice. The two
// halves never share an item, and a season's or an episode's id finds nothing, as it does with
// segmentTop. Filtered by segmentTop instead, one title cost a read of the whole library.
// CROSS JOIN fixes the order the tables are read in, whatever the planner's statistics say.
const segmentTitleItems = ` FROM (SELECT id FROM items WHERE root_id=(SELECT id FROM items WHERE public_id=?)
 UNION ALL SELECT id FROM items WHERE public_id=? AND parent_id IS NULL AND root_id IS NULL) t
 CROSS JOIN items i ON i.id=t.id CROSS JOIN libraries l ON l.id=i.library_id CROSS JOIN media m ON m.item_id=i.id`

// segmentTitleJoins are segmentJoins for one title, without segment_analysis (segmentLookedUp).
const segmentTitleJoins = segmentTitleItems + `
 LEFT JOIN items p ON p.id=i.parent_id LEFT JOIN items g ON g.id=p.parent_id
 CROSS JOIN media_parts mp ON mp.media_id=m.id AND mp.position=0 CROSS JOIN files f ON f.id=mp.file_id
 CROSS JOIN directories dir ON dir.id=f.directory_id CROSS JOIN library_paths lp ON lp.id=dir.library_path_id `

var segmentAnalysisColumn = regexp.MustCompile(`\ba\.(\w+)`)

// segmentLookedUp makes a statement read each column of segment_analysis by the version's id,
// NULL where it has none, instead of joining the table. Statistics taken when a library's first
// pass had measured a file or two say the table has a row or two, and SQLite then reads all of
// it for every version it is joined to. A lookup in one table by its key is never planned so.
func segmentLookedUp(statement string) string {
	return segmentAnalysisColumn.ReplaceAllString(statement, `(SELECT $1 FROM segment_analysis WHERE media_id=m.id)`)
}

// The + keeps SQLite from splitting the statement into one for each half of segmentTitleItems.
var segmentTitleSQL = segmentLookedUp(segmentSQL(segmentTitleJoins, ` AND l.public_id=? AND m.id>? ORDER BY +m.id LIMIT ?`))

var segmentNeighboursSQL = segmentLookedUp(segmentSQL(segmentTitleJoins, ` AND i.id<>(SELECT item_id FROM media WHERE id=?)
 AND a.mode=? AND a.state IN ('complete','measured')
 ORDER BY CASE WHEN ifnull(p.index_number,-1)=? THEN 0 ELSE 1 END,abs(ifnull(i.index_number,0)-?),m.id LIMIT 8`))

// SegmentEntries pages by version ID, also when one show contains many episodes.
func (d *DB) SegmentEntries(ctx context.Context, library, title string, after int64, limit int) ([]SegmentEntry, error) {
	if limit < 1 || limit > 4096 {
		return nil, ErrInvalid
	}
	if title == "" {
		return d.segmentWalk(ctx, ` AND l.public_id=? AND m.id>? ORDER BY m.id LIMIT ?`, library, after, limit)
	}
	return d.segmentRows(ctx, segmentTitleSQL, KindMovie, KindSeason, title, title, KindMovie, KindEpisode, library, after, limit)
}

func (d *DB) SegmentNeighbours(ctx context.Context, e SegmentEntry, mode string) ([]SegmentEntry, error) {
	return d.segmentRows(ctx, segmentNeighboursSQL, KindMovie, KindSeason, e.TopID, e.TopID, KindMovie, KindEpisode,
		e.MediaID, mode, e.Season, e.Number)
}

func (d *DB) segmentEntries(ctx context.Context, where string, args ...any) ([]SegmentEntry, error) {
	return d.segmentQuery(ctx, segmentJoins, where, args...)
}

// segmentWalk is segmentEntries for a walk through a library by version id (segmentWalkJoins).
func (d *DB) segmentWalk(ctx context.Context, where string, args ...any) ([]SegmentEntry, error) {
	return d.segmentQuery(ctx, segmentWalkJoins, where, args...)
}

func (d *DB) segmentQuery(ctx context.Context, joins, where string, args ...any) ([]SegmentEntry, error) {
	return d.segmentRows(ctx, segmentSQL(joins, where), append([]any{KindMovie, KindSeason, KindMovie, KindEpisode}, args...)...)
}

func (d *DB) segmentRows(ctx context.Context, statement string, args ...any) ([]SegmentEntry, error) {
	tx, err := d.read.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	return queryAll(ctx, tx, statement, args, func(e *SegmentEntry) []any {
		return []any{&e.MediaID, &e.FileID, &e.Size, &e.ModifiedNS, &e.DurationMS, &e.StartMS, &e.EndMS, &e.RemoteID, &e.ItemID, &e.Title, &e.Kind,
			&e.TopID, &e.TopTitle, &e.LibraryID, &e.Root, &e.Relative, &e.Season, &e.Number, &e.Parts, &e.Video, &e.Audio, &e.Width, &e.Height, &e.HDR,
			&e.Mode, &e.State, &e.Problem, &e.SourceKey, &e.Evidence, &e.Revision, &e.UpdatedAt, &e.VersionID, &e.VersionName}
	})
}

// SegmentParts is a version's files in order, each as the version's entry with that file in
// place of its first (folder, place, size, age, source) and its own length, for measuring a
// version made of several files as one title.
func (d *DB) SegmentParts(ctx context.Context, e SegmentEntry) ([]SegmentEntry, error) {
	tx, err := d.read.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	return queryAll(ctx, tx, `SELECT f.id,f.size,f.modified_ns,ifnull(f.duration_ms,0),ifnull(lp.remote_source_id,0),lp.path,
 dir.rel_path || CASE WHEN dir.rel_path='' THEN '' ELSE '/' END || f.name FROM media_parts mp JOIN files f ON f.id=mp.file_id
 JOIN directories dir ON dir.id=f.directory_id JOIN library_paths lp ON lp.id=dir.library_path_id
 WHERE mp.media_id=? AND f.missing_since_at IS NULL ORDER BY mp.position`, []any{e.MediaID}, func(part *SegmentEntry) []any {
		*part = e
		return []any{&part.FileID, &part.Size, &part.ModifiedNS, &part.DurationMS, &part.RemoteID, &part.Root, &part.Relative}
	})
}

// SegmentMarker includes the owner's decision, including a dismissal hidden from viewers.
type SegmentMarker struct {
	ID             int64
	Kind           MarkerKind
	Source         MarkerSource
	StartMS, EndMS int64
	Title          string
	Dismissed      bool
	Confidence     float64
	Provenance     string
}

func (d *DB) SegmentMarkers(ctx context.Context, media int64) ([]SegmentMarker, error) {
	tx, err := d.read.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	return queryAll(ctx, tx, `SELECT id,kind,source,start_ms,end_ms,ifnull(title,''),dismissed,confidence,provenance
 FROM media_markers WHERE media_id=? AND kind<>? ORDER BY start_ms,id`, []any{media, MarkerChapter}, func(m *SegmentMarker) []any {
		return []any{&m.ID, &m.Kind, &m.Source, &m.StartMS, &m.EndMS, &m.Title, &m.Dismissed, &m.Confidence, &m.Provenance}
	})
}

// SaveSegmentAnalysis replaces only automatic markers; an owner decision for a
// kind wins over every new detection of that kind, even after Detect again.
func (d *DB) SaveSegmentAnalysis(ctx context.Context, e SegmentEntry, mode, state, problem string, evidence json.RawMessage, markers []SegmentMarker) error {
	return d.saveSegments(ctx, e, mode, state, problem, evidence, markers, false)
}

// SegmentMeasured is the state of an episode that was measured and not yet compared with the
// rest of its show. It is still pending: its show is compared before it is complete.
const SegmentMeasured = "measured"

// SaveSegmentComparison stores the markers a comparison with the rest of the show gave an
// episode. Its state stays what it was until the whole show is done (FinishSegmentShow).
func (d *DB) SaveSegmentComparison(ctx context.Context, e SegmentEntry, mode string, evidence json.RawMessage, markers []SegmentMarker) error {
	return d.saveSegments(ctx, e, mode, e.State, "", evidence, markers, true)
}

func (d *DB) saveSegments(ctx context.Context, e SegmentEntry, mode, state, problem string, evidence json.RawMessage, markers []SegmentMarker, comparison bool) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		if comparison {
			var key, measuredMode string
			if err := tx.QueryRow(`SELECT source_key,mode FROM segment_analysis WHERE media_id=?`, e.MediaID).Scan(&key, &measuredMode); err != nil {
				return err
			}
			if key != e.Key() || measuredMode != mode {
				return nil
			}
		}

		current, err := segmentCurrentKey(tx, e)
		if err == sql.ErrNoRows {
			return nil
		}
		if err != nil {
			return err
		}
		if current != e.Key() {
			return nil
		}

		_, err = tx.Exec(`INSERT INTO segment_analysis(media_id,source_key,mode,state,problem,evidence,updated_at) VALUES(?,?,?,?,?,?,?)
 ON CONFLICT(media_id) DO UPDATE SET source_key=excluded.source_key,mode=excluded.mode,state=excluded.state,
 problem=excluded.problem,evidence=excluded.evidence,revision=revision+1,updated_at=excluded.updated_at`,
			e.MediaID, e.Key(), mode, state, problem, string(evidence), time.Now().UnixMilli())
		if err != nil {
			return err
		}
		if state != "complete" && state != SegmentMeasured {
			return nil
		}
		if _, err = tx.Exec(`DELETE FROM media_markers WHERE media_id=? AND source IN (?,?)`, e.MediaID, MarkerFromAnalysis, MarkerConfirmed); err != nil {
			return err
		}
		for _, m := range markers {
			_, err = tx.Exec(`INSERT INTO media_markers(media_id,kind,source,start_ms,end_ms,title,confidence,provenance)
 SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM media_markers WHERE media_id=? AND kind=? AND source=?)`,
				e.MediaID, m.Kind, m.Source, m.StartMS, m.EndMS, m.Title, m.Confidence, m.Provenance, e.MediaID, m.Kind, MarkerFromPerson)
			if err != nil {
				return err
			}
		}
		return nil
	})
}

func segmentCurrentKey(tx *sql.Tx, e SegmentEntry) (string, error) {
	var key string
	err := tx.QueryRow(`SELECT `+segmentSourceKey+` FROM media m JOIN media_parts mp ON mp.media_id=m.id AND mp.position=0
 JOIN files f ON f.id=mp.file_id WHERE m.id=? AND m.item_id=(SELECT id FROM items WHERE public_id=?)
 AND f.missing_since_at IS NULL`, e.MediaID, e.ItemID).Scan(&key)
	return key, err
}

// segmentSQL is the one reading of versions for analysis, previews and episode pictures.
func segmentSQL(joins, where string) string {
	return `SELECT m.id,f.id,f.size,f.modified_ns,ifnull(m.duration_ms,0),ifnull(mp.start_ms,0),ifnull(mp.end_ms,0),
 ifnull(lp.remote_source_id,0),i.public_id,i.title,CASE WHEN i.kind=? THEN 'movie' ELSE 'episode' END,` + segmentTop + `,
 coalesce(g.title,p.title,i.title),l.public_id,lp.path,dir.rel_path || CASE WHEN dir.rel_path='' THEN '' ELSE '/' END || f.name,
 CASE WHEN p.kind=? THEN ifnull(p.index_number,-1) ELSE -1 END,ifnull(i.index_number,0),
 (SELECT count(*) FROM media_parts WHERE media_id=m.id),m.video_codec IS NOT NULL,m.audio_codec IS NOT NULL,
 ifnull(m.width,0),ifnull(m.height,0),ifnull(m.hdr,''),ifnull(a.mode,''),ifnull(a.state,'pending'),ifnull(a.problem,''),
 ifnull(a.source_key,''),a.evidence,ifnull(a.revision,0),ifnull(a.updated_at,0),m.public_id,ifnull(m.name,'')` + joins + `
 WHERE i.kind IN (?,?) AND i.missing_since_at IS NULL AND f.missing_since_at IS NULL` + where
}
