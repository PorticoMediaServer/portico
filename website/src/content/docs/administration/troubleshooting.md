---
title: Troubleshooting & recovery
description: Fix connection issues, buffering, missing media, sign-in lockouts, and recover an owner account with reset-code.txt.
category: administration
order: 2
audience: Server owners
updated: 2026-12-02
---

Start by checking **Settings → Server → Dashboard** and the server logs (`logs/server-<date>.log` inside your [data folder](/docs/install/data-and-storage/)) for the exact error message.

## Server cannot be reached

- **Check that Portico is running** and listening on TCP **32500** (`http://127.0.0.1:32500/v1/health/ready` returns `200 OK`).
- **Check your firewall:** Allow incoming TCP **32500** on the server machine.
- **Remote access fails away from home:** Open **Settings → Server → Remote access** and inspect the connection status. Confirm your router forwards external TCP 32500 to the server's LAN IP (or check if your ISP uses CGNAT).
- **Reverse proxy issues:** Make sure your proxy IP is listed under **Trusted reverse proxies**, your public origin is listed under **Custom addresses**, and you are not hosting Portico under a URL subpath like `/portico`.

## Playback buffers or fails

- **Check Direct Play vs Transcode:** Open playback info during playback (or **Activity** as owner). If a 4K HDR file is transcoding on CPU, verify hardware acceleration is enabled (`/dev/dri` or `--gpus all` in Docker, `render`/`video` groups on Linux).
- **Check conversion disk space:** Ensure your [conversion cache](/docs/install/data-and-storage/) is on a fast local disk with free space.
- **Subtitle burn-in:** Image subtitles (PGS/VobSub) on players that cannot render them natively force video transcoding. Switching to an SRT/WebVTT track often restores Direct Play immediately.

## Media is missing after a scan

- **File permissions:** Confirm the user running Portico (`portico` on Linux, `PUID:PGID` in Docker, your user account on Windows/macOS) can traverse every parent folder and read the media files.
- **Check Needs attention & Scan history:** Open the library's **Needs attention** tab to match uncertain titles, and check **Scan history** for skipped entries or unreadable paths.
- **Check ignore files:** Verify no `.ignore` or `.plexignore` rule is accidentally excluding your files.

## Locked out of the owner account

If you forgot the owner password or lost two-step verification access, Portico provides a local-machine recovery flow that cannot be triggered over the network alone:

1. Click **Can't sign in? / Owner recovery** on the sign-in screen (which calls `POST /v1/auth/owner-reset`).
2. Portico writes a one-time recovery code to `reset-code.txt` inside your server's [data folder](/docs/install/data-and-storage/). The code is valid for **15 minutes** (five wrong guesses cancel it).
3. Read `reset-code.txt` directly on the server machine and enter the code in your browser:
   - On a **local server**, set a new owner password (and optionally disable local two-step sign-in).
   - On a **Portico Account server**, entering the code signs you straight into a recovery owner session so you can fix sign-in settings.

Recovery immediately ends all prior owner sessions while preserving members, libraries, and profiles.

## Exporting diagnostics

To share safe diagnostics when asking for help, open **Settings → Server → Logs & diagnostics** and export a support bundle (or inspect `logs/server-<date>.log`). Never paste API keys, webhook secrets, passwords, or private TLS keys into public issue trackers.
