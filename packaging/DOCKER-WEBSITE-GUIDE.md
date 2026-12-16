<!--
  DRAFT WEBSITE DOCS SNIPPET — DO NOT PUBLISH DIRECTLY WITHOUT REVIEW.
  Intended target (once Justin approves website preview):
    - Replace / expand `website/src/content/docs/install/docker.md`, OR
    - Split the TrueNAS SCALE, Unraid, and Synology sections into dedicated NAS
      install pages under `website/src/content/docs/install/`.
-->

---
title: Install with Docker & NAS (TrueNAS, Unraid, Synology)
description: Run Portico Server in Docker, TrueNAS SCALE, Unraid, or Synology with persistent storage and hardware transcoding.
category: install
order: 4
audience: Server owners
updated: 2026-12-16
---

Portico publishes a single multi-architecture container image (`amd64` and `arm64`) at
`ghcr.io/porticomediaserver/portico-server:latest` (or pin a release tag such as `:0.1.0`). The
image includes Portico Server, Portico Web, FFmpeg, FFprobe, the disc reader, and Intel/AMD
userspace drivers, with `tini` as PID 1 and a built-in health check.

## Before you start

Every container install needs three mounts and one port:

| Mount / Port | Purpose | Recommendation |
| --- | --- | --- |
| `/config` | Database, keys, artwork, backups, logs | **Required.** Keep on a local disk or SSD/cache pool — never on SMB/NFS. The container refuses to start without a persistent mount. |
| `/transcode` | Temporary media conversions | Map to a fast local SSD/NVMe (or a RAM disk). Never backed up. |
| `/media` | Movies, shows, music, books | Mount read-only (`:ro`) unless you want Portico to delete media or write recordings. |
| TCP `32500` | Web UI and all client connections | Handles plain HTTP and HTTPS on the same port. |

The container drops privileges to `PUID:PGID` (default `1000:1000`, `568:568` on TrueNAS, `99:100`
on Unraid, `0:0` in rootless Docker) and enforces `UMASK=0077` by default.

---

## Option 1: Docker CLI & Docker Compose

### Quick `docker run`

```sh
mkdir -p /srv/portico/config /srv/portico/transcode

docker run -d --name portico --restart unless-stopped --stop-timeout 45 \
  -p 32500:32500 \
  -e TZ=America/Halifax \
  -e PUID=1000 -e PGID=1000 -e UMASK=0077 \
  -v /srv/portico/config:/config \
  -v /srv/portico/transcode:/transcode \
  -v /srv/media:/media:ro \
  ghcr.io/porticomediaserver/portico-server:latest

docker logs portico 2>&1 | grep -i 'setup code'
```

### Docker Compose

Pick the template that matches your hardware (ready-to-use files are in `packaging/compose/`):

<!-- Recommended website UI: render these three blocks as tabs (Standard / Intel & AMD / NVIDIA) -->

#### Standard (CPU) — `packaging/compose/compose.yaml`

```yaml
services:
  portico:
    image: ghcr.io/porticomediaserver/portico-server:latest
    restart: unless-stopped
    stop_grace_period: 45s
    environment:
      PUID: "${PUID:-1000}"
      PGID: "${PGID:-1000}"
      UMASK: "${UMASK:-0077}"
      TZ: "${TZ:-Etc/UTC}"
    ports:
      - "32500:32500"
    volumes:
      - ${PORTICO_CONFIG:-./config}:/config
      - ${PORTICO_TRANSCODE:-./transcode}:/transcode
      - ${PORTICO_MEDIA:-./media}:/media:ro
```

#### Intel & AMD (Quick Sync / VA-API) — `packaging/compose/intel-amd.yaml`

```yaml
services:
  portico:
    image: ghcr.io/porticomediaserver/portico-server:latest
    restart: unless-stopped
    stop_grace_period: 45s
    environment:
      PUID: "${PUID:-1000}"
      PGID: "${PGID:-1000}"
      UMASK: "${UMASK:-0077}"
      TZ: "${TZ:-Etc/UTC}"
    ports:
      - "32500:32500"
    volumes:
      - ${PORTICO_CONFIG:-./config}:/config
      - ${PORTICO_TRANSCODE:-./transcode}:/transcode
      - ${PORTICO_MEDIA:-./media}:/media:ro
    devices:
      - /dev/dri:/dev/dri
```

#### NVIDIA (NVENC) — `packaging/compose/nvidia.yaml`

```yaml
services:
  portico:
    image: ghcr.io/porticomediaserver/portico-server:latest
    restart: unless-stopped
    stop_grace_period: 45s
    ports:
      - "32500:32500"
    volumes:
      - ${PORTICO_CONFIG:-./config}:/config
      - ${PORTICO_TRANSCODE:-./transcode}:/transcode
      - ${PORTICO_MEDIA:-./media}:/media:ro
    gpus: all
    environment:
      PUID: "${PUID:-1000}"
      PGID: "${PGID:-1000}"
      UMASK: "${UMASK:-0077}"
      TZ: "${TZ:-Etc/UTC}"
      NVIDIA_VISIBLE_DEVICES: "${NVIDIA_VISIBLE_DEVICES:-all}"
      NVIDIA_DRIVER_CAPABILITIES: compute,video,utility
```

Start with `docker compose up -d`, grab your setup code from `docker compose logs portico | grep -i 'setup code'` (or `/config/setup-code.txt`), and open `http://<host-ip>:32500/`.

---

## Option 2: TrueNAS SCALE (24.10+ Electric Eel / Fangtooth)

Deploy in 60 seconds using **Apps → Discover Apps → Install via YAML**:

1. **Create datasets:** Create local datasets for config and transcode (owned by `apps`, UID/GID `568`), and grant `apps` read permission on your media dataset(s). For NVIDIA GPUs, enable **Install NVIDIA Drivers** under **Apps → Configuration → Settings** first.
2. **Install via YAML:** Open **Apps → Discover Apps → Install via YAML**, name the app `portico`, and paste the Compose file matching your GPU from `packaging/truenas/`:
   - `compose.yaml` (CPU)
   - `compose-intel-amd.yaml` (Intel Quick Sync / AMD VA-API)
   - `compose-nvidia.yaml` (NVIDIA NVENC)
   Update the `/mnt/pool/...` paths and `TZ`, then click **Save**.
3. **Complete setup:** Copy the setup code from **Apps → portico → Workloads → Logs** (or `setup-code.txt` in your config dataset) and open `http://<truenas-ip>:32500/`.

*(An official TrueNAS Apps Catalog definition is tracked in `packaging/truenas/truenas-apps/` for the `truenas/apps` community train.)*

---

## Option 3: Unraid

Install using Portico's Unraid DockerMan v2 templates (`packaging/unraid/portico.xml` or `portico-nvidia.xml`):

1. **Open the template:** Search for **Portico** in **Community Applications** (once listed), or drop `portico.xml` / `portico-nvidia.xml` into `/boot/config/plugins/dockerMan/templates-user/` and pick it under **Docker → Add Container**.
2. **Map paths & GPU:**
   - Set **Data (`/config`)** to a direct cache pool path such as `/mnt/cache/appdata/portico` to bypass Unraid's FUSE layer for SQLite.
   - Keep **Transcode (`/transcode`)** on fast cache storage and **Media (`/media`)** read-only.
   - **Intel / AMD:** Install the **Intel GPU TOP** plugin (for Intel) and keep `/dev/dri` (remove it if you don't have an Intel/AMD GPU).
   - **NVIDIA:** Install the **Nvidia Driver** plugin and use `portico-nvidia.xml` (or remove `/dev/dri`, add `--runtime=nvidia` to **Extra Parameters**, and add `NVIDIA_VISIBLE_DEVICES=all`).
3. **Apply & open WebUI:** Copy the setup code from **Docker → Portico → Logs** and click **WebUI** (`http://<unraid-ip>:32500/`).

---

## Option 4: Synology DSM (Container Manager)

1. Create `/volume1/docker/portico/config` and `/volume1/docker/portico/transcode`.
2. In **Container Manager → Project → Create**, paste `packaging/synology/compose.yaml`.
3. Adjust `/volume1/...` paths, `PUID`/`PGID` (run `id` over SSH; commonly `1026`/`100`), and `TZ`. Remove `devices:` on AMD or ARM Synology models (only Intel models have `/dev/dri`).
4. Start the project, read the setup code from the logs, and open `http://<nas-ip>:32500/`.

---

## Hardware transcoding, LAN discovery & updates

- **Hardware transcoding checklist:**
  - **Intel / AMD:** Confirm `/dev/dri/renderD128` exists on the host and pass `/dev/dri`. Drivers are bundled and device groups are discovered automatically.
  - **NVIDIA:** Confirm the host driver and NVIDIA Container Toolkit (or TrueNAS/Unraid NVIDIA driver toggle/plugin) are active.
  - Verify hardware acceleration status in **Settings → Streaming**.
- **LAN auto-discovery:** Bridge networking supports direct connections by IP or domain. Switch to host networking (`network_mode: host`, removing port mappings) if you want automatic mDNS (UDP `5353`) and DLNA SSDP (UDP `1900`) discovery on your home network.
- **Clean shutdown:** Keep `--stop-timeout 45` (`stop_grace_period: 45s`) so SQLite finishes its WAL checkpoint cleanly.
- **Updating:** Back up `/config`, pull the new image (`docker compose pull && docker compose up -d`), and check `docker logs --tail 100 portico`.
