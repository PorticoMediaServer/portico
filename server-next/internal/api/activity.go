package api

import (
	"cmp"
	"context"
	"errors"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/live"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
)

// Server activity: Now playing with Stop, for the owner and administrators, and the activity
// record of who did what, for the owner.

// NowPlaying is one stream on the server.
type NowPlaying struct {
	ID string `json:"id"`
	// ItemID and Title are absent for a title in a library the asking administrator's account
	// does not have. Kind is still given: it names no title.
	ItemID     string `json:"itemId,omitempty"`
	Title      string `json:"title,omitempty"`
	Image      string `json:"image,omitempty"`
	Kind       string `json:"kind"`
	State      string `json:"state"`
	PositionMs int64  `json:"positionMs"`
	DurationMs int64  `json:"durationMs,omitempty"`
	// For an episode named here: its show and its season and episode numbers.
	ShowID        string `json:"showId,omitempty"`
	ShowTitle     string `json:"showTitle,omitempty"`
	SeasonNumber  *int   `json:"seasonNumber,omitempty"`
	EpisodeNumber *int   `json:"episodeNumber,omitempty"`
	// ConvertingToHeight, while the picture is converted, is the height of the quality it is
	// converted to as the settings name it: "Converting to 1080p".
	ConvertingToHeight int `json:"convertingToHeight,omitempty"`
	// Hardware is true while the picture is converted on the graphics device: "with Hardware"
	// (console rule 6).
	Hardware bool `json:"hardware,omitempty"`
	// Username, then Profile when its name differs, then DeviceName name the person.
	Username   string `json:"username"`
	Profile    string `json:"profile,omitempty"`
	DeviceName string `json:"deviceName"`
	// Away is true for a stream outside the home networks.
	Away        bool `json:"away"`
	BitrateKbps int  `json:"bitrateKbps,omitempty"`
	// Route is how it reaches the device: original, repackaged or converted; Delivery says
	// it for the picture, the sound and the subtitles.
	Route     string            `json:"route"`
	Delivery  PlaybackDecisions `json:"delivery"`
	StartedAt time.Time         `json:"startedAt"`
	// BufferingSince is when the player said it was waiting for the stream (State is then
	// buffering), and Problem says it has waited ProblemAfter or more: it is listed first.
	BufferingSince *time.Time `json:"bufferingSince,omitempty"`
	Problem        bool       `json:"problem,omitempty"`
}

// ProblemAfter is how long a player waits for its stream before Now playing calls it a
// problem. The definition does not say what a problem is (area 12 rule 7): this is the lead's
// choice, long enough that a seek or a start's own loading is not one.
const ProblemAfter = 10 * time.Second

// sortNowPlaying is Now playing's one order, which the activity popover shows too (area 12
// rules 7 and 9): a problem first, then conversions, then the newest start.
func sortNowPlaying(items []NowPlaying) {
	slices.SortStableFunc(items, func(a, b NowPlaying) int {
		if problem := cmp.Compare(btoi(b.Problem), btoi(a.Problem)); problem != 0 {
			return problem
		}
		if converting := cmp.Compare(btoi(b.Route == playback.RouteConverted), btoi(a.Route == playback.RouteConverted)); converting != 0 {
			return converting
		}
		return b.StartedAt.Compare(a.StartedAt)
	})
}

// StreamStop is what the viewer is told when the owner or an administrator stops a stream.
type StreamStop struct {
	Message string `json:"message,omitempty"`
}

// ActivityEntry is one entry of the activity record.
type ActivityEntry struct {
	At     time.Time `json:"at"`
	Actor  string    `json:"actor"`
	Action string    `json:"action"`
	Target string    `json:"target,omitempty"`
	Detail string    `json:"detail,omitempty"`
}

const activityPage = 100

func (s *Server) activityRoutes() {
	Handle(s, "GET /v1/admin/sessions", Admin, s.nowPlaying)
	Handle(s, "GET /v1/admin/activity", Owner, s.activitySummary)
	Handle(s, "DELETE /v1/admin/sessions/{id}", Admin, func(r *http.Request, req StreamStop) (None, error) {
		req.Message = strings.TrimSpace(req.Message)
		if utf8.RuneCountInString(req.Message) > 500 {
			return None{}, ErrField("message", "Write a message of up to 500 characters.")
		}
		id := r.PathValue("id")
		if live.IsLive(id) {
			if !s.viewings.StopFor(id, req.Message) {
				return None{}, nil
			}
			return None{}, s.db.Record(r.Context(), CallerFrom(r.Context()).UserID, "stream.stop", id, req.Message, s.now())
		}
		// Stopping a stream that has already ended is fine: the viewer was told once.
		if !slices.ContainsFunc(s.playback.All(), func(v playback.Session) bool { return v.ID == id }) {
			return None{}, nil
		}
		s.playback.Terminate(r.Context(), id, req.Message)
		return None{}, s.db.Record(r.Context(), CallerFrom(r.Context()).UserID, "stream.stop", id, req.Message, s.now())
	})
	Handle(s, "GET /v1/admin/audit", Owner, func(r *http.Request, _ None) (Page[ActivityEntry], error) {
		after, err := cursorID(r)
		if err != nil {
			return Page[ActivityEntry]{}, err
		}
		list, err := s.db.ActivityRecord(r.Context(), r.URL.Query().Get("action"), after, activityPage+1)
		out := Page[ActivityEntry]{Items: []ActivityEntry{}}
		if len(list) > activityPage {
			list = list[:activityPage]
			out.NextCursor = strconv.FormatInt(list[len(list)-1].ID, 10)
		}
		for _, a := range list {
			out.Items = append(out.Items, ActivityEntry{At: a.At.UTC(), Actor: a.Actor, Action: a.Action, Target: a.Target, Detail: a.Detail})
		}
		return out, err
	})
}

// adminHasAccountContentLimits reports whether userID is a non-owner administrator with
// account-level rating or blocked-label restrictions.
func (s *Server) adminHasAccountContentLimits(ctx context.Context, userID int64) (bool, error) {
	m, err := s.db.MemberByID(ctx, userID)
	if err != nil {
		if errors.Is(err, db.ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	if m.Role == "owner" {
		return false, nil
	}
	return m.Limits.MaxRatingAge != nil || len(m.Limits.BlockedLabels) > 0, nil
}

// adminViewer resolves a viewer with a non-zero ProfileID (falling back to the account's
// primary profile when called from a profile-less admin context).
func (s *Server) adminViewer(ctx context.Context, v db.Viewer) (db.Viewer, error) {
	if v.ProfileID != 0 {
		return v, nil
	}
	profiles, err := s.db.Profiles(ctx, v.UserID)
	if err != nil {
		return v, err
	}
	for _, p := range profiles {
		if p.Primary {
			v.ProfileID = p.ID
			return v, nil
		}
	}
	if len(profiles) > 0 {
		v.ProfileID = profiles[0].ID
	}
	return v, nil
}

// adminVisibleAccountTitles filters AccountTitles by account-level rating and blocked-label
// limits for restricted administrators while preserving bare item titles.
func (s *Server) adminVisibleAccountTitles(ctx context.Context, v db.Viewer, ids []int64) (map[int64]string, error) {
	titles, err := s.db.AccountTitles(ctx, v.UserID, ids)
	if err != nil || len(titles) == 0 {
		return titles, err
	}
	restricted, err := s.adminHasAccountContentLimits(ctx, v.UserID)
	if err != nil || !restricted {
		return titles, err
	}
	av, err := s.adminViewer(ctx, v)
	if err != nil {
		return nil, err
	}
	visible, err := s.db.VisibleTitles(ctx, av, slices.Collect(maps.Keys(titles)))
	if err != nil {
		return nil, err
	}
	for id := range titles {
		if _, ok := visible[id]; !ok {
			delete(titles, id)
		}
	}
	return titles, nil
}

// nowPlaying lists every stream, titles and channels watched, in sortNowPlaying's order.
// Paused streams count; a title the asking administrator's account may not see (by library,
// rating, or blocked label) is unnamed.
func (s *Server) nowPlaying(r *http.Request, _ None) (Page[NowPlaying], error) {
	sessions := s.playback.All()
	ids, profiles := make([]int64, len(sessions)), make([]int64, len(sessions))
	for n, v := range sessions {
		ids[n], profiles[n] = v.Item.ID, v.ProfileID
	}
	titles, err := s.adminVisibleAccountTitles(r.Context(), viewer(r), ids)
	if err != nil {
		return Page[NowPlaying]{}, err
	}
	pictures, err := s.db.DashboardPictures(r.Context(), slices.Collect(maps.Keys(titles)))
	if err != nil {
		return Page[NowPlaying]{}, err
	}
	people, err := s.db.ViewingNames(r.Context(), profiles)
	if err != nil {
		return Page[NowPlaying]{}, err
	}
	numbers, err := s.db.IndexNumbers(r.Context(), ids)
	if err != nil {
		return Page[NowPlaying]{}, err
	}
	out := Page[NowPlaying]{Items: make([]NowPlaying, 0, len(sessions))}
	for _, v := range sessions {
		person := people[v.ProfileID]
		item := NowPlaying{ID: v.ID, Kind: sessionKind(v.Item.Kind), State: v.State, PositionMs: v.PositionMs, Username: person.Username,
			Profile: person.Profile, DeviceName: v.Device.Name, Away: v.Network != playback.NetworkLocal, BitrateKbps: v.Plan.BitrateKbps,
			Route: v.Plan.Route, Delivery: decisions(v.Plan), StartedAt: v.StartedAt.UTC()}
		if title, ok := titles[v.Item.ID]; ok {
			item.ItemID, item.Title, item.DurationMs = v.Item.PublicID, title, v.Item.DurationMS
			item.Image = imageAddress(pictures[v.Item.ID])
			if item.Image == "" {
				item.Image = s.fallbackForKind(v.Item.Kind, v.Item.PublicID)
			}
			if v.Item.Kind == db.KindEpisode && v.Item.Root != nil {
				item.ShowID, item.ShowTitle = v.Item.Root.PublicID, v.Item.Root.Title
				if v.Item.Parent != nil && v.Item.Parent.Kind == db.KindSeason {
					item.SeasonNumber = v.Item.Parent.Index
				}
				if n, ok := numbers[v.Item.ID]; ok {
					item.EpisodeNumber = &n
				}
			}
		}
		item.ConvertingToHeight, item.Hardware = v.Plan.ConvertingToHeight, v.Plan.Hardware
		if !v.BufferingSince.IsZero() {
			since := v.BufferingSince.UTC()
			item.State, item.BufferingSince, item.Problem = playback.StateBuffering, &since, s.now().Sub(v.BufferingSince) >= ProblemAfter
		}
		out.Items = append(out.Items, item)
	}
	channels, err := s.nowWatchingLive(r)
	if err != nil {
		return Page[NowPlaying]{}, err
	}
	out.Items = append(out.Items, channels...)
	sortNowPlaying(out.Items)
	return out, nil
}

func btoi(b bool) int {
	if b {
		return 1
	}
	return 0
}

// cursorID reads a list's cursor: the id of the last row of the page before, 0 for the first.
func cursorID(r *http.Request) (int64, error) {
	raw := r.URL.Query().Get("cursor")
	if raw == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n <= 0 {
		return 0, ErrField("cursor", "This is not a cursor this list gave.")
	}
	return n, nil
}
