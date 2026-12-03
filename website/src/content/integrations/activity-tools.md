---
title: Activity and statistics
description: Track what's playing and sync watch history using webhooks or the /v1 API.
kind: tool
order: 13
---

You can connect scrobblers, monitoring dashboards, and stats tools to Portico either natively through webhooks and the `/v1` API, or through the optional compatibility layer for existing polling tools.

## Native integrations (recommended)

For scrobblers (Trakt, Simkl, ListenBrainz) and custom dashboards:

- **Webhooks:** Subscribe to `playback.started`, `playback.paused`, `playback.resumed`, `playback.stopped`, and `item.watched`. Payloads include `externalIds`, season and episode numbers, duration, and completion state so you don't need extra round-trips. See the [webhooks guide](/developers/api/integrations/webhooks/).
- **Active streams:** Poll `GET /v1/admin/sessions` with an owner or administrator key that has `admin` scope.
- **Play history & stats:** Read `GET /v1/admin/play-history` and `GET /v1/admin/statistics` directly on `/v1` instead of waiting for a third-party poller to build history from scratch.

## Polling tools via compatibility mode

If you're connecting an existing third-party stats tool that expects a Jellyfin-compatible server:

1. Turn on **Integrations compatibility** in **Settings → Server → Integrations**.
2. Create an API key for that tool with the `admin` scope so it can read server-wide sessions.
3. Enter your Portico address and key in the tool, disable WebSocket live collection, and use polling instead.

Start playing something and confirm the tool picks it up. Polling tools only record activity from the point you connect them and can miss short plays between poll intervals.
