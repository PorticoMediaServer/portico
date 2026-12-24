---
title: Direct Play & hardware transcoding
description: How Portico streams original files first, uses your GPU when conversion is needed, handles subtitles, and downloads media offline.
category: clients
order: 2
audience: Everyone
updated: 2026-12-02
---

Portico is designed to play your files **as-is** whenever possible and only convert video or audio when a device or network genuinely requires it.

## Direct Play vs transcoding

Before starting playback, each Portico app sends a declarative capability profile describing the video codecs, audio codecs, HDR formats, subtitle formats, and container types that screen supports.

1. **Direct Play (zero CPU/GPU work):** The device supports the container, video, and audio natively. Portico streams the original file straight to the player.
2. **Direct Stream (remux):** The video codec is supported, but the container or audio track needs repackaging. Video passes through untouched at near-zero cost.
3. **Hardware Transcode:** The video codec, HDR tone-mapping, resolution, or bitrate limit requires conversion. Portico offloads encoding and decoding to your server's GPU automatically.

You can inspect whether any active stream is Direct Play or hardware-transcoded (and why) in the player's playback info overlay or in the owner's **Activity** view.

## Hardware acceleration

Hardware transcoding is free and built into every Portico Server:

- **macOS (Apple silicon):** Apple VideoToolbox works out of the box.
- **Windows:** Intel Quick Sync, NVIDIA NVENC, and AMD AMF work automatically when GPU drivers are installed.
- **Linux (systemd):** Add the `portico` user to the `render` and `video` groups for Intel Quick Sync / AMD VA-API; NVIDIA uses the host CUDA/NVENC driver.
- **Docker:** Pass `/dev/dri` for Intel/AMD or `--gpus all` for NVIDIA. See [Docker & NAS](/docs/install/docker/).

Check detected encoders and configure conversion limits or cache path in **Settings → Server → Streaming**.

## Subtitles and audio tracks

Switch audio and subtitle tracks anytime during playback. Portico supports:

- **Text subtitles:** SRT, WebVTT, and styled ASS/SSA subtitles rendered cleanly without forcing a video transcode where supported.
- **Image subtitles:** PGS and VobSub tracks (rendered natively on supported players or burned in only when the device cannot overlay them).
- **Subtitle offset:** Nudge timing forward or backward directly from the player.
- **OpenSubtitles search:** When enabled by the server owner in **Settings → Server → Subtitles**, viewers can search and download subtitles right from the title or player screen.

## Offline downloads

Save movies, episodes, whole seasons, albums, or audiobooks directly to your phone or tablet for flights and commutes:

- Pick original quality (Direct Download) or a smaller converted copy to save device storage.
- For TV shows, use **Keep next** to automatically download upcoming unwatched episodes.
- Watch progress, finished marks, and ratings recorded offline sync back to your server automatically once you reconnect.
