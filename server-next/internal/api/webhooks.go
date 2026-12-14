package api

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/auth"
	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/scan"
	"github.com/PorticoMediaServer/portico/server-next/internal/webhooks"
)

// Webhook is one of the owner's outgoing webhooks. Its secret is shown only when it is made
// or replaced.
type Webhook struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	URL     string   `json:"url"`
	Events  []string `json:"events"`
	Enabled bool     `json:"enabled"`
	// Trouble is set while the webhook is in trouble: why its last try did not arrive.
	Trouble string `json:"trouble,omitempty"`
	// Waiting is how many messages wait to be delivered; Dropped how many were left out
	// because 1,000 were already waiting.
	Waiting         int64      `json:"waiting"`
	Dropped         int64      `json:"dropped"`
	LastDeliveredAt *time.Time `json:"lastDeliveredAt,omitempty"`
	CreatedAt       time.Time  `json:"createdAt"`
}

// WebhookCreate adds a webhook. The address is http or https, may be on the home network,
// and carries no username or password.
type WebhookCreate struct {
	Name   string   `json:"name"`
	URL    string   `json:"url"`
	Events []string `json:"events"`
}

// WebhookEdit changes a webhook; a field left out stays as it is. Turning a webhook off
// drops the messages it has waiting.
type WebhookEdit struct {
	Name    *string  `json:"name,omitempty"`
	URL     *string  `json:"url,omitempty"`
	Events  []string `json:"events,omitempty"`
	Enabled *bool    `json:"enabled,omitempty"`
}

// WebhookSecret is a webhook with its signing secret, shown in this answer only.
type WebhookSecret struct {
	Webhook Webhook `json:"webhook"`
	Secret  string  `json:"secret"`
}

// WebhookTest is how a test message went.
type WebhookTest struct {
	Delivered bool `json:"delivered"`
	// Status is what the address answered, absent when it did not answer.
	Status int    `json:"status,omitempty"`
	Error  string `json:"error,omitempty"`
}

// WebhookDelivery is one line of a webhook's log.
type WebhookDelivery struct {
	Event string `json:"event"`
	// State is waiting, delivered or gave_up.
	State      string     `json:"state"`
	Tries      int        `json:"tries"`
	Status     int        `json:"status,omitempty"`
	Error      string     `json:"error,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
	NextTryAt  *time.Time `json:"nextTryAt,omitempty"`
}

func (s *Server) webhookRoutes() {
	Handle(s, "GET /v1/admin/webhooks", Owner, s.listWebhooks)
	// A webhook keeps sending every play to an outside address after the key that set it up
	// is revoked, so making one, pointing it elsewhere and replacing its secret take a
	// signed-in person (the owner's ruling, 11 November). A key may list, test and delete.
	Handle(s, "POST /v1/admin/webhooks", Owner, s.createWebhook).Scope = ScopeSession
	Handle(s, "PATCH /v1/admin/webhooks/{id}", Owner, s.editWebhook)
	Handle(s, "DELETE /v1/admin/webhooks/{id}", Owner, func(r *http.Request, _ None) (None, error) {
		return None{}, s.db.DeleteWebhook(r.Context(), CallerFrom(r.Context()).UserID, r.PathValue("id"), s.now())
	})
	Handle(s, "POST /v1/admin/webhooks/{id}/test", Owner, s.testWebhook)
	Handle(s, "POST /v1/admin/webhooks/{id}/secret", Owner, s.replaceWebhookSecret).Scope = ScopeSession
	Handle(s, "GET /v1/admin/webhooks/{id}/deliveries", Owner, s.webhookDeliveries)
}

func webhookOut(w db.Webhook) Webhook {
	out := Webhook{ID: w.PublicID, Name: w.Name, URL: w.URL, Events: w.Events, Enabled: w.Enabled, Trouble: w.LastError,
		Waiting: w.Waiting, Dropped: w.Dropped, CreatedAt: w.CreatedAt.UTC()}
	if out.Events == nil {
		out.Events = []string{}
	}
	if !w.LastDeliveredAt.IsZero() {
		at := w.LastDeliveredAt.UTC()
		out.LastDeliveredAt = &at
	}
	return out
}

func (s *Server) listWebhooks(r *http.Request, _ None) (Page[Webhook], error) {
	hooks, err := s.db.Webhooks(r.Context())
	out := Page[Webhook]{Items: make([]Webhook, 0, len(hooks))}
	for _, w := range hooks {
		out.Items = append(out.Items, webhookOut(w))
	}
	return out, err
}

func checkWebhookEvents(events []string) error {
	if len(events) == 0 {
		return ErrField("events", "Choose at least one event.")
	}
	for i, e := range events {
		if !slices.Contains(webhooks.Events, e) || slices.Contains(events[:i], e) {
			return ErrField("events", "Choose each event at most once, from the list the server offers.")
		}
	}
	return nil
}

func checkWebhookURL(raw string) error {
	if why := webhooks.ValidURL(raw); why != "" {
		return ErrField("url", why)
	}
	return nil
}

func (s *Server) createWebhook(r *http.Request, req WebhookCreate) (WebhookSecret, error) {
	if !auth.ValidName(req.Name) {
		return WebhookSecret{}, ErrField("name", "Give the webhook a name of at most 120 characters.")
	}
	if err := errors.Join(checkWebhookURL(req.URL), checkWebhookEvents(req.Events)); err != nil {
		return WebhookSecret{}, firstError(err)
	}
	key, err := idempotencyKey(r)
	if err != nil {
		return WebhookSecret{}, err
	}
	id := db.NewID("whk")
	_, sealed := s.webhooks.NewSecret(id)
	caller := CallerFrom(r.Context())
	w, err := s.db.CreateWebhook(r.Context(), db.NewWebhook{ActorID: caller.UserID, ActorProfileID: caller.ProfileID, PublicID: id, Name: req.Name, URL: req.URL,
		Events: req.Events, Secret: sealed, IdempotencyKey: key, RequestHash: requestHashFor(r, req), Now: s.now()})
	switch {
	case errors.Is(err, db.ErrWebhookLimit):
		return WebhookSecret{}, ErrConflict("webhook_limit", "There are 20 webhooks already. Delete one first.")
	case errors.Is(err, db.ErrKeyReused):
		return WebhookSecret{}, errKeyReused()
	case err != nil:
		return WebhookSecret{}, err
	}
	// A repeated request answers the webhook it made, with the same secret: the reply to the
	// first may have been lost, and the server can still open it.
	secret, err := s.webhooks.OpenSecret(w.PublicID, w.Secret)
	return WebhookSecret{Webhook: webhookOut(w), Secret: string(secret)}, err
}

// firstError is the first refusal of several checks joined together.
func firstError(err error) error {
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		return joined.Unwrap()[0]
	}
	return err
}

func (s *Server) editWebhook(r *http.Request, req WebhookEdit) (Webhook, error) {
	if req.Name != nil && !auth.ValidName(*req.Name) {
		return Webhook{}, ErrField("name", "Give the webhook a name of at most 120 characters.")
	}
	if req.URL != nil && CallerFrom(r.Context()).SessionID == 0 {
		return Webhook{}, refusal(http.StatusForbidden, "session_required", "A key cannot change where a webhook sends: sign in as a person to do this.", false)
	}
	if req.URL != nil {
		if err := checkWebhookURL(*req.URL); err != nil {
			return Webhook{}, err
		}
	}
	if req.Events != nil {
		if err := checkWebhookEvents(req.Events); err != nil {
			return Webhook{}, err
		}
	}
	w, err := s.db.UpdateWebhook(r.Context(), db.WebhookEdit{ActorID: CallerFrom(r.Context()).UserID, PublicID: r.PathValue("id"),
		Name: req.Name, URL: req.URL, Events: req.Events, Enabled: req.Enabled, Now: s.now()})
	if errors.Is(err, db.ErrNotFound) {
		return Webhook{}, ErrNotFound()
	}
	return webhookOut(w), err
}

func (s *Server) replaceWebhookSecret(r *http.Request, _ None) (WebhookSecret, error) {
	id := r.PathValue("id")
	plain, sealed := s.webhooks.NewSecret(id)
	w, err := s.db.UpdateWebhook(r.Context(), db.WebhookEdit{ActorID: CallerFrom(r.Context()).UserID, PublicID: id, Secret: sealed, Now: s.now()})
	if errors.Is(err, db.ErrNotFound) {
		return WebhookSecret{}, ErrNotFound()
	}
	return WebhookSecret{Webhook: webhookOut(w), Secret: plain}, err
}

func (s *Server) testWebhook(r *http.Request, _ None) (WebhookTest, error) {
	w, err := s.db.WebhookByID(r.Context(), r.PathValue("id"))
	if errors.Is(err, db.ErrNotFound) {
		return WebhookTest{}, ErrNotFound()
	}
	if err != nil {
		return WebhookTest{}, err
	}
	a, err := s.webhooks.Test(r.Context(), w)
	return WebhookTest{Delivered: a.Delivered, Status: a.Status, Error: a.Error}, err
}

func (s *Server) webhookDeliveries(r *http.Request, _ None) (Page[WebhookDelivery], error) {
	if _, err := s.db.WebhookByID(r.Context(), r.PathValue("id")); errors.Is(err, db.ErrNotFound) {
		return Page[WebhookDelivery]{}, ErrNotFound()
	} else if err != nil {
		return Page[WebhookDelivery]{}, err
	}
	log, err := s.db.WebhookDeliveries(r.Context(), r.PathValue("id"))
	out := Page[WebhookDelivery]{Items: make([]WebhookDelivery, 0, len(log))}
	for _, l := range log {
		d := WebhookDelivery{Event: l.Event, State: l.State, Tries: l.Attempts, Status: l.Status, Error: l.Error, CreatedAt: l.CreatedAt.UTC()}
		if !l.FinishedAt.IsZero() {
			at := l.FinishedAt.UTC()
			d.FinishedAt = &at
		}
		if !l.NextAt.IsZero() && l.State == "waiting" {
			at := l.NextAt.UTC()
			d.NextTryAt = &at
		}
		out.Items = append(out.Items, d)
	}
	return out, err
}

// Webhooks is the webhook sender, for the server's start-up to tell it Portico's own port.
func (s *Server) Webhooks() *webhooks.Service { return s.webhooks }

// startWebhooks starts the sender, announces the start, and wires playback, scan, and backup
// events. Playback events go for everyone, a person who paused their history included: the
// owner sees every play anyway.
func (s *Server) startWebhooks(ctx context.Context) {
	s.goBackground(func() { s.webhooks.Run(ctx) })
	s.webhooks.Emit(webhooks.ServerStarted, map[string]string{"version": s.version})
	s.playback.Notify(func(event string, p playback.Session) {
		if event == "completed" {
			s.emitItemWatchedByID(p.Viewer(), p.Item.ID, "playback")
			return
		}
		name := map[string]string{playback.StatePlaying: webhooks.PlaybackStarted, playback.StatePaused: webhooks.PlaybackPaused,
			"resumed": webhooks.PlaybackResumed, playback.StateEnded: webhooks.PlaybackStopped}[event]
		if name == "" {
			return
		}
		s.webhooks.EmitWith(name, func(ctx context.Context) (any, error) { return s.playbackFacts(ctx, name, p) })
	})
	if s.scans != nil {
		s.scans.OnScanStart = func(lib db.Library, params scan.ScanParams) {
			s.webhooks.Emit(webhooks.ScanStarted, map[string]any{
				"library":   ref{ID: lib.PublicID, Name: lib.Name},
				"kind":      string(lib.Kind),
				"allFiles":  params.AllFiles,
				"scheduled": params.Scheduled,
			})
		}
		s.scans.OnScanFinish = func(ctx context.Context, lib db.Library, stats scan.Stats, took time.Duration) {
			omitted := s.emitTitlesAdded(ctx, stats.AddedIDs)
			for _, item := range stats.RemovedItems {
				s.emitTitleRemoved(lib.PublicID, item)
			}
			finished := map[string]any{
				"library":      ref{ID: lib.PublicID, Name: lib.Name},
				"kind":         string(lib.Kind),
				"itemsAdded":   stats.ItemsNew,
				"itemsRemoved": stats.Removed,
				"filesScanned": stats.Files,
				"durationMs":   took.Milliseconds(),
			}
			if omitted > 0 {
				finished["titleAddedOmitted"] = omitted
			}
			s.webhooks.Emit(webhooks.ScanFinished, finished)
		}
		s.scans.OnItemsRemoved = func(lib db.Library, items []db.RemovedItem) {
			for _, item := range items {
				s.emitTitleRemoved(lib.PublicID, item)
			}
		}
	}
	if s.backups != nil {
		s.backups.OnFinished = func(id string, scheduled bool, err error) {
			if err != nil {
				s.webhooks.Emit(webhooks.BackupFailed, map[string]any{
					"backupId":  id,
					"scheduled": scheduled,
					"error":     err.Error(),
				})
				return
			}
			s.webhooks.Emit(webhooks.BackupSucceeded, map[string]any{
				"backupId":  id,
				"scheduled": scheduled,
				"version":   s.version,
			})
		}
	}
}

// ref is a named thing in a webhook message.
type ref struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// titleWebhookFields carries the common scrobbler-ready identifying metadata for a title.
type titleWebhookFields struct {
	Title         ref               `json:"title"`
	Kind          string            `json:"kind"`
	Year          int               `json:"year,omitempty"`
	LibraryID     string            `json:"libraryId,omitempty"`
	Show          *ref              `json:"show,omitempty"`
	SeasonNumber  *int              `json:"seasonNumber,omitempty"`
	EpisodeNumber *int              `json:"episodeNumber,omitempty"`
	Artist        *ref              `json:"artist,omitempty"`
	Album         *ref              `json:"album,omitempty"`
	Root          *ref              `json:"root,omitempty"`
	ExternalIDs   map[string]string `json:"externalIds,omitempty"`
}

func fillTitleHierarchy(dst *titleWebhookFields, kind db.ItemKind, parent, root *db.ItemRef) {
	if root != nil {
		switch root.Kind {
		case db.KindShow:
			dst.Show = &ref{ID: root.PublicID, Name: root.Title}
		case db.KindArtist:
			dst.Artist = &ref{ID: root.PublicID, Name: root.Title}
		default:
			dst.Root = &ref{ID: root.PublicID, Name: root.Title}
		}
	}
	if parent != nil {
		switch parent.Kind {
		case db.KindAlbum:
			dst.Album = &ref{ID: parent.PublicID, Name: parent.Title}
		case db.KindArtist:
			if dst.Artist == nil {
				dst.Artist = &ref{ID: parent.PublicID, Name: parent.Title}
			}
		case db.KindShow:
			if dst.Show == nil {
				dst.Show = &ref{ID: parent.PublicID, Name: parent.Title}
			}
		}
	}
	// Never label non-TV items under "show".
	if kind != db.KindEpisode && kind != db.KindSeason {
		if dst.Show != nil && dst.Root == nil {
			dst.Root = dst.Show
		}
		dst.Show = nil
	}
}

func titleWebhookFieldsFrom(item db.WebhookItem) titleWebhookFields {
	out := titleWebhookFields{
		Title:         ref{ID: item.PublicID, Name: item.Title},
		Kind:          item.Kind.String(),
		Year:          item.Year,
		LibraryID:     item.LibraryID,
		SeasonNumber:  item.SeasonNumber,
		EpisodeNumber: item.EpisodeNumber,
		ExternalIDs:   item.ExternalIDs,
	}
	fillTitleHierarchy(&out, item.Kind, item.Parent, item.Root)
	return out
}

// playbackFacts is what a playback message says: the title with scrobbler-ready metadata, who
// is watching, where, how far along, and on stop whether it crossed completion.
func (s *Server) playbackFacts(ctx context.Context, event string, p playback.Session) (any, error) {
	type message struct {
		titleWebhookFields
		Person     ref   `json:"person"`
		Profile    ref   `json:"profile"`
		Device     ref   `json:"device"`
		PositionMs int64 `json:"positionMs"`
		DurationMs int64 `json:"durationMs,omitempty"`
		Completed  *bool `json:"completed,omitempty"`
	}
	m := message{
		Device:     ref{ID: p.Device.PublicID, Name: p.Device.Name},
		PositionMs: p.PositionMs,
		DurationMs: p.Item.DurationMS,
	}
	if item, err := s.db.WebhookItemFacts(ctx, p.Item.ID); err == nil {
		m.titleWebhookFields = titleWebhookFieldsFrom(item)
		if m.DurationMs == 0 {
			m.DurationMs = item.DurationMS
		}
	} else {
		m.Title = ref{ID: p.Item.PublicID, Name: p.Item.Title}
		m.Kind = p.Item.Kind.String()
		fillTitleHierarchy(&m.titleWebhookFields, p.Item.Kind, p.Item.Parent, p.Item.Root)
	}
	if event == webhooks.PlaybackStopped {
		completed := p.Completed
		m.Completed = &completed
	}
	var err error
	m.Person.ID, m.Person.Name, m.Profile.ID, m.Profile.Name, err = s.db.AccountNames(ctx, p.UserID, p.ProfileID)
	return m, err
}

func (s *Server) emitItemWatched(v db.Viewer, itemPublicID, source string) {
	if s.webhooks == nil || itemPublicID == "" {
		return
	}
	s.webhooks.EmitWith(webhooks.ItemWatched, func(ctx context.Context) (any, error) {
		item, err := s.db.WebhookItemByPublicID(ctx, itemPublicID)
		if err != nil {
			return nil, err
		}
		return s.itemWatchedFacts(ctx, v, item, source)
	})
}

func (s *Server) emitItemWatchedByID(v db.Viewer, itemID int64, source string) {
	if s.webhooks == nil || itemID == 0 {
		return
	}
	s.webhooks.EmitWith(webhooks.ItemWatched, func(ctx context.Context) (any, error) {
		item, err := s.db.WebhookItemFacts(ctx, itemID)
		if err != nil {
			return nil, err
		}
		return s.itemWatchedFacts(ctx, v, item, source)
	})
}

func (s *Server) itemWatchedFacts(ctx context.Context, v db.Viewer, item db.WebhookItem, source string) (any, error) {
	type message struct {
		titleWebhookFields
		DurationMs int64  `json:"durationMs,omitempty"`
		Person     ref    `json:"person"`
		Profile    ref    `json:"profile"`
		Source     string `json:"source"`
	}
	m := message{
		titleWebhookFields: titleWebhookFieldsFrom(item),
		DurationMs:         item.DurationMS,
		Source:             source,
	}
	var err error
	m.Person.ID, m.Person.Name, m.Profile.ID, m.Profile.Name, err = s.db.AccountNames(ctx, v.UserID, v.ProfileID)
	return m, err
}

// titlesAddedMost is how many titles of one scan get a title.added message each. The first
// scan of a library adds every title in it: a message for each would fill the queue of
// messages waiting to be written many times over, and the scan's own scan.finished and
// whatever else happened meanwhile would be dropped with them. Past this many, scan.finished
// says how many titles were added in all and how many of them got no message of their own.
const titlesAddedMost = 200

// emitTitlesAdded queues title.added for the titles a scan added, and answers how many it
// left out. Nothing is queued when no webhook wants the event.
func (s *Server) emitTitlesAdded(ctx context.Context, ids []int64) (omitted int) {
	if s.webhooks == nil || len(ids) == 0 {
		return 0
	}
	if wanted, err := s.db.WantedWebhookEvents(ctx); err == nil && !wanted[webhooks.TitleAdded] {
		return 0
	}
	for _, id := range ids[:min(len(ids), titlesAddedMost)] {
		s.emitTitleAdded(id)
	}
	return max(0, len(ids)-titlesAddedMost)
}

func (s *Server) emitTitleAdded(itemID int64) {
	if s.webhooks == nil || itemID == 0 {
		return
	}
	s.webhooks.EmitWith(webhooks.TitleAdded, func(ctx context.Context) (any, error) {
		item, err := s.db.WebhookItemFacts(ctx, itemID)
		if err != nil {
			return nil, err
		}
		type message struct {
			titleWebhookFields
			Library ref `json:"library"`
		}
		return message{
			titleWebhookFields: titleWebhookFieldsFrom(item),
			Library:            ref{ID: item.LibraryID, Name: item.LibraryName},
		}, nil
	})
}

func (s *Server) emitTitleUpdated(itemPublicID string) {
	if s.webhooks == nil || itemPublicID == "" {
		return
	}
	s.webhooks.EmitWith(webhooks.TitleUpdated, func(ctx context.Context) (any, error) {
		item, err := s.db.WebhookItemByPublicID(ctx, itemPublicID)
		if err != nil {
			return nil, err
		}
		type message struct {
			titleWebhookFields
			Library ref `json:"library"`
		}
		return message{
			titleWebhookFields: titleWebhookFieldsFrom(item),
			Library:            ref{ID: item.LibraryID, Name: item.LibraryName},
		}, nil
	})
}

func (s *Server) emitTitleRemoved(libraryPublicID string, item db.RemovedItem) {
	if s.webhooks == nil || item.PublicID == "" {
		return
	}
	payload := map[string]any{
		"title": ref{ID: item.PublicID, Name: item.Title},
	}
	if item.Kind != 0 {
		payload["kind"] = item.Kind.String()
	}
	if libraryPublicID != "" {
		payload["libraryId"] = libraryPublicID
	}
	s.webhooks.Emit(webhooks.TitleRemoved, payload)
}

func (s *Server) emitRecordingOutcome(r db.Recording, state, reason string) {
	if s.webhooks == nil {
		return
	}
	event := webhooks.RecordingFinished
	if state == db.RecordingFailed {
		event = webhooks.RecordingFailed
	}
	payload := map[string]any{
		"recording": ref{ID: r.PublicID, Name: r.Title},
		"channel":   r.ChannelName,
		"state":     state,
	}
	if reason != "" {
		payload["reason"] = reason
	}
	s.webhooks.Emit(event, payload)
}

func (s *Server) emitMemberSignedIn(account db.Account, st db.SessionState) {
	if s.webhooks == nil {
		return
	}
	s.webhooks.EmitWith(webhooks.MemberSignedIn, func(ctx context.Context) (any, error) {
		type deviceRef struct {
			ID       string `json:"id"`
			Name     string `json:"name"`
			Platform string `json:"platform,omitempty"`
		}
		type message struct {
			Person ref       `json:"person"`
			Role   string    `json:"role"`
			Device deviceRef `json:"device"`
		}
		m := message{
			Person: ref{ID: account.PublicID, Name: account.Username},
			Role:   account.Role,
			Device: deviceRef{ID: st.DevicePublicID},
		}
		if d, err := s.db.SessionDevice(ctx, st.ID); err == nil {
			m.Device.Name, m.Device.Platform = d.Name, d.Platform
		}
		return m, nil
	})
}
