package db

import (
	"context"
	"database/sql"
	"slices"
)

// SegmentCounts are a library's or a title's files by state. Measured are those of Pending that
// only wait for their show to be compared.
type SegmentCounts struct{ Pending, Complete, Failed, Unsupported, Measured int }
type SegmentMarkerCounts struct{ Automatic, Suggested, Approved, Dismissed int }

const segmentSourceKey = `cast(f.id AS TEXT)||':'||f.size||':'||f.modified_ns||':'||ifnull(mp.start_ms,0)||':'||ifnull(mp.end_ms,0)
 ||':'||(SELECT count(*) FROM media_parts WHERE media_id=m.id)||':'||ifnull(m.duration_ms,0)||':'||ifnull(m.hdr,'')`

const segmentFileCounts = `SELECT
 count(*) FILTER(WHERE ?<>'off' AND (a.media_id IS NULL OR a.state='measured' OR a.mode<>? OR a.source_key<>` + segmentSourceKey + `)),
 count(*) FILTER(WHERE a.state='complete' AND a.mode=? AND a.source_key=` + segmentSourceKey + `),
 count(*) FILTER(WHERE a.state='failed' AND a.mode=? AND a.source_key=` + segmentSourceKey + `),
 count(*) FILTER(WHERE a.state='unsupported' AND a.mode=? AND a.source_key=` + segmentSourceKey + `),
 count(*) FILTER(WHERE a.state='measured' AND a.mode=? AND a.source_key=` + segmentSourceKey + `)`
const segmentCountedFiles = ` WHERE i.kind IN (?,?) AND i.missing_since_at IS NULL AND f.missing_since_at IS NULL AND l.public_id=?`

const segmentMarkerCounts = `SELECT count(*) FILTER(WHERE k.source=? AND k.dismissed=0),
 count(*) FILTER(WHERE k.source=? AND k.dismissed=0),count(*) FILTER(WHERE k.source=? AND k.dismissed=0),
 count(*) FILTER(WHERE k.dismissed=1)`
const segmentCountedMarkers = ` WHERE l.public_id=? AND k.kind<>?`

// The counts of a whole library, and those of one title, which are read as segmentTitleSQL is.
// The markers' index is named for the reason segmentLookedUp gives.
const segmentLibraryFileCounts = segmentFileCounts + segmentJoins + segmentCountedFiles
const segmentLibraryMarkerCounts = segmentMarkerCounts + ` FROM media_markers k JOIN media m ON m.id=k.media_id
 JOIN items i ON i.id=m.item_id JOIN libraries l ON l.id=i.library_id` + segmentCountedMarkers

var segmentTitleFileCounts = segmentLookedUp(segmentFileCounts + segmentTitleJoins + segmentCountedFiles)

const segmentTitleMarkerCounts = segmentMarkerCounts + segmentTitleItems +
	` CROSS JOIN media_markers k INDEXED BY media_markers_media ON k.media_id=m.id` + segmentCountedMarkers

func (d *DB) SegmentCounts(ctx context.Context, library, title, mode string) (SegmentCounts, SegmentMarkerCounts, error) {
	var c SegmentCounts
	var markers SegmentMarkerCounts
	fileCounts, markerCounts, top := segmentLibraryFileCounts, segmentLibraryMarkerCounts, []any(nil)
	if title != "" {
		fileCounts, markerCounts, top = segmentTitleFileCounts, segmentTitleMarkerCounts, []any{title, title}
	}
	args := slices.Concat([]any{mode, mode, mode, mode, mode, mode}, top, []any{KindMovie, KindEpisode, library})
	err := d.read.QueryRowContext(ctx, fileCounts, args...).Scan(&c.Pending, &c.Complete, &c.Failed, &c.Unsupported, &c.Measured)
	if err != nil {
		return c, markers, err
	}
	args = slices.Concat([]any{MarkerConfirmed, MarkerFromAnalysis, MarkerFromPerson}, top, []any{library, MarkerChapter})
	err = d.read.QueryRowContext(ctx, markerCounts, args...).
		Scan(&markers.Automatic, &markers.Suggested, &markers.Approved, &markers.Dismissed)
	return c, markers, err
}

func (d *DB) SegmentFailures(ctx context.Context, library string) ([]SegmentEntry, error) {
	return d.segmentEntries(ctx, ` AND l.public_id=? AND a.state IN ('failed','unsupported') ORDER BY a.updated_at DESC LIMIT 32`, library)
}

func (d *DB) SegmentChapters(ctx context.Context, media int64) ([]Marker, error) {
	tx, err := d.read.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	return queryAll(ctx, tx, `SELECT kind,source,start_ms,end_ms,ifnull(title,'') FROM media_markers WHERE media_id=? AND kind=? ORDER BY start_ms`,
		[]any{media, MarkerChapter}, func(m *Marker) []any { return []any{&m.Kind, &m.Source, &m.StartMS, &m.EndMS, &m.Title} })
}

// SegmentPendingEntries are the versions with no measurement in this mode, a page at a time. One
// that is measured and waits for its show to be compared is not among them.
func (d *DB) SegmentPendingEntries(ctx context.Context, library, mode string, after int64) ([]SegmentEntry, error) {
	return d.segmentWalk(ctx, ` AND l.public_id=? AND m.id>? AND (a.media_id IS NULL OR a.mode<>? OR a.source_key<>`+segmentSourceKey+`)
 ORDER BY m.id LIMIT 25`, library, after, mode)
}

// SegmentShowsToCompare are the shows with episodes that were measured and never compared: what
// a run that was cut short left.
func (d *DB) SegmentShowsToCompare(ctx context.Context, library, mode string) ([]string, error) {
	tx, err := d.read.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	return queryAll(ctx, tx, `SELECT DISTINCT `+segmentTop+segmentJoins+`
 WHERE l.public_id=? AND i.kind=? AND i.missing_since_at IS NULL AND f.missing_since_at IS NULL
 AND a.mode=? AND a.state='measured' AND a.source_key=`+segmentSourceKey+` ORDER BY 1`,
		[]any{library, KindEpisode, mode}, func(id *string) []any { return []any{id} })
}

// FinishSegmentShow makes a show's measured episodes complete, once all of them have been
// compared, and says how many there were.
func (d *DB) FinishSegmentShow(ctx context.Context, show, mode string) (int64, error) {
	var n int64
	err := d.write(ctx, Background, func(tx *sql.Tx) error {
		res, err := tx.Exec(`UPDATE segment_analysis SET state='complete' WHERE mode=?2 AND state='measured' AND media_id IN (
 SELECT m.id FROM media m WHERE m.item_id IN (SELECT id FROM items WHERE root_id=(SELECT id FROM items WHERE public_id=?1)
 UNION ALL SELECT id FROM items WHERE public_id=?1))`, show, mode)
		if err == nil {
			n, err = res.RowsAffected()
		}
		return err
	})
	return n, err
}
