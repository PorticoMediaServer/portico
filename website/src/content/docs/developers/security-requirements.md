---
title: Client security requirements
description: Practical rules for storing tokens, verifying servers, handling media URLs, and keeping logs clean.
category: developers
order: 4
audience: Developers
updated: 2026-12-02
---

If you're building a Portico client, scrobbler, or integration, follow these rules to keep user credentials and private libraries safe.

## Store credentials properly

- On native platforms, store refresh tokens and API keys in the OS keychain or keystore. Don't dump them into plaintext config files or general logs.
- Treat refresh tokens as rotating secrets bound to an `installationId`. Serialize refreshes and save replacement access and refresh tokens atomically.
- Never log `Authorization` headers, refresh tokens, webhook secrets, recovery codes, or raw private server URLs.

## Verify server identity

- On a manually entered server address, pin the server's identity on first connection (`POST /v1/system/identity-proof`). If that identity changes later, warn the user instead of silently sending credentials.
- For apps integrating with Portico Account route discovery, verify signed route documents against the trusted hosted public key and check server identity, generation, and expiry before sending credentials.

## Transport

Server owners can allow plain HTTP on a LAN, and Portico applies the same auth checks on HTTP and HTTPS. Use HTTPS on untrusted networks. Note that Apple platforms restrict plain HTTP to local-network addresses.

## Media grants and artwork URLs

- Always use the `/v1/media/{grant}/…` and `/v1/images/{id}` URLs the server returns instead of assembling paths yourself.
- Media grants are short-lived and scoped to one session, and artwork URLs are server-keyed content hashes that work without bearer headers. Never put API keys or session tokens into query strings or shared URLs.
- API keys and personal tokens can't call `x-scope: session` routes (sign-in, passwords, profile switching, key management, creating webhooks).

## Redact diagnostics

Keep `requestId` values and structured error codes when logging failures, and strip tokens, emails, private hostnames, filesystem paths, and personal media titles before exporting or sharing logs.
