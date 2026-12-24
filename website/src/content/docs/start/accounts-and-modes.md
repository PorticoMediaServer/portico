---
title: Portico Accounts vs local mode
description: Decide between linking a free Portico Account or running 100% locally with server-only accounts.
category: start
order: 2
audience: Everyone
updated: 2026-12-02
---

Portico supports two sign-in modes on every server. Both are free, both give you every server and app feature, and you can switch modes later in **Settings → Server → Sign-in**.

| | Portico Account mode | Local accounts mode |
| --- | --- | --- |
| **Account needed** | Free Portico Account | Created directly on your server |
| **Remote access** | Automatic HTTPS certificate and route discovery | Configure your own reverse proxy or VPN |
| **Inviting people** | Invite link or QR code | Create an account and hand them your server URL |
| **External calls** | Sign-in and route coordination only | None — server never contacts Portico Services |
| **Media & watch history** | Stays strictly on your server | Stays strictly on your server |

## Portico Account mode (easiest for households)

Linking your server to a free Portico Account lets Portico handle the tedious parts of running a personal server:

- **One sign-in across screens:** Open `web.getportico.tv` or a TV/mobile app, sign in once, and your servers appear automatically.
- **Automatic HTTPS and remote access:** Portico coordinates a free TLS certificate and signed route discovery so apps connect directly to your server over LAN at home or HTTPS away from home.
- **Simple invites:** Send an invite link or show a QR code; family and friends sign in and see the libraries you shared with them.

Portico Services never sit in the media path and never receive your titles, filenames, library metadata, or watch history. See [Security & privacy model](/docs/security/security-and-privacy/).

## Local accounts mode (zero cloud dependency)

If you prefer a completely self-contained server — for a LAN-only setup, a Tailscale tailnet, or your own reverse proxy — pick **Local accounts** during first-run setup.

- Every account, password, and two-step secret lives exclusively in your server's local SQLite database (`main.db`).
- Clients connect by entering your server's address (`http://192.168.1.10:32500` or `https://media.example.com`) or picking it from automatic LAN discovery.
- Your server never contacts Portico Services.

## Switching modes later

Server owners can switch between Local accounts and Portico Accounts under **Settings → Server → Sign-in**:

- **Local → Portico Accounts:** Existing members get a migration window to link their local account to a Portico Account while keeping all watch history, profiles, and library permissions intact.
- **Portico Accounts → Local:** Portico withdraws your server's hosted registration and lets each member set a local password.

All profiles, watch progress, lists, and ratings belong to your server and stay intact either way.
