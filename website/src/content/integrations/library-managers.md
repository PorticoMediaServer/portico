---
title: Library managers
description: Notify Portico right after a download or import so it scans the right folder immediately.
kind: tool
order: 10
---

Tools like Sonarr, Radarr, Lidarr, and custom import scripts can tell Portico as soon as a file lands so the title shows up right away instead of waiting for a scheduled scan.

## Option 1: Built-in compatibility connection

If your tool already has a Jellyfin or Emby notification connection:

1. Turn on **Integrations compatibility** in **Settings → Server → Integrations**.
2. Create an API key for that tool with `read` and `library` scopes.
3. In the tool's connection settings, enter Portico's host, port (default `32500`), and the API key. Match HTTP/HTTPS to your server address and leave any URL base empty.
4. Make sure the paths the tool sends match the paths Portico sees (including Docker container mounts). Add path mappings if they differ.
5. Turn on the import and upgrade triggers you want, run the test, and save.

If you also turn on administrator notification options in the tool, give its key the `admin` scope as well.

## Option 2: Native `/v1/libraries/changed` hook

For custom scripts or tools that don't speak a compatibility protocol, call Portico's native `POST /v1/libraries/changed` endpoint directly with an owner key that has the `library` scope. You don't need **Integrations compatibility** turned on.

Put the [Python notify script](/developers/api/integrations/quick-start/#notify-a-file-or-folder-change) on the machine running the hook, pass `PORTICO_URL` and `PORTICO_API_KEY` via environment variables, and call it with the path as Portico sees it:

```sh
python3 /opt/portico-hooks/notify.py '/media/Music/Artist/Album'
```

## Verify a real import

Import one movie or episode and check **Settings → Server → Dashboard** to confirm the folder scan runs and the new title appears. If nothing scans, double-check that the path sent by the tool matches the exact folder path configured on your Portico library.
