package api

import (
	"cmp"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
)

// LibraryOptions are the owner's choices for one library.
type LibraryOptions struct {
	// ScrubPreviews makes video navigation pictures at Complete depth; off by default.
	ScrubPreviews    *bool  `json:"scrubPreviews,omitempty"`
	SegmentDetection string `json:"segmentDetection,omitempty"`
	// Depth is how much of each file a scan reads: files, basic (the default) or complete.
	Depth string `json:"depth"`
	// Trash says when missing titles are removed.
	Trash TrashRule `json:"trash"`
	// AllowDelete lets the owner delete files of this library from disk. It starts off.
	AllowDelete bool `json:"allowDelete"`
	// STRM follows .strm URL files in this library: the server reads whatever they name, on the home network or the internet. It starts off.
	STRM bool `json:"strm"`
	// Watch is whether the library's folders are watched for changes, which are then picked
	// up within about ten seconds. It starts on; leaving it out of an edit keeps it on.
	Watch *bool `json:"watch,omitempty"`
	// RescanMinutes is how often the library's folders are scanned by themselves, from 15
	// minutes to 30 days; 0 is no periodic scan. With watch off and 0 here the library is
	// scanned only when asked. Where watch is on and the folders cannot be watched, they are
	// scanned every hour instead, or every six on a network share.
	RescanMinutes int `json:"rescanMinutes"`
	// GroupSeries is "Group films from the same series": a collection appears once two films
	// of a series are in the library. On unless turned off; left out of an edit, it stays.
	GroupSeries *bool `json:"groupSeries,omitempty"`
	// Lyrics is a music library's lyrics source: "" for its files only (the default), or
	// "lrclib" for its files, then LRCLIB, fetched after each scan for songs without any.
	Lyrics string `json:"lyrics,omitempty"`
	// SoundAnalysis is a music library's "Sonic analysis": its songs are read by the sound
	// model for Mixes and radio by sound. On unless turned off, like watch; off keeps what was
	// read. Its status is GET /v1/admin/libraries/{id}/sound-analysis.
	SoundAnalysis *bool `json:"soundAnalysis,omitempty"`
	// EpisodeThumbnails is "Episode thumbnails": provider_then_made (the default), provider or off.
	EpisodeThumbnails string `json:"episodeThumbnails,omitempty"`
	// IncludeOnHome puts this library's titles on Home and in Home recommendations. On unless
	// turned off; left out of an edit, it stays as saved.
	IncludeOnHome *bool `json:"includeOnHome,omitempty"`
}

// TrashRule is days (the default, with Days from 1 to 3,650, starting at 30), scan (after
// every scan) or manual (only when asked).
type TrashRule struct {
	Mode string `json:"mode"`
	Days int    `json:"days,omitempty"`
}

func libraryOptionsOut(o db.LibraryOptions) LibraryOptions {
	watch := !o.NoWatch
	group, sound := o.GroupSeries == nil || *o.GroupSeries, !o.NoSoundAnalysis
	scrub := o.ScrubPreviews
	includeOnHome := o.IncludeOnHome == nil || *o.IncludeOnHome
	out := LibraryOptions{Depth: o.Depth, Trash: TrashRule{Mode: o.Trash.Mode, Days: o.Trash.Days}, AllowDelete: o.AllowDelete, STRM: o.STRM,
		Watch: &watch, RescanMinutes: o.RescanMinutes, GroupSeries: &group, Lyrics: o.Lyrics, SoundAnalysis: &sound, SegmentDetection: o.SegmentDetection,
		EpisodeThumbnails: cmp.Or(o.EpisodeThumbnails, db.EpisodeThumbnailsDefault), ScrubPreviews: &scrub, IncludeOnHome: &includeOnHome}
	if out.SegmentDetection == "" {
		out.SegmentDetection = "server"
	}
	if out.Depth == "" {
		out.Depth = db.DepthBasic
	}
	if out.Trash.Mode == "" {
		out.Trash.Mode = db.TrashAfterDays
	}
	if out.Trash.Mode == db.TrashAfterDays && out.Trash.Days == 0 {
		out.Trash.Days = 30
	}
	return out
}

func optionsIn(o LibraryOptions) db.LibraryOptions {
	return db.LibraryOptions{Depth: o.Depth, Trash: db.TrashRule{Mode: o.Trash.Mode, Days: o.Trash.Days}, AllowDelete: o.AllowDelete, STRM: o.STRM,
		NoWatch: o.Watch != nil && !*o.Watch, RescanMinutes: o.RescanMinutes, GroupSeries: o.GroupSeries, Lyrics: o.Lyrics,
		ScrubPreviews: o.ScrubPreviews != nil && *o.ScrubPreviews, NoSoundAnalysis: o.SoundAnalysis != nil && !*o.SoundAnalysis, SegmentDetection: o.SegmentDetection,
		EpisodeThumbnails: o.EpisodeThumbnails, IncludeOnHome: o.IncludeOnHome}
}
