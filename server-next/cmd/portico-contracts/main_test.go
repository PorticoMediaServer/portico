package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// CI sets CONTRACTS_CHECK=1 (merge.yml, server_next): a change to a route or a shape fails unless
// the generated files are committed with it. Locally the check runs only when asked.
func TestContractsAreCurrent(t *testing.T) {
	if os.Getenv("CONTRACTS_CHECK") != "1" {
		t.Skip("set CONTRACTS_CHECK=1 to check generated contracts")
	}
	types, openAPI, err := generate()
	if err != nil {
		t.Fatal(err)
	}
	for file, want := range map[string][]byte{typesFile: types, openAPIFile: openAPI} {
		got, err := os.ReadFile(filepath.Join("..", "..", file))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s is out of date: run `go run ./cmd/portico-contracts` in server-next and commit the result", file)
		}
	}
}

// Every registered route must be representable even when freshness is not checked.
func TestRegisteredRoutesCanGenerate(t *testing.T) {
	_, openAPI, err := generate()
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		OpenAPI string `json:"openapi"`
		Info    struct {
			Title       string `json:"title"`
			Description string `json:"description"`
			License     struct {
				Name string `json:"name"`
			} `json:"license"`
		} `json:"info"`
		Tags []struct {
			Name string `json:"name"`
		} `json:"tags"`
		Paths map[string]map[string]struct {
			Summary    string   `json:"summary"`
			Tags       []string `json:"tags"`
			Tier       string   `json:"x-tier"`
			Audience   string   `json:"x-audience"`
			Parameters []struct {
				Name, In string
				Required bool
				Schema   struct{ Type string }
			}
			RequestBody *struct {
				Content map[string]any `json:"content"`
			} `json:"requestBody"`
			Responses map[string]struct {
				Content map[string]any `json:"content"`
				Headers map[string]any `json:"headers"`
			}
		} `json:"paths"`
		Components struct {
			Schemas map[string]struct {
				Type                 string `json:"type"`
				Description          string `json:"description"`
				AdditionalProperties any    `json:"additionalProperties"`
				Properties           map[string]struct {
					Ref         string `json:"$ref"`
					Type        string `json:"type"`
					Description string `json:"description"`
				} `json:"properties"`
			} `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(openAPI, &doc); err != nil {
		t.Fatal(err)
	}
	if doc.OpenAPI != "3.1.0" || doc.Info.License.Name != "MIT" || doc.Info.Description == "" {
		t.Fatalf("unexpected info/version: %+v", doc.Info)
	}
	declaredTags := map[string]bool{}
	for _, tg := range doc.Tags {
		declaredTags[tg.Name] = true
	}
	for path, methods := range doc.Paths {
		if strings.Contains(path, "...") {
			t.Errorf("path %q leaks Go ServeMux wildcard syntax", path)
		}
		isAdmin := path == "/v1/admin" || strings.HasPrefix(path, "/v1/admin/")
		for method, op := range methods {
			if op.Summary == "" {
				t.Errorf("%s %s missing summary", method, path)
			}
			for _, tg := range op.Tags {
				if !declaredTags[tg] {
					t.Errorf("%s %s uses undeclared tag %q", method, path, tg)
				}
			}
			wantTier := "Client API"
			if isAdmin {
				wantTier = "Console API"
			}
			if op.Tier != wantTier || !slices.Contains(op.Tags, wantTier) {
				t.Errorf("%s %s: tier=%q tags=%v, want %q", method, path, op.Tier, op.Tags, wantTier)
			}
			if isAdmin && (op.Audience == "Integrations" || slices.Contains(op.Tags, "Integrations")) {
				t.Errorf("%s %s: Console API route must not be tagged as Integrations (audience=%q tags=%v)", method, path, op.Audience, op.Tags)
			}
			if method == "get" {
				if _, has204 := op.Responses["204"]; has204 {
					t.Errorf("GET %s must not declare 204 No Content", path)
				}
			}
			for _, m := range pathParam.FindAllStringSubmatch(path, -1) {
				found := false
				for _, p := range op.Parameters {
					if p.In == "path" && p.Name == m[1] && p.Required {
						found = true
						break
					}
				}
				if !found {
					t.Errorf("%s %s missing required path parameter %q", method, path, m[1])
				}
			}
		}
	}
	hasParam := func(method, path, in, name string, wantReq *bool) bool {
		for _, p := range doc.Paths[path][method].Parameters {
			if p.Name == name && p.In == in {
				if wantReq != nil && p.Required != *wantReq {
					return false
				}
				return true
			}
		}
		return false
	}
	reqTrue, reqFalse := true, false
	for _, r := range [][2]string{{"delete", "/v1/admin/items/{id}"}, {"post", "/v1/admin/items/delete"}} {
		if !hasParam(r[0], r[1], "query", "confirm", &reqTrue) {
			t.Errorf("%s %s must declare its required confirm query", r[0], r[1])
		}
	}
	for _, q := range []string{"cursor", "limit", "total", "library", "sort", "order", "at", "externalId", "include"} {
		if !hasParam("get", "/v1/items", "query", q, nil) {
			t.Errorf("GET /v1/items missing query parameter %q", q)
		}
	}
	for _, tc := range []struct {
		method, path, in, name string
		req                    *bool
	}{
		{"get", "/v1/search", "query", "q", nil},
		{"get", "/v1/profiles", "query", "member", nil},
		{"get", "/v1/images/{id}", "query", "size", nil},
		{"get", "/v1/images/{id}", "query", "w", nil},
		{"get", "/v1/media/{grant}/{file}", "path", "file", &reqTrue},
		{"get", "/v1/events", "header", "Last-Event-ID", &reqFalse},
		{"post", "/v1/lists", "header", "Idempotency-Key", &reqFalse},
		{"post", "/v1/me/recommendations:reset", "header", "Idempotency-Key", &reqFalse},
		{"post", "/v1/admin/libraries/{id}/collections", "header", "Idempotency-Key", &reqFalse},
		{"post", "/v1/admin/items/{id}/markers", "header", "If-Match", &reqTrue},
		{"post", "/v1/admin/items/{id}/markers", "header", "Idempotency-Key", &reqTrue},
		{"patch", "/v1/admin/items/{id}/metadata", "header", "If-Match", &reqTrue},
		{"post", "/v1/queues/{id}/entries", "header", "If-Match", &reqTrue},
		{"put", "/v1/admin/settings/{name}", "header", "If-Match", &reqFalse},
		{"put", "/v1/admin/metadata/settings", "header", "If-Match", &reqFalse},
	} {
		if !hasParam(tc.method, tc.path, tc.in, tc.name, tc.req) {
			t.Errorf("%s %s missing %s parameter %q", tc.method, tc.path, tc.in, tc.name)
		}
	}
	// GET /v1/home hidden parameter must be string ("include"), not boolean.
	for _, p := range doc.Paths["/v1/home"]["get"].Parameters {
		if p.Name == "hidden" && p.Schema.Type != "string" {
			t.Errorf("GET /v1/home hidden param type=%q, want string", p.Schema.Type)
		}
	}
	for _, rt := range [][3]string{
		{"get", "/v1/admin/settings/{name}", "200"},
		{"get", "/v1/admin/metadata/settings", "200"},
		{"get", "/v1/admin/items/{id}/metadata", "200"},
		{"get", "/v1/lists/{id}", "200"},
		{"get", "/v1/queues/{id}", "200"},
		{"get", "/v1/images/{id}", "200"},
		{"get", "/v1/openapi.json", "200"},
	} {
		if _, ok := doc.Paths[rt[1]][rt[0]].Responses[rt[2]].Headers["ETag"]; !ok {
			t.Errorf("%s %s response %s must document ETag header", rt[0], rt[1], rt[2])
		}
	}
	// Verify streaming, binary, upload, and multi-status routes emit accurate responses.
	for _, tc := range [][4]string{
		{"get", "/v1/events", "200", "text/event-stream"},
		{"get", "/v1/admin/logs/events", "200", "text/event-stream"},
		{"get", "/v1/images/{id}", "200", "image/*"},
		{"get", "/v1/media/{grant}/{file}", "200", "application/octet-stream"},
		{"post", "/v1/admin/support-export", "200", "application/zip"},
		{"get", "/v1/openapi.json", "200", "application/json"},
		{"post", "/v1/playback/sessions", "201", "application/json"},
		{"post", "/v1/playback/sessions", "202", "application/json"},
		{"post", "/v1/queues", "201", "application/json"},
	} {
		if _, ok := doc.Paths[tc[1]][tc[0]].Responses[tc[2]].Content[tc[3]]; !ok {
			t.Errorf("%s %s status %s missing content type %q", tc[0], tc[1], tc[2], tc[3])
		}
	}
	for _, up := range [][3]string{
		{"post", "/v1/admin/items/{id}/artwork", "image/*"},
		{"put", "/v1/profiles/{id}/avatar", "image/*"},
		{"put", "/v1/admin/library-channels/{id}/logo", "image/*"},
	} {
		rb := doc.Paths[up[1]][up[0]].RequestBody
		if rb == nil || rb.Content[up[2]] == nil {
			t.Errorf("%s %s missing binary requestBody %q", up[0], up[1], up[2])
		}
	}
	if _, ok := doc.Paths["/v1/mcp"]["post"].Responses["202"]; !ok {
		t.Errorf("POST /v1/mcp must declare 202 Accepted")
	}
	if _, exists := doc.Components.Schemas["MCPReply"]; exists {
		t.Errorf("MCPReply must map to JSON instead of emitting an empty schema")
	}
	capSchema := doc.Components.Schemas["CapabilityDocument"]
	if len(capSchema.Properties) == 0 || capSchema.AdditionalProperties != true {
		t.Errorf("CapabilityDocument must have typed properties and additionalProperties: true")
	}
	if doc.Components.Schemas["PlaybackSession"].Properties["playbackInfo"].Ref != "#/components/schemas/PlaybackInfo" {
		t.Errorf("PlaybackSession.playbackInfo must reference PlaybackInfo")
	}
	if doc.Components.Schemas["Presentation"].Properties["audioRender"].Ref != "#/components/schemas/AudioPlan" {
		t.Errorf("Presentation.audioRender must reference AudioPlan")
	}
	if doc.Components.Schemas["System"].Description == "" || doc.Components.Schemas["Item"].Description == "" {
		t.Errorf("expected Go doc comments extracted into OpenAPI schema descriptions")
	}
	if !slices.Contains(doc.Paths["/v1/auth/portico/exchange"]["post"].Tags, "Portico Services (Optional)") {
		t.Errorf("Portico hosted auth route must carry Portico Services (Optional) tag")
	}
}
