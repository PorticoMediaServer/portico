// Package apispec embeds the generated OpenAPI 3.1 specification so the server
// can serve it directly at GET /v1/openapi.json.
package apispec

import _ "embed"

// OpenAPI is the generated OpenAPI 3.1 JSON document for Portico's HTTP API.
//
//go:embed openapi.json
var OpenAPI []byte
