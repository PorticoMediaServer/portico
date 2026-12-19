---
title: Install on Linux
description: Install Portico Server as a managed service on a supported Linux system.
category: install
order: 3
audience: Server owners
updated: 2026-12-18
---

Download the Linux package that matches your server's architecture. Keep Portico's executable, data, and media folders separate.

## Choose a package

Portico publishes three formats for both x64 and ARM64:

| Format | Use it on |
| --- | --- |
| DEB package | Debian or Ubuntu |
| RPM package | Fedora or a related distribution |
| `.tar.gz` bundle | Other Linux systems with compatible runtime requirements |

Each package contains Portico Server, Portico Web, FFmpeg, FFprobe, the disc reader, licences, and third-party notices. The package name is `portico-media-server`, and the program installs into `/usr/lib/portico-media-server`.

For an x64 server, install the downloaded package with one of these commands (replace the filename with the exact release asset you downloaded, or `arm64` on ARM64):

```sh
sudo apt install ./portico-media-server-linux-x64….deb
```

On an RPM system:

```sh
sudo dnf install ./portico-media-server-linux-x64….rpm
```

On Debian and Ubuntu, installing the `.deb` with `apt` pulls the recommended Intel and AMD VA-API userspace drivers for hardware transcoding automatically, and the package adds `portico` to the `render` and `video` groups when present. On RPM systems, VA-API driver packages are listed as optional `Suggests` dependencies.

## Service account and data

DEB and RPM packages create the `portico` system account, use `/var/lib/portico` as the default data folder, and store temporary conversions in `/var/cache/portico`. Give `portico` read access to your library folders and traversal (`+x`) access to their parent directories. See [Portico data folder](/docs/install/server-data-folder/).

The systemd service keeps the filesystem read-only except for `/var/lib/portico` and `/var/cache/portico`. To let it write somewhere else — a recordings folder, a conversion or backup folder on another disk, or media you allow it to delete — give `portico` the Unix file permissions and add the folders through `sudo systemctl edit portico-media-server`:

```ini
[Service]
ReadWritePaths=/srv/recordings /mnt/fast/portico-conversions
```

Create the directories first, replace the example paths, and quote paths containing spaces. Keep the service's other sandbox settings. Apply changes with `sudo systemctl restart portico-media-server`. Selecting a folder or setting an environment variable does not grant write access on its own.

## Manage the service

The systemd unit is `portico-media-server.service`. First installation enables and starts it when systemd is running, subject to your distribution's service-start policy.

```sh
sudo systemctl status portico-media-server
sudo systemctl restart portico-media-server
sudo systemctl stop portico-media-server
sudo systemctl start portico-media-server
sudo journalctl -u portico-media-server -n 100
```

An upgrade restarts an active service and leaves a stopped service stopped. Removing the package stops the service and keeps `/var/lib/portico`. Optional environment settings such as `PORTICO_DATA_DIR` go in the root-owned `/etc/portico-media-server/environment` file (one `NAME=value` per line); a custom data folder also needs a matching `ReadWritePaths` line.

## Open Portico and check the firewall

The default listener is TCP `32500`. Open `http://127.0.0.1:32500/` on the server, or use its local IP address from another device. Follow [Complete first-run setup](/docs/install/first-run/).

If you use UFW, this example allows a home subnet. Replace the subnet with your own:

```sh
sudo ufw allow from 192.168.1.0/24 to any port 32500 proto tcp
```

On firewalld, add the port to the zone used by your trusted local network:

```sh
sudo firewall-cmd --permanent --zone=home --add-port=32500/tcp
sudo firewall-cmd --reload
```

Keep database files, operating-system administration, and unrelated ports private. Review [Enable remote access](/docs/remote/enable-remote-access/) before allowing connections from outside your home.

## Portable archive

Unpack the `.tar.gz` archive into a folder you can write to and run `./start-portico.sh`. It runs under your account until you stop it and installs no service or firewall rule. By default it uses `~/.local/share/portico` for data and `~/.cache/portico` for conversions; set `PORTICO_DATA_DIR` (or pass `-data <folder>`) to use another data location. To upgrade, stop it, unpack the new build into a new folder, and start that one.

## Check after a restart

Restart the host, then confirm that the service is active, its media mounts are present, and a local client can connect.
