# Publishing Portico to the TrueNAS SCALE Official Apps Catalog (`truenas/apps`)

This directory contains two TrueNAS SCALE 24.10+ (Electric Eel / Fangtooth) deployment options:

1. **Day-1 Custom App YAMLs** (works immediately via **Apps → Discover Apps → Install via YAML**):
   - [`compose.yaml`](compose.yaml) — Standard (CPU)
   - [`compose-intel-amd.yaml`](compose-intel-amd.yaml) — Intel Quick Sync / AMD VA-API (`/dev/dri`)
   - [`compose-nvidia.yaml`](compose-nvidia.yaml) — NVIDIA NVENC
2. **Official Apps Catalog App (`truenas-apps/`)** — Upstream-ready source definition for submission to the `community` train of <https://github.com/truenas/apps> (`ix-dev/community/portico/`).

> **Important `truenas/apps` architecture note:** You submit app definitions under `ix-dev/community/portico/`. Never edit `trains/community/portico/` by hand — the `truenas/apps` publish workflow automatically builds `trains/community/portico/` (including `app_versions.json` and the vendored library copy) when your PR merges.

---

## Step-by-Step PR Guide for `github.com/truenas/apps`

### 1. Prerequisites

Before opening the PR against `truenas/apps`:

1. Publish the `v0.1.0` release so `ghcr.io/porticomediaserver/portico-server:0.1.0` is live and **public** on GHCR.
2. Fetch the multi-arch manifest digest of `0.1.0`:
   ```sh
   docker buildx imagetools inspect ghcr.io/porticomediaserver/portico-server:0.1.0 --format '{{json .Manifest.Digest}}'
   ```
3. Have the app icon (`website/public/icon-512.png`) and 2–3 clean screenshots of Portico Web ready to attach to the PR description so the TrueNAS reviewer can upload them to `media.sys.truenas.net/apps/portico/`.

### 2. Copy the App Definition into Your `truenas/apps` Fork

```sh
git clone https://github.com/<your-github-user>/apps.git truenas-apps-fork
cd truenas-apps-fork
git checkout -b add-portico

python3 /path/to/portico/scripts/generate-distribution-manifests.py truenas \
  --output-dir ix-dev/community/portico \
  --version 0.1.0 \
  --digest "sha256:<digest>"
```

The helper copies `packaging/truenas/truenas-apps/` cleanly into `ix-dev/community/portico/`, pins `images.image.tag` in `ix_values.yaml` to `"0.1.0@sha256:<digest>"`, and updates `app_version` in `app.yaml` (pass `--lib-version <ver>` as well if a newer `2.x.x` library exists in `truenas/apps`, which clears `lib_version_hash` so `generate_metadata.py` regenerates it).

### 3. Run Official `truenas/apps` Validation & Rendering Locally

Enter the `truenas/apps` dev environment (`devbox shell` or `uv sync --extra test --no-install-project && source .venv/bin/activate`), then run:

```sh
# 1. Verify default port 32500 has no collision across the catalog
python3 ./.github/scripts/port_validation.py

# 2. Vendor the matching library and verify/update app.yaml, item.yaml, README.md
python3 ./.github/scripts/generate_metadata.py --train community --app portico

# 3. Verify metadata is completely clean (what CI enforces)
python3 ./.github/scripts/check_metadata.py --train community --app portico

# 4. Render templates and deploy test_values (basic-values.yaml + gpu-hostnet-values.yaml)
python3 ./.github/scripts/ci.py --train community --app portico
```

Inspect the rendered Compose output in `ix-dev/community/portico/templates/rendered/docker-compose.yaml` (gitignored) and confirm:

- `user: 568:568`
- `stop_grace_period: 45s`
- `cap_drop: ["ALL"]` and no `cap_add` on the `portico` service
- `PORTICO_PLATFORM: truenas` and `UMASK: "0077"`
- Health check runs `["CMD", "/usr/local/bin/portico-server", "--health-check"]`
- Read-only media mounts under `additional_storage` are not touched by the `permissions` init container

### 4. Open the Pull Request

1. Commit only `ix-dev/community/portico/` (confirm `templates/library/` and `templates/rendered/` are ignored and not committed).
2. Open a PR against `truenas/apps` (`master` branch) titled **`Add portico to community train`**.
3. In the PR description:
   - Briefly describe Portico and link to <https://getportico.tv> and <https://github.com/PorticoMediaServer/portico>.
   - Attach `website/public/icon-512.png` and 2–3 Portico screenshots and ask the reviewer to upload them to `media.sys.truenas.net/apps/portico/`.
4. When the reviewer replies with the CDN URLs (icon + screenshots), update `icon` and `screenshots` in `app.yaml`, re-run `generate_metadata.py --train community --app portico`, and push the update.
5. Once merged, TrueNAS CI automatically builds `trains/community/portico/` and Portico appears under **Apps → Discover Apps** for all TrueNAS SCALE 24.10+ users!
