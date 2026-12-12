---
title: API architecture overview
description: How Portico splits the Server API and the Portico Services API, and which one to use for what.
category: developers
order: 1
audience: Developers
updated: 2026-12-02
---

Portico Server and Portico Services have separate APIs. Use the **Server API** for every client, scrobbler, and integration that talks to a person's media server. Portico Services are optional and only handle hosted Portico Account sign-in and connection coordination.

Start with [Integrations](/developers/api/) for task guides, tool setup, and the native Integrations reference. The full generated reference is under [Building a Portico app](/developers/api/clients/).

The OpenAPI tags are documentation buckets, not permissions. The Client and Integrations contracts preserve methods, paths, field meanings, IDs, paging, errors, and scopes within `/v1`; breaking changes require a new major version and a documented transition. Ignore unknown optional fields and enum values. Portico is pre-release: this stability promise starts at the first stable release.

## Server address and contract

The API base path is `/v1` on the same origin and port as Portico Web bundled with the server. The default port is TCP **32500**. For example, a local server's library list is `http://127.0.0.1:32500/v1/libraries`. Give a reverse-proxied server its own hostname; hosting below a path such as `/portico` isn't supported.

`GET /v1/system` is public and reports the server's name, API major version, capabilities, sign-in methods, and setup state. Protected operations require a server session, API key, or personal token, as described in [Authentication architecture](/docs/developers/authentication/).

The server repository's `server-next/api/openapi.json` is an OpenAPI 3.1 contract generated directly from the server's Go route table, and `server-next/API.md` explains the design in detail. Read each operation's models, `x-scope`, limits, and preconditions instead of inferring routes from browser traffic.

Use this contract for libraries, items, search, playback, downloads, reading, Live TV, DVR, permissions, settings, and diagnostics.

## Portico Services API

Portico Services manage optional Portico Accounts, hosted sessions, claimed servers, invitations, membership, and signed route discovery. The Portico Services API contract is separate from the Server API. A server integration using a locally issued key or a third-party client using device-code sign-in (`POST /v1/auth/codes`) never needs to talk to Portico Services directly.

Don't treat membership through a Portico Account as media permission. An account-based app verifies a server route and obtains that server's own session. Portico Server then authorizes every request.

## Requests, paging, and retries

JSON requests use `Content-Type: application/json`. Errors use one consistent envelope everywhere: `{"error": {"code", "message", "retry", "requestId", "fields"?}}`.

Cursor pages return `nextCursor`. Send it back unchanged with the same query and identity; an absent or empty cursor ends the list. A short page alone doesn't mean the list is finished. Pass `total=true` only when you need a total count so list views never block on counting.

Shared or collaborative documents (such as owner settings, metadata edits, shared lists, and queues) use `ETag` and `If-Match`. `POST` operations that create resources accept `Idempotency-Key`. Honour `Retry-After` and `RateLimit-*` headers on rate or capacity limits.

## Real-time events and webhooks

For live client updates, open `GET /v1/events` (Server-Sent Events). Events carry thin invalidation signals (`topic`, `op`, `id`, `libraryId`) and support `Last-Event-ID` / `?cursor=` resumption plus automatic `resync` after large imports or restarts.

For server-to-server automation and scrobblers, owners manage webhooks under **Settings → Server → Integrations → Webhooks** or via `/v1/admin/webhooks` with an `admin`-scoped owner key. The server sends JSON payloads directly to your HTTP or HTTPS destination.

Verify the `Portico-Signature` header (`t=<unix>,v1=<hex>`) using HMAC-SHA256 over `<timestamp>.<raw request body>` with the webhook secret. Reject stale timestamps and deduplicate `Portico-Event-Id`. The server retries failed deliveries and keeps a delivery log.

## Assistants through MCP

Portico Server includes a Model Context Protocol endpoint at `POST /v1/mcp`. It uses Streamable HTTP with JSON-RPC requests and JSON responses. Give the assistant an API key or personal token in the bearer header; a signed-in app session isn't accepted here.

Tools are filtered by the credential's scopes and member role, and follow the exact same server permissions as direct API calls. **Settings → Server → Integrations → Assistants** shows the endpoint address. An assistant on another computer needs a network address it can reach; its `127.0.0.1` isn't your media server.

## Shared client code

Portico's repository is open source under the MIT License. Generated TypeScript types and shared client packages live alongside the server, and external clients or integrations in any language can generate idiomatic bindings directly from `server-next/api/openapi.json`.
