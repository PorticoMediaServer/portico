---
title: Client architecture
description: How Portico's own web, desktop, mobile, and TV clients are structured, and what applies to third-party apps.
category: developers
order: 2
audience: Developers
updated: 2026-12-02
---

Portico's web, desktop, and React Native apps all talk to the same MIT-licensed `/v1` Server API. Whether you're contributing to Portico's clients or building your own player in Swift, Kotlin, Rust, or TypeScript, the same design principles apply.

## First-party shared packages

Inside the main repository, the official clients share three TypeScript packages:

- `packages/contracts` — generated OpenAPI types and route contracts from `server-next/api/openapi.json`.
- `packages/client-core` — connection verification, session management, playback negotiation, library browsing, and search models.
- `packages/i18n` — localized UI strings.

Each platform brings its own shell and native player integration: React and browser media APIs on the web, mpv on desktop, and React Native with platform playback, secure storage, and remote/touch navigation on mobile and TV.

## Building a third-party client

You don't need any of Portico's private packages or hosted services to build a full-featured client:

1. **Discover and connect:** Use DNS-SD (`_portico._tcp.local.`) on the LAN or let users type a server URL, then verify with `GET /v1/system`.
2. **Sign in:** Use universal device-code sign-in (`POST /v1/auth/codes`) so your app works on both local and Portico Account servers without handling passwords.
3. **Declare capabilities:** Send `PUT /v1/devices/current/capabilities` once per device/session so the server knows which containers, video/audio codecs, HDR formats, and subtitles your player handles natively.
4. **Browse and play:** Query `GET /v1/libraries`, `GET /v1/home`, and `GET /v1/items`, start playback via `POST /v1/playback/sessions`, and stream directly from the returned `/v1/media/{grant}/…` URLs.
5. **Stay in sync:** Listen to `GET /v1/events` (SSE) for real-time updates, report playback progress on the interval the server returns, and use `POST /v1/items/state:batch` with relative `madeAgoMs` timestamps for offline playback sync.

## Keep wire models at the edge

Keep opaque IDs (`itm_…`, `prf_…`), `ETag` values, and media/artwork URLs exactly as the server sends them. Never construct `/v1/media/…` or `/v1/images/…` paths by hand, and always ignore unknown fields and enum values so your client stays compatible as the server adds features.
