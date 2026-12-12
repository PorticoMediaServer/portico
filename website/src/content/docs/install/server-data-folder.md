---
title: Portico data folder
description: What Portico stores outside your media folders, and why it needs its own backup.
category: install
order: 6
audience: Server owners
updated: 2026-12-12
---

The Portico data folder holds the server database and the working files Portico uses to turn your media folders into a library. It's separate from the media itself.

## Default locations

| Installation | Data folder | Conversions |
| --- | --- | --- |
| Windows (installer or portable) | `%LOCALAPPDATA%\Portico` | `%LOCALAPPDATA%\Portico Transcode` |
| macOS package | `~/Library/Application Support/Portico` | `~/Library/Caches/Portico Transcode` |
| Linux DEB or RPM (service) | `/var/lib/portico` | `/var/cache/portico` |
| Linux (started by you / portable) | `~/.local/share/portico` | `~/.cache/portico` |
| Docker image | `/config` | `/transcode/portico-conversions` |

Set `PORTICO_DATA_DIR` (or start the server with `-data <folder>`) to keep the data folder elsewhere, and use the same folder every time. Changing a Linux service's data path in `/etc/portico-media-server/environment` also requires file permissions for the `portico` user and a matching `ReadWritePaths` entry in its systemd drop-in. In Docker, `/config` must be a mapped persistent host folder or volume.

## What's in it

The data folder holds:

- the main database (`main.db`), plus `guide.db` and `search.db` (which rebuild themselves)
- the keys that open sealed records (`secrets.key`, `remote-sources.key`)
- certificates (`Keys/`)
- uploaded pictures (`artwork/`)
- downloaded subtitles
- scheduled and manual backups (`backups/`)
- the first-run setup code (`setup-code.txt`, until setup finishes)
- server logs (`logs/server-<date>.log`, kept 30 days by default)

A folder from Portico's earlier server (containing `Database/server.sqlite`) is refused on startup, and the server log explains why.

Conversions are temporary and never backed up. You can change the conversion folder in **Settings → Streaming → Conversion location**, for example to a faster disk or a RAM disk. If the configured conversion folder cannot be written, conversions fall back to `transcodes` inside the data folder.

## Storage requirements

Put the data folder on reliable local storage and give the account running Portico write access to it. Avoid:

- temporary directories,
- removable drives that aren't always connected,
- network shares, which can slow or damage the SQLite database.

## Back it up

A media backup protects the files you watch. A Portico data backup protects everything Portico has built around those files. Keep both. Follow [Back up Portico Server](/docs/administration/backups/) before an update, a migration, or a storage change.
