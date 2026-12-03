---
title: Client architecture
description: Build fast, native Portico clients using declarative capabilities, capability-bearing URLs, SSE invalidation, and offline batch sync.
category: developers
order: 4
audience: Developers
updated: 2026-12-02
---

Portico's `/v1` API is built so independent TV, mobile, desktop, CLI, and web clients can deliver first-class playback without reverse-engineering private rules or sniffing `User-Agent` strings.

## 1. Discover & authenticate

1. Check `GET /v1/system` (public) for server name, `apiMajor`, `capabilities`, and supported `signInMethods`.
2. On LAN, discover servers automatically via DNS-SD (`_portico._tcp.local.`).
3. Sign users in with **device codes** (`POST /v1/auth/codes` — works identically on both local and Portico Accounts servers) or local password sign-in (`POST /v1/auth/sign-in`). See [Authentication architecture](/docs/developers/authentication/).
4. If the account has multiple profiles or a profile PIN, select the active profile via `POST /v1/profiles/{id}/select`. Store the profile's `accessMarker` in your local cache key so caches clear cleanly if permissions change.

## 2. Declare device playback capabilities

Instead of maintaining fragile server-side app profiles, send a declarative capability document once per device (or when settings/hardware change):

- `PUT /v1/devices/{id}/capabilities` — list supported containers, video codecs, audio codecs, HDR profiles, subtitle formats, and max resolution/bitrate.
- `GET /v1/items/{id}/playback-options` — preview how each version of a title will play (Direct Play, Direct Stream, or Transcode) before pressing play.
- `POST /v1/playback/sessions` (with an `Idempotency-Key`) — start a playback session and receive ready-to-play stream URLs, sidecar WebVTT subtitles, chapters, and skip markers.

If a player hits a runtime decode error, report it with `PATCH /v1/playback/sessions/{id}` so the server automatically falls back to a compatible stream.

## 3. Use capability-bearing media & artwork URLs directly

Never construct image or media URLs by hand, and never append bearer tokens to media URLs:

- **Media:** `/v1/media/{grant}/...` URLs carry short-lived unauthenticated grants so `AVPlayer`, `ExoPlayer`, `mpv`, and HTML `<video>` work out of the box.
- **Artwork:** `/v1/images/{id}?w=&h=` URLs are content-addressed and immutable — cache them aggressively without auth headers.

## 4. Stay live with thin SSE invalidation

Open a single `GET /v1/events` Server-Sent Events stream with `Last-Event-ID` (or `?cursor=`). Events are intentionally thin invalidation hints (`topic`, `op`, `id`, `libraryId`):

- When you receive a `change` event, re-fetch only the affected screen or row.
- When you receive a `resync` event (after large imports, restarts, or stale cursors), invalidate your cached views and reload visible data.
- When you receive an `access` event, clear cached catalog entries because the profile's permissions changed.

## 5. Sync offline state safely

For offline mobile downloads or flaky connections, batch progress updates, watched marks, and ratings through `POST /v1/items/state:batch`. Send relative `madeAgoMs` offsets and idempotent `playId` values so skewed device clocks never overwrite newer progress from another screen.
