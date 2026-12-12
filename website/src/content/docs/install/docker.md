---
title: Docker & NAS
description: Run Portico Server in Docker with Intel, AMD, or NVIDIA hardware transcoding on Linux, Unraid, TrueNAS, or Synology.
category: install
order: 4
audience: Server owners
updated: 2026-12-02
---

The official multi-architecture image (`amd64` and `arm64`) is published at `ghcr.io/porticomediaserver/portico-server:latest`.

## Quick `docker run`

```sh
docker run -d \
  --name portico \
  --restart unless-stopped \
  --stop-timeout 45 \
  -p 32500:32500 \
  -e TZ=America/Halifax \
  -e PUID=1000 \
  -e PGID=1000 \
  -v /srv/portico/config:/config \
  -v /srv/portico/transcode:/transcode \
  -v /srv/media:/media:ro \
  ghcr.io/porticomediaserver/portico-server:latest
```

Read your first-run setup code from the logs (or from `/srv/portico/config/setup-code.txt`):

```sh
docker logs portico 2>&1 | grep -i 'setup code'
```

Then open `http://<host-ip>:32500/` in your browser.

## Docker Compose (Intel / AMD hardware transcoding)

Pass `/dev/dri` into the container to enable Intel Quick Sync or AMD VA-API. The image includes the required media drivers and detects device group permissions automatically:

```yaml
services:
  portico:
    image: ghcr.io/porticomediaserver/portico-server:latest
    restart: unless-stopped
    stop_grace_period: 45s
    ports:
      - "32500:32500"
    environment:
      PUID: "1000"
      PGID: "1000"
      UMASK: "0002"
      TZ: "America/Halifax"
    volumes:
      - ./config:/config
      - ./transcode:/transcode
      - /srv/media:/media:ro
    devices:
      - /dev/dri:/dev/dri
```

## Docker Compose (NVIDIA NVENC)

With the NVIDIA Container Toolkit installed on the host, pass your GPU with `gpus: all`:

```yaml
services:
  portico:
    image: ghcr.io/porticomediaserver/portico-server:latest
    restart: unless-stopped
    stop_grace_period: 45s
    ports:
      - "32500:32500"
    gpus: all
    environment:
      PUID: "1000"
      PGID: "1000"
      UMASK: "0002"
      TZ: "America/Halifax"
      NVIDIA_VISIBLE_DEVICES: "all"
      NVIDIA_DRIVER_CAPABILITIES: "compute,video,utility"
    volumes:
      - ./config:/config
      - ./transcode:/transcode
      - /srv/media:/media:ro
```

## Volume and environment notes

- **`/config` is required:** The container refuses to start if `/config` is not mounted to a host folder or named volume. Keep `/config` on a local SSD — never on an NFS or SMB share.
- **`/transcode`:** Map to a fast local SSD or `tmpfs` RAM disk for temporary conversions.
- **Media mounts:** Mount media read-only (`:ro`) unless you want Portico to delete files from disk or save DVR recordings into that mount.
- **`PUID` / `PGID`:** Default `1000:1000`. Match the UID/GID that owns or can read your media folders.
- **Health check:** The container ships with a built-in health check (`portico-server --health-check`).
- **Ready-made NAS templates:** Ready-to-use Compose and template files for **Unraid**, **TrueNAS**, and **Synology** live under `packaging/` in the [Portico repository](https://github.com/PorticoMediaServer/portico/tree/main/packaging).

## Upgrading

Pull the latest image and recreate the container — your database, artwork, and settings stay safely inside `/config`:

```sh
docker compose pull && docker compose up -d
```
