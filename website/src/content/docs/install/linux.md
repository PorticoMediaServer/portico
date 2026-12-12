---
title: Linux
description: Install Portico Server on Debian, Ubuntu, Fedora, or any Linux distribution with systemd or a portable archive.
category: install
order: 3
audience: Server owners
updated: 2026-12-02
---

Portico Server provides `.deb` packages (Debian, Ubuntu, and derivatives), `.rpm` packages (Fedora, RHEL, Rocky, Alma, openSUSE), and distribution-neutral `.tar.gz` archives for both **x64** and **ARM64**.

## Install with `.deb` or `.rpm`

Download the package for your architecture from the [Download page](/download/), then install it:

```sh
# Debian / Ubuntu
sudo apt install ./portico-media-server-linux-x64….deb

# Fedora / RHEL / Rocky
sudo dnf install ./portico-media-server-linux-x64….rpm
```

The package installs binaries to `/usr/lib/portico-media-server`, creates the `portico` system user, and starts the `portico-media-server` systemd service automatically.

Check status and grab your first-run setup code:

```sh
sudo systemctl status portico-media-server
sudo journalctl -u portico-media-server -n 100
```

Then open `http://127.0.0.1:32500/` (or `http://<server-ip>:32500/`) and complete [first-run setup](/docs/start/quick-start/#2-finish-first-run-setup).

## Permissions and systemd sandbox

The packaged systemd service runs with strict sandboxing (`ProtectSystem=strict`, `NoNewPrivileges=true`).

- **Reading media:** Grant the `portico` user or group read and traverse access (`r-x` on directories, `r--` on files) to your media folders.
- **Writing outside `/var/lib/portico`:** If you store DVR recordings, backups, a custom conversion cache, or allow deleting media files outside `/var/lib/portico` and `/var/cache/portico`, grant filesystem write permissions **and** allow the paths in a systemd drop-in:

```sh
sudo systemctl edit portico-media-server
```

Add:

```ini
[Service]
ReadWritePaths=/srv/recordings /mnt/fast/portico-conversions
```

Then reload and restart:

```sh
sudo systemctl restart portico-media-server
```

## Custom environment settings

Place overrides like `PORTICO_BIND` or `PORTICO_DATA_DIR` in `/etc/portico-media-server/environment` (one `KEY=value` per line) and restart the service. If you move `PORTICO_DATA_DIR` away from `/var/lib/portico`, add the new path to `ReadWritePaths` as well.

## Hardware transcoding on Linux

For Intel Quick Sync or AMD VA-API, add the `portico` user to the `render` and `video` groups and restart:

```sh
sudo usermod -aG render,video portico
sudo systemctl restart portico-media-server
```

## Portable `.tar.gz` archive

Unpack the `.tar.gz` into a writable directory and run `./start-portico.sh`. Portico runs under your current user account and stores data in `~/.local/share/portico` (cache in `~/.cache/portico`).

## Upgrade and remove

- **Upgrade:** Install the newer `.deb` or `.rpm` with `apt` or `dnf`. The service restarts cleanly and keeps `/var/lib/portico`.
- **Remove:** `sudo apt remove portico-media-server` (or `sudo dnf remove portico-media-server`) stops the service and leaves `/var/lib/portico` untouched.
