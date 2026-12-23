// Package api is Portico's HTTP API. Each area keeps its routes, its request and response
// shapes and its refusals in one file; this file is what they all hang on.
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/artwork"
	"github.com/PorticoMediaServer/portico/server/internal/auth"
	"github.com/PorticoMediaServer/portico/server/internal/db"
	"github.com/PorticoMediaServer/portico/server/internal/jobs"
	"github.com/PorticoMediaServer/portico/server/internal/playback"
	"github.com/PorticoMediaServer/portico/server/internal/playqueue"
	"github.com/PorticoMediaServer/portico/server/internal/remote"

	"github.com/PorticoMediaServer/portico/server/internal/scan"
)

// APIMajor is the number in the path. It changes only for a break old apps could not survive.
const APIMajor = 1

// maxBody bounds a JSON request body. Uploads get their own routes and their own limits.
const maxBody = 64 << 10

// Server answers the API from one database.
type Server struct {
	db     *db.DB
	tokens *auth.Tokens
	// passwords is replaced by tests with a cheap hasher.
	passwords *auth.Passwords
	log       *slog.Logger
	scans     *scan.Manager
	// web, when set, answers every address that is not the API's with the web app.
	web http.Handler
	// jobs runs slow work in the background. Each area registers its kinds in New, before
	// the jobs left from the last run are taken up again.
	jobs *jobs.Runner
	// dataDir is the server's own folder, which no library may be, hold or be inside.
	dataDir  string
	mux      *http.ServeMux
	version  string
	id       string
	identity identity
	routes   []*Route
	// clock is where the server reads the time. Its background work reads it from the moment
	// the server is made, so it is replaced only through setClock. See now.
	clock atomic.Pointer[func() time.Time]
	// background is the work the server does by itself. See goBackground.
	background sync.WaitGroup
	// artwork is where pictures are kept. See images.go.
	artwork *artwork.Store
	// matchPosters are the addresses of match candidates' posters (match_posters.go).
	matchPosters matchPosters
	// playback runs the viewing sessions. See playback.go.
	playback      *playback.Service
	playbackGuard playbackGuard
	// queues builds and runs play queues. See queues.go.
	queues  *playqueue.Service
	network networkState
	media   func(w http.ResponseWriter, r *http.Request, grant, file string)
	// feeds caps the change feeds each sign-in holds open. See catalogue.go.
	feeds feeds
	// stopping is closed when the server begins to stop. See EndHeldReplies.
	stopping     chan struct{}
	stoppingOnce sync.Once
	// remote opens the owner's remote sources. See remote_sources.go.
	remote *remote.Registry
	// driveSignIns are Google sign-ins for Drive sources under way.
	driveSignIns remote.DriveSignIns
	// keyRequests slows a key that makes too many requests. See key_check.go.
	keyRequests keyRequests
	// tvCodeRates limits unauthenticated TV code start/collect requests per IP. See codes.go.
	tvCodeRates codeRateBuckets

	// The newer areas each keep their fields in a type of their own, in area_<name>.go,
	// beside their start-up. Nothing below this line changes when an area grows.
	consoleArea
	setupArea
	toolsArea
	castArea
	togetherArea
	downloadsArea
	readingArea
	liveTVArea
	metadataArea
}

// Route is one operation, kept so the contract can be generated and the operation budget counted.
type Route struct {
	Pattern string
	Access  Access
	// Scope is what an API key or personal token needs to call the route. Handle sets it
	// from the access and the method; a route that needs something else says so.
	Scope    Scope
	Request  reflect.Type
	Response reflect.Type
	// Status is the status of a reply with a body when it is not 200: 202 for a slow write
	// that answers with a job to watch.
	Status int
	// Statuses lists all HTTP success status codes emitted by a route whose handler picks
	// a status dynamically (for example 201/202), for OpenAPI generation.
	Statuses []int
	// ResponseContentType names the media type for non-JSON or streaming responses
	// (such as text/event-stream, image/*, application/octet-stream, application/zip).
	ResponseContentType string
	// RequestContentType names the media type for non-JSON uploads (such as image/*).
	RequestContentType string
	// Confirm describes the required confirm query of a destructive handler.
	Confirm string
	// BodyLimit is the largest request body the route takes, when it is not maxBody.
	BodyLimit int64
	// Enrolling routes also take a sign-in that may only set up two-step sign-in.
	Enrolling bool
	// WeakETag enables semantic weak ETag and If-None-Match 304 handling on GET/HEAD replies.
	WeakETag bool
}

// Scope is what a key made for a tool must have been given to use a route. A signed-in
// person is not limited by scopes, and no scope lets a key do more than its account may.
type Scope string

const (
	// ScopeOpen routes need no sign-in at all.
	ScopeOpen Scope = "open"
	// ScopeRead: look at libraries, titles, playback options, active sessions, receivers and the account's own state.
	ScopeRead Scope = "read"
	// ScopePlayback: change watch state and lists, open books, ask receivers and remotely
	// control or stop active playback sessions. Starting a device session stays ScopeSession.
	ScopePlayback Scope = "playback"
	// ScopeLibrary: scan, match and edit what is in the libraries. Deleting files is ScopeAdmin.
	ScopeLibrary Scope = "library"
	// ScopeAdmin: everything else the account behind the key may administer.
	ScopeAdmin Scope = "admin"
	// ScopeSession routes take only a signed-in person on a device: signing in and out, passwords and
	// two-step sign-in, profiles, devices, device-bound playback sessions and receiver registration, and making keys. A key never mints or widens another.
	ScopeSession Scope = "session"
)

// GrantableScopes are the scopes a key can be given.
var GrantableScopes = []Scope{ScopeRead, ScopePlayback, ScopeLibrary, ScopeAdmin}

func defaultScope(pattern string, access Access) Scope {
	switch {
	case access == Public:
		return ScopeOpen
	case access == Admin || access == Owner:
		return ScopeAdmin
	case access == WithProfile && strings.HasPrefix(pattern, "GET "):
		return ScopeRead
	case access == WithProfile:
		return ScopePlayback
	}
	return ScopeSession
}

// Access is who may call a route. It is checked before the body is read.
type Access int

const (
	// Public routes need no sign-in.
	Public Access = iota
	// SignedIn routes need a current access token; a profile need not be selected yet.
	SignedIn
	// WithProfile routes act for a viewing profile, so one must be selected.
	WithProfile
	// Admin routes need an admin or the owner, on that account's main profile.
	Admin
	// Owner routes need the owner, on the owner's main profile.
	Owner
)

// Page is the answer of every list route. NextCursor is absent on the last page; a list
// short enough to come whole never has one.
type Page[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

// None is the request type of a route with no body, and the response type of one that answers 204.
type None struct{}

// Jobs is the runner of background jobs, for the server to wait on when it stops.
func (s *Server) Jobs() *jobs.Runner { return s.jobs }

// New builds the server and registers every area's routes. dataDir is the folder the
// server keeps its files in.
func New(ctx context.Context, d *db.DB, dataDir, version string, log *slog.Logger) (*Server, error) {
	key, err := d.SettingOrCreate(ctx, "auth.signing_key", auth.NewKey)
	if err != nil {
		return nil, err
	}
	tokens, err := auth.NewTokens(key)
	if err != nil {
		return nil, err
	}
	seed, err := d.SettingOrCreate(ctx, "server.identity_key", auth.NewKey)
	if err != nil {
		return nil, err
	}
	identity, err := newIdentity(seed)
	if err != nil {
		return nil, err
	}
	s := &Server{db: d, dataDir: dataDir, tokens: tokens, log: log, mux: http.NewServeMux(), version: version, id: identity.id, identity: identity,
		passwords: auth.NewPasswords(auth.PasswordCost, auth.PINCost), stopping: make(chan struct{})}
	s.setClock(time.Now)
	s.systemRoutes()
	s.identityRoutes()
	s.authRoutes()
	s.profileRoutes()
	s.preferenceRoutes()
	s.deviceRoutes()
	s.memberRoutes()
	s.invitationRoutes()
	s.keyRoutes()
	s.catalogueRoutes()
	s.topShelfRoutes()
	s.tagRoutes()
	s.itemFileRoutes()
	s.artwork = artwork.New(dataDir)
	s.imageRoutes()
	s.matchPosterRoutes()
	if s.remote, err = remote.NewRegistry(d, dataDir); err != nil {
		return nil, err
	}
	s.remoteSourceRoutes()
	s.historyRoutes()
	s.listRoutes()
	s.stateBatchRoutes()
	s.playback = playback.New(d, playback.NoEngine{}, playback.NoEngine{}, log.With("log_kind", "playback"), func() time.Time { return s.now() })
	s.db.WatchSessions(s.playbackSessionsChanged)
	s.goBackground(func() { s.playback.Run(ctx) })
	s.playbackRoutes()
	s.queues = playqueue.New(d, s.playback, func() time.Time { return s.now() })
	s.queueRoutes()
	s.subtitleRoutes()

	s.jobs = jobs.New(ctx, d, log)
	s.scans = scan.NewManager(s.jobs, &scan.Scanner{DB: d, DataDir: dataDir, Prober: scan.FileProber{DataDir: dataDir}, Pictures: s.artwork, Log: log.With("log_kind", "scan"),
		Remote: s.remote.Open, ReaderProber: scan.RemoteProber{}, STRM: s.STRMSources()})
	s.libraryRoutes()
	s.jobRoutes()
	// The newer areas start themselves, in this fixed order (the console first: its settings
	// are what the others read). An area adds to its own start function, never to this list.
	for _, start := range []func(context.Context) error{
		s.startConsole, s.startSetup, s.startTools, s.startTogether, s.startDownloads, s.startReading, s.startLiveTV, s.startMetadata, s.startMusic, s.startActivity,
	} {
		if err := start(ctx); err != nil {
			return nil, err
		}
	}
	// Every kind of job is registered by now: the jobs asked for before the server last
	// stopped are taken up again.
	if err := s.jobs.Resume(); err != nil {
		return nil, err
	}
	s.goBackground(func() { s.jobs.RunTidy(ctx) })
	return s, nil
}

// goBackground runs work the server does by itself, which must stop when the context given to
// New ends. Wait waits for it.
func (s *Server) goBackground(run func()) {
	s.background.Add(1)
	go func() {
		defer s.background.Done()
		run()
	}()
}

// Wait returns, once the context given to New has ended, when everything the server does by
// itself has stopped and written what it had to: jobs in hand put back to waiting, every
// area's background work. Only then may the database close. It gives up when ctx ends.
func (s *Server) Wait(ctx context.Context) {
	stopped := make(chan struct{})
	go func() {
		s.background.Wait()
		close(stopped)
	}()
	select {
	case <-stopped:
	case <-ctx.Done():
		return
	}
	s.jobs.Wait(ctx)
}

// EndHeldReplies ends the replies the server holds open for as long as an app listens: the
// change feed and the followed log. A stopping server calls it first. Without it those
// replies, one for every open app, keep the stop waiting until its time runs out. An app
// takes the ended feed as it takes any dropped one, and connects again.
func (s *Server) EndHeldReplies() { s.stoppingOnce.Do(func() { close(s.stopping) }) }

// RemoteSources opens the owner's remote sources for the scanner and for playback.
func (s *Server) RemoteSources() *remote.Registry { return s.remote }

// ServeWebWith gives the server the web app to answer with at every address that is not the
// API's. Call it before serving.
func (s *Server) ServeWebWith(web http.Handler) { s.web = web }

// now is the server's time.
func (s *Server) now() time.Time { return (*s.clock.Load())() }

// setClock replaces the server's clock, which tests do while its background work runs.
func (s *Server) setClock(now func() time.Time) { s.clock.Store(&now) }

// Routes lists every registered operation.
func (s *Server) Routes() []*Route { return s.routes }

type contextKey int

const (
	requestIDKey contextKey = iota
	callerKey
	// presetCallerKey carries the caller of a request the server makes to itself for an
	// outside tool (the compatible routes, the assistant address). Only code in this process
	// can set it; the route's own checks still apply.
	presetCallerKey
	// responseHeaderKey lets keyCheck emit RateLimit-* headers on API-key and personal-token responses.
	responseHeaderKey
)

// RequestID returns the id this request is logged under and that its error body carries.
func RequestID(ctx context.Context) string {
	id, _ := ctx.Value(requestIDKey).(string)
	return id
}

// ServeHTTP gives every request an id, turns a panic into the standard error, and routes.
func (s *Server) ServeHTTP(sent http.ResponseWriter, r *http.Request) {
	id := db.NewID("req")
	w, done := limitStalls(sent, r)
	defer done()
	w.Header().Set("X-Request-Id", id)
	ctx := context.WithValue(r.Context(), requestIDKey, id)
	ctx = context.WithValue(ctx, responseHeaderKey, w.Header())
	r = r.WithContext(ctx)
	defer func() {
		if p := recover(); p != nil {
			if p == http.ErrAbortHandler {
				panic(p)
			}
			s.log.Error("request panicked", "requestId", id, "path", r.URL.Path, "panic", p)
			s.writeError(w, r, errors.New("panic"))
		}
	}()
	// An allowed web origin may read every answer, a refusal included, and its preflight is
	// answered here: it carries no token and reaches nothing. See cors.go.
	if s.crossOrigin(w, r) {
		return
	}
	// What the owner allows from outside the home networks is decided before anything else.
	if e := s.outsideRefusal(r); e != nil {
		s.writeError(w, r, e)
		return
	}
	// Outside tools answer some addresses of their own. See area_tools.go.
	if s.serveTools(w, r) {
		return
	}
	if _, pattern := s.mux.Handler(r); pattern == "" {
		// An address that is no route of the API, and is not under /v1/ at all, is the web
		// app's: its files, and the pages inside it. Nothing under /v1/ ever goes there.
		if s.web != nil && r.URL.Path != "/v1" && !strings.HasPrefix(r.URL.Path, "/v1/") {
			s.web.ServeHTTP(w, r)
			return
		}
		// A token that is no longer good is told so whatever the address, so an app that
		// asks for something this server does not have still learns to renew its sign-in.
		if strings.HasPrefix(r.URL.Path, "/v1/") && r.Header.Get("Authorization") != "" {
			if _, err := s.admit(r, &Route{Access: SignedIn, Scope: ScopeRead}); err != nil {
				if e, ok := asError(err); !ok || e.Status == http.StatusUnauthorized {
					s.writeError(w, r, err)
					return
				}
			}
		}
		// The mux would answer in plain text. Say the same thing in the API's error format.
		probe := &statusOnly{}
		s.mux.ServeHTTP(probe, r)
		if probe.status == http.StatusMethodNotAllowed {
			w.Header().Set("Allow", probe.Header().Get("Allow"))
			s.writeError(w, r, refusal(http.StatusMethodNotAllowed, "method_not_allowed", "This address does not take that method.", false))
			return
		}
		s.writeError(w, r, ErrNotFound())
		return
	}
	s.serveCompressed(w, r, s.mux.ServeHTTP)
}

type statusOnly struct {
	header http.Header
	status int
}

func (p *statusOnly) Header() http.Header {
	if p.header == nil {
		p.header = http.Header{}
	}
	return p.header
}
func (p *statusOnly) Write(b []byte) (int, error) { return len(b), nil }
func (p *statusOnly) WriteHeader(status int)      { p.status = status }

// Handle registers one JSON operation. pattern is a ServeMux pattern such as
// "POST /v1/profiles/{id}/select". The caller is checked against access, the body is read
// into Req (or must be absent when Req is None), and the reply is Resp as JSON, or 204
// when Resp is None. Returning an *Error refuses the request; any other error is a 500
// that is logged with the request id and tells the client nothing. The returned route can
// be given a Scope other than the default while routes are being registered.
func Handle[Req, Resp any](s *Server, pattern string, access Access, fn func(r *http.Request, req Req) (Resp, error)) *Route {
	noBody := reflect.TypeFor[Req]() == reflect.TypeFor[None]()
	noReply := reflect.TypeFor[Resp]() == reflect.TypeFor[None]()
	route := &Route{Pattern: pattern, Access: access, Scope: defaultScope(pattern, access), Request: reflect.TypeFor[Req](),
		Response: reflect.TypeFor[Resp]()}
	s.routes = append(s.routes, route)
	s.mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		r, err := s.admit(r, route)
		if err != nil {
			s.writeError(w, r, err)
			return
		}
		// A route that needs no sign-in takes only what a foreign page cannot send unasked. See cors.go.
		if err := unaskedPost(r, route); err != nil {
			s.writeError(w, r, err)
			return
		}
		var req Req
		limit := int64(maxBody)
		if route.BodyLimit > 0 {
			limit = route.BodyLimit
		}
		if err := readBodyLimit(w, r, &req, noBody, limit); err != nil {
			s.writeError(w, r, err)
			return
		}
		r = r.WithContext(context.WithValue(r.Context(), responseHeadersKey{}, w.Header()))
		resp, err := fn(r, req)
		if err != nil {
			s.writeError(w, r, err)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if noReply {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		status := route.Status
		if special, ok := any(resp).(replier); ok {
			if own := special.reply(w.Header()); own != 0 {
				status = own
			}
		}
		if route.WeakETag && (r.Method == http.MethodGet || r.Method == http.MethodHead) && (status == 0 || status == http.StatusOK) {
			buf := getJSONBuf()
			defer putJSONBuf(buf)
			if err := json.NewEncoder(buf).Encode(resp); err != nil {
				s.writeError(w, r, err)
				return
			}
			body := buf.Bytes()
			tag := weakETag(body)
			w.Header().Set("ETag", tag)
			if cc := w.Header().Get("Cache-Control"); cc == "" || cc == "no-store" {
				w.Header().Set("Cache-Control", "private, no-cache")
			}
			if matchIfNoneMatch(r.Header.Values("If-None-Match"), tag) {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if status != 0 {
				w.WriteHeader(status)
			}
			_, _ = w.Write(body)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if status != 0 {
			w.WriteHeader(status)
		}
		json.NewEncoder(w).Encode(resp)
	})
	return route
}

// replier is a response that is not a plain 200: it can set headers (an ETag) and return a
// status other than 200 (201 for something created, 202 for a start still preparing).
// Returning 0 leaves the status alone.
type replier interface{ reply(h http.Header) int }

type responseHeadersKey struct{}

// setResponseHeader sets a header on the current Handle response, including
// 204 No Content handlers that return None without changing their schema.
func setResponseHeader(r *http.Request, key, value string) {
	if h, ok := r.Context().Value(responseHeadersKey{}).(http.Header); ok && value != "" {
		h.Set(key, value)
	}
}

// ReturnsETag reports whether responses of type t emit an ETag header via replier.
func ReturnsETag(t reflect.Type) bool {
	if t == nil {
		return false
	}
	v := reflect.New(t)
	if f := v.Elem().FieldByName("Revision"); f.IsValid() && f.CanSet() && f.Kind() == reflect.String {
		f.SetString("1")
	}
	if rep, ok := v.Elem().Interface().(replier); ok {
		h := http.Header{}
		rep.reply(h)
		return h.Get("ETag") != ""
	}
	return false
}

// ReturnsStatus reports the fixed HTTP status code emitted by a response type via replier,
// or 0 if the type uses the default status or selects its status dynamically per instance.
func ReturnsStatus(t reflect.Type) int {
	if t == nil || t == reflect.TypeFor[MCPReply]() {
		return 0
	}
	v := reflect.New(t)
	if rep, ok := v.Elem().Interface().(replier); ok {
		return rep.reply(http.Header{})
	}
	return 0
}

// JSON is a value this server passes through as it is: a device's capability document, or
// facts the media engine writes for the player. The contract calls it unknown.
type JSON = json.RawMessage

// readBody reads a JSON body of at most maxBody into out. Fields this server does not know are
// ignored, so a newer app can talk to an older server; /v1/system says what the server
// understands.
func readBody(w http.ResponseWriter, r *http.Request, out any, noBody bool) error {
	return readBodyLimit(w, r, out, noBody, maxBody)
}

// readBodyLimit is readBody for a route that takes a body of at most limit.
func readBodyLimit(w http.ResponseWriter, r *http.Request, out any, noBody bool, limit int64) error {
	body := http.MaxBytesReader(w, r.Body, limit)
	if noBody {
		// Many HTTP libraries send an empty object, "{}", with every request; it says nothing.
		raw, err := io.ReadAll(body)
		var empty map[string]json.RawMessage
		if len(bytes.TrimSpace(raw)) > 0 && (err != nil || json.Unmarshal(raw, &empty) != nil || empty == nil || len(empty) > 0) {
			return ErrInvalid("This request takes no body.")
		}
		return nil
	}
	// A route whose body is all optional may be sent with none.
	if r.ContentLength == 0 {
		return nil
	}
	if kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); kind != "application/json" {
		return refusal(http.StatusUnsupportedMediaType, "unsupported_media_type", "Send the request as application/json.", false)
	}
	dec := json.NewDecoder(body)
	if err := dec.Decode(out); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return refusal(http.StatusRequestEntityTooLarge, "body_too_large", "The request is too large.", false)
		}
		return ErrInvalid("The request body is not valid JSON for this request.")
	}
	if dec.More() {
		return ErrInvalid("The request body holds more than one JSON value.")
	}
	return nil
}

func (s *Server) writeError(w http.ResponseWriter, r *http.Request, err error) {
	e, ok := asError(s.accountLimitRefusal(r, err))
	if !ok {
		// A client that went away is not a server fault worth a log line.
		if !errors.Is(err, context.Canceled) {
			s.log.Error("request failed", "requestId", RequestID(r.Context()), "method", r.Method, "path", r.URL.Path, "error", err)
		}
		e = refusal(http.StatusInternalServerError, "internal", "The request could not be completed.", false)
	}
	out := *e
	s.tellBlocked(r, &out)
	out.RequestID = RequestID(r.Context())
	if out.RetryAfterMs > 0 {
		w.Header().Set("Retry-After", strconv.FormatInt((out.RetryAfterMs+999)/1000, 10))
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(out.Status)
	json.NewEncoder(w).Encode(errorBody{out})
}

// Caller is who a request acts for, taken from its access token or its key.
type Caller struct {
	// SessionID is 0 for a request made with a key.
	SessionID int64
	UserID    int64
	// ProfileID is 0 until a profile has been selected.
	ProfileID int64
	// Role is owner, admin or member, or account before a profile is selected. A profile
	// other than the account's main one is always a member, whoever owns the account.
	Role string
	// Manage says the caller is on the account's main profile, and so may change the account
	// itself: its profiles, devices, sessions and password.
	Manage bool
	// Key says the request came with a key, token or app password rather than a sign-in.
	Key bool
	// Enrol says the caller may only set up two-step sign-in, which the owner requires.
	Enrol bool
	// PINStale says the caller is on the account's main profile, entered it with a remembered
	// PIN, and has not typed the PIN in the last hour. It does everything the profile can
	// except what pinRecheck guards.
	PINStale bool
	// KeyScopes are what the key may do; nil for a signed-in person and for an app password.
	KeyScopes []string
	// KeyID is the key's own row, for a key, token or app password; 0 for a signed-in person.
	KeyID int64
	// KeyPublicID and KeyName identify the key when it asks or controls a receiver.
	KeyPublicID string
	KeyName     string
	// Stamp is the token's place in the order of session changes: what a book's address
	// carries so that it ends when this sign-in changes.
	Stamp db.TokenStamp
}

// CallerFrom returns the signed-in caller of a route whose access is not Public.
func CallerFrom(ctx context.Context) Caller {
	c, _ := ctx.Value(callerKey).(Caller)
	return c
}

// keyPrefix starts every API key and personal token, so one is told from a session's token at a glance.
const keyPrefix = "pk_"

// admit checks the bearer token or key against what the route needs.
func (s *Server) admit(r *http.Request, route *Route) (*http.Request, error) {
	if route.Access == Public {
		return r, nil
	}
	token, hasToken := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	var c Caller
	if preset, ok := r.Context().Value(presetCallerKey).(Caller); ok {
		c = preset
		switch {
		case c.Key && route.Scope == ScopeSession:
			return r, refusal(http.StatusForbidden, "session_required", "This needs a signed-in person, not a key.", false)
		case c.KeyScopes != nil && !contains(c.KeyScopes, string(route.Scope)) && !contains(c.KeyScopes, string(ScopeAdmin)):
			return r, refusal(http.StatusForbidden, "insufficient_scope", "This key was not given the scope this needs.", false)
		}
	} else if !hasToken {
		return r, ErrUnauthorized()
	} else if strings.HasPrefix(token, keyPrefix) {
		key, err := s.db.KeyCaller(r.Context(), keyHash(token), s.now())
		if c, err = s.keyCheck(r, key, err, route.Scope); err != nil {
			return r, err
		}
	} else {
		claims, err := s.tokens.CheckAccess(token, s.now())
		// A token of a session that has since been ended, or whose profile or role has changed,
		// is refused although it has not expired. The app renews and carries on, or signs in.
		// One from before the server last started is checked against the database instead.
		stamp := db.TokenStamp{Boot: claims.Boot, Seq: claims.Seq}
		if err != nil || s.db.TokenRefused(claims.SessionID, stamp) || s.db.EarlierRun(stamp) && !s.stillTrue(r.Context(), claims) {
			return r, ErrUnauthorized()
		}
		c = Caller{SessionID: claims.SessionID, UserID: claims.UserID, ProfileID: claims.ProfileID, Role: claims.Role, Manage: claims.Manage, Enrol: claims.Enrol,
			PINStale: claims.Manage && claims.ManageUntil != 0 && s.now().UnixMilli() >= claims.ManageUntil,
			Stamp:    db.TokenStamp{Boot: claims.Boot, Seq: claims.Seq}}
		// A key is held to this in keyCheck, and a request the server makes to itself was
		// judged where it came in: it carries no address of its own to judge again.
		if err := s.refuseNonOwnerAway(r, c.UserID); err != nil {
			return r, err
		}
	}
	if c.Role == roleCast {
		if may, err := s.castMay(r, route.Pattern, c); err != nil {
			return r, err
		} else if !may {
			return r, refusal(http.StatusForbidden, "playback_only", "This sign-in can only play what it was sent.", false)
		}
	}
	switch {
	case c.Enrol && !route.Enrolling:
		return r, refusal(http.StatusForbidden, "two_step_setup_required", "Set up two-step sign-in to finish signing in.", false)
	case route.Access == WithProfile && c.ProfileID == 0:
		return r, ErrConflict("profile_selection_required", "Choose a profile to continue.")
	case route.Access == Admin && c.Role != "owner" && c.Role != "admin", route.Access == Owner && c.Role != "owner":
		return r, ErrNotPermitted()
	}
	if err := s.pinRecheck(r, route, c); err != nil {
		return r, err
	}
	return r.WithContext(context.WithValue(r.Context(), callerKey, c)), nil
}
