---
title: Security requirements
description: Essential security practices for third-party Portico clients, scrobblers, webhook receivers, and scripts.
category: developers
order: 5
audience: Developers
updated: 2026-12-02
---

Follow these rules whenever you build a client, automation script, or webhook receiver against Portico Server.

## Keep credentials scoped and isolated

- **Request the minimum scope:** Use `read` for dashboards and search, `library` for `*arr` path notifications, `playback` for scrobblers and remote control, and `admin` only for server administration.
- **Never send a Portico Account token to a Portico Server:** Hosted account tokens belong strictly to Portico Services. Always talk to a server using its own server session token, API key, or personal token.
- **Store tokens securely:** Use platform keychains (Keychain on Apple platforms, Keystore on Android, Credential Manager / Secret Service on desktop) and never write bearer tokens, refresh tokens, or webhook secrets to logs or crash reports.
- **Serialize token refreshes:** Refresh tokens rotate on every `POST /v1/auth/refresh` call. Persist the new token pair atomically and retry network timeouts with the same `requestId` rather than firing parallel refreshes.

## Protect transport and server identity

- **Use HTTPS off the LAN:** Plain HTTP is only appropriate on trusted local networks or inside encrypted VPN tunnels (Tailscale, WireGuard).
- **Verify server identity:** When reconnecting to a previously pinned server across new addresses, verify it with `POST /v1/system/identity-proof` so credentials are never sent to an imposter server.
- **Handle 401 and 403 cleanly:** Stop retrying on `401` (expired/revoked credential) or `403` (`insufficient_scope`, `away_from_home`, `outside_viewing_hours`) and surface a clear status to the user.

## Verify every webhook delivery

Every outgoing webhook carries `Portico-Signature: t=<unix-seconds>,v1=<hex>`. Before parsing JSON or acting on an event:

1. Reject requests whose timestamp `t` is older than 5 minutes.
2. Compute HMAC-SHA256 over `<timestamp>.<raw request body bytes>` using your webhook secret and compare using constant-time equality (`hmac.compare_digest`).
3. Deduplicate on `Portico-Event-Id` so retried deliveries stay idempotent.

See the complete verification code in the [Webhooks guide](/developers/api/integrations/webhooks/).
