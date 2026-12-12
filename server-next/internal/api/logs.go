package api

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/db"
	"github.com/PorticoMediaServer/portico/server-next/internal/serverlog"
)

// Messages (the server's log) for the owner and administrators, "Record more detail", and the
// owner's support export. See package serverlog.

// LogLine is one message.
type LogLine struct {
	Time    time.Time         `json:"time"`
	Level   string            `json:"level"`
	Kind    string            `json:"kind"`
	Message string            `json:"message"`
	Attrs   map[string]string `json:"attrs,omitempty"`
}

// LogPage is a page of messages, newest first, and whether more detail is being recorded.
type LogPage struct {
	Items      []LogLine `json:"items"`
	NextCursor string    `json:"nextCursor,omitempty"`
	// DetailUntil is when "Record more detail" ends, absent while it is off.
	DetailUntil *time.Time `json:"detailUntil,omitempty"`
}

// LogDetail starts "Record more detail" for Minutes (1 to 240), or ends it with 0.
type LogDetail struct {
	Minutes int `json:"minutes"`
}

// LogDetailState says until when more detail is recorded.
type LogDetailState struct {
	DetailUntil *time.Time `json:"detailUntil,omitempty"`
}

// SupportExportRequest asks for a support export of the last Days days (1 to 30, 7 when
// absent). File paths are replaced unless IncludePaths.
type SupportExportRequest struct {
	Days int `json:"days,omitempty"`
	// WindowMinutes is the chosen 1h, 6h, 24h, 3d or 7d window. When present it replaces Days.
	WindowMinutes int `json:"windowMinutes,omitempty"`
	// Components are runtime (messages), client (consented app logs), audit (activity),
	// and snapshot (settings and capabilities). Absent: runtime, audit and snapshot.
	Components   []string `json:"components,omitempty"`
	IncludePaths bool     `json:"includePaths,omitempty"`
}

const (
	logPage = 200
	// followFor is how long one follow of the log lasts before the app opens it again.
	followFor = 30 * time.Minute
)

// UseLog gives the server its log, for Messages. Without one Messages is empty.
func (s *Server) UseLog(l *serverlog.Log) {
	s.serverLog = l
	l.Keep = func() int { return serverlog.Document.Get(s.settings).KeepDays }
}

func (s *Server) logRoutes() {
	Handle(s, "GET /v1/admin/logs", Admin, func(r *http.Request, _ None) (LogPage, error) {
		out := LogPage{Items: []LogLine{}}
		if err := s.mayReadMessages(r); err != nil {
			return out, err
		}
		if s.serverLog == nil {
			return out, nil
		}
		q := r.URL.Query()
		level := q.Get("level")
		if level != "" && level != "debug" && level != "info" && level != "warn" && level != "error" {
			return out, ErrField("level", "Choose debug, info, warn or error.")
		}
		kind := q.Get("kind")
		if !validLogKind(kind) {
			return out, ErrField("kind", "Choose server, playback, scan or network.")
		}
		query := serverlog.Query{Level: level, Kind: kind, Text: q.Get("text"), Cursor: q.Get("cursor"), Limit: logPage}
		for name, at := range map[string]*time.Time{"from": &query.From, "to": &query.To} {
			if raw := q.Get(name); raw != "" {
				t, err := time.Parse(time.RFC3339, raw)
				if err != nil {
					return out, ErrField(name, "Give a time such as 2026-11-10T18:00:00Z.")
				}
				*at = t
			}
		}
		lines, next, err := s.serverLog.Read(query)
		if errors.Is(err, serverlog.ErrCursor) {
			return out, ErrField("cursor", "This is not a cursor this list gave.")
		}
		for _, e := range lines {
			out.Items = append(out.Items, logLine(e))
		}
		out.NextCursor, out.DetailUntil = next, s.detailUntil()
		return out, err
	})
	// Record more detail is the owner's (definition 12: administrators read Messages only).
	Handle(s, "PUT /v1/admin/logs/detail", Owner, func(r *http.Request, req LogDetail) (LogDetailState, error) {
		if req.Minutes < 0 || req.Minutes > 240 {
			return LogDetailState{}, ErrField("minutes", "Record more detail for 1 to 240 minutes, or 0 to stop.")
		}
		if s.serverLog == nil {
			return LogDetailState{}, nil
		}
		until := time.Time{}
		if req.Minutes > 0 {
			until = time.Now().Add(time.Duration(req.Minutes) * time.Minute)
		}
		s.serverLog.Detail(until)
		return LogDetailState{DetailUntil: s.detailUntil()}, nil
	})
	// Following the log is a stream of server-sent events, registered by hand: the last
	// lines in memory, then each new one as it is written.
	follow := &Route{Pattern: "GET /v1/admin/logs/events", Access: Admin, Scope: ScopeAdmin, ResponseContentType: "text/event-stream"}
	s.routes = append(s.routes, follow)
	s.mux.HandleFunc(follow.Pattern, func(w http.ResponseWriter, r *http.Request) {
		r, err := s.admit(r, follow)
		if err == nil {
			err = s.mayReadMessages(r)
		}
		if err == nil {
			err = s.db.AccountOpen(r.Context(), CallerFrom(r.Context()).UserID, s.fromHome(r), s.now())
			if errors.Is(err, db.ErrAccountUnavailable) {
				err = refusal(http.StatusForbidden, "account_unavailable", "This account is turned off.", false)
			}
		}
		if err == nil && !validLogKind(r.URL.Query().Get("kind")) {
			err = ErrField("kind", "Choose server, playback, scan or network.")
		}
		if err != nil {
			s.writeError(w, r, err)
			return
		}
		s.followLog(w, r)
	})
	export := &Route{Pattern: "POST /v1/admin/support-export", Access: Owner, Scope: ScopeAdmin,
		Request: reflect.TypeFor[SupportExportRequest](), ResponseContentType: "application/zip"}
	s.routes = append(s.routes, export)
	s.mux.HandleFunc(export.Pattern, func(w http.ResponseWriter, r *http.Request) {
		r, err := s.admit(r, export)
		if err != nil {
			s.writeError(w, r, err)
			return
		}
		var req SupportExportRequest
		if err := readBody(w, r, &req, false); err != nil {
			s.writeError(w, r, err)
			return
		}
		if req.Days == 0 {
			req.Days = 7
		}
		if req.Days < 1 || req.Days > 30 {
			s.writeError(w, r, ErrField("days", "Choose 1 to 30 days."))
			return
		}
		if req.WindowMinutes != 0 && !slices.Contains([]int{60, 360, 1440, 4320, 10080}, req.WindowMinutes) {
			s.writeError(w, r, ErrField("windowMinutes", "Choose 1 hour, 6 hours, 24 hours, 3 days or 7 days."))
			return
		}
		if req.Components == nil {
			req.Components = []string{"runtime", "audit", "snapshot"}
		}
		if len(req.Components) == 0 || len(req.Components) > 4 {
			s.writeError(w, r, ErrField("components", "Choose at least one export component."))
			return
		}
		for i, component := range req.Components {
			if !slices.Contains([]string{"runtime", "client", "audit", "snapshot"}, component) || slices.Contains(req.Components[:i], component) {
				s.writeError(w, r, ErrField("components", "Choose server records, app logs, settings changes or the health snapshot."))
				return
			}
		}
		s.supportExport(w, r, req)
	})
}

// mayReadMessages admits the owner and the administrators whose account has every library:
// messages name the files of every library, which an administrator held to some may not read.
func (s *Server) mayReadMessages(r *http.Request) error {
	all, err := s.db.HasAllLibraries(r.Context(), CallerFrom(r.Context()).UserID)
	if err != nil {
		return err
	}
	if !all {
		return ErrNotPermitted()
	}
	return nil
}

func logLine(e serverlog.Entry) LogLine {
	return LogLine{Time: e.Time.UTC(), Level: e.Level, Kind: e.Kind, Message: e.Message, Attrs: e.Attrs}
}

func (s *Server) detailUntil() *time.Time {
	if s.serverLog == nil {
		return nil
	}
	if until := s.serverLog.DetailUntil(); !until.IsZero() {
		utc := until.UTC()
		return &utc
	}
	return nil
}

// logCallerStillAllowed re-checks session/key revocation, admin/owner role, library scope,
// account limits, and owner-only away policy while an admin log stream is open.
func (s *Server) logCallerStillAllowed(ctx context.Context, r *http.Request, c Caller) bool {
	if c.Key {
		if c.KeyID <= 0 {
			return false
		}
		role, ok, err := s.db.KeyStillActive(ctx, c.KeyID, c.UserID, c.ProfileID, s.now())
		if err != nil || !ok || (role != "owner" && role != "admin") {
			return false
		}
	} else {
		if c.SessionID == 0 || s.db.TokenRefused(c.SessionID, c.Stamp) {
			return false
		}
		st, err := s.db.SessionState(ctx, c.SessionID, s.now())
		if err != nil {
			return false
		}
		live := claimsOf(st)
		if live.Enrol || (live.Role != "owner" && live.Role != "admin") {
			return false
		}
	}
	if err := s.db.AccountOpen(ctx, c.UserID, s.fromHome(r), s.now()); err != nil {
		return false
	}
	if err := s.refuseNonOwnerAway(r.WithContext(ctx), c.UserID); err != nil {
		return false
	}
	all, err := s.db.HasAllLibraries(ctx, c.UserID)
	return err == nil && all
}

func (s *Server) followLog(w http.ResponseWriter, r *http.Request) {
	c := CallerFrom(r.Context())
	ctx, leave := s.feeds.joinLog(r.Context(), c)
	defer leave()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	flusher, _ := w.(http.Flusher)
	if s.serverLog == nil {
		return
	}
	fmt.Fprint(w, ": connected\n\n")
	if flusher != nil {
		flusher.Flush()
	}
	heartbeat, end := time.NewTicker(eventsHeartbeat), time.NewTimer(followFor)
	defer heartbeat.Stop()
	defer end.Stop()
	var seq int64
	for {
		dbWake := s.db.NextCommit()
		policyWake := s.feeds.nextWake()
		if !s.logCallerStillAllowed(ctx, r, c) {
			return
		}
		lines, more := s.serverLog.Since(seq)
		if len(lines) > 0 {
			if !s.logCallerStillAllowed(ctx, r, c) {
				return
			}
			for _, e := range lines {
				seq = e.Seq
				if kind := r.URL.Query().Get("kind"); kind != "" && e.Kind != kind {
					continue
				}
				raw, _ := json.Marshal(logLine(e))
				fmt.Fprintf(w, "event: line\ndata: %s\n\n", raw)
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	wait:
		for {
			select {
			case <-ctx.Done():
				return
			case <-s.stopping:
				return
			case <-end.C:
				return
			case <-dbWake:
				break wait
			case <-policyWake:
				break wait
			case <-heartbeat.C:
				if !s.logCallerStillAllowed(ctx, r, c) {
					return
				}
				fmt.Fprint(w, ": still here\n\n")
				if flusher != nil {
					flusher.Flush()
				}
			case <-more:
				break wait
			}
		}
	}
}

// pathLike finds a file path: from a drive letter or a slash to where Go ends a path in an
// error (": ") or to the end of the text. A path can hold spaces, so this errs towards hiding
// the rest of a sentence. The API's own addresses (/v1/...) are left as they are.
var pathLike = regexp.MustCompile(`(?:[A-Za-z]:\\|/)[^\n"<>|]*?(?:: |$)`)

func hidePaths(text string) string {
	return pathLike.ReplaceAllStringFunc(text, func(p string) string {
		if strings.HasPrefix(p, "/v1/") {
			return p
		}
		if strings.HasSuffix(p, ": ") {
			return "[path]: "
		}
		return "[path]"
	})
}

// cleanValues cleans every string inside a JSON document, as decoded: a Windows path is
// written with doubled backslashes in JSON and would not be found in its text.
func cleanValues(raw json.RawMessage, clean func(string) string) json.RawMessage {
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return raw
	}
	var walk func(any) any
	walk = func(v any) any {
		switch t := v.(type) {
		case string:
			return clean(t)
		case []any:
			for i := range t {
				t[i] = walk(t[i])
			}
		case map[string]any:
			for k := range t {
				t[k] = walk(t[k])
			}
		}
		return v
	}
	out, _ := json.Marshal(walk(v))
	return out
}

// supportExport writes a zip of the messages and activity of the last days, the settings
// without secrets and what this server is. It is made as it is sent and never kept. It holds
// no media, no database and no credentials.
func (s *Server) supportExport(w http.ResponseWriter, r *http.Request, req SupportExportRequest) {
	to := s.now()
	from := to.AddDate(0, 0, -req.Days)
	if req.WindowMinutes != 0 {
		from = to.Add(-time.Duration(req.WindowMinutes) * time.Minute)
	}
	includes := func(part string) bool { return slices.Contains(req.Components, part) }
	clean := func(text string) string {
		text = serverlog.Clean(text)
		if req.IncludePaths {
			return text
		}
		return hidePaths(text)
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="portico-support-`+s.now().Format("2006-01-02")+`.zip"`)
	w.Header().Set("Cache-Control", "no-store")
	z := zip.NewWriter(w)
	defer z.Close()
	add := func(name string) *json.Encoder {
		f, _ := z.Create(name)
		return json.NewEncoder(f)
	}
	server := add("server.json")
	server.Encode(map[string]any{"version": s.version, "id": s.id, "os": runtime.GOOS, "arch": runtime.GOARCH, "processors": runtime.NumCPU(),
		"go": runtime.Version(), "madeAt": to.UTC(), "from": from.UTC(), "to": to.UTC(), "components": req.Components, "pathsIncluded": req.IncludePaths})
	if includes("snapshot") {
		settingsOut := map[string]json.RawMessage{}
		for _, name := range s.settings.Names() {
			if doc, err := s.settings.Read(name); err == nil {
				settingsOut[name] = cleanValues(doc.Values, clean)
			}
		}
		add("settings.json").Encode(settingsOut)
		capabilities, _ := json.Marshal(s.serverCapabilities(r.Context()))
		add("capabilities.json").Encode(cleanValues(capabilities, clean))
	}

	if includes("runtime") && s.serverLog != nil {
		messages := add("messages.jsonl")
		for _, file := range s.serverLog.Files(from) {
			serverlog.Lines(file, func(e serverlog.Entry) {
				if e.Time.Before(from) || e.Time.After(to) {
					return
				}
				line := logLine(e)
				line.Message = clean(line.Message)
				for k, v := range line.Attrs {
					line.Attrs[k] = clean(v)
				}
				messages.Encode(line)
			})
		}
	}
	if includes("audit") {
		activity := add("activity.jsonl")
		var after int64
		for written := 0; written < 100_000; {
			list, err := s.db.ActivityRecord(r.Context(), "", after, 1000)
			if err != nil {
				s.log.Error("the activity record could not be read for a support export", "error", err)
				break
			}
			for _, a := range list {
				if a.At.Before(from) || a.At.After(to) {
					continue
				}
				activity.Encode(ActivityEntry{At: a.At.UTC(), Actor: a.Actor, Action: a.Action, Target: clean(a.Target), Detail: clean(a.Detail)})
				written++
			}
			if len(list) < 1000 || list[len(list)-1].At.Before(from) {
				break
			}
			after = list[len(list)-1].ID
		}
	}
	if includes("client") {
		logs := add("app-logs.jsonl")
		var after int64
		for {
			reports, err := s.db.Reports(r.Context(), db.ReportQuery{After: after, Limit: 1000})
			if err != nil {
				s.log.Error("app logs could not be read for a support export", "error", err)
				return
			}
			for _, report := range reports {
				if report.CreatedAt.Before(from) || report.CreatedAt.After(to) || report.LogHash == "" {
					continue
				}
				raw, err := os.ReadFile(s.reportLogPath(report.LogHash))
				if err != nil {
					continue
				}
				if log := supportAppLog(raw, from, to); log != "" {
					logs.Encode(map[string]any{"reportId": report.PublicID, "createdAt": report.CreatedAt.UTC(), "log": log})
				}
			}
			if len(reports) < 1000 || reports[len(reports)-1].CreatedAt.Before(from) {
				break
			}
			after = reports[len(reports)-1].ID
		}
	}
}

// validLogKind keeps the filter choices tied to the server components that write them.
func validLogKind(kind string) bool {
	return kind == "" || kind == "server" || kind == "playback" || kind == "scan" || kind == "network"
}
