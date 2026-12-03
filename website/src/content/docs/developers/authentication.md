---
title: Authentication architecture
description: Choose API keys, personal tokens, device-code sign-in, or local sessions on Portico Server.
category: developers
order: 3
audience: Developers
updated: 2026-12-02
---

## Choose a credential

An interactive app uses a server session (created via device-code sign-in or local password sign-in). A script, scrobbler, automation tool, or MCP assistant normally uses an API key or personal token.

| Credential | Created by | Portico Web location |
| --- | --- | --- |
| API key | Server owner | **Settings → Server → Integrations → API keys → Create a key** |
| Personal token | A member, when allowed by the owner | **Settings → Account → Profile & account → Personal tokens → Create a token** |

Choose only the scopes the integration needs. `read`, `playback`, and `library` are independent; `admin` includes all three while still respecting the creator's role and current library access. The secret is shown once — store it privately.

With a signed-in session, API creation uses `POST /v1/admin/api-keys` or `POST /v1/me/tokens` with an `Idempotency-Key` header:

```json
{
  "name": "Library reader",
  "scopes": ["read"]
}
```

## Send an API key or token

Send credentials in the `Authorization` header:

```http
GET /v1/libraries HTTP/1.1
Authorization: Bearer <your-key-or-token>
```

Media playback URLs (`/v1/media/{grant}/...`) and content-addressed artwork URLs (`/v1/images/{id}`) carry their own capability tokens so standard `<video>`, `<img>`, AVPlayer, ExoPlayer, and mpv clients work without leaking bearer tokens into query strings.

Keys and tokens work from owner-configured browser origins through CORS. Cookies don't authenticate Server API requests.

Keys can't perform session-only operations such as sign-in and refresh, passwords and two-step verification, credential management, ownership changes, or profile selection. Check each operation's `x-scope` in `server-next/api/openapi.json`. A `403 session_required` means an interactive session is required; `403 insufficient_scope` means the key lacks the operation's scope.

Changing a password or signing out doesn't revoke keys or tokens — revoke them separately. Expiry, disabling or deleting the member, or deleting the issuing profile ends them immediately, and permission changes apply live.

## Universal third-party client sign-in (device codes)

`POST /v1/auth/codes` works on **both local servers and Portico Accounts servers**, including accounts with two-step verification, without requiring OAuth2 client registration:

1. Call `POST /v1/auth/codes` with your `device` descriptor (`installationId`, `name`, `platform`).
2. Show the returned short code to the user so they can approve it from an already signed-in browser or phone (`POST /v1/auth/codes/{id}/approve`).
3. Poll `GET /v1/auth/codes/{id}` at the returned `pollIntervalMs`, then exchange the approved code at `POST /v1/auth/codes/{id}/redeem` for `accessToken` and `refreshToken`.

## Local server account sign-in

On servers using local sign-in, no Portico Account is required. Call `POST /v1/auth/sign-in` with JSON `username`, `password`, and `device` metadata (`installationId`, `name`, `platform`).

Handle two-step challenges at `POST /v1/auth/two-factor` with the returned challenge token and authenticator or recovery code.

Success returns tokens (`accessToken`, `expiresAt`, `refreshToken`). When an account has multiple profiles or a profile PIN, select an allowed profile with `POST /v1/profiles/{id}/select`; don't use an account-only session for media routes.

## Portico Account sign-in

First-party apps that link directly to Portico Services start with a Portico Account session, verify the server's identity, request a challenge from `POST /v1/auth/portico/challenge`, and submit the signed identity assertion to `POST /v1/auth/portico/exchange` to receive a server-scoped session. Never send a Portico Account bearer token directly to Portico Server.

Independent third-party apps never need to integrate with Portico Services directly — use `POST /v1/auth/codes`, `POST /v1/auth/sign-in`, or scoped API keys and personal tokens.

## Refresh and sign-out

Server access tokens last up to 15 minutes. Refresh with `POST /v1/auth/refresh`, sending `refreshToken` and a unique `requestId` in JSON. Refresh tokens rotate on every renewal; store both replacement tokens atomically and serialize concurrent refreshes. Retrying a lost response with the same `requestId` and predecessor token returns the same answer safely.

`DELETE /v1/auth/session` signs out the current session. HTTP and HTTPS follow the same session rules; use HTTPS across untrusted networks.

## Handle each failure state

Handle expired tokens (`401`), removed membership, offline servers, and permission refusals (`403`) distinctly. Repeating a failed request with an invalid credential won't recover the session.
