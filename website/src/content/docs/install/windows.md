---
title: Windows
description: Install, run, upgrade, and uninstall Portico Server on Windows 10 and 11.
category: install
order: 1
audience: Server owners
updated: 2026-12-02
---

Portico Server ships as a native Windows x64 installer (`Setup.exe`) and a portable `.zip` archive for Windows 10 and 11. Windows ARM64 is not yet packaged.

> Current prerelease installers are unsigned, so Windows SmartScreen may show an unknown publisher prompt. Download only from the official [Download page](/download/) or GitHub Releases and verify the file against `SHA256SUMS`.

## Install with the Setup program

Run `Portico-Media-Server-Windows-x64-Setup….exe` while signed in as the Windows user you want Portico to run under.

1. Approve the one-time administrator prompt.
2. Setup installs Portico to `C:\Program Files\Portico Media Server`, adds a Windows Firewall rule for TCP **32500**, registers startup at sign-in, and starts the server.
3. Open `http://127.0.0.1:32500/` in your browser and complete [first-run setup](/docs/start/quick-start/#2-finish-first-run-setup).

## How Portico runs on Windows

Portico runs inside your signed-in Windows session (just like Plex):

- It opens no console window and can read any local folder, mapped drive, or network share your Windows user can access.
- It stops when you sign out of Windows.
- **Stop:** End `portico-server.exe` in Task Manager.
- **Start manually:** Choose **Start Portico Media Server** from the Start menu.
- **Disable startup at sign-in:** Turn it off in **Windows Settings → Apps → Startup**.

If a different Windows user enters their administrator credentials during installation, Portico is configured for that account instead.

## Data and transcode folders

| Folder | Default Windows path |
| --- | --- |
| **Data folder** (`main.db`, logs, artwork, backups, `setup-code.txt`) | `%LOCALAPPDATA%\Portico` |
| **Conversion cache** (temporary transcodes) | `%LOCALAPPDATA%\Portico Transcode` |

Set `PORTICO_DATA_DIR` before launching if you want the data folder elsewhere, or change the conversion cache under **Settings → Server → Streaming → Conversion location**.

## Portable `.zip` archive

Unpack the `.zip` into any writable folder and run `start-portico.cmd`. The portable build runs until you close it, registers no startup entry, and adds no firewall rule.

## Upgrade and uninstall

- **Upgrade (installer):** Run the newer Setup program. It stops the running server, replaces the binaries, and restarts Portico while keeping `%LOCALAPPDATA%\Portico`.
- **Upgrade (portable):** Stop Portico, unpack the new `.zip` into a fresh folder, and run `start-portico.cmd`. Your data folder stays where it was.
- **Uninstall:** Remove Portico Media Server from Windows **Installed apps**. Uninstalling removes the binaries, startup entry, Start menu shortcut, and firewall rule, while leaving your data folder intact.
