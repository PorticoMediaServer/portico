---
title: Install with Docker
description: Set up a Portico Server container with persistent config, transcode, and media mounts.
category: install
order: 4
audience: Server owners
updated: 2026-12-12
---

Use `ghcr.io/porticomediaserver/portico-server:latest`, or replace `latest` with a release version tag. The image includes the server, Portico Web, FFmpeg, FFprobe, and the disc reader.

## Data, conversions, media and port

- Map `/config` to persistent storage on a local disk. The container refuses to start without a mounted `/config` folder or volume.
- Map `/transcode` to a fast local disk (or a RAM disk) for temporary conversions.
- Mount media separately, for example host `/srv/media` at container `/media`. Use read-only mounts (`:ro`) unless you want Portico to be able to delete media.
- Publish TCP `32500`, the default listener. HTTP and HTTPS use the same port.

The container starts as root only long enough to set ownership on `/config` and `/transcode` and discover hardware device groups, then drops privileges to `PUID:PGID` (default `1000:1000`, or `0:0` in rootless Docker). That user needs read access to your media.

## Start with Docker

Create `/srv/portico/config`, `/srv/portico/transcode`, and `/srv/media` on the host, or replace them below with your existing directories. Set `TZ` to your IANA time zone for maintenance schedules.

```sh
docker run -d --name portico --restart unless-stopped --stop-timeout 45 \
  -p 32500:32500 \
  -e TZ=America/Halifax \
  -e PUID=1000 -e PGID=1000 \
  -v /srv/portico/config:/config \
  -v /srv/portico/transcode:/transcode \
  -v /srv/media:/media:ro \
  ghcr.io/porticomediaserver/portico-server:latest
docker logs portico 2>&1 | grep -i 'setup code'
```

Open `http://127.0.0.1:32500/` on the Docker host, or use its local IP address from another device. Follow [Complete first-run setup](/docs/install/first-run/); the setup code is printed in the container log above and saved in `/config/setup-code.txt`. When adding a library, use its container path, such as `/media/Movies`.

## Use Docker Compose

Save this as `compose.yaml`, adjusting your host paths, user IDs, and time zone (ready-to-use Compose and NAS templates are also in `packaging/compose/`, `packaging/unraid/`, `packaging/truenas/`, and `packaging/synology/`):

```yaml
services:
  portico:
    image: ghcr.io/porticomediaserver/portico-server:latest
    container_name: portico
    restart: unless-stopped
    stop_grace_period: 45s
    ports:
      - "32500:32500"
    environment:
      TZ: America/Halifax
      PUID: "1000"
      PGID: "1000"
      UMASK: "0077"
    volumes:
      - /srv/portico/config:/config
      - /srv/portico/transcode:/transcode
      - /srv/media:/media:ro
```

Run `docker compose up -d`. Use either this Compose setup or the `docker run` example for the named container.

## Hardware conversion

- **Intel or AMD:** pass `--device /dev/dri` (or add `/dev/dri` under `devices:` in Compose).
- **NVIDIA:** use the NVIDIA container runtime (`--gpus all`).

The image ships the userspace drivers and discovers GPU device groups automatically.

## Environment settings

The image already supplies these defaults:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORTICO_DATA_DIR` | `/config` | Persistent server data |
| `PORTICO_BIND` | `:32500` | Listener inside the container (dual-stack with IPv4 fallback) |
| `PORTICO_WEB_DIR` | `/opt/portico/web` | Bundled Portico Web |
| `PORTICO_FFMPEG` | `/opt/portico/third_party/ffmpeg/bin/ffmpeg` | Bundled conversion tool |
| `PORTICO_FFPROBE` | `/opt/portico/third_party/ffmpeg/bin/ffprobe` | Bundled media analysis tool |
| `PUID` / `PGID` | `1000` / `1000` | User and group ID the server runs as (`0:0` in rootless Docker) |
| `UMASK` | `0077` | File creation mask for new server files |
| `TZ` | *(optional)* | IANA time zone for schedules and logs |

Conversions write to `/transcode/portico-conversions` by default and can be changed in **Settings → Streaming → Conversion location** (falling back to `transcodes` in `/config` if `/transcode` is not writable). Changing a path alone does not create a host mount.

`PORTICO_DECODER_SANDBOX` accepts `required` to fail media jobs when the decoder sandbox is unavailable, or `off` to disable it. By default, Portico uses the sandbox where the host permits it and reports fallback restrictions in diagnostics.

## Networking and shutdown

The published port supports direct connections. LAN multicast discovery (mDNS UDP `5353` and DLNA SSDP UDP `1900`) needs host networking; the examples above use a bridge network, so connect by server address. If you switch to host networking on a supported host, remove the port mapping.

The image includes `tini` as PID 1. Keep its entrypoint and allow at least 45 seconds for shutdown (`--stop-timeout 45` / `stop_grace_period: 45s`). Its built-in health check (`portico-server --health-check`) reports readiness without credentials.

## Updates

1. Back up Portico data. See [Back up Portico Server](/docs/administration/backups/).
2. Run `docker compose pull`, then `docker compose up -d`. For a container started with `docker run`, pull the image, stop and remove the old container, then repeat the command with the same mounts.
3. Check `docker logs --tail 100 portico` and the container's health.
4. Keep your backup until playback and server settings are checked.

Your data lives in `/config`; keep that folder or volume intact when replacing the container.
