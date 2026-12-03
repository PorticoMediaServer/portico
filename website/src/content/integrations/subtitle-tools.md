---
title: Subtitle tools
description: Let subtitle managers pick up new or replaced subtitle sidecars automatically.
kind: tool
order: 11
---

Subtitle tools such as Bazarr can trigger Portico to pick up new or updated `.srt` and `.vtt` sidecar files right after downloading them.

## Prepare Portico

1. Turn on **Integrations compatibility** in **Settings → Server → Integrations**.
2. Create an API key just for your subtitle tool with `read` and `library` scopes.

## Add the connection

1. In your subtitle tool's media server settings, add a connection that takes a server address and an API key.
2. Enter Portico's address (normally port `32500`) and the API key, then test and save.
3. Make sure the media and subtitle paths match what Portico sees, including any Docker volume mounts.

## Or trigger a native folder scan

If you run your own subtitle script instead of using a compatibility connection, call [`POST /v1/libraries/changed`](/developers/api/integrations/quick-start/#notify-a-file-or-folder-change) with the path to the folder holding the new subtitle file. Portico scans that folder and picks up the new sidecar without needing a full library scan.

## Verify one download

Download a subtitle for one movie or episode, then open that title in Portico and check the subtitle track picker to confirm it appears.
