---
title: Security & privacy model
description: How Portico keeps your media private, protects remote connections, and isolates permissions.
category: administration
order: 3
audience: Everyone
updated: 2026-12-02
---

Portico is built around one simple boundary: **your server owns your media, accounts, permissions, and history.**

## What stays strictly on your server

Even when you opt into a free Portico Account for automatic remote access and easy invites, Portico Services **never** host, proxy, inspect, or receive:

- Video, audio, Live TV streams, DVR recordings, artwork, subtitles, or downloads
- Titles, filenames, filesystem paths, or library metadata
- Watch history, Continue Watching state, playlists, ratings, queues, or local searches
- Profile names, avatars, PINs, or parental controls

Your clients connect directly to your Portico Server over LAN or HTTPS. Read the full [Privacy Policy](/privacy/) for exact retention and coordination details.

## Transport & sign-in security

- **Automatic TLS:** Portico Account servers receive a free HTTPS certificate for direct remote access. Local servers can supply their own PEM certificate or sit behind any HTTPS reverse proxy.
- **Short-lived rotating tokens:** Client access tokens expire after 15 minutes and refresh tokens rotate on every renewal (reusing an old refresh token invalidates the session family).
- **Two-step sign-in:** Enable TOTP authenticator app verification per account — or require two-step verification server-wide for every member under **Settings → Server → Sign-in**.
- **Brute-force protection:** Repeated failed sign-in attempts automatically block the offending network. Review or unblock networks under **Settings → Server → Security**.
- **Scoped credentials:** API keys and personal tokens are scoped strictly to `read`, `playback`, `library`, or `admin`, shown once on creation, and can never escalate past their creator's role or library permissions.
- **No token-in-query-string leaks:** Media playback (`/v1/media/{grant}/...`) and artwork (`/v1/images/{id}`) use short-lived or server-keyed capability URLs so bearer tokens never end up in browser history or player logs.

## MIT open source transparency

Portico Server, the Portico apps, and the `/v1` OpenAPI specification are open source under the [MIT License](/license/). Anyone can audit the server code, verify what leaves the machine, or build from source.
