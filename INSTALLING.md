# Install Portico Media Server

Portico is prerelease software. Back up your Portico data before trying an early build, and read
the notes on the release you install.

Download from the releases page: <https://github.com/PorticoMediaServer/portico/releases>

| Platform | File |
| --- | --- |
| Windows 10 and 11 (x64) | `Portico-Media-Server-Windows-x64-Setup….exe`, or the portable `.zip` |
| macOS on Apple silicon | `Portico-Media-Server-macOS-arm64….pkg`, or the `.dmg` that holds it |
| Debian and Ubuntu (x64, ARM64) | `portico-media-server-linux-<arch>….deb` |
| Fedora and other RPM systems (x64, ARM64) | `portico-media-server-linux-<arch>….rpm` |
| Other Linux (x64, ARM64) | `portico-media-server-linux-<arch>….tar.gz` |
| Docker, TrueNAS SCALE, Unraid, Synology (amd64, arm64) | `ghcr.io/porticomediaserver/portico-server` |

There is no Windows ARM64 build yet. The packages are not signed yet, so your system may warn
about an unknown publisher: download only from the page above and compare the file with the
release's `SHA256SUMS`.

## First start

Open `http://<this computer>:32500/` in a browser (`http://127.0.0.1:32500/` on the computer
itself). Setup works from any network. It asks for the **setup code**, which the server writes
to `setup-code.txt` in its data folder and to its log the first time it starts; the code stays
the same until setup is finished.

## Where Portico keeps things

| | Data folder | Conversions |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\Portico` | `%LOCALAPPDATA%\Portico Transcode` |
| macOS | `~/Library/Application Support/Portico` | `~/Library/Caches/Portico Transcode` |
| Linux package (service) | `/var/lib/portico` | `/var/cache/portico` |
| Linux, started by you | `~/.local/share/portico` | `~/.cache/portico` |
| Docker | `/config` | `/transcode/portico-conversions` |

- **The data folder** holds the database (`main.db`, with `guide.db` and `search.db`, which
  rebuild themselves), the keys that open what it keeps sealed (`secrets.key`,
  `remote-sources.key`), certificates (`Keys/`), uploaded pictures (`artwork/`), downloaded
  subtitles, backups (`backups/`) and the log (`logs/server-<date>.log`, kept 30 days by
  default). Set `PORTICO_DATA_DIR` (or start the server with `-data <folder>`) to keep it
  elsewhere, and use the same folder every time. A folder from Portico's earlier server is
  refused: the log says why.
- **Conversions** are temporary and never backed up. Change the folder in **Settings >
  Streaming > Conversion location**, for example to a faster disk or a RAM disk. If the folder
  cannot be written, conversions go to `transcodes` in the data folder.
- Put the data folder on a local disk: a network share can slow or damage the database.

## Windows

Run the Setup program signed in as the person Portico should run as. It asks for administrator
rights once, installs to `C:\Program Files\Portico Media Server`, and starts Portico.

- Portico runs as that person, as Plex does: it starts at their sign-in, opens no window, and
  reads what they can read (their own folders, mapped drives, network shares they have signed in
  to). It stops when they sign out. Even if a different administrator account is entered at the UAC
  prompt, setup registers sign-in startup for the signed-in user.
- To stop it, end `portico-server.exe` in Task Manager. To start it, choose **Start Portico
  Media Server** in the Start menu. **Settings > Apps > Startup** turns off the start at sign-in.
- The installer adds a firewall rule for TCP 32500.
- To upgrade, run the newer Setup: it stops Portico, replaces it and starts it again.
- Uninstalling removes the program, the start at sign-in, the Start menu entries and the
  firewall rule, and keeps the data folder.
- An install from before 18 November 2026 ran a Windows service. The installer removes that
  service and leaves its data in `%ProgramData%\Portico`, which this server does not use.

## macOS

Run the `.pkg` (also inside the `.dmg`). It installs `/Applications/Portico Media Server.app`,
which runs the server in your account (a LaunchAgent, `tv.getportico.server.service`) whenever you
are signed in. Opening the app starts the server if needed and opens the console. Give your
account access to your media folders.

```sh
launchctl print gui/$(id -u)/tv.getportico.server.service          # status
launchctl kickstart -k gui/$(id -u)/tv.getportico.server.service    # restart
```

An upgrade replaces the app and keeps the data. To uninstall, run the app's
`Contents/Resources/launchd/uninstall.sh` with `sudo`; it keeps the data.

## Debian, Ubuntu and RPM systems

```sh
sudo apt install ./portico-media-server-linux-x64….deb     # or: sudo dnf install ./….rpm
sudo systemctl status portico-media-server
sudo journalctl -u portico-media-server -n 100
```

The first install starts the service (`portico-media-server`, user `portico`). An upgrade
restarts it if it was running. Removing the package stops it and keeps `/var/lib/portico`. The
program is in `/usr/lib/portico-media-server`. On Debian and Ubuntu, installing the `.deb` with
`apt` pulls the recommended Intel and AMD VA-API userspace drivers for hardware transcoding
automatically, and the package adds `portico` to the `render` and `video` groups when present.

The service may read anything the `portico` user can read, but it may only **write** to its own
folders. To let it write somewhere else (a recordings folder, a conversion or backup folder on
another disk, or media you allow it to delete), give `portico` the file permissions and add the
folder to the service:

```sh
sudo systemctl edit portico-media-server
```

```ini
[Service]
ReadWritePaths=/srv/recordings /mnt/fast/portico-conversions
```

Then `sudo systemctl restart portico-media-server`. Environment settings such as
`PORTICO_DATA_DIR` can go in `/etc/portico-media-server/environment` (one `NAME=value` per line);
a different data folder also needs its own `ReadWritePaths` line.

## Portable archives (Linux `.tar.gz`, Windows `.zip`)

Unpack the whole archive into a folder you can write to, then run `./start-portico.sh` (Linux) or
`start-portico.cmd` (Windows). Portico runs under your account until you stop it; nothing starts
it at boot and no firewall rule is added. To upgrade, stop it, unpack the new build into a new
folder and start that one: the data folder stays where it was.

## Docker

Use `ghcr.io/porticomediaserver/portico-server:latest` (multi-arch `amd64` and `arm64`). The image
bundles Portico Server, Portico Web, FFmpeg, FFprobe, and Intel/AMD userspace drivers, with `tini`
as PID 1 and a built-in health check (`portico-server --health-check`).

### Quick start (`docker run`)

Create your host folders first (`mkdir -p /srv/portico/config /srv/portico/transcode`), set `TZ`
to your IANA time zone, and run:

```sh
docker run -d --name portico --restart unless-stopped --stop-timeout 45 \
  -p 32500:32500 \
  -e TZ=America/Halifax \
  -e PUID=1000 -e PGID=1000 -e UMASK=0077 \
  -v /srv/portico/config:/config \
  -v /srv/portico/transcode:/transcode \
  -v /srv/media:/media:ro \
  ghcr.io/porticomediaserver/portico-server:latest

# Read your first-run setup code:
docker logs portico 2>&1 | grep -i 'setup code'
```

Open `http://<host-ip>:32500/` and enter the setup code (also written to `/config/setup-code.txt`).
When adding libraries in Portico, use the container path (for example, `/media/Movies`).

### Docker Compose

Ready-to-use Compose files live in [`packaging/compose/`](packaging/compose/):

| Setup | Compose file | Command |
| --- | --- | --- |
| Standard (CPU) | [`packaging/compose/compose.yaml`](packaging/compose/compose.yaml) | `docker compose -f packaging/compose/compose.yaml up -d` |
| Intel Quick Sync / AMD VA-API | [`packaging/compose/intel-amd.yaml`](packaging/compose/intel-amd.yaml) | `docker compose -f packaging/compose/intel-amd.yaml up -d` |
| NVIDIA NVENC | [`packaging/compose/nvidia.yaml`](packaging/compose/nvidia.yaml) | `docker compose -f packaging/compose/nvidia.yaml up -d` |

#### Standard (CPU)

```yaml
services:
  portico:
    image: ghcr.io/porticomediaserver/portico-server:latest
    restart: unless-stopped
    stop_grace_period: 45s
    environment:
      PUID: "1000"
      PGID: "1000"
      UMASK: "0077"
      TZ: "America/Halifax"
    ports:
      - "32500:32500"
    volumes:
      - /srv/portico/config:/config
      - /srv/portico/transcode:/transcode
      - /srv/media:/media:ro
```

#### Intel & AMD hardware transcoding (VA-API / Quick Sync)

Add the host render device to the `portico` service (or pass `--device /dev/dri` to `docker run`):

```yaml
    devices:
      - /dev/dri:/dev/dri
```

#### NVIDIA hardware transcoding (NVENC)

Install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
on the host, then add to the `portico` service (or pass `--gpus all` to `docker run`):

```yaml
    gpus: all
    environment:
      NVIDIA_VISIBLE_DEVICES: all
      NVIDIA_DRIVER_CAPABILITIES: compute,video,utility
```

### Persistent storage, permissions, and upgrades

- **`/config` (required):** Must be mapped to a persistent folder or volume on a **local disk** (the
  container refuses to start without it). Never place `/config` on an SMB/NFS network share — SQLite
  needs local disk locking.
- **`/transcode` (recommended):** Map to a fast local SSD/NVMe (or a RAM disk if you have ample
  memory). Conversions are temporary and never backed up; if `/transcode` is unmapped, conversions
  fall back to `/config/transcodes`.
- **`/media`:** Mount your media read-only (`:ro`) unless you want Portico to delete media or write
  DVR recordings there. You can mount multiple folders (e.g., `/media/movies`, `/media/tv`).
- **User IDs & shutdown:** Portico runs as `PUID:PGID` (default `1000:1000`, or `0:0` in rootless
  Docker) with `UMASK` defaulting to `0077`. Keep `--stop-timeout 45` / `stop_grace_period: 45s` so
  SQLite finishes its WAL checkpoint cleanly on stop.
- **Hardware transcoding checklist:**
  1. **Intel / AMD:** Verify `/dev/dri/renderD128` exists on the host and pass `/dev/dri`. The
     image already includes the userspace drivers and detects the render/video device GIDs
     automatically — no manual `--group-add` is usually needed.
  2. **NVIDIA:** Confirm `nvidia-smi` works on the host and the NVIDIA Container Toolkit is
     configured for Docker, then pass `--gpus all` (or `gpus: all`).
  3. Open **Settings > Streaming** in Portico to confirm your GPU is detected.
- **LAN discovery (mDNS & DLNA):** Bridge networking works for all direct connections by IP or
  hostname. If you want automatic LAN discovery (mDNS UDP `5353` and DLNA SSDP UDP `1900`), switch
  the container to `network_mode: host` (and remove `ports:`).
- **Upgrade:** Back up first, then run `docker compose pull && docker compose up -d` (or pull the
  new image, remove the old container, and re-run `docker run` with the same mounts). Your data
  stays in `/config`.

## TrueNAS SCALE

Portico supports **TrueNAS SCALE 24.10+ (Electric Eel / Fangtooth)** via Custom App YAML today, with
an upstream-ready official Apps Catalog package in
[`packaging/truenas/truenas-apps/`](packaging/truenas/truenas-apps/).

### Install via YAML (3 steps)

1. **Create datasets & permissions:**
   - Under **Datasets**, create two local datasets (for example `apps/portico` and
     `apps/portico-transcode`) owned by the built-in `apps` user and group (UID `568` / GID `568`).
   - Grant `apps` (UID/GID `568`) read permission to your existing media dataset(s).
   - If you have an **NVIDIA GPU**, go to **Apps > Configuration > Settings** and check **Install
     NVIDIA Drivers** first.
2. **Deploy in Apps:**
   - Open **Apps > Discover Apps > Install via YAML** (the `⋮` menu in the top right).
   - Enter `portico` as the application name and paste the matching Compose YAML from
     [`packaging/truenas/`](packaging/truenas/):
     - **Standard (CPU):** [`packaging/truenas/compose.yaml`](packaging/truenas/compose.yaml)
     - **Intel / AMD GPU:** [`packaging/truenas/compose-intel-amd.yaml`](packaging/truenas/compose-intel-amd.yaml)
     - **NVIDIA GPU:** [`packaging/truenas/compose-nvidia.yaml`](packaging/truenas/compose-nvidia.yaml)
   - Update `/mnt/pool/...` paths to your real pool/dataset paths and set `TZ` to your IANA time
     zone, then click **Save**.
3. **Finish setup:**
   - Once the app shows **Running**, open the container logs in **Apps > portico > Workloads > Logs**
     (or read `setup-code.txt` inside your config dataset) to get your first-run setup code.
   - Open `http://<truenas-ip>:32500/` and enter the setup code.

> To enable LAN auto-discovery (mDNS / DLNA) on TrueNAS SCALE, remove the `ports:` section from the
> YAML and uncomment `network_mode: host`.

## Unraid

Portico ships ready-to-use Unraid DockerMan v2 templates in [`packaging/unraid/`](packaging/unraid/):
[`portico.xml`](packaging/unraid/portico.xml) (CPU, Intel, and AMD) and
[`portico-nvidia.xml`](packaging/unraid/portico-nvidia.xml) (NVIDIA).

### Install on Unraid (3 steps)

1. **Add the template:**
   - Once published in **Community Applications**, open the **Apps** tab, search for **Portico**,
     and click **Install**.
   - **Before CA listing (manual template import):** copy
     [`packaging/unraid/portico.xml`](packaging/unraid/portico.xml) (or
     [`portico-nvidia.xml`](packaging/unraid/portico-nvidia.xml) for NVIDIA) into
     `/boot/config/plugins/dockerMan/templates-user/my-portico.xml`, then open **Docker > Add
     Container** and choose **Portico** from the **Template** dropdown.
2. **Verify paths and GPU:**
   - **Data (`/config`):** Prefer a direct cache-pool path such as `/mnt/cache/appdata/portico`
     instead of `/mnt/user/appdata/portico` so SQLite avoids Unraid's FUSE layer.
   - **Transcode (`/transcode`):** Point to a fast cache path (default
     `/mnt/cache/appdata/portico-transcode`).
   - **Media (`/media`):** Point to your media share (mounted read-only by default). Add extra Path
     mappings if your libraries live in separate shares.
   - **GPU (optional):**
     - **Intel / AMD:** For Intel GPUs, install the **Intel GPU TOP** plugin from Apps and keep the
       `/dev/dri` device mapping. Remove `/dev/dri` if your server has no Intel or AMD GPU.
     - **NVIDIA:** Install the **Nvidia Driver** plugin from Apps, then either use
       `portico-nvidia.xml` or edit `portico.xml` to remove `/dev/dri`, add `--runtime=nvidia` to
       **Extra Parameters**, and add variable `NVIDIA_VISIBLE_DEVICES=all` (or your GPU UUID from
       **Settings > Nvidia Driver**).
   - Keep `PUID=99`, `PGID=100`, `UMASK=0077`, and `--stop-timeout 45` (already set by the
     template), and set `TZ` to your IANA time zone under **Show more settings**.
3. **Start and finish setup:**
   - Click **Apply**, then click the Portico container icon > **Logs** (or open
     `/mnt/cache/appdata/portico/setup-code.txt`) to copy your setup code.
   - Click the Portico container icon > **WebUI** (`http://<unraid-ip>:32500/`) and complete setup.

> For LAN auto-discovery (mDNS / DLNA), switch **Network Type** from `Bridge` to `Host`.

## Synology

Portico supports Synology DSM via **Container Manager** using
[`packaging/synology/compose.yaml`](packaging/synology/compose.yaml).

1. Create `/volume1/docker/portico/config` and `/volume1/docker/portico/transcode` in File Station.
2. Open **Container Manager > Project > Create**, give the project a name (`portico`), select
   **Create docker-compose.yml**, and paste
   [`packaging/synology/compose.yaml`](packaging/synology/compose.yaml).
3. Update the `/volume1/...` paths, set `PUID`/`PGID` to a DSM user that can read your media (run
   `id` over SSH; typically `1026` / `100`), and set `TZ`. **Remove the `devices:` block** if your
   Synology uses an AMD or ARM CPU (only Intel-based Synology models expose `/dev/dri`).
4. Build and start the project, check the container log for the setup code, and open
   `http://<nas-ip>:32500/`.

## Network

Portico listens on TCP **32500** on every address, for plain HTTP and HTTPS on the same port.
Allow it through the firewall where people should reach it. At home it also uses mDNS (UDP 5353)
so apps find it, and SSDP (UDP 1900) for DLNA, which you can turn off. Set `PORTICO_BIND`, for
example `PORTICO_BIND=192.168.1.10:32500`, to listen on one address or another port. Portico
can't be served under a path such as `https://example.com/portico`; give it a host name of its
own.

Network settings are in **Settings > Remote access**:

- **Home networks**: what counts as home. By default, this computer and the private networks
  it is attached to. Add a VPN's range (Tailscale, for example) if it should count as home.
- **Remote access**: on, off, or private networks only.
- **Use your own address**: your domain, with your own certificate and key (PEM files).
- In the advanced settings: **Port mapping** (asks your router to open the port), and
  **Trusted reverse proxies** and **Custom addresses** for a reverse proxy.

### Reverse proxy

An Nginx example on the same machine, with your own certificate:

```nginx
server {
    listen 443 ssl;
    server_name media.example.com;
    ssl_certificate /etc/nginx/certs/media.crt;
    ssl_certificate_key /etc/nginx/certs/media.key;

    location / {
        proxy_pass http://127.0.0.1:32500;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

Add `127.0.0.1` to **Trusted reverse proxies** and `https://media.example.com` to **Custom
addresses**. Without the first, everyone behind the proxy looks like one person.

## Updates

Portico checks the public release list once a day and tells the owner when there is a newer
version; it never installs anything itself. **Settings > General > Update checks** turns this off.
To update, install the newer package the way you installed this one.

## Backup and restore

Backups are in **Settings > Storage & backups**: by default one every night, the last 7 kept, in
the data folder's `backups` folder (another disk is safer). Each backup is one `.tar.gz` (or
`.tar.gz.enc` when passphrase-protected) holding the database (`main.db`), the two key files that
open what it keeps sealed (`secrets.key`, `remote-sources.key`), the pictures people uploaded and
downloaded subtitles. Never media, recordings, the cache, logs or conversions.

To restore from the app, choose the backup and Restore: it asks for the owner's password again, the
server restarts and everyone signs in again.

To restore on a new machine or while Portico is stopped (including passphrase-protected `.tar.gz.enc`
backups, without running first-time setup):

```sh
# Restore directly into the data folder (passphrase via PORTICO_BACKUP_PASSPHRASE,
# --passphrase-file, or stdin for encrypted backups):
portico-server -data /path/to/data --restore-backup /path/to/portico-YYYYMMDD-HHMMSS.tar.gz.enc

# Or decrypt an encrypted backup into a plain .tar.gz first:
portico-server --decrypt-backup /path/to/portico-YYYYMMDD-HHMMSS.tar.gz.enc \
  --out /path/to/portico-backup.tar.gz --passphrase-file /path/to/passphrase.txt
```

To restore a plain `.tar.gz` by hand, as you would swap a Plex database:

1. Stop Portico.
2. In the data folder, put your copy in place of `main.db` (from a backup, take `main.db` out of
   its `.tar.gz`; decrypt `.tar.gz.enc` first with `--decrypt-backup`), and delete `main.db-wal`
   and `main.db-shm` if they are there.
3. Start Portico.

A copy of `main.db` you took while Portico was stopped works the same way; never copy it while
Portico is running. The search index and the TV guide rebuild by themselves. On another computer,
also copy `secrets.key` and `remote-sources.key` from the same backup. Portico refuses a file
that is not a readable database, or one from a newer Portico, and says why without changing it:
put the previous `main.db` back, or install that version. A swapped-in copy brings back the
sign-ins and keys it held, even ones you removed since: check Devices and keys afterwards.
