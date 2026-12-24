---
title: Recording & DVR
description: Schedule one-off or series recordings, configure your recording folder, and handle tuner conflicts.
category: live-tv
order: 2
audience: Server owners
updated: 2026-12-02
---

Once a tuner and guide source are connected, Portico can record live programs directly into a **Recorded TV** library.

## Configure the recording folder

Open **Settings → Server → Live TV → DVR** and pick a writable folder with plenty of free space.

- **Docker:** Make sure the recordings path is mounted read-write (do **not** add `:ro`).
- **Linux systemd package:** Remember to allow writes to your recordings directory via `sudo systemctl edit portico-media-server` (`ReadWritePaths=/srv/recordings`) and restart the service. See [Linux install](/docs/install/linux/#permissions-and-systemd-sandbox).

## Scheduling recordings

From any program in the Live TV guide:

- **Record once:** Captures that single airing with optional pre- and post-padding minutes.
- **Record series:** Automatically schedules new episodes (or all airings) on that channel or across all channels, with optional keep-limits so recordings don't fill your drive.

Completed recordings appear right inside your **Recorded TV** library with poster artwork, progress sync, and normal playback across every screen.

## Tuner limits and conflicts

Each active live stream or simultaneous recording uses one tuner from your device (for example, a 4-tuner HDHomeRun handles up to 4 concurrent channels). If scheduled recordings exceed your available tuners, Portico highlights the conflict in **DVR → Schedule** so you can prioritize or cancel one airing.
