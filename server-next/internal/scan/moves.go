package scan

import (
	"path"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// findMoves recognises new media files that are stored files at a new place: the same size
// and modified time, where the stored place no longer has the file. Exactly one stored file
// must fit; with two there is no telling which moved.
//
// The stored candidates of all the folder's new files are read together. A library that had
// no media file when the scan began is not asked at all: nothing could have moved, and the
// first scan of a large library would otherwise ask once for every file in it.
func (r *run) findMoves(f *folder, gone *[]db.FileRef) error {
	if r.startedEmpty {
		return nil
	}
	var stamps []db.FileStamp
	for _, file := range f.media {
		if file.state == added {
			stamps = append(stamps, db.FileStamp{Size: file.entry.Size, ModifiedNS: file.entry.ModifiedNS})
		}
	}
	if len(stamps) == 0 {
		return nil
	}
	stored, err := r.s.DB.SameFiles(r.ctx, r.lib.ID, stamps)
	if err != nil {
		return err
	}
	// goneAt is where each file that left this folder sits in gone, made when the first
	// file turns out to have been renamed inside the folder.
	var goneAt map[string][]int
	renamed := map[int]bool{}
	for _, file := range f.media {
		if file.state != added {
			continue
		}
		places := stored[db.FileStamp{Size: file.entry.Size, ModifiedNS: file.entry.ModifiedNS}]
		var from *db.FilePlace
		fits := 0
		for i := range places {
			place := &places[i]
			if r.claimed[place.ID] || path.Ext(place.Rel) != path.Ext(file.rel) {
				continue
			}
			if !place.Missing {
				if there, err := r.source(place.PathID).Exists(r.ctx, place.Rel); err != nil || there {
					continue
				}
			}
			from = place
			fits++
		}
		if fits != 1 {
			continue
		}
		r.claimed[from.ID] = true
		file.state, file.from = moved, from
		// A file renamed inside this folder is not also gone from it.
		if from.PathID != r.path.ID {
			continue
		}
		if goneAt == nil {
			goneAt = make(map[string][]int, len(*gone))
			for i, ref := range *gone {
				name := path.Join(ref.Dir, ref.Name)
				goneAt[name] = append(goneAt[name], i)
			}
		}
		if at := goneAt[from.Rel]; len(at) > 0 {
			renamed[at[0]], goneAt[from.Rel] = true, at[1:]
		}
	}
	if len(renamed) > 0 {
		kept := (*gone)[:0]
		for i, ref := range *gone {
			if !renamed[i] {
				kept = append(kept, ref)
			}
		}
		*gone = kept
	}
	return nil
}
