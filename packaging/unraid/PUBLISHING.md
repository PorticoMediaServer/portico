# Publishing Portico to Unraid Community Applications (CA)

This directory contains Unraid DockerMan v2 XML templates (`<Container version="2">`) for Portico Media Server:

- [`portico.xml`](portico.xml) — **Primary Community Applications template** (CPU, Intel Quick Sync, and AMD VA-API via `/dev/dri`, plus instructions for switching to NVIDIA).
- [`portico-nvidia.xml`](portico-nvidia.xml) — Ready-to-import NVIDIA variant preconfigured with `--runtime=nvidia` and `NVIDIA_VISIBLE_DEVICES` for direct manual installs.

## Important CA Policy: One Template per Docker Image

Unraid Community Applications enforces a **single-listing rule per `<Repository>`**: submitting two XML files pointing to the same image (`ghcr.io/porticomediaserver/portico-server:latest`) in a CA repository will be flagged as a duplicate by the CA appfeed validator.

**Recommended setup for CA submission:**

- Publish **only `portico.xml`** in your Community Applications template repository.
- Keep `portico-nvidia.xml` here in the main `portico` repository for users who want a one-file manual NVIDIA import, and document the 2-field NVIDIA switch (`--runtime=nvidia` + `NVIDIA_VISIBLE_DEVICES=all`) in `portico.xml`'s `<Overview>` and in the Unraid Forum support thread.

---

## Step-by-Step Submission Guide

### 1. Verify Prerequisites

Before submitting to Community Applications, make sure:

1. `ghcr.io/porticomediaserver/portico-server:latest` (and `0.1.0`) is **public** on GitHub Container Registry (Settings → Packages → `portico-server` → Change visibility → Public).
2. The icon URL (`https://getportico.tv/icon-512.png`, or raw fallback `https://raw.githubusercontent.com/PorticoMediaServer/portico/main/website/public/icon-512.png`) returns HTTP 200 with `Content-Type: image/png`.
3. Automated XML checks pass locally:
   ```sh
   python3 scripts/test-container-packaging.py
   python3 scripts/test-nas-packaging.py
   ```

### 2. Create the Official Unraid Forum Support Thread

Community Applications requires a dedicated support topic on the Unraid Forums (GitHub Issues alone is typically rejected by CA moderators during review).

1. Sign in to <https://forums.unraid.net> and navigate to **Docker Containers** (`General Support → Docker Containers`).
2. Create a new topic titled **`[Support] Portico Media Server`**.
3. Include in the first post:
   - Short overview of Portico + links to <https://getportico.tv> and <https://github.com/PorticoMediaServer/portico>.
   - Quick install notes (prefer `/mnt/cache/appdata/portico` over `/mnt/user/appdata/portico`, check container logs or `/config/setup-code.txt` for the first-run setup code).
   - Hardware transcoding instructions:
     - **Intel / AMD:** Install **Intel GPU TOP** (for Intel) and keep `/dev/dri`; remove `/dev/dri` if there is no Intel/AMD GPU.
     - **NVIDIA:** Install **Nvidia Driver** plugin, remove `/dev/dri`, add `--runtime=nvidia` to **Extra Parameters**, and add variable `NVIDIA_VISIBLE_DEVICES=all` (or the GPU UUID from Settings → Nvidia Driver).
   - LAN discovery note (switch Network Type from `bridge` to `host` if mDNS/DLNA auto-discovery is needed).
4. Copy the new forum topic URL (for example, `https://forums.unraid.net/topic/123456-support-portico-media-server/`) and update `<Support>` in `portico.xml`.

### 3. Prepare the Public CA Template Repository

Create a dedicated public repository under the `PorticoMediaServer` org — for example, **`PorticoMediaServer/unraid-templates`** — so the CA scanner only indexes your Unraid templates (and doesn't crawl unrelated XML files in the main monorepo).

Repository layout:

```txt
PorticoMediaServer/unraid-templates/
├── LICENSE                # OSI-approved license (copy MIT from main repo)
├── README.md              # Brief description and links
├── ca_profile.xml         # Maintainer profile required by Community Applications
└── templates/
    └── portico.xml        # Copy of packaging/unraid/portico.xml (with updated <Support> and <TemplateURL>)
```

You can stage this exact directory tree automatically from the main repository with:

```sh
python3 scripts/generate-distribution-manifests.py unraid \
  --output-dir /path/to/unraid-templates \
  --forum-thread-url https://forums.unraid.net/topic/123456-support-portico-media-server/ \
  --forum-profile-url https://forums.unraid.net/profile/YOUR-UNRAID-FORUM-PROFILE/
```

Create **`ca_profile.xml`** at the repository root:

```xml
<?xml version="1.0" encoding="utf-8"?>
<Maintainer>
  <Icon>https://getportico.tv/icon-512.png</Icon>
  <Profile>
    Official Unraid Docker templates for Portico Media Server — a free, self-hosted media server for movies, shows, music, and books.
  </Profile>
  <WebPage>https://getportico.tv</WebPage>
  <Forum>https://forums.unraid.net/profile/YOUR-UNRAID-FORUM-PROFILE/</Forum>
</Maintainer>
```

Update two tags in `templates/portico.xml` inside the `unraid-templates` repo:

- `<Support>` → your new Unraid Forum support thread URL from Step 2.
- `<TemplateURL>` → `https://raw.githubusercontent.com/PorticoMediaServer/unraid-templates/main/templates/portico.xml`

### 4. Test on Unraid Before Submitting

1. On an Unraid test machine, copy `templates/portico.xml` to `/boot/config/plugins/dockerMan/templates-user/my-portico.xml`.
2. Go to **Docker → Add Container**, select `Portico` from the **Template** dropdown, verify every field renders cleanly (port, `/config`, `/transcode`, `/media`, `/dev/dri`, advanced `PUID`/`PGID`/`UMASK`/`TZ`/`PORTICO_PLATFORM`), and click **Apply**.
3. Confirm:
   - Container starts healthy (`docker inspect --format '{{.State.Health.Status}}' Portico` → `healthy`).
   - WebUI shortcut opens `http://<unraid-ip>:32500/`.
   - Setup code appears in `docker logs Portico` and `/mnt/cache/appdata/portico/setup-code.txt`.
   - Stopping the container exits cleanly within `--stop-timeout 45` with no SQLite WAL corruption.

### 5. Submit to Unraid Community Applications

1. Open the official Community Applications submission portal at <https://ca.unraid.net> (or follow the current submission instructions in the Unraid docs: <https://docs.unraid.net/unraid-os/using-unraid-to/run-docker-containers/community-applications/>).
2. Enter your public repository URL (`https://github.com/PorticoMediaServer/unraid-templates`) and run the automated validation scan.
3. Resolve any warnings from the CA validator (common items: missing `LICENSE`, missing `ca_profile.xml`, unreachable `<Icon>`, or non-forum `<Support>` link).
4. Submit for CA moderator review. Once approved, Portico appears in Unraid's **Apps** tab automatically on the next appfeed sync (usually within a few hours).

### 6. Ongoing Maintenance

- Whenever you update `templates/portico.xml` on `main`, CA picks up the change automatically via `<TemplateURL>`.
- Update `<Date>` (`YYYY-MM-DD`) when making substantive template changes.
- Avoid changing existing `<Config Target="...">` paths or removing required defaults without posting a notice in the Unraid Forum support thread.
