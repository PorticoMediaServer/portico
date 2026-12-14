package scan

import (
	"bytes"
	"path"
	"strings"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// folderIndex arranges a folder's sidecars once, for the questions asked of every title in
// the folder: which pictures are this title's, did one of its sidecars change, which cue
// sheet describes this file. Asked of the plain list of files, each of them reads every file
// for every title, which in one folder of ten thousand films is a hundred million looks.
type folderIndex struct {
	files, changes int // how many files and changed names the folder had when this was made
	// own are the places in folder.files of the pictures whose name starts with a media
	// file's name, by that name; named are the places of the pictures with one of the
	// folder's own names ("poster", "fanart").
	own   map[string][]int
	named []int
	// changed are the media names that a changed sidecar's name starts with.
	changed map[string]bool
	// cues is the first cue sheet of each name; folderCue is the last one named after the folder.
	cues      map[string]*found
	folderCue *found
}

// owners calls yield with every media name that owns a sidecar of this name (see
// ownSidecar): the name itself, and each part of it that ends before a "-" or a ".".
func owners(sidecar string, yield func(mediaStem string)) {
	yield(sidecar)
	for i := 0; i < len(sidecar); i++ {
		if sidecar[i] == '-' || sidecar[i] == '.' {
			yield(sidecar[:i])
		}
	}
}

// index is the folder's index, made the first time it is asked for and again if the folder's
// files or changed names have grown since.
func (f *folder) index() *folderIndex {
	if f.ix != nil && f.ix.files == len(f.files) && f.ix.changes == len(f.changed) {
		return f.ix
	}
	ix := &folderIndex{files: len(f.files), changes: len(f.changed), own: map[string][]int{}, changed: map[string]bool{}, cues: map[string]*found{}}
	folderName := strings.ToLower(path.Base(f.rel))
	for at, file := range f.files {
		switch file.role {
		case db.FileArtwork:
			name := stem(file.entry.Name)
			owners(name, func(mediaStem string) { ix.own[mediaStem] = append(ix.own[mediaStem], at) })
			if _, ok := pictureNames[name]; ok {
				ix.named = append(ix.named, at)
			}
		case db.FileCueSheet:
			name := stem(file.entry.Name)
			if ix.cues[name] == nil {
				ix.cues[name] = file
			}
			if name == folderName {
				ix.folderCue = file
			}
		}
	}
	for _, name := range f.changed {
		owners(stem(name), func(mediaStem string) { ix.changed[mediaStem] = true })
	}
	f.ix = ix
	return ix
}

// art is the pictures among the folder's files that could be one title's, in the folder's
// order: those whose name starts with the title's media name and, when the title has the
// folder to itself, those with one of the folder's own names. It is what pictures would have
// kept of the whole list, so pictures reads it the same way.
func (f *folder) art(mediaStem string, alone bool) []*found {
	ix := f.index()
	var own, named []int
	if mediaStem != "" {
		own = ix.own[mediaStem]
	}
	if alone {
		named = ix.named
	}
	out := make([]*found, 0, len(own)+len(named))
	for len(own) > 0 || len(named) > 0 {
		switch {
		case len(named) == 0 || len(own) > 0 && own[0] < named[0]:
			out, own = append(out, f.files[own[0]]), own[1:]
		case len(own) > 0 && own[0] == named[0]:
			own = own[1:]
		default:
			out, named = append(out, f.files[named[0]]), named[1:]
		}
	}
	return out
}

// ownPictures are the folder's pictures as those of the one title that has the folder to
// itself: an album, a book, a season. They are read once for the folder, however many songs
// or episodes it holds.
func (r *run) ownPictures(f *folder) []db.ImportImage {
	if f.cover == nil {
		found := r.pictures(f.art("", true), "", 0, true, false)
		f.cover = &found
	}
	return *f.cover
}

// songCover is the picture inside an audio file, stored and described. The songs of an
// album nearly always carry the same picture, so the last one stored is kept for the folder
// and a song with the same bytes costs a comparison, not another write to the picture store.
func (r *run) songCover(f *folder, data []byte) []db.ImportImage {
	if f.embedded != nil && bytes.Equal(f.embedded.data, data) {
		return f.embedded.images
	}
	kept := &embeddedPicture{data: data}
	if out, ok := r.pictureData(data, db.ImagePoster, db.ImageFromEmbedded); ok {
		kept.images = []db.ImportImage{out}
	}
	f.embedded = kept
	return kept.images
}

// embeddedPicture is a picture from inside an audio file and what storing it gave.
type embeddedPicture struct {
	data   []byte
	images []db.ImportImage
}
