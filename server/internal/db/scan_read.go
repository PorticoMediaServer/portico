package db

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path"
	"time"
)

// StoredFile is what the last scan knew about one file of a folder.
type StoredFile struct {
	ID         int64
	Role       FileRole
	Size       int64
	ModifiedNS int64
	Missing    bool
	Problem    FileProblem
}

// StoredFolder is what the last scan knew about a folder: its files by name and the folders
// directly inside it. Known is false for a folder no scan has stored.
type StoredFolder struct {
	Known      bool
	ModifiedNS int64
	Files      map[string]StoredFile
	Folders    []string // paths relative to the library path
}

// Folder reads what is stored about one folder, for a scan to compare with what is there now.
func (d *DB) Folder(ctx context.Context, pathID int64, rel string) (StoredFolder, error) {
	out := StoredFolder{Files: map[string]StoredFile{}}
	var id int64
	err := d.read.QueryRowContext(ctx, `SELECT id, modified_ns FROM directories WHERE library_path_id = ? AND rel_path = ?`, pathID, rel).Scan(&id, &out.ModifiedNS)
	if errors.Is(err, sql.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	out.Known = true
	rows, err := d.read.QueryContext(ctx, `SELECT name, id, role, size, modified_ns, missing_since_at IS NOT NULL, ifnull(problem, 0)
		FROM files WHERE directory_id = ?`, id)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var name string
		var f StoredFile
		if err := rows.Scan(&name, &f.ID, &f.Role, &f.Size, &f.ModifiedNS, &f.Missing, &f.Problem); err != nil {
			rows.Close()
			return out, err
		}
		out.Files[name] = f
	}
	if err := rows.Close(); err != nil {
		return out, err
	}
	rows, err = d.read.QueryContext(ctx, `SELECT rel_path FROM directories WHERE parent_id = ?`, id)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var folder string
		if err := rows.Scan(&folder); err != nil {
			return out, err
		}
		out.Folders = append(out.Folders, folder)
	}
	return out, rows.Err()
}

// FilePlace is a stored file and where it was last seen.
type FilePlace struct {
	ID      int64
	PathID  int64
	Root    string // the library path
	Rel     string // the file's path under it
	Missing bool
}

// FileStamp is a file's size and modified time, which together say "most likely the same file".
type FileStamp struct{ Size, ModifiedNS int64 }

// sameFilesStep is how many stamps one read looks up.
const sameFilesStep = 500

// SameFiles returns, for each size and modified time given, the stored media files of a
// library with exactly that size and time: the candidates for "this new file is that one,
// moved". A scan asks once for all the new files of a folder. Each stamp gets at most three;
// more than one that could have moved is too many to tell apart.
func (d *DB) SameFiles(ctx context.Context, libraryID int64, stamps []FileStamp) (map[FileStamp][]FilePlace, error) {
	out := map[FileStamp][]FilePlace{}
	var unique [][2]int64
	for _, stamp := range stamps {
		if _, seen := out[stamp]; !seen {
			out[stamp] = nil
			unique = append(unique, [2]int64{stamp.Size, stamp.ModifiedNS})
		}
	}
	for start := 0; start < len(unique); start += sameFilesStep {
		raw, _ := json.Marshal(unique[start:min(len(unique), start+sameFilesStep)])
		if err := d.sameFiles(ctx, libraryID, string(raw), out); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (d *DB) sameFiles(ctx context.Context, libraryID int64, stamps string, out map[FileStamp][]FilePlace) error {
	rows, err := d.read.QueryContext(ctx, `SELECT f.size, f.modified_ns, f.id, p.id, p.path, d.rel_path, f.name, f.missing_since_at IS NOT NULL
		FROM json_each(@stamps) j
		CROSS JOIN files f ON f.id IN (SELECT s.id FROM files s INDEXED BY files_same
			CROSS JOIN directories sd ON sd.id = s.directory_id CROSS JOIN library_paths sp ON sp.id = sd.library_path_id
			WHERE s.size = j.value ->> 0 AND s.modified_ns = j.value ->> 1 AND s.role = 1 AND sp.library_id = @library LIMIT 3)
		CROSS JOIN directories d ON d.id = f.directory_id CROSS JOIN library_paths p ON p.id = d.library_path_id`,
		sql.Named("stamps", stamps), sql.Named("library", libraryID))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var stamp FileStamp
		var f FilePlace
		var dir, name string
		if err := rows.Scan(&stamp.Size, &stamp.ModifiedNS, &f.ID, &f.PathID, &f.Root, &dir, &name, &f.Missing); err != nil {
			return err
		}
		f.Rel = path.Join(dir, name)
		out[stamp] = append(out[stamp], f)
	}
	return rows.Err()
}

// HasMediaFiles reports whether a library has any media file stored. A scan of a library
// that has none has nothing a new file could have moved from.
func (d *DB) HasMediaFiles(ctx context.Context, libraryID int64) (bool, error) {
	var has bool
	err := d.read.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM library_paths p
		CROSS JOIN directories d ON d.library_path_id = p.id CROSS JOIN files f ON f.directory_id = d.id
		WHERE p.library_id = ? AND f.role = 1)`, libraryID).Scan(&has)
	return has, err
}

// FilesUnder counts the files stored under a library path that are not missing. A path that
// had files and now lists as empty is treated as not mounted, and nothing is marked missing.
func (d *DB) FilesUnder(ctx context.Context, pathID int64) (int, error) {
	var n int
	err := d.read.QueryRowContext(ctx, `SELECT count(*) FROM (SELECT 1 FROM files f JOIN directories d ON d.id = f.directory_id
		WHERE d.library_path_id = ? AND f.missing_since_at IS NULL LIMIT 1)`, pathID).Scan(&n)
	return n, err
}

// UnavailablePathIDs returns the library_path ids of a library whose last scan left them
// unavailable. Trash is never emptied for a library while any of its folders is unavailable.
func (d *DB) UnavailablePathIDs(ctx context.Context, libraryID int64) ([]int64, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT id FROM library_paths WHERE library_id = ? AND state <> 'ok'`, libraryID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// MarkFolderGone marks every file under a folder missing: a complete listing of the folder's
// parent no longer has the folder. Files that play nothing are forgotten, and so are the
// folder rows left empty. It works a few hundred files at a time, in the order of their
// folder's path and then their name, and each step starts after the last file the step
// before reached: a step never reads again the files an earlier one marked.
func (d *DB) MarkFolderGone(ctx context.Context, libraryID, pathID int64, rel string) error {
	fromRel, fromName := rel, ""
	for {
		done := false
		err := d.write(ctx, Background, func(tx *sql.Tx) (err error) {
			b := newBatchTx(tx)
			defer b.close()
			now := time.Now().UnixMilli()
			defer func() {
				if err == nil {
					err = b.settleWatchedForAll(now)
				}
			}()
			args := []any{sql.Named("path", pathID), sql.Named("rel", rel), sql.Named("inside", rel+"/"), sql.Named("end", rel+"0"),
				sql.Named("from", fromRel), sql.Named("name", fromName)}
			rows, err := tx.Query(folderGoneStep, args...)
			if err != nil {
				return err
			}
			var files []int64
			lastRel, lastName := fromRel, fromName
			for rows.Next() {
				var id int64
				if err := rows.Scan(&id, &lastRel, &lastName); err != nil {
					rows.Close()
					return err
				}
				files = append(files, id)
			}
			if err := rows.Close(); err != nil {
				return err
			}
			var changed []int64
			if len(files) > 0 {
				if err := goneFiles(b, now, &changed, `id IN `+intList(files)); err != nil {
					return err
				}
			}
			items := map[int64]bool{}
			for _, file := range changed {
				ids, err := queryInts(tx, `SELECT DISTINCT m.item_id FROM media_parts p JOIN media m ON m.id = p.media_id WHERE p.file_id = ?`, file)
				if err != nil {
					return err
				}
				for _, id := range ids {
					items[id] = true
				}
			}
			for id := range items {
				if err := settleItem(b, libraryID, id, now); err != nil {
					return err
				}
			}
			if done = len(files) < folderGoneStepSize; !done {
				fromRel, fromName = lastRel, lastName
				return nil
			}
			// Folder rows that hold nothing any more go, deepest first.
			args[4] = sql.Named("from", rel)
			for {
				res, err := tx.Exec(`DELETE FROM directories WHERE `+folderRows("directories")+` AND NOT EXISTS (SELECT 1 FROM files WHERE directory_id = directories.id)
					AND NOT EXISTS (SELECT 1 FROM directories c WHERE c.parent_id = directories.id)`, args[:5]...)
				if err != nil {
					return err
				}
				if n, _ := res.RowsAffected(); n == 0 {
					return nil
				}
			}
		})
		if err != nil || done {
			return err
		}
	}
}

// folderGoneStepSize is how many files one step of MarkFolderGone marks, and folderGoneStep the
// files it marks: those still present under the folder, after the last one the step before reached.
const folderGoneStepSize = 300

var folderGoneStep = `SELECT f.id, d.rel_path, f.name FROM directories d CROSS JOIN files f ON f.directory_id = d.id
	WHERE ` + folderRows("d") + `
	AND (d.rel_path > @from OR f.name > @name) AND f.missing_since_at IS NULL
	ORDER BY d.rel_path, f.name LIMIT ` + itoa(folderGoneStepSize)

// folderRows is the condition for the folder @rel and the folders under it, on the table
// named, from the path @from on. They lie between @rel and @end (rel+"0") in the index of
// folder paths. So do the folder's neighbours whose names begin with its name ("Films (old)"
// beside "Films"), which the last part leaves out: @inside is rel+"/".
func folderRows(t string) string {
	return t + `.library_path_id = @path AND ` + t + `.rel_path >= @from AND ` + t + `.rel_path < @end
		AND (` + t + `.rel_path = @rel OR ` + t + `.rel_path > @inside)`
}

// BeginScan numbers a new scan of a library and notes when it started.
func (d *DB) BeginScan(ctx context.Context, libraryID int64) (int64, error) {
	var scan int64
	err := d.write(ctx, Background, func(tx *sql.Tx) error {
		return tx.QueryRow(`UPDATE libraries SET scan_number = scan_number + 1, last_scan_started_at = ? WHERE id = ? RETURNING scan_number`,
			time.Now().UnixMilli(), libraryID).Scan(&scan)
	})
	return scan, err
}

// EndScan notes when a library's scan finished and how each of its folders was found.
func (d *DB) EndScan(ctx context.Context, libraryID int64, paths map[int64]error) error {
	return d.write(ctx, Background, func(tx *sql.Tx) error {
		now := time.Now().UnixMilli()
		for id, problem := range paths {
			state, text := "ok", any(nil)
			if problem != nil {
				state, text = "unavailable", problem.Error()
			}
			if _, err := tx.Exec(`UPDATE library_paths SET state = ?, last_error = ?, last_scan_at = ? WHERE id = ?`, state, text, now, id); err != nil {
				return err
			}
		}
		_, err := tx.Exec(`UPDATE libraries SET last_scan_finished_at = ? WHERE id = ?`, now, libraryID)
		return err
	})
}

// SkippedFile is one entry of a library's Files skipped list.
type SkippedFile struct {
	Path    string // the folder of the library and the file's path under it
	Problem FileProblem
}

// SkippedFiles lists the files of a library the last scan could not use, by path.
func (d *DB) SkippedFiles(ctx context.Context, libraryID int64, offset, limit int) ([]SkippedFile, int, error) {
	tx, err := d.read.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, 0, err
	}
	defer tx.Rollback()
	const from = ` FROM files f JOIN directories d ON d.id = f.directory_id JOIN library_paths p ON p.id = d.library_path_id
		WHERE f.problem IS NOT NULL AND f.missing_since_at IS NULL AND p.library_id = ?`
	var total int
	if err := tx.QueryRowContext(ctx, `SELECT count(*)`+from, libraryID).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := tx.QueryContext(ctx, `SELECT p.path, d.rel_path, f.name, f.problem`+from+` ORDER BY p.id, d.rel_path, f.name LIMIT ? OFFSET ?`,
		libraryID, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var out []SkippedFile
	for rows.Next() {
		var root, dir, name string
		var s SkippedFile
		if err := rows.Scan(&root, &dir, &name, &s.Problem); err != nil {
			return nil, 0, err
		}
		s.Path = path.Join(root, dir, name)
		out = append(out, s)
	}
	return out, total, rows.Err()
}

// LibraryDirectories lists the folders on this machine's disks that the last scans stored
// for a library, as full paths, up to limit.
func (d *DB) LibraryDirectories(ctx context.Context, libraryID int64, limit int) ([]string, error) {
	rows, err := d.read.QueryContext(ctx, `SELECT p.path, dir.rel_path FROM directories dir JOIN library_paths p ON p.id = dir.library_path_id
		WHERE p.library_id = ? AND p.remote_source_id IS NULL LIMIT ?`, libraryID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var root, rel string
		if err := rows.Scan(&root, &rel); err != nil {
			return nil, err
		}
		out = append(out, path.Join(root, rel))
	}
	return out, rows.Err()
}
