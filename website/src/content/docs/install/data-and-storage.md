---
title: Data folder & transcode cache
description: Where Portico stores its SQLite database, artwork, keys, logs, backups, and temporary conversions.
category: install
order: 5
audience: Server owners
updated: 2026-12-02
---

Portico separates **persistent server data** (backed up nightly) from **temporary transcode files** (never backed up).

## Default locations by platform

| Platform | Data folder | Conversion cache |
| --- | --- | --- |
| **Windows** | `%LOCALAPPDATA%\Portico` | `%LOCALAPPDATA%\Portico Transcode` |
| **macOS** | `~/Library/Application Support/Portico` | `~/Library/Caches/Portico Transcode` |
| **Linux package (systemd)** | `/var/lib/portico` | `/var/cache/portico` |
| **Linux (portable / user run)** | `~/.local/share/portico` | `~/.cache/portico` |
| **Docker** | `/config` | `/transcode/portico-conversions` |

> Always keep the **data folder** on a local disk (ideally an SSD). Putting SQLite (`main.db`) on an SMB or NFS network share can hurt performance or corrupt the database.

## What lives inside the data folder

- **`main.db`** — Core SQLite database holding libraries, metadata, accounts, profiles, watch state, and settings (`guide.db` and `search.db` sit beside it and rebuild automatically if needed).
- **`secrets.key` and `remote-sources.key`** — Encryption keys for stored credentials and remote sources.
- **`Keys/`** — Server identity keys and TLS certificates.
- **`artwork/`** — Cached and uploaded posters, backdrops, and profile avatars.
- **`backups/`** — Automatic nightly `.tar.gz` backups.
- **`logs/`** — Rotating daily server logs (`server-<date>.log`, kept for 30 days by default).
- **`setup-code.txt`** — Written on first start until owner setup finishes.

## Moving the data folder or conversion cache

- **Data folder:** Set `PORTICO_DATA_DIR=/your/path` (or start the binary with `-data /your/path`). Stop Portico first, move the entire folder, update the environment variable (and systemd `ReadWritePaths` on Linux), then start Portico again.
- **Conversion cache:** Change the folder anytime in **Settings → Server → Streaming → Conversion location** — for example to a fast scratch SSD or RAM disk. If the chosen cache path cannot be written, Portico falls back to `transcodes/` inside the data folder.
