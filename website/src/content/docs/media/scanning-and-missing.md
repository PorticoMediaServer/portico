---
title: Scanning, missing files & deletion
description: How Portico detects new files, protects your library when a drive disconnects, and handles file deletion.
category: media
order: 3
audience: Server owners
updated: 2026-12-02
---

Portico keeps your library synced with your drives automatically, while protecting your metadata and watch history when storage hiccups happen.

## How scans work

- **Automatic watching:** When filesystem watching is enabled on a library, Portico notices new or changed files and scans the affected folder.
- **Scheduled and manual scans:** Trigger a scan anytime from a library's menu, or configure background scan schedules in **Settings → Server → Scheduled tasks**.
- **Targeted scans from automation tools:** Tools like Sonarr, Radarr, Lidarr, or custom scripts can notify Portico of exact changed paths via `POST /v1/libraries/changed` instead of triggering a full-library rescan. See [Your first integration](/developers/api/integrations/quick-start/).
- **Intro, credits, and sonic analysis:** During configured heavy-work hours, Portico detects TV intro/credits markers and analyzes music tracks locally for sonic mixes.

## Offline drives vs missing files

Portico distinguishes between a **disconnected drive** and a **removed file**:

- **Empty or unmounted library folder:** Treated as **offline**. Nothing is marked missing and nothing is removed — once the drive or NAS mount comes back online, playback resumes normally.
- **Unexpected folder replacement:** If a readable folder suddenly contains completely different files and none of the catalogued files exist, Portico pauses and flags it for owner review rather than wiping your catalog.
- **Single file removed:** If one file disappears inside a healthy folder, the title is marked **Missing** rather than purged immediately. Dropping a replacement file back in reattaches it to the same title and watch history.

Choose how long missing titles stay before cleanup in **Settings → Server → Storage & backups** (immediately, after a chosen number of days, or never). Provider-linked watch state survives title removal and restores automatically if you re-add the title later.

## Deleting media from Portico

Media deletion is disabled unless explicitly allowed by the owner (and on Linux systemd or Docker read-only mounts, the OS enforces read-only protection too).

> Deleting a title or version inside Portico **permanently deletes the file from disk** — it does not move files to a system trash folder. Emptying missing titles only clears database entries and never deletes files on disk.
