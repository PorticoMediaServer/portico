---
title: Authentication
description: Sign in third-party clients with universal device codes or passwords, and authenticate scripts with scoped API keys and personal access tokens.
category: developers
order: 3
audience: Developers
updated: 2026-12-02
---

Portico gives you two clean ways to authenticate against any server's `/v1` API:

1. **Scoped API keys and personal tokens (`pk_…`)** for scripts, scrobblers, Home Assistant, MCP assistants, and homelab tools.
2. **Device-code or password sessions** for interactive third-party apps (mobile, TV, desktop, web, or CLI players).

## Scoped API keys and personal tokens

| Credential | Created by | Where in Portico Web |
| --- | --- | --- |
| API key (`pk_…`) | Server owner | **Settings → Server → Integrations → API keys** |
| Personal access token (`pk_…`) | Any member (when enabled by owner) | **Settings → Account → Profile & account → Personal access tokens** |

Every key carries one or more scopes:

- `read` — list libraries, browse/search items, read the live TV guide, watch `/v1/events`, and read your own state and lists.
- `playback` — play or control playback and update your own watch state, ratings, lists, preferences, and recordings.
- `library` — trigger scans, report changed paths (`POST /v1/libraries/changed`), and edit/match library metadata (owner/admin).
- `admin` — server administration; includes `read`, `playback`, and `library` within the creator's role.

Send the key in the `Authorization` header:

```http
GET /v1/libraries HTTP/1.1
Authorization: Bearer pk_your_key_here
```

Key responses include `RateLimit-*` headers so syncers and bulk scripts know their remaining budget without guessing.

When creating a key via the API (`POST /v1/admin/api-keys` or `POST /v1/me/tokens`), you must use a signed-in user session (keys can't mint or widen other keys) and send an `Idempotency-Key` header:

```json
{
  "name": "Library sync",
  "scopes": ["read"]
}
```

The secret is shown once and isn't stored in plaintext. Keys aren't revoked by password changes or sign-out, so revoke them individually when you no longer need them.

Session-only routes (sign-in, passwords, two-step setup, profile selection, key creation, creating webhooks) refuse keys with `403 session_required`. Missing scope returns `403 insufficient_scope`.

## Universal device-code sign-in (recommended for third-party clients)

If you're building a TV app, desktop player, mobile client, or CLI tool, use **device-code sign-in**. It works identically on **both** local-account servers and Portico Account servers (including accounts with two-step verification), and your app never touches a user's password.

1. Call `POST /v1/auth/codes` with your `device` info (`installationId`, `name`, `platform`, `app`, `appVersion`).
2. Portico returns a short human code (like `K7QP-2MXD`), a `deviceSecret`, `expiresAt`, `intervalMs`, `verificationUrl`, and `verificationUrlComplete` (ready to turn into a QR code or clickable link).
3. Show the code and QR link to the user. They open it on a phone or browser that's already signed in to the server and approve the device (`GET /v1/auth/codes/{id}` and `POST /v1/auth/codes/{id}/approve`).
4. Poll `POST /v1/auth/codes/{id}/redeem` with `{"deviceSecret": "..."}` at `intervalMs`. Once approved, it returns a normal `SignInResponse` with your session tokens and profile list.

## Password sign-in (local-account servers)

On servers configured for local accounts, you can also sign in directly with `POST /v1/auth/sign-in`:

```json
{
  "username": "alex",
  "password": "correct horse battery staple",
  "device": {
    "installationId": "stable-random-device-id-per-install",
    "name": "Living Room Player",
    "platform": "linux",
    "app": "MyPlayer",
    "appVersion": "1.0.0"
  }
}
```

If the account has two-step verification enabled, the response returns a `challenge` token instead of a session. Complete it with `POST /v1/auth/two-factor`.

If the account has multiple profiles or a PIN, select a profile with `POST /v1/profiles/{id}/select` (passing `pin` if required) before calling media endpoints. Selecting a profile returns a fresh profile-bound `accessToken` while keeping your existing `refreshToken`.

## Refreshing and signing out

- Access tokens expire after 15 minutes.
- Renew them with `POST /v1/auth/refresh`, sending `refreshToken`, `installationId`, and a unique `requestId` generated before the request.
- Refresh tokens rotate on every renewal. Save the new access and refresh tokens atomically. If a network drop loses the reply, retry with the exact same `requestId` and previous `refreshToken` to recover cleanly without invalidating the session.
- End the session with `DELETE /v1/auth/session`.

## Browser CORS

Third-party web frontends can talk directly to a Portico server once the server owner adds that origin under **Settings → Server → Network**. Portico uses `Authorization: Bearer` headers (never cookies) for cross-origin API requests.
