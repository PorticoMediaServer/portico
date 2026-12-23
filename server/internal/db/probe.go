package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/sorttext"
)

// UnprobedFile is a media file whose inside has not been read yet.
type UnprobedFile struct {
	ID         int64
	PathID     int64 // the library folder it is under
	Root       string
	Rel        string
	Size       int64
	ModifiedNS int64
}

// UnprobedFiles returns up to limit media files of a library that have not been read, after
// the given file id. A file that could not be read stays unread and is offered again by the
// next scan, which starts from 0.
func (d *DB) UnprobedFiles(ctx context.Context, libraryID, after int64, limit int) ([]UnprobedFile, error) {
	return d.UnprobedFolderFiles(ctx, libraryID, 0, after, limit)
}

// UnprobedFolderFiles restricts the reading pass to one membership; 0 means every folder. It
// leaves out a file the scan could not read (ProblemUnreadable): reading its tracks now would
// clear the mark that has its names and tags read again.
func (d *DB) UnprobedFolderFiles(ctx context.Context, libraryID, pathID, after int64, limit int) ([]UnprobedFile, error) {
	folder := ""
	args := []any{after, libraryID}
	if pathID != 0 {
		folder = " AND p.id = ?"
		args = append(args, pathID)
	}
	args = append(args, limit)
	rows, err := d.read.QueryContext(ctx, `SELECT f.id, p.id, p.path, d.rel_path, f.name, f.size, f.modified_ns FROM files f
		JOIN directories d ON d.id = f.directory_id JOIN library_paths p ON p.id = d.library_path_id
		WHERE f.probed_at IS NULL AND f.probe_version = 0 AND f.id > ? AND f.role = 1 AND f.missing_since_at IS NULL AND f.problem IS NOT 12 AND p.library_id = ?
		`+folder+` ORDER BY f.probe_version, f.id LIMIT ?`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []UnprobedFile
	for rows.Next() {
		var f UnprobedFile
		var dir, name string
		if err := rows.Scan(&f.ID, &f.PathID, &f.Root, &dir, &name, &f.Size, &f.ModifiedNS); err != nil {
			return nil, err
		}
		f.Rel = path.Join(dir, name)
		out = append(out, f)
	}
	return out, rows.Err()
}

// UnprobedCount is how many media files of a library have not been read: what UnprobedFiles
// would return in all. It reads as many rows as the reading pass is about to, so a scan asks
// once and counts down from it.
func (d *DB) UnprobedCount(ctx context.Context, libraryID int64) (int, error) {
	return d.UnprobedFolderCount(ctx, libraryID, 0)
}

// UnprobedFolderCount counts only that folder's unread files; 0 means every folder.
func (d *DB) UnprobedFolderCount(ctx context.Context, libraryID, pathID int64) (int, error) {
	var n int
	folder := ""
	args := []any{libraryID}
	if pathID != 0 {
		folder = " AND p.id = ?"
		args = append(args, pathID)
	}
	err := d.read.QueryRowContext(ctx, `SELECT count(*) FROM files f
		JOIN directories d ON d.id = f.directory_id JOIN library_paths p ON p.id = d.library_path_id
		WHERE f.probed_at IS NULL AND f.probe_version = 0 AND f.role = 1 AND f.missing_since_at IS NULL AND f.problem IS NOT 12 AND p.library_id = ?`+folder, args...).Scan(&n)
	return n, err
}

// Probe is what reading one file found. With Problem set the file could not be read: it goes
// on the Files skipped list, keeps the title its name gave it and stays unread.
type Probe struct {
	Packets    *Packets
	FileID     int64
	Size       int64 // the file as it was when read; a file that changed since is left for the next scan
	ModifiedNS int64
	Container  string
	DurationMS int64
	Bitrate    int64
	Streams    []Stream
	Chapters   []Marker
	Problem    FileProblem
	// Title is the title written inside the file, or "". It is kept with the file, and names
	// the title only where local details are all there is: see useEmbeddedTitle.
	Title string
}

// StoreProbes writes what a batch of files was found to hold, and brings the versions and
// titles those files play up to date.
func (d *DB) StoreProbes(ctx context.Context, probes []Probe) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		b := newBatchTx(tx)
		defer b.close()
		now := time.Now().UnixMilli()
		for i := range probes {
			if err := storeProbe(b, &probes[i], now); err != nil {
				return err
			}
		}
		return nil
	})
}

func storeProbe(b *batchTx, p *Probe, now int64) error {
	if p.Problem != ProblemNone {
		if err := checkCode("files.problem", fileProblemNames, p.Problem); err != nil {
			return err
		}
		_, err := b.exec(`UPDATE files SET problem = ?,
 probed_at = CASE WHEN lower(substr(name,-5)) = '.strm' THEN ? ELSE probed_at END WHERE id = ? AND size = ? AND modified_ns = ? AND problem IS NOT ?`,
			p.Problem, now, p.FileID, p.Size, p.ModifiedNS, p.Problem)
		return err
	}
	// What the file held before, to tell afterwards whether this reading changed anything.
	before, err := probedFile(b.tx, p.FileID)
	if err != nil {
		return err
	}
	res, err := b.exec(`UPDATE files SET probed_at = ?, container = ?, duration_ms = ?, bitrate = ?, audio_exact = NULL, problem = NULL,
		extra = json_remove(CASE WHEN ? = '' THEN json_remove(ifnull(extra, '{}'), '$.title') ELSE json_set(ifnull(extra, '{}'), '$.title', ?) END, '$.packets')
		WHERE id = ? AND size = ? AND modified_ns = ?`, now, nz(p.Container), nz(p.DurationMS), nz(p.Bitrate), p.Title, p.Title,
		p.FileID, p.Size, p.ModifiedNS)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil
	}
	if p.Packets != nil {
		if _, err := b.exec(`UPDATE files SET extra = json_set(extra, '$.packets', json_object('startUs', ?, 'lengthUs', ?)) WHERE id = ?`,
			p.Packets.StartUS, p.Packets.LengthUS, p.FileID); err != nil {
			return err
		}
	}
	if _, err := b.exec(`DELETE FROM media_streams WHERE file_id = ?`, p.FileID); err != nil {
		return err
	}
	if err := b.insertStreams(p.FileID, p.Streams); err != nil {
		return err
	}
	// Every version this file is part of gets its summary again from its files.
	rows, err := b.tx.Query(`SELECT m.id, m.item_id, i.library_id, p.position, p.start_ms IS NULL AND (SELECT count(*) FROM media_parts o
		WHERE o.media_id = m.id) = 1 FROM media_parts p JOIN media m ON m.id = p.media_id JOIN items i ON i.id = m.item_id WHERE p.file_id = ?`, p.FileID)
	if err != nil {
		return err
	}
	type version struct {
		id, item, library int64
		position          int
		whole             bool
	}
	var versions []version
	for rows.Next() {
		var v version
		if err := rows.Scan(&v.id, &v.item, &v.library, &v.position, &v.whole); err != nil {
			rows.Close()
			return err
		}
		versions = append(versions, v)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	after, err := probedFile(b.tx, p.FileID)
	if err != nil {
		return err
	}
	fileSame := before == after
	facts := streamFacts(p.Streams)
	for _, v := range versions {
		was, err := probedVersion(b.tx, v.id, v.item)
		if err != nil {
			return err
		}
		if v.position == 0 {
			if _, err := b.exec(`UPDATE media SET container = ?, bitrate = ?, width = ?, height = ?, video_codec = ?, audio_codec = ?,
				audio_channels = ?, hdr = ? WHERE id = ?`, nz(p.Container), nz(p.Bitrate), nz(facts.width), nz(facts.height),
				nz(facts.videoCodec), nz(facts.audioCodec), nz(facts.audioChannel), nz(facts.hdr), v.id); err != nil {
				return err
			}
			if err := b.versionsChanged(v.item); err != nil {
				return err
			}
		}
		if _, err := b.exec(`UPDATE media SET duration_ms = (SELECT nullif(sum(CASE WHEN p.end_ms IS NOT NULL THEN p.end_ms - ifnull(p.start_ms, 0)
			ELSE max(ifnull(f.duration_ms, 0) - ifnull(p.start_ms, 0), 0) END), 0) FROM media_parts p JOIN files f ON f.id = p.file_id
			WHERE p.media_id = media.id) WHERE id = ?`, v.id); err != nil {
			return err
		}
		if _, err := b.exec(`UPDATE items SET duration_ms = (SELECT duration_ms FROM media WHERE item_id = items.id ORDER BY position, id LIMIT 1),
			updated_at = ? WHERE id = ?`, now, v.item); err != nil {
			return err
		}
		if v.whole {
			// Chapters written in a file are those of a version that is the whole file.
			if _, err := b.exec(`DELETE FROM media_markers WHERE media_id = ? AND source = ?`, v.id, MarkerFromFile); err != nil {
				return err
			}
			for _, chapter := range p.Chapters {
				chapter.Kind, chapter.Source = MarkerChapter, MarkerFromFile
				if err := b.insertMarker(v.id, chapter); err != nil {
					return err
				}
			}
		}
		if v.whole {
			if err := useEmbeddedTitle(b, v.item, now); err != nil {
				return err
			}
		}
		// A file read again and found as it was (Scan all files does this to a whole library)
		// changes nothing anyone can see, so nothing is announced: the apps and the search
		// index are not sent to read every title again.
		is, err := probedVersion(b.tx, v.id, v.item)
		if err != nil {
			return err
		}
		if fileSame && was == is {
			continue
		}
		if err := appendChange(b.tx, Change{At: now, Topic: TopicItem, Op: OpUpdated, RefID: v.item, LibraryID: v.library}); err != nil {
			return err
		}
	}
	return nil
}

// probedFile is what reading a file writes about the file itself, as text to compare: its
// own facts and its tracks, in track order. When it was read is left out.
func probedFile(tx *sql.Tx, fileID int64) (string, error) {
	file, err := rowsText(tx, []string{"probed_at"}, `SELECT * FROM files WHERE id = ?`, fileID)
	if err != nil {
		return "", err
	}
	streams, err := rowsText(tx, nil, `SELECT * FROM media_streams WHERE file_id = ? ORDER BY stream_index`, fileID)
	return file + streams, err
}

// probedVersion is what reading a file can change in a version it is part of and in the
// version's title, as text to compare: the version, its chapters and the title's own row.
func probedVersion(tx *sql.Tx, mediaID, itemID int64) (string, error) {
	version, err := rowsText(tx, nil, `SELECT * FROM media WHERE id = ?`, mediaID)
	if err != nil {
		return "", err
	}
	chapters, err := rowsText(tx, []string{"id"}, `SELECT * FROM media_markers WHERE media_id = ? AND source = ? ORDER BY id`, mediaID, MarkerFromFile)
	if err != nil {
		return "", err
	}
	title, err := rowsText(tx, []string{"updated_at"}, `SELECT * FROM items WHERE id = ?`, itemID)
	return version + chapters + title, err
}

// rowsText is the rows a query gives, written out column by column without the columns
// named: enough to say whether two readings of the same rows differ.
func rowsText(tx *sql.Tx, without []string, query string, args ...any) (string, error) {
	rows, err := tx.Query(query, args...)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return "", err
	}
	values, into := make([]any, len(columns)), make([]any, len(columns))
	for n := range values {
		into[n] = &values[n]
	}
	var out strings.Builder
	for rows.Next() {
		if err := rows.Scan(into...); err != nil {
			return "", err
		}
		for n, column := range columns {
			if !slices.Contains(without, column) {
				fmt.Fprintf(&out, "%T %v\x1f", values[n], values[n])
			}
		}
		out.WriteByte('\n')
	}
	return out.String(), rows.Err()
}

// providerLocal is the metadata provider of a library that uses local metadata only.
const providerLocal = "local"

// useEmbeddedTitle names a film or an episode by the title written inside its file, where
// local details are all there is to go on: in a library that uses local metadata only, or
// for a title a provider was asked about and did not match. It never replaces a provider's
// title (a matched title is left alone), a title an NFO file gave or a person typed, or a
// locked one. A title that has not been looked up yet keeps the name its file name gave it,
// because that is what it is looked up by. The file is the title's first version, and the
// only title that file plays.
func useEmbeddedTitle(b *batchTx, itemID, now int64) error {
	var title, language string
	err := b.queryRow(`SELECT ifnull(json_extract(f.extra, '$.title'), ''), ifnull(l.language, '') FROM items i JOIN libraries l ON l.id = i.library_id
		JOIN media m ON m.id = (SELECT id FROM media WHERE item_id = i.id ORDER BY position, id LIMIT 1)
		JOIN media_parts p ON p.media_id = m.id AND p.position = 0 JOIN files f ON f.id = p.file_id
		WHERE i.id = ? AND i.kind IN (?, ?) AND i.match_state IN (?, ?, ?)
		AND (ifnull(l.metadata_provider, '') = ? OR i.refreshed_at IS NOT NULL)
		AND json_extract(ifnull(i.local_fields, '{}'), '$.title') IS NULL
		AND NOT EXISTS (SELECT 1 FROM json_each(ifnull(i.locked_fields, '[]')) WHERE value = 'title')
		AND (SELECT count(*) FROM media_parts o WHERE o.file_id = f.id) = 1`,
		itemID, KindMovie, KindEpisode, MatchNone, MatchNeedsAttention, MatchKept, providerLocal).Scan(&title, &language)
	if errors.Is(err, sql.ErrNoRows) || title == "" {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = b.exec(`UPDATE items SET title = ?, sort_title = ?, updated_at = ? WHERE id = ? AND title <> ?`,
		title, sorttext.Key(title, "", language), now, itemID, title)
	return err
}

// EmbeddedTitleFile answers the path, inside its library folder, of the file a title's first
// version starts with, when the title shown is the one written inside that file: no provider
// matched the title, no person typed or locked it, and it is the file's own. Such a title is
// looked up by the name the file's name gives instead. A title an NFO file, a person or a
// provider gave, or one with no file, is ErrNotFound: it is looked up by the title it has.
func (d *DB) EmbeddedTitleFile(ctx context.Context, itemID int64) (string, error) {
	var rel string
	err := d.read.QueryRowContext(ctx, `SELECT CASE WHEN dir.rel_path = '' THEN f.name ELSE dir.rel_path || '/' || f.name END
		FROM items i JOIN media m ON m.id = (SELECT id FROM media WHERE item_id = i.id ORDER BY position, id LIMIT 1)
		JOIN media_parts p ON p.media_id = m.id AND p.position = 0 JOIN files f ON f.id = p.file_id
		JOIN directories dir ON dir.id = f.directory_id
		WHERE i.id = ? AND i.match_state IN (?, ?) AND json_extract(f.extra, '$.title') = i.title
		AND json_extract(ifnull(i.local_fields, '{}'), '$.title') IS NULL
		AND NOT EXISTS (SELECT 1 FROM json_each(ifnull(i.locked_fields, '[]')) WHERE value = 'title')`,
		itemID, MatchNone, MatchNeedsAttention).Scan(&rel)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return rel, err
}

// streamFacts is the part of a version's summary that comes from its first file's tracks.
func streamFacts(streams []Stream) versionFacts {
	var facts versionFacts
	var audio *Stream
	for s := range streams {
		stream := &streams[s]
		switch {
		case stream.Kind == StreamVideo && facts.videoCodec == "":
			facts.videoCodec, facts.width, facts.height, facts.hdr = stream.Codec, stream.Width, stream.Height, stream.HDR
		case stream.Kind == StreamAudio && (audio == nil || stream.Default && !audio.Default):
			audio = stream
		}
	}
	if audio != nil {
		facts.audioCodec, facts.audioChannel = audio.Codec, audio.Channels
	}
	return facts
}

// ForgetProbes marks every media file of a library as not read, so the next scan reads each
// again, changed or not: Scan all files. What was read before stays until it is replaced.
func (d *DB) ForgetProbes(ctx context.Context, libraryID int64) error {
	return d.ForgetFolderProbes(ctx, libraryID, 0)
}

// forgetProbesStep and forgetProbesEnd are one step of ForgetFolderProbes, with the condition
// on the folder between them.
const (
	forgetProbesStep = `UPDATE files SET probed_at = NULL WHERE id IN (SELECT f.id FROM files f
		CROSS JOIN directories d ON d.id = f.directory_id CROSS JOIN library_paths p ON p.id = d.library_path_id
		WHERE f.id > ? AND p.library_id = ? AND f.role = 1 AND f.probed_at IS NOT NULL`
	forgetProbesEnd = ` ORDER BY f.id LIMIT 500) RETURNING id`
)

// ForgetFolderProbes leaves the other folders' measurements intact; 0 means the whole library.
// It works through the files in id order, 500 at a time, and each step starts after the last
// file the step before reached, so a step never reads again what an earlier one cleared.
func (d *DB) ForgetFolderProbes(ctx context.Context, libraryID, pathID int64) error {
	folder := ""
	if pathID != 0 {
		folder = " AND p.id = " + itoa(pathID)
	}
	var after int64
	for {
		n := 0
		err := d.write(ctx, Background, func(tx *sql.Tx) error {
			ids, err := queryInts(tx, forgetProbesStep+folder+forgetProbesEnd, after, libraryID)
			if err != nil {
				return err
			}
			if n = len(ids); n > 0 {
				after = slices.Max(ids)
			}
			return nil
		})
		if err != nil || n == 0 {
			return err
		}
	}
}

// Packets is the sound packet clock, retained in files.extra without a schema change.
// LengthUS zero means the format could not be measured.
type Packets struct {
	StartUS  int64 `json:"startUs"`
	LengthUS int64 `json:"lengthUs"`
}

// RereadAudioWithoutPackets upgrades local audiobook files on their next scan.
// Remote probes are retained: only Scan all files may request that reread.
// A completed measurement, even an unsupported one, is not repeated until the file changes.
func (d *DB) RereadAudioWithoutPackets(ctx context.Context, libraryID int64) error {
	return d.RereadFolderAudioWithoutPackets(ctx, libraryID, 0)
}

// RereadFolderAudioWithoutPackets upgrades only this membership; 0 means every local folder.
func (d *DB) RereadFolderAudioWithoutPackets(ctx context.Context, libraryID, pathID int64) error {
	folder := ""
	args := []any{libraryID}
	if pathID != 0 {
		folder = " AND p.id = ?"
		args = append(args, pathID)
	}
	args = append(args, StreamAudio, StreamVideo)
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE files SET probed_at = NULL WHERE probed_at IS NOT NULL
   AND json_extract(extra, '$.packets') IS NULL AND missing_since_at IS NULL AND role = 1 AND lower(substr(name,-5)) != '.strm'
   AND directory_id IN (SELECT d.id FROM directories d JOIN library_paths p ON p.id = d.library_path_id WHERE p.library_id = ? AND p.remote_source_id IS NULL`+folder+`)
   AND EXISTS (SELECT 1 FROM media_streams s WHERE s.file_id = files.id AND s.kind = ?)
   AND NOT EXISTS (SELECT 1 FROM media_streams s WHERE s.file_id = files.id AND s.kind = ?)`, args...)
		return err
	})
}
