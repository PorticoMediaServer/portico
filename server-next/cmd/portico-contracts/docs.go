package main

import (
	"go/ast"
	"go/doc"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
)

const modulePrefix = "github.com/PorticoMediaServer/portico/server-next/"

// docIndex caches Go doc comments extracted from source files for reflected types and fields.
type docIndex struct {
	root   string
	loaded map[string]bool
	types  map[string]string
	fields map[string]string
}

func newDocIndex() *docIndex {
	_, file, _, _ := runtime.Caller(0)
	root := filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
	return &docIndex{
		root:   root,
		loaded: map[string]bool{},
		types:  map[string]string{},
		fields: map[string]string{},
	}
}

func baseTypeName(t reflect.Type) string {
	n := t.Name()
	if i := strings.IndexByte(n, '['); i >= 0 {
		return n[:i]
	}
	return n
}

func (d *docIndex) loadPackage(pkgPath string) {
	if pkgPath == "" || d.loaded[pkgPath] {
		return
	}
	d.loaded[pkgPath] = true
	rel, ok := strings.CutPrefix(pkgPath, modulePrefix)
	if !ok {
		return
	}
	dir := filepath.Join(d.root, filepath.FromSlash(rel))
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	fset := token.NewFileSet()
	var files []*ast.File
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".go") || strings.HasSuffix(entry.Name(), "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(fset, filepath.Join(dir, entry.Name()), nil, parser.ParseComments)
		if err != nil {
			continue
		}
		files = append(files, parsed)
	}
	if len(files) == 0 {
		return
	}
	pkg, err := doc.NewFromFiles(fset, files, pkgPath, doc.AllDecls)
	if err != nil {
		return
	}
	for _, typ := range pkg.Types {
		if text := cleanDoc(typ.Doc); text != "" {
			d.types[pkgPath+"."+typ.Name] = text
		}
		if typ.Decl == nil {
			continue
		}
		for _, spec := range typ.Decl.Specs {
			ts, ok := spec.(*ast.TypeSpec)
			if !ok || ts.Name.Name != typ.Name {
				continue
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok || st.Fields == nil {
				continue
			}
			for _, f := range st.Fields.List {
				text := cleanDoc(f.Doc.Text())
				if text == "" {
					text = cleanDoc(f.Comment.Text())
				}
				if text == "" {
					continue
				}
				for _, ident := range f.Names {
					d.fields[pkgPath+"."+typ.Name+"."+ident.Name] = text
				}
			}
		}
	}
}

func (d *docIndex) typeDoc(t reflect.Type) string {
	d.loadPackage(t.PkgPath())
	return d.types[t.PkgPath()+"."+baseTypeName(t)]
}

func (d *docIndex) fieldDoc(t reflect.Type, fieldName string) string {
	d.loadPackage(t.PkgPath())
	return d.fields[t.PkgPath()+"."+baseTypeName(t)+"."+fieldName]
}

// cleanDoc flattens line-wrapped Go doc comments into readable Markdown paragraphs.
func cleanDoc(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	var paras []string
	var cur []string
	flush := func() {
		if len(cur) > 0 {
			paras = append(paras, strings.Join(cur, " "))
			cur = nil
		}
	}
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			flush()
			continue
		}
		cur = append(cur, trimmed)
	}
	flush()
	return strings.Join(paras, "\n\n")
}

// isPorticoServicePath identifies routes that integrate with Portico's optional hosted
// identity/relay/cast services rather than the open self-hosted Portico Server protocol.
func isPorticoServicePath(path string) bool {
	return strings.HasPrefix(path, "/v1/auth/portico") ||
		strings.HasPrefix(path, "/v1/hosted/") ||
		path == "/v1/hosted" ||
		strings.HasPrefix(path, "/v1/setup/portico") ||
		strings.HasPrefix(path, "/v1/cast/") ||
		path == "/v1/cast"
}

// domainTag maps a route path to its functional API domain tag.
func domainTag(path string) string {
	if path == "/v1/admin" || strings.HasPrefix(path, "/v1/admin/") {
		return "Admin"
	}
	switch {
	case strings.HasPrefix(path, "/v1/system"), strings.HasPrefix(path, "/v1/health/"),
		path == "/v1/openapi.json", strings.HasPrefix(path, "/v1/setup"):
		return "System"
	case strings.HasPrefix(path, "/v1/auth/"), strings.HasPrefix(path, "/v1/me/"),
		path == "/v1/me", strings.HasPrefix(path, "/v1/devices"),
		strings.HasPrefix(path, "/v1/invitations"), strings.HasPrefix(path, "/v1/hosted"):
		return "Auth"
	case strings.HasPrefix(path, "/v1/profiles"), strings.HasPrefix(path, "/v1/preferences"):
		return "Profiles"
	case strings.HasPrefix(path, "/v1/playback/"), strings.HasPrefix(path, "/v1/media/"),
		strings.HasPrefix(path, "/v1/receivers"), strings.HasPrefix(path, "/v1/groups"),
		strings.HasPrefix(path, "/v1/cast"), strings.HasPrefix(path, "/v1/subtitle-fonts/"):
		return "Playback"
	case strings.HasPrefix(path, "/v1/queues"):
		return "Queues"
	case strings.HasPrefix(path, "/v1/reading/"), strings.HasPrefix(path, "/v1/annotations"),
		strings.HasSuffix(path, "/book"), strings.HasSuffix(path, "/annotations"),
		strings.Contains(path, "/annotations/"):
		return "Reading"
	case strings.HasPrefix(path, "/v1/live/"), strings.HasPrefix(path, "/v1/dvr/"):
		return "Live TV"
	case strings.HasPrefix(path, "/v1/downloads"), strings.HasSuffix(path, "/download-options"):
		return "Downloads"
	case strings.HasPrefix(path, "/v1/lists"):
		return "Lists"
	case strings.HasPrefix(path, "/v1/history"), strings.HasPrefix(path, "/v1/notifications"),
		strings.HasPrefix(path, "/v1/reports"), strings.HasPrefix(path, "/v1/jobs"),
		path == "/v1/mcp", path == "/v1/events":
		return "Activity"
	default:
		return "Catalogue"
	}
}

func openAPITags() []object {
	return []object{
		{"name": "Client API", "description": "Stable operations for player, browsing, and integration apps."},
		{"name": "Console API", "description": "Owner and administrator operations under /v1/admin."},
		{"name": "Clients", "description": "Operations intended for signed-in interactive client applications."},
		{"name": "Integrations", "description": "Client API operations callable with scoped API keys or personal tokens."},
		{"name": "Portico Services (Optional)", "description": "Optional hosted identity, relay, and Cast routes. " +
			"Independent third-party clients never need Portico Services: POST /v1/auth/sign-in, POST /v1/auth/codes, " +
			"and scoped API keys/personal tokens form the complete open self-hosted auth surface."},
		{"name": "System", "description": "Server discovery, health checks, OpenAPI spec, and first-run setup."},
		{"name": "Auth", "description": "Sign-in, device codes, tokens, devices, and account security."},
		{"name": "Profiles", "description": "Household profiles, PINs, avatars, and playback/app preferences."},
		{"name": "Catalogue", "description": "Libraries, items, search, facets, Home, people, tags, and artwork."},
		{"name": "Playback", "description": "Playback options, sessions, media grants, subtitles, receivers, and watch-together groups."},
		{"name": "Queues", "description": "Server-backed play queues and playlist saves."},
		{"name": "Reading", "description": "Book/comic delivery, reading search, bookmarks, and highlights."},
		{"name": "Live TV", "description": "Live channels, guide, streams, and DVR recordings/rules."},
		{"name": "Downloads", "description": "Offline download plans, transfers, and device sync."},
		{"name": "Lists", "description": "Personal and shared playlists, collections, and saved views."},
		{"name": "Activity", "description": "Change event feed, play history, notifications, jobs, reports, and MCP."},
		{"name": "Admin", "description": "Server administration, libraries, metadata repair, segments, webhooks, and settings."},
	}
}

func operationSummary(method, path string) string {
	verb := map[string]string{
		"GET": "Get", "POST": "Create or run", "PUT": "Set", "PATCH": "Update", "DELETE": "Delete",
	}[method]
	if verb == "" {
		verb = method
	}
	trimmed := strings.TrimPrefix(path, "/v1/")
	trimmed = strings.ReplaceAll(trimmed, "{", "")
	trimmed = strings.ReplaceAll(trimmed, "}", "")
	parts := strings.Split(trimmed, "/")
	for i, p := range parts {
		parts[i] = strings.ReplaceAll(p, "-", " ")
	}
	return verb + " " + strings.Join(parts, " ")
}

var routeDescriptions = map[string]string{
	"GET /v1/items/selection": "Returns the selected item count and bulk-action eligibility for an item query. " +
		"An item is eligible for bulk mark/list/collection actions when visible to the viewer; " +
		"download eligibility requires playable media; deletion eligibility requires owner/admin permission.",
	"GET /v1/events": "Server-sent event stream emitting thin change invalidation signals (`change` events with " +
		"Event JSON payload, or `resync` when coalesced). Resume with `Last-Event-ID` or `?cursor=`.",
	"GET /v1/media/{grant}/{file...}": "Streams a playback or reading media grant. Converted audio responses may " +
		"include `X-Audio-Trim-Start`, `X-Audio-Trim-End`, and `X-Audio-Frames` headers for gapless framing.",
	"GET /v1/openapi.json": "Returns this server's embedded OpenAPI 3.1 specification document.",
}
