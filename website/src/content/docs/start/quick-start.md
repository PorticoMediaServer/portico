---
title: Quick start
description: Install Portico Server, enter your setup code, add your first library, and start streaming in five minutes.
category: start
order: 1
audience: Server owners
updated: 2026-12-02
---

Portico runs on the computer or NAS that holds your media files (or can reach them over your home network). Once it is running, you open Portico Web or a Portico app on any screen and press play.

## 1. Install Portico Server

Download the build for your system from the [Download page](/download/) or follow the platform guide:

- [Windows](/docs/install/windows/) — Windows 10 and 11 (x64) installer or portable `.zip`
- [macOS](/docs/install/macos/) — Apple silicon `.dmg` / `.pkg`
- [Linux](/docs/install/linux/) — `.deb`, `.rpm`, or portable `.tar.gz` (x64 and ARM64)
- [Docker & NAS](/docs/install/docker/) — multi-arch container (`ghcr.io/porticomediaserver/portico-server:latest`)

> Portico is currently prerelease software. Keep regular backups of your data folder and read the release notes before upgrading.

## 2. Finish first-run setup

Open `http://127.0.0.1:32500/` in a browser on the server machine (or `http://<server-ip>:32500/` from another computer on your network).

Setup asks for your **setup code**. Portico writes that code to `setup-code.txt` inside its [data folder](/docs/install/data-and-storage/) and prints it in the server log on first start:

```sh
# Docker
docker logs portico 2>&1 | grep -i 'setup code'

# Linux systemd service
sudo journalctl -u portico-media-server | grep -i 'setup code'
```

During setup you will:

1. **Name your server** (shown in the app switcher).
2. **Choose a sign-in mode:** link a free **Portico Account** for automatic remote access and one sign-in across apps, or choose **Local accounts** to run completely offline with zero connection to Portico Services. You can switch later. See [Portico Accounts vs local mode](/docs/start/accounts-and-modes/).
3. **Create the owner account.** Keep the owner account for yourself and add separate accounts or profiles for family and friends later.

## 3. Add your first library

Open **Settings → Server → Libraries → Add library**, pick the media kind (Movies, TV Shows, Anime, Music, Audiobooks, or Books & Comics), and select one or more folders.

Keep each media kind in its own folder tree so naming and metadata providers interpret filenames accurately. Portico starts scanning right away and pulls in artwork, cast, ratings, and episode metadata automatically. See [Libraries, folders & naming](/docs/media/libraries-and-naming/) for naming examples.

## 4. Test playback and connect your screens

Play a title directly in your browser at `http://127.0.0.1:32500/` to confirm audio, video, and subtitles look right. Then connect your TV, phone, tablet, or desktop — see [Apps & connecting screens](/docs/clients/apps-and-connect/).

## Next steps

- Turn on [Remote access & networking](/docs/remote/remote-access/) to stream away from home.
- Invite household members in [People, profiles & permissions](/docs/remote/people-and-profiles/).
- Connect a tuner in [Tuners, channels & guide data](/docs/live-tv/setup-and-guide/).
