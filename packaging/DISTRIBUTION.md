# Package Manager and NAS Catalog Distribution

`scripts/generate-distribution-manifests.py` generates deterministic manifests for every external package manager and NAS catalog from a published, sealed Portico release (`>= 0.1.0`). It uses only the Python standard library and never accepts unsealed `0.0.x` builds.

## Prerequisites

After publishing a sealed GitHub Release `v<VERSION>` (which also pushes `ghcr.io/porticomediaserver/portico-server:<VERSION>`):

1. Download the release `SHA256SUMS` file:
   ```sh
   gh release download "v${VERSION}" --repo PorticoMediaServer/portico --pattern SHA256SUMS --dir /tmp/portico-release
   ```
2. For TrueNAS SCALE, fetch the published multi-arch container manifest digest:
   ```sh
   DIGEST="$(docker buildx imagetools inspect "ghcr.io/porticomediaserver/portico-server:${VERSION}" --format '{{json .Manifest.Digest}}' | tr -d '"')"
   ```

## 1. Homebrew Cask (`PorticoMediaServer/homebrew-tap`)

Generates `Casks/portico.rb` (`Portico-Desktop-macOS-arm64.dmg`) and `Casks/portico-server.rb` (`Portico-Media-Server-macOS-arm64.dmg` / `.pkg`) with exact SHA-256 digests from `SHA256SUMS`:

```sh
python3 scripts/generate-distribution-manifests.py homebrew \
  --version "${VERSION}" \
  --checksums /tmp/portico-release/SHA256SUMS \
  --output-dir /path/to/homebrew-tap
```

Validate on macOS with `brew audit --cask --strict` and `brew style`, then commit and push to `PorticoMediaServer/homebrew-tap`. See [packaging/homebrew/README.md](homebrew/README.md).

## 2. Windows `winget` (`microsoft/winget-pkgs`)

Generates Winget Manifest Schema **1.6.0** multi-file YAML sets (`version`, `defaultLocale`, `installer`) for both `Portico.Desktop` (`Portico-Desktop-Windows-x64.exe`) and `Portico.Server` (`Portico-Media-Server-Windows-x64-Setup.exe`) with `Scope: user`, `InstallerType: nullsoft`, `/S` silent switches, and uppercase SHA-256 digests:

```sh
python3 scripts/generate-distribution-manifests.py winget \
  --version "${VERSION}" \
  --checksums /tmp/portico-release/SHA256SUMS \
  --release-date "$(date -u +%Y-%m-%d)" \
  --output-dir /path/to/winget-pkgs
```

Validate on Windows with `winget validate --manifest manifests\p\Portico\Desktop\<VERSION>` and `winget validate --manifest manifests\p\Portico\Server\<VERSION>`, then open a PR against `microsoft/winget-pkgs`. See [packaging/winget/README.md](winget/README.md).

## 3. Flathub / Flatpak (`tv.getportico.Desktop`)

Updates `tv.getportico.Desktop.yml`, `tv.getportico.Desktop.metainfo.xml` (prepending the new `<release>` entry), and `tv.getportico.Desktop.desktop`:

```sh
python3 scripts/generate-distribution-manifests.py flatpak \
  --version "${VERSION}" \
  --checksums /tmp/portico-release/SHA256SUMS \
  --release-date "$(date -u +%Y-%m-%d)" \
  --output-dir packaging/flatpak
```

Validate locally with `desktop-file-validate`, `appstreamcli validate --pedantic`, and `flatpak-builder-lint`, then open a PR against the Flathub repository. See [packaging/flatpak/README.md](flatpak/README.md).

### Generate all three package-manager targets at once

To update `packaging/homebrew/`, `packaging/winget/`, and `packaging/flatpak/` from one `SHA256SUMS` file:

```sh
python3 scripts/generate-distribution-manifests.py all \
  --version "${VERSION}" \
  --checksums /tmp/portico-release/SHA256SUMS \
  --release-date "$(date -u +%Y-%m-%d)" \
  --output-dir packaging
```

## 4. Unraid Community Applications (`PorticoMediaServer/unraid-templates`)

Stages the complete `PorticoMediaServer/unraid-templates` tree (`LICENSE` [MIT], `README.md`, `ca_profile.xml`, and `templates/portico.xml` with updated `<Support>` and `<TemplateURL>`) from `packaging/unraid/portico.xml`:

```sh
python3 scripts/generate-distribution-manifests.py unraid \
  --output-dir /path/to/unraid-templates \
  --forum-thread-url https://forums.unraid.net/topic/<id>-support-portico-media-server/ \
  --forum-profile-url https://forums.unraid.net/profile/<id>-<handle>/ \
  --date "$(date -u +%Y-%m-%d)"
```

See [packaging/unraid/PUBLISHING.md](unraid/PUBLISHING.md) for the Unraid CA submission and maintenance checklist.

## 5. TrueNAS SCALE Official Apps Catalog (`truenas/apps`)

Stages a clean copy of `packaging/truenas/truenas-apps/` for `ix-dev/community/portico/` in a `truenas/apps` fork, pinning `images.image.tag` in `ix_values.yaml` to `"<VERSION>@sha256:<HEX>"` and updating `app_version` (and optional `--catalog-version` / `--lib-version`) in `app.yaml`:

```sh
python3 scripts/generate-distribution-manifests.py truenas \
  --output-dir /path/to/truenas-apps-fork/ix-dev/community/portico \
  --version "${VERSION}" \
  --digest "${DIGEST}"
```

Run `generate_metadata.py`, `check_metadata.py`, and `ci.py` inside the `truenas/apps` checkout before opening the PR. See [packaging/truenas/PUBLISHING.md](truenas/PUBLISHING.md).

## Verification

Run the local packaging test suites before committing changes under `packaging/` or `scripts/`:

```sh
python3 scripts/test-distribution-manifests.py
python3 scripts/test-container-packaging.py
python3 scripts/test-nas-packaging.py
```
