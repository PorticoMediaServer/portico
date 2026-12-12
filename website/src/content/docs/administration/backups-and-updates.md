---
title: Backups, updates & moving servers
description: Keep nightly backups safe, upgrade Portico Server cleanly, and migrate your server to new hardware without re-scanning.
category: administration
order: 1
audience: Server owners
updated: 2026-12-02
---

Portico keeps your entire server state in a single self-contained data folder, making backups, upgrades, and hardware migrations straightforward.

## Automatic nightly backups

Configure backups under **Settings → Server → Storage & backups**:

- By default, Portico takes **one backup every night** and keeps the **last 7 backups** in the `backups/` directory inside your [data folder](/docs/install/data-and-storage/).
- Each backup is a single `.tar.gz` archive holding your database, settings, and metadata state (temporary transcodes and raw media files are not included).
- Point the backup destination to a **separate drive or NAS share** so a single failed SSD never takes both your live database and your backups. (On Linux systemd installs, add that external backup directory to `ReadWritePaths`.)

You can trigger a manual backup or restore a previous snapshot directly from **Settings → Server → Storage & backups**.

> Restoring an older backup restores the database as it existed at that time — including any API keys or tokens that were revoked after that backup was created. Revoke compromised credentials again after restoring.

## Updating Portico Server

Portico checks GitHub Releases once a day and shows a notice when a newer build is available. It never installs updates automatically. You can turn update checks off in **Settings → Server → General**.

To update, install the newer release the same way you installed originally:

- **Windows:** Run the new Setup installer (or unpack the new portable `.zip` into a fresh folder).
- **macOS:** Run the new `.pkg` installer from the `.dmg`.
- **Linux:** `sudo apt install ./portico-media-server-….deb` or `sudo dnf install ./portico-media-server-….rpm`.
- **Docker:** `docker compose pull && docker compose up -d`.

## Moving Portico to a new computer

Because Portico matches library files by configured path (not fragile OS disk or inode IDs), moving your server preserves your entire catalog and watch history with zero re-scanning:

1. Stop Portico Server on the old machine.
2. Copy the entire [data folder](/docs/install/data-and-storage/) to the new machine's data folder location.
3. Mount or copy your media folders at the **same paths** (or inside Docker, map the same `/media/...` container mount points).
4. Start Portico Server on the new machine.

If your media paths changed on the new machine, update the library source paths in **Settings → Server → Libraries** before running a scan.
