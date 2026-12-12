---
title: Back up Portico Server
description: Back up and restore the server database, keys, settings, accounts, progress, and other Portico data.
category: administration
order: 2
audience: Server owners
updated: 2026-12-12
---

Back up Portico's server data separately from your media. The built-in backup protects the database, keys, and selected server files; your original media and recordings need their own backups.

## What a backup contains

Each backup is a single `.tar.gz` archive (or `.tar.gz.enc` when passphrase-protected) holding:

- the main database (`main.db`) from the [Portico data folder](/docs/install/server-data-folder/) (settings, accounts, permissions, libraries, metadata choices, and watch progress)
- the two key files that open sealed records (`secrets.key` and `remote-sources.key`)
- pictures people uploaded (`artwork/`)
- downloaded subtitles

Backups never include media files, recordings, the TV guide or search databases (`guide.db` and `search.db`, which rebuild themselves), logs, or temporary conversions.

## Create and locate a backup

1. Sign in as the owner and open **Settings → Storage & backups**.
2. Create a manual backup or review the scheduled backup settings.
3. Copy completed `.tar.gz` / `.tar.gz.enc` archives to another disk or off-server storage.

By default Portico takes one scheduled backup every night and keeps the last 7 in the `backups/` folder inside the data folder. Keeping a copy on another disk is safer.

## When to back up

Create a backup before an update, move, storage change, migration, or repair. Keep at least one copy away from the server and its primary disk.

## Restore from the app

1. Open **Settings → Storage & backups** as the owner.
2. Choose the backup and select **Restore**.
3. Re-enter the owner's password to confirm.
4. Portico stages the backup and restarts automatically; everyone signs in again.

## Restore while Portico is stopped (or on a new machine)

To restore a backup archive directly into the data folder while Portico is stopped — including passphrase-protected `.tar.gz.enc` backups, without running first-time setup — use `portico-server`:

```sh
# Restore directly into the data folder (passphrase via PORTICO_BACKUP_PASSPHRASE,
# --passphrase-file, or stdin for encrypted backups):
portico-server -data /path/to/data --restore-backup /path/to/portico-YYYYMMDD-HHMMSS.tar.gz.enc

# Or decrypt an encrypted backup into a plain .tar.gz first:
portico-server --decrypt-backup /path/to/portico-YYYYMMDD-HHMMSS.tar.gz.enc \
  --out /path/to/portico-backup.tar.gz --passphrase-file /path/to/passphrase.txt
```

To restore a plain `.tar.gz` by hand:

1. Stop Portico.
2. In the data folder, put your copy in place of `main.db` (extract `main.db` from its `.tar.gz`, decrypting `.tar.gz.enc` first with `--decrypt-backup` if needed), and delete `main.db-wal` and `main.db-shm` if present. On another machine, also copy `secrets.key` and `remote-sources.key` from the same backup.
3. Start Portico.

A copy of `main.db` taken while Portico was stopped works the same way; never copy `main.db` while Portico is running. Portico refuses a file that isn't a readable database or one from a newer Portico version, and logs why without modifying it. See [Move Portico to another computer](/docs/administration/move-a-server/) for full migration steps.

## Review security after restoring

Restoring brings back the sign-ins, passwords, devices, and keys present when the backup was taken, including any that were revoked afterward. Review **Devices** and **API keys** after restoring.
