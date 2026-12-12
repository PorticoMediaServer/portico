---
title: macOS
description: Install, manage, upgrade, and uninstall Portico Server on Apple silicon Macs.
category: install
order: 2
audience: Server owners
updated: 2026-12-02
---

Portico Server ships as a `.dmg` (containing the `.pkg` installer) for Apple silicon Macs (M1 and newer). Hardware transcoding uses Apple VideoToolbox automatically.

> Prerelease packages are currently unsigned. Download only from the official [Download page](/download/) or GitHub Releases, verify `SHA256SUMS`, and approve the installer in **System Settings → Privacy & Security** if macOS prompts you.

## Install

1. Open `Portico-Media-Server-macOS-arm64….dmg` and run the `.pkg` installer inside.
2. The installer places `/Applications/Portico Media Server.app` and registers a per-user LaunchAgent (`tv.getportico.server.service`) so Portico runs whenever you are signed in.
3. Open **Portico Media Server** from Applications (or visit `http://127.0.0.1:32500/` directly) and complete [first-run setup](/docs/start/quick-start/#2-finish-first-run-setup).

Make sure your macOS account has permission to read your media folders and external drives. When macOS asks for Removable Volumes or Network Volumes permission, choose **Allow**.

## Manage the background service

You can check status or restart the LaunchAgent from Terminal:

```sh
# Check status
launchctl print gui/$(id -u)/tv.getportico.server.service

# Restart Portico Server
launchctl kickstart -k gui/$(id -u)/tv.getportico.server.service
```

## Data and transcode folders

| Folder | Default macOS path |
| --- | --- |
| **Data folder** (`main.db`, logs, artwork, backups, `setup-code.txt`) | `~/Library/Application Support/Portico` |
| **Conversion cache** (temporary transcodes) | `~/Library/Caches/Portico Transcode` |

Keep the data folder on your Mac's internal SSD rather than a network share.

## Upgrade and uninstall

- **Upgrade:** Run the newer `.pkg` installer. It replaces the app bundle and restarts the service while preserving `~/Library/Application Support/Portico`.
- **Uninstall:** Run the bundled uninstall script with `sudo`. It removes the app and LaunchAgent while keeping your data folder:

```sh
sudo "/Applications/Portico Media Server.app/Contents/Resources/launchd/uninstall.sh"
```
