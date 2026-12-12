---
title: Install on macOS
description: Install Portico Server on an Apple silicon Mac and give it reliable access to your media folders.
category: install
order: 2
audience: Server owners
updated: 2026-12-12
---

Download the macOS package for Apple silicon (ARM64) Macs from the [Download Portico](/download/) page. Open the `.dmg` and run the `.pkg` inside (or run the `.pkg` directly). The installer places the app at `/Applications/Portico Media Server.app` and registers a LaunchAgent in your macOS account.

## First launch

Open `/Applications/Portico Media Server.app` to start the server if needed and open the server console in your browser, or visit `http://127.0.0.1:32500/`. If macOS warns about an unsigned package or app, verify its checksum against the release's `SHA256SUMS` before opening. Follow [Complete first-run setup](/docs/install/first-run/).

## Automatic startup

The installer registers a user LaunchAgent named `tv.getportico.server.service` at `~/Library/LaunchAgents/tv.getportico.server.service.plist`. It runs in your account whenever you are signed in. You don't need to add the app to Login Items separately.

To inspect or restart the LaunchAgent, run:

```sh
launchctl print gui/$(id -u)/tv.getportico.server.service
launchctl kickstart -k gui/$(id -u)/tv.getportico.server.service
```

## Data and folder access

- **Data folder:** `~/Library/Application Support/Portico`
- **Conversions:** `~/Library/Caches/Portico Transcode`

Back up the data folder separately from your media. See [Portico data folder](/docs/install/server-data-folder/).

Because Portico runs in your signed-in account, give your account read access to every media folder. If a folder is on an external disk or network share, make sure it mounts consistently after a restart.

## Upgrade and uninstall

An upgrade replaces `/Applications/Portico Media Server.app` and keeps your data folder intact.

To uninstall Portico while keeping your data folder, run:

```sh
sudo "/Applications/Portico Media Server.app/Contents/Resources/launchd/uninstall.sh"
```

## Keep the Mac available

A Mac that's asleep can't serve media. Check its energy settings and how its external disks behave before other people rely on it.

## Check after a restart

Restart the Mac and sign in. Confirm the LaunchAgent is running, its media folders are available, and a local client can connect without you opening the app manually.
