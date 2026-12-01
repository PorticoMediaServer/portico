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
		Paths map[string]map[string]struct {
			Tags       []string `json:"tags"`
			Tier       string   `json:"x-tier"`
			Audience   string   `json:"x-audience"`
			Parameters []struct {
				Name, In string
				Required bool
				Schema   struct{ Type string }
			}
			Responses map[string]struct {
				Headers map[string]any `json:"headers"`
			}
		}
	}
	if err := json.Unmarshal(openAPI, &doc); err != nil {
		t.Fatal(err)
	}
	for path, methods := range doc.Paths {
		isAdmin := path == "/v1/admin" || strings.HasPrefix(path, "/v1/admin/")
		for method, op := range methods {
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
	for _, q := range []string{"cursor", "limit", "total", "library", "sort", "order", "at"} {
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
		{"post", "/v1/lists", "header", "Idempotency-Key", &reqFalse},
		{"post", "/v1/admin/libraries/{id}/collections", "header", "Idempotency-Key", &reqFalse},
		{"patch", "/v1/admin/items/{id}/metadata", "header", "If-Match", &reqTrue},
		{"post", "/v1/queues/{id}/entries", "header", "If-Match", &reqTrue},
		{"put", "/v1/admin/settings/{name}", "header", "If-Match", &reqFalse},
	} {
		if !hasParam(tc.method, tc.path, tc.in, tc.name, tc.req) {
			t.Errorf("%s %s missing %s parameter %q", tc.method, tc.path, tc.in, tc.name)
		}
	}
	for _, rt := range [][3]string{
		{"get", "/v1/admin/settings/{name}", "200"},
		{"get", "/v1/admin/items/{id}/metadata", "200"},
		{"get", "/v1/lists/{id}", "200"},
		{"get", "/v1/queues/{id}", "200"},
		{"get", "/v1/images/{id}", "200"},
	} {
		if _, ok := doc.Paths[rt[1]][rt[0]].Responses[rt[2]].Headers["ETag"]; !ok {
			t.Errorf("%s %s response %s must document ETag header", rt[0], rt[1], rt[2])
		}
	}
}
