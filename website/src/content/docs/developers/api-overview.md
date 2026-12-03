---
title: API architecture overview
description: Conventions, contract layout, and the boundary between Portico Server and Portico Services.
category: developers
order: 1
audience: Developers
updated: 2026-12-02
---

Portico's `/v1` Server API is published under the MIT License. Portico's own web, mobile, desktop, and TV apps use the exact same routes you can use to build third-party clients, scrobblers, Home Assistant integrations, or homelab scripts.

Start with [API docs & quick tasks](/developers/api/) for walkthroughs and tool guides, or jump into the [full generated client reference](/developers/api/clients/).

## Server address and contract

The API lives under `/v1` on the same host and port as Portico Web (default TCP **32500**). For example, `http://127.0.0.1:32500/v1/libraries`. If you put Portico behind a reverse proxy, give it its own hostname; hosting under a subpath like `/portico` isn't supported.

`GET /v1/system` is public and returns the server's ID, name, API major version, capabilities, sign-in methods, and setup state. Everything else uses a bearer session token, API key, or personal access token as described in [Authentication](/docs/developers/authentication/).

The OpenAPI 3.1 contract in `server-next/api/openapi.json` is generated straight from the server's Go route table, and `server-next/API.md` documents the conventions and route outline. TypeScript types are generated from the same spec.

## Two tiers under `/v1`

- **Client API:** Everything a player, browsing app, scrobbler, or integration needs (libraries, unified `Item` queries, search, watch state, playback, queues, reading, Live TV, DVR, SSE events, MCP). This is the stable compatibility boundary.
- **Console API (`/v1/admin/*`):** Owner and admin operations (settings, metadata editing, users, backups, webhooks, hardware diagnostics). Same conventions, though owner-console features can move faster than client playback routes.

## Core conventions

- **Unified `Item` model:** Movies, shows, episodes, anime, artists, albums, tracks, audiobooks, books, comics, and collections all share one `Item` shape, one list endpoint (`GET /v1/items`), and one state route (`PUT /v1/items/{id}/state`).
- **Opaque IDs and cursors:** Treat IDs (`itm_…`, `prf_…`) and pagination cursors as opaque strings. Send `nextCursor` back unchanged with the same query until it's omitted. Pass `total=true` only when you need a count so pages stay fast.
- **Consistent errors:** Every error returns `{"error": {"code", "message", "retry", "requestId", "fields"?}}` with standard HTTP status codes. Check `retry` and honor `Retry-After` on `429` and `503`.
- **Safe retries and concurrency:** `PUT`, `PATCH`, and `DELETE` are idempotent. Creation `POST` routes accept an `Idempotency-Key` header. Shared documents (owner settings, metadata edits, queues, shared lists) use `ETag` and `If-Match` (`412` on conflict). Personal watch state never requires an `ETag`; last write wins.
- **Time and units:** Timestamps are RFC 3339 UTC strings ending in `At`. Durations and positions are whole milliseconds ending in `Ms`.
- **Forward compatibility:** Every enum is open. Ignore fields, enum values, and event types you don't recognize.

## Media, artwork, and playback

Report what your player supports once via `PUT /v1/devices/current/capabilities`, then start playback with `POST /v1/playback/sessions`. Portico returns ready-to-play direct or HLS URLs under `/v1/media/{grant}/…` (short-lived, no auth header needed) and immutable, content-addressed artwork under `/v1/images/{id}?w=&h=` so standard `<video>`, `<img>`, AVPlayer, ExoPlayer, and mpv work out of the box.

## Live events and webhooks

- **Server-Sent Events (`GET /v1/events`):** Thin invalidation hints telling clients what changed so they can re-read it. Reconnect with `Last-Event-ID` or `?cursor=`. If a cursor is stale or the server restarted, Portico sends a `resync` event.
- **Webhooks (`/v1/admin/webhooks`):** Outgoing JSON `POST` deliveries signed with `Portico-Signature` (`HMAC-SHA256` over `<timestamp>.<raw body>`). Covers `playback.*`, `item.watched`, `title.*`, `scan.*`, `recording.*`, `backup.*`, and more, with `externalIds`, season/episode numbers, and completion state included. See the [webhooks guide](/developers/api/integrations/webhooks/).

## Assistants (MCP) and compatibility bridges

- **MCP (`POST /v1/mcp`):** Streamable HTTP Model Context Protocol endpoint (opt-in under **Settings → Server → Integrations**). Accepts a scoped API key or personal token in `Authorization: Bearer` and respects the account's exact library and role limits.
- **Jellyfin-compatible routes:** Opt-in bridge for legacy tools such as Sonarr, Radarr, Bazarr, and existing Home Assistant integrations.

## Portico Services boundary

Portico Services are completely separate and optional. They handle hosted Portico Accounts, invitations, and signed remote-route discovery. Third-party clients, scrobblers, and automation tools never need to talk to Portico Services. Local sign-in, universal device-code sign-in (`POST /v1/auth/codes`), and scoped keys work on every Portico server.
