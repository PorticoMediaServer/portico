package api

import (
	"context"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// asked sends a request as a browser page at an origin would, and returns the answer.
func asked(s *Server, origin, method, path, token string, headers ...string) *httptest.ResponseRecorder {
	r := newRequest(method, path, token, nil)
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	for n := 0; n+1 < len(headers); n += 2 {
		r.Header.Set(headers[n], headers[n+1])
	}
	return serve(s, r)
}

// readable is whether a browser would let a page at origin read this answer.
func readable(w *httptest.ResponseRecorder, origin string) bool {
	return w.Header().Get("Access-Control-Allow-Origin") == origin
}

// Portico's hosted web app, running in a person's browser, may read this server's answers:
// what needs no sign-in and, with the person's token, what does. No answer ever says "any
// origin" or asks the browser to send cookies.
func TestTheHostedWebAppMayReadAnswers(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	owner := onMainProfile(t, s)
	const hosted = "https://web.getportico.tv"
	for name, w := range map[string]*httptest.ResponseRecorder{
		"without a sign-in": asked(s, hosted, "GET", "/v1/system", ""),
		"signed in":         asked(s, hosted, "GET", "/v1/libraries", owner.AccessToken),
		"a refusal":         asked(s, hosted, "GET", "/v1/libraries", ""),
		"no such address":   asked(s, hosted, "GET", "/v1/nothing-here", ""),
	} {
		if !readable(w, hosted) || w.Header().Get("Access-Control-Allow-Credentials") != "" || !slices.Contains(w.Header().Values("Vary"), "Origin") ||
			w.Header().Get("Access-Control-Expose-Headers") == "" {
			t.Errorf("%s: answered %d with headers %v", name, w.Code, w.Header())
		}
	}
	if w := asked(s, hosted, "GET", "/v1/libraries", owner.AccessToken); w.Code != 200 {
		t.Errorf("the hosted web app's signed-in read answered %d", w.Code)
	}
	if w := asked(s, hosted, "GET", "/v1/libraries", ""); w.Code != 401 {
		t.Errorf("being an allowed origin stood in for a sign-in: %d", w.Code)
	}
}

// A page anywhere else gets no leave to read anything, whatever it sends, and neither does
// an address made to look like an allowed one. The server still answers: it is the browser
// that keeps the answer from the page, and a program that is not a browser was never held
// by any of this.
func TestOtherOriginsAndLookAlikesMayNotReadAnswers(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	owner := onMainProfile(t, s)
	for _, origin := range []string{
		"https://evil.example",
		"https://web.getportico.tv.evil.example",
		"https://evilweb.getportico.tv",
		"https://getportico.tv",
		"http://web.getportico.tv",
		"https://web.getportico.tv:8443",
		"https://web.getportico.tv/",
		"https://WEB.getportico.tv",
		"https://web.getportico.tv https://evil.example",
		"null",
		"*",
		"http://example.com", // this server's own address in these tests: a same-origin page needs no leave
	} {
		for name, w := range map[string]*httptest.ResponseRecorder{
			"a read":      asked(s, origin, "GET", "/v1/system", ""),
			"with token":  asked(s, origin, "GET", "/v1/libraries", owner.AccessToken),
			"a preflight": asked(s, origin, "OPTIONS", "/v1/libraries", "", "Access-Control-Request-Method", "GET", "Access-Control-Request-Headers", "authorization"),
		} {
			h := w.Header()
			if h.Get("Access-Control-Allow-Origin") != "" || h.Get("Access-Control-Allow-Methods") != "" || h.Get("Access-Control-Allow-Headers") != "" ||
				h.Get("Access-Control-Allow-Credentials") != "" || !slices.Contains(h.Values("Vary"), "Origin") {
				t.Errorf("%s from %q: answered %d with headers %v", name, origin, w.Code, h)
			}
			if name == "a preflight" && w.Code < 400 {
				t.Errorf("a preflight from %q was answered %d", origin, w.Code)
			}
		}
	}
	// With no Origin at all (an app, a script, the server's own page reading) nothing changes.
	if w := asked(s, "", "GET", "/v1/libraries", owner.AccessToken); w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Errorf("a request with no origin: %d %v", w.Code, w.Header())
	}
}

// Portico's app on an LG or Samsung television is a page loaded from the set's own files, with
// the origin "null" (LG) or "file://" (Samsung). It may read answers, and have its preflights
// answered, only from a television's own browser engine; the same origins from a phone's or
// computer's browser, and any other origin from a television, are refused as before.
func TestTheLGAndSamsungAppsMayReadAnswers(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	owner := onMainProfile(t, s)
	const (
		lg       = "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36 WebAppManager"
		samsung  = "Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36"
		computer = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"
		phone    = "Mozilla/5.0 (Linux; Tizen 7.0; SAMSUNG SM-Z130H) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 Mobile Safari/537.36"
	)
	for _, tv := range []struct{ origin, agent string }{{"null", lg}, {"file://", samsung}, {"null", samsung}, {"file://", lg}} {
		read := asked(s, tv.origin, "GET", "/v1/libraries", owner.AccessToken, "User-Agent", tv.agent)
		if read.Code != 200 || !readable(read, tv.origin) || read.Header().Get("Access-Control-Allow-Credentials") != "" {
			t.Errorf("%q from %q: answered %d with headers %v", tv.origin, tv.agent, read.Code, read.Header())
		}
		pre := asked(s, tv.origin, "OPTIONS", "/v1/libraries", "", "User-Agent", tv.agent, "Access-Control-Request-Method", "GET", "Access-Control-Request-Headers", "authorization")
		if pre.Code != http.StatusNoContent || !readable(pre, tv.origin) {
			t.Errorf("preflight %q from %q: answered %d with headers %v", tv.origin, tv.agent, pre.Code, pre.Header())
		}
		if w := asked(s, tv.origin, "GET", "/v1/libraries", "", "User-Agent", tv.agent); w.Code != 401 {
			t.Errorf("being the TV app stood in for a sign-in: %d", w.Code)
		}
	}
	for _, refused := range []struct{ origin, agent string }{
		{"null", computer}, {"file://", computer}, {"null", phone}, {"null", ""},
		{"https://evil.example", lg}, {"file:///", samsung}, {"null ", lg}, {"*", lg},
	} {
		for name, w := range map[string]*httptest.ResponseRecorder{
			"a read":      asked(s, refused.origin, "GET", "/v1/system", "", "User-Agent", refused.agent),
			"a preflight": asked(s, refused.origin, "OPTIONS", "/v1/libraries", "", "User-Agent", refused.agent, "Access-Control-Request-Method", "GET"),
		} {
			if w.Header().Get("Access-Control-Allow-Origin") != "" || name == "a preflight" && w.Code < 400 {
				t.Errorf("%s, %q from %q: answered %d with headers %v", name, refused.origin, refused.agent, w.Code, w.Header())
			}
		}
	}
}

// Portico's desktop app shows the web app from its own files, at tauri://localhost (macOS, Linux)
// or http://tauri.localhost (Windows). It may read answers and have its preflights answered;
// look-alikes may not.
func TestTheDesktopAppMayReadAnswers(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	owner := onMainProfile(t, s)
	for _, origin := range []string{"tauri://localhost", "http://tauri.localhost"} {
		read := asked(s, origin, "GET", "/v1/libraries", owner.AccessToken)
		if read.Code != 200 || !readable(read, origin) || read.Header().Get("Access-Control-Allow-Credentials") != "" {
			t.Errorf("%q: answered %d with headers %v", origin, read.Code, read.Header())
		}
		pre := asked(s, origin, "OPTIONS", "/v1/libraries", "", "Access-Control-Request-Method", "GET", "Access-Control-Request-Headers", "authorization")
		if pre.Code != http.StatusNoContent || !readable(pre, origin) {
			t.Errorf("preflight %q: answered %d with headers %v", origin, pre.Code, pre.Header())
		}
	}
	for _, origin := range []string{"https://tauri.localhost", "tauri://localhost:1", "http://tauri.localhost.evil.example", "tauri://evil.example"} {
		if w := asked(s, origin, "GET", "/v1/system", ""); w.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("%q could read an answer: %v", origin, w.Header())
		}
	}
}

// Portico's Xbox app is served by its WebView2 host at http://xbox.portico.localhost. It may read
// answers and have its preflights answered, from any user agent (the same package runs on a
// Windows computer during development); look-alikes may not.
func TestTheXboxAppMayReadAnswers(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	owner := onMainProfile(t, s)
	const xbox = "http://xbox.portico.localhost"
	read := asked(s, xbox, "GET", "/v1/libraries", owner.AccessToken)
	if read.Code != 200 || !readable(read, xbox) || read.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Errorf("a read answered %d with headers %v", read.Code, read.Header())
	}
	pre := asked(s, xbox, "OPTIONS", "/v1/libraries", "", "Access-Control-Request-Method", "GET", "Access-Control-Request-Headers", "authorization")
	if pre.Code != http.StatusNoContent || !readable(pre, xbox) {
		t.Errorf("a preflight answered %d with headers %v", pre.Code, pre.Header())
	}
	if w := asked(s, xbox, "GET", "/v1/libraries", ""); w.Code != 401 {
		t.Errorf("being the Xbox app stood in for a sign-in: %d", w.Code)
	}
	for _, origin := range []string{"https://xbox.portico.localhost", "http://xbox.portico.localhost:8080", "http://xbox.portico.localhost.evil.example",
		"http://evil.xbox.portico.localhost", "http://portico.localhost", "http://XBOX.portico.localhost", "ms-appx-web://portico"} {
		if w := asked(s, origin, "GET", "/v1/system", ""); w.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("%q could read an answer: %v", origin, w.Header())
		}
	}
}

// Before a request that carries a token or a JSON body, a browser asks whether the page may
// send it. An allowed origin is told yes without any sign-in, since that question never
// carries one, and told which methods and headers it may use.
func TestAPreflightFromAnAllowedOriginIsAnsweredWithoutSignIn(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	onMainProfile(t, s)
	const hosted = "https://web.getportico.tv"
	for _, path := range []string{"/v1/libraries", "/v1/admin/settings/network", "/v1/auth/sign-in", "/v1/nothing-here"} {
		w := asked(s, hosted, "OPTIONS", path, "", "Access-Control-Request-Method", "PUT", "Access-Control-Request-Headers", "authorization, content-type, if-match")
		h := w.Header()
		if w.Code != http.StatusNoContent || !readable(w, hosted) || h.Get("Access-Control-Allow-Methods") != corsMethods ||
			h.Get("Access-Control-Allow-Headers") != corsHeaders || h.Get("Access-Control-Max-Age") == "" || h.Get("Access-Control-Allow-Credentials") != "" {
			t.Errorf("preflight for %s: answered %d with headers %v", path, w.Code, h)
		}
	}
	// The answer to the question changes nothing about the request that follows.
	if w := asked(s, hosted, "PUT", "/v1/admin/settings/network", ""); w.Code != 401 {
		t.Errorf("after a preflight, a save without a sign-in answered %d", w.Code)
	}
}

// Chromium's Private/Local Network Access preflight asks Access-Control-Request-Private-Network: true
// before letting https://web.getportico.tv (or an owner-allowed origin) reach a server on a LAN IP.
// Allowed origins get Access-Control-Allow-Private-Network: true; rejected origins get nothing.
func TestPrivateNetworkAccessPreflight(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	owner := onMainProfile(t, s)
	const (
		hosted = "https://web.getportico.tv"
		custom = "https://tools.example"
	)
	if got := status(t, s, "PUT", "/v1/admin/settings/network", owner.AccessToken, NetworkSettingsEdit{TrustedProxies: []string{}, WebOrigins: &[]string{custom}}); got != 200 {
		t.Fatalf("allowing custom origin answered %d", got)
	}
	for _, tc := range []struct {
		name   string
		origin string
		header string
		value  string
		method string
	}{
		{"hosted canonical", hosted, "Access-Control-Request-Private-Network", "true", "GET"},
		{"hosted lowercase header and uppercase value", hosted, "access-control-request-private-network", "TRUE", "POST"},
		{"hosted without request-method", hosted, "Access-Control-Request-Private-Network", "true", ""},
		{"owner-added origin", custom, "Access-Control-Request-Private-Network", "true", "GET"},
		{"desktop app origin", "tauri://localhost", "Access-Control-Request-Private-Network", "true", "GET"},
		{"Xbox app origin", "http://xbox.portico.localhost", "Access-Control-Request-Private-Network", "true", "GET"},
	} {
		headers := []string{tc.header, tc.value}
		if tc.method != "" {
			headers = append(headers, "Access-Control-Request-Method", tc.method)
		}
		w := asked(s, tc.origin, "OPTIONS", "/v1/system/identity-proof", "", headers...)
		h := w.Header()
		if w.Code != http.StatusNoContent || !readable(w, tc.origin) ||
			h.Get("Access-Control-Allow-Private-Network") != "true" ||
			h.Get("Access-Control-Allow-Credentials") != "" ||
			!slices.Contains(h.Values("Vary"), "Origin") ||
			!slices.Contains(h.Values("Vary"), "Access-Control-Request-Private-Network") {
			t.Errorf("%s: answered %d with headers %v", tc.name, w.Code, h)
		}
	}
	// Allowed origins that did not ask for Private Network Access do not receive the header.
	for _, value := range []string{"", "false", "1"} {
		headers := []string{"Access-Control-Request-Method", "GET"}
		if value != "" {
			headers = append(headers, "Access-Control-Request-Private-Network", value)
		}
		w := asked(s, hosted, "OPTIONS", "/v1/system/identity-proof", "", headers...)
		if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Private-Network") != "" {
			t.Errorf("value=%q: answered %d with headers %v", value, w.Code, w.Header())
		}
	}
	// Disallowed origins never receive Access-Control-Allow-Private-Network or Access-Control-Allow-Origin.
	for _, rejected := range []string{"https://evil.example", "http://web.getportico.tv", "https://web.getportico.tv.evil.example", "null"} {
		w := asked(s, rejected, "OPTIONS", "/v1/system/identity-proof", "",
			"Access-Control-Request-Method", "GET",
			"Access-Control-Request-Private-Network", "true")
		h := w.Header()
		if w.Code < 400 || h.Get("Access-Control-Allow-Origin") != "" || h.Get("Access-Control-Allow-Private-Network") != "" {
			t.Errorf("rejected origin %q: answered %d with headers %v", rejected, w.Code, h)
		}
	}
}

// The owner allows a web address of their own in the network settings: exactly one origin
// each, kept as a browser sends it. Anything that is not one origin is refused.
func TestTheOwnerAddsWebOrigins(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "main.db")
	s := openTestServer(t, path)
	owner := onMainProfile(t, s)
	for _, bad := range []string{"*", "null", "https://*.example", "tools.example", "ftp://tools.example", "https://tools.example/app",
		"https://tools.example?x=1", "https://someone@tools.example", "https://", "",
		// What a browser would send differently, so it could never match.
		"https://münchen.example", "https://tools.example:08080", "https://tools.example:99999", "https://tools.example:0"} {
		if got := status(t, s, "PUT", "/v1/admin/settings/network", owner.AccessToken, NetworkSettingsEdit{TrustedProxies: []string{}, WebOrigins: &[]string{bad}}); got != 400 {
			t.Errorf("allowing %q answered %d, want 400", bad, got)
		}
	}
	var saved NetworkSettings
	edit := NetworkSettingsEdit{TrustedProxies: []string{}, WebOrigins: &[]string{
		"http://localhost:5173", " HTTPS://Tools.Example:443/ ", "https://tools.example", "http://nas.example:8080", "https://web.getportico.tv",
		"https://xn--mnchen-3ya.example"}}
	if w := call(t, s, "PUT", "/v1/admin/settings/network", owner.AccessToken, edit, &saved); w.Code != 200 ||
		!slices.Equal(saved.WebOrigins, []string{"http://localhost:5173", "https://tools.example", "http://nas.example:8080", "https://xn--mnchen-3ya.example"}) ||
		!slices.Equal(saved.BuiltInWebOrigins, []string{"https://web.getportico.tv"}) {
		t.Fatalf("saving web origins: %d %+v", w.Code, saved)
	}
	// One warning: the address that is neither encrypted nor on the person's own machine.
	if len(saved.Warnings) != 1 || saved.Warnings[0].Code != "web_origin_not_encrypted" {
		t.Errorf("warnings: %+v", saved.Warnings)
	}
	check := func(s *Server, when string) {
		t.Helper()
		for origin, want := range map[string]bool{"http://localhost:5173": true, "https://tools.example": true, "http://nas.example:8080": true,
			"https://web.getportico.tv": true, "http://localhost:5174": false, "https://localhost:5173": false, "https://tools.example:8443": false,
			"https://tools.example.evil.example": false} {
			if got := readable(asked(s, origin, "GET", "/v1/system", ""), origin); got != want {
				t.Errorf("%s, a page at %s may read answers: %v, want %v", when, origin, got, want)
			}
		}
	}
	check(s, "after saving")
	closeDB(s.db)
	check(openTestServer(t, path), "after a restart")
	// A save that leaves the list out, as a screen that does not know of it would, keeps it.
	s = openTestServer(t, path)
	if w := call(t, s, "PUT", "/v1/admin/settings/network", owner.AccessToken, NetworkSettingsEdit{TrustedProxies: []string{"10.0.0.2"}}, &saved); w.Code != 200 ||
		len(saved.WebOrigins) != 4 || !slices.Equal(saved.TrustedProxies, []string{"10.0.0.2/32"}) {
		t.Fatalf("a save without web origins: %d %+v", w.Code, saved)
	}
	check(s, "after a save that left the list out")
	// A save with an empty list takes them away; the built-in one stays.
	if got := status(t, s, "PUT", "/v1/admin/settings/network", owner.AccessToken, NetworkSettingsEdit{TrustedProxies: []string{}, WebOrigins: &[]string{}}); got != 200 {
		t.Fatalf("clearing web origins answered %d", got)
	}
	if readable(asked(s, "https://tools.example", "GET", "/v1/system", ""), "https://tools.example") ||
		!readable(asked(s, "https://web.getportico.tv", "GET", "/v1/system", ""), "https://web.getportico.tv") {
		t.Error("after clearing, the owner's origin is still allowed or the built-in one is not")
	}
}

// A settings document changed by hand to allow "null", "*" or an address with a path is not
// believed: at start each saved entry is held to the rule a save is held to, and what fails
// it is ignored. "null" is what a sandboxed frame or a page opened from a file sends.
func TestASavedOriginThatIsNotOneAddressIsIgnored(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "main.db")
	s := openTestServer(t, path)
	onMainProfile(t, s)
	document := `{"proxies":[],"origins":["null","*","https://tools.example/app","HTTPS://Loud.example","https://kept.example"]}`
	if _, err := s.db.SaveSettingDocument(context.Background(), 0, networkSettingsKey, document, -1, s.now()); err != nil {
		t.Fatal(err)
	}
	closeDB(s.db)
	s = openTestServer(t, path)
	for origin, want := range map[string]bool{"null": false, "*": false, "https://tools.example/app": false, "https://tools.example": false,
		"HTTPS://Loud.example": false, "https://loud.example": false, "https://kept.example": true} {
		if got := readable(asked(s, origin, "GET", "/v1/system", ""), origin); got != want {
			t.Errorf("a page at %q may read answers: %v, want %v", origin, got, want)
		}
	}
}

// bodiless are the routes that need no sign-in and take no body at all, each with why a bare
// POST from a page on another site does nothing.
var bodiless = map[string]string{}

// A page that is not allowed can still make a browser send a POST with no body, or with a
// body that is not JSON, without asking first. No route that needs no sign-in may act on
// one: each must refuse it. A new route that would accept one fails here.
func TestNoRouteWithoutSignInActsOnABodyAPageCanSendUnasked(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	onMainProfile(t, s)
	checked := 0
	for _, route := range s.Routes() {
		method, path, _ := strings.Cut(route.Pattern, " ")
		if route.Access != Public || method != "POST" {
			continue
		}
		checked++
		// A route that takes no body cannot be told from a bare request, so each one is listed
		// here with why a bare POST to it does nothing. One that is not listed fails.
		if route.Request == reflect.TypeFor[None]() {
			if bodiless[route.Pattern] == "" {
				t.Errorf("%s needs no sign-in and takes no body: say in bodiless why a bare POST to it does nothing, or give it a body", route.Pattern)
			}
			continue
		}
		path = regexp.MustCompile(`\{[^}]+\}`).ReplaceAllString(path, "x")
		for name, send := range map[string]func(r *http.Request){
			"no body":         func(r *http.Request) {},
			"a form":          func(r *http.Request) { r.Header.Set("Content-Type", "application/x-www-form-urlencoded") },
			"JSON as text":    func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") },
			"an upload form":  func(r *http.Request) { r.Header.Set("Content-Type", "multipart/form-data; boundary=x") },
			"no content type": func(r *http.Request) { r.Header.Del("Content-Type") },
		} {
			body := `{"username":"owner","password":"x","code":"x","token":"x","refreshToken":"x","name":"x"}`
			if name == "no body" {
				body = ""
			}
			r := httptest.NewRequest("POST", path, strings.NewReader(body))
			send(r)
			r.Header.Set("Origin", "https://evil.example")
			if w := serve(s, r); w.Code < 400 {
				t.Errorf("%s answered %d to %s from a page that is not allowed", route.Pattern, w.Code, name)
			}
		}
	}
	if checked < 5 {
		t.Fatalf("only %d routes were checked", checked)
	}
}

// The web app this server serves itself, and its files, are not the API: no header is added.
func TestNothingChangesOutsideTheAPI(t *testing.T) {
	t.Parallel()
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	s.ServeWebWith(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("the web app")) }))
	w := asked(s, "https://web.getportico.tv", "GET", "/index.html", "")
	if w.Body.String() != "the web app" || w.Header().Get("Access-Control-Allow-Origin") != "" || len(w.Header().Values("Vary")) != 0 {
		t.Errorf("a file of the web app: %d %v", w.Code, w.Header())
	}
}

// Scan every client-core and web source, so adding a request header in a new
// module cannot silently break the hosted web app's cross-origin preflight.
func TestBrowserClientHeadersFitTheCORSPreflight(t *testing.T) {
	t.Parallel()
	required := []string{"Authorization", "Content-Type", "Idempotency-Key", "If-Match", "If-None-Match", "Range", "Last-Event-ID", "Cache-Control"}
	custom := regexp.MustCompile(`['"]((?:Portico-|X-Portico-)[A-Za-z0-9-]+)['"]`)
	sourceFile := regexp.MustCompile(`\.[cm]?[jt]sx?$`)
	notMediaRequests := map[string]bool{
		// These belong to Portico Services (hosted-next), not a media server.
		"Portico-Refresh": true, "X-Portico-Completion": true, "X-Portico-Continuation": true,
		"X-Portico-CSRF-Cookie": true, "X-Portico-Platform": true, "X-Portico-Version": true,
		"X-Portico-Installation-Id": true, "X-Portico-Device-Name": true, "X-Portico-Device-Platform": true,
		"X-Portico-App": true, "X-Portico-App-Version": true,
		// Retained only as exported constants in client-core; never sent on media-server requests.
		"X-Portico-Device-Class": true, "X-Portico-App-Language": true,
		// Reading consumes these response headers; it never sends them.
		"Portico-Mutation-Key": true, "Portico-Mutation-Recovered": true,
	}
	for _, tree := range []string{"packages/client-core/src", "web/src"} {
		err := filepath.WalkDir(filepath.Join("..", "..", "..", filepath.FromSlash(tree)), func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if entry.IsDir() || !sourceFile.MatchString(path) {
				return nil
			}
			source, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, match := range custom.FindAllSubmatch(source, -1) {
				if name := string(match[1]); !notMediaRequests[name] {
					required = append(required, name)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	s := openTestServer(t, filepath.Join(t.TempDir(), "main.db"))
	const origin = "https://web.getportico.tv"
	w := asked(s, origin, "OPTIONS", "/v1/auth/portico/challenge", "", "Access-Control-Request-Method", "POST",
		"Access-Control-Request-Headers", strings.ToLower(strings.Join(required, ", ")))
	if w.Code != http.StatusNoContent || !readable(w, origin) || w.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("browser preflight: %d %v", w.Code, w.Header())
	}
	allowed := strings.Split(strings.ToLower(w.Header().Get("Access-Control-Allow-Headers")), ", ")
	for _, name := range required {
		if !slices.Contains(allowed, strings.ToLower(name)) {
			t.Errorf("browser sends %s but CORS does not allow it", name)
		}
	}
}
