---
title: Home automation
description: Dim the lights when a movie starts, or pause playback when the doorbell rings.
kind: tool
order: 14
---

Home automation hubs like Home Assistant can react to playback on Portico and control active sessions (for example, dimming living-room lights on play or pausing when someone rings the doorbell).

## Option 1: Native webhooks & `/v1` API

- **React to playback instantly:** Point a [Portico webhook](/developers/api/integrations/webhooks/) at your Home Assistant webhook URL for `playback.started`, `playback.paused`, `playback.resumed`, and `playback.stopped`. No polling required.
- **Inspect & control sessions:** Use a scoped API key or personal token (`read` / `playback`, or `admin` for server-wide sessions) against `/v1/playback/sessions` and `/v1/admin/sessions`.

## Option 2: Compatibility mode with an app password

If you're using an existing Home Assistant media-server integration:

1. Turn on **Integrations compatibility** in **Settings → Server → Integrations**.
2. Create a named app password under the account the hub should use.
3. In your hub, add the media server integration that signs in with a username and password.
4. Enter a Portico address the hub can reach on your network (not `127.0.0.1`), the username, and the app password. Never use a real account password or PIN.

Pause, resume, seek, and stop work on sessions the account is allowed to control. Try pausing and resuming a test stream before wiring up your automations.
