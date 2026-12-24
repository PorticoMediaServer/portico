# How Portico is released

This explains how official Portico builds are made, so you can see what you're installing. It isn't permission to publish your own builds under the Portico name; see [TRADEMARKS.md](TRADEMARKS.md).

The release workflow is `.github/workflows/release.yml`. Public releases (`>= 0.1.0`, e.g. `0.1.0`, `0.1.1`, `1.0.0`, or `-beta.N` / `-rc.N` prereleases) are built sealed. Internal test runs numbered `0.0.N` and pull-request proof runs (`0.0.0`) remain unsealed and marked `NOT-FOR-USE`.

Only the maintainer publishes official releases. The step-by-step checklist, approvals, rollback steps and credentials are kept in a private repository.

## Versions and build numbers

Every product in a release shares one SemVer version chosen by the person who starts the release workflow. A server and an app are only promised to work together at the same version.

- The person who starts a release chooses the version. `scripts/release-version.py` accepts standard SemVer release versions (`0.1.0`, `0.1.1`, `1.0.0`, optional prereleases such as `-beta.1` or `-rc.1`) as well as `0.0.N` internal builds and `0.0.0` proof runs, and refuses any version that isn't higher than every earlier Portico release tag under SemVer 2.0.0 ordering.
- Releases at `>= 0.1.0` run sealed (`sealed=true`). Internal `0.0.N` builds and `0.0.0` proof runs stay unsealed (`sealed=false`).
- The build number is the release commit's position on `main` (`git rev-list --count`). It is the same for every product in a release, and it only rises.
- The source tree carries development/placeholder versions (`0.0.0-dev` in `server/internal/buildinfo`, `0.0.0` in app manifests). Only a release build stamps the real version:
  - server: `buildinfo.Version`;
  - Android: `-PporticoVersionName` and `-PporticoVersionCode`;
  - Apple: `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION`;
  - desktop: `scripts/package-desktop.py build` invokes `release-version.py stamp --product desktop`;
  - Roku: `scripts/package-roku.py` stamps `major_version`, `minor_version` (from the `X.Y.Z` core, including SemVer prereleases), and `build_version` into the packaged manifest without modifying the working tree;
  - Vega: `scripts/package-vega.py build` (and `release-version.py stamp --product vega`) stamps both `apps/vega/manifest.toml` (`[package].version`) and `apps/vega/package.json` (`version`), passes `--build-version` / `--build-number` to `react-native build-vega`, and restores the working tree when packaging completes.
- A build made by hand reports `0.0.0-dev` (or `0.0.0` for proof runs), never a real version, and is recognized as a dev build by the update checker so it never reports updates available.

## How a release is made

1. **Start.** The maintainer runs the **Release** workflow on `main` with a version (e.g. `0.1.0`, or `0.0.N` for an internal unsealed build).
   - It builds everything from that one commit.
   - The `server` default merge suite runs over the full module on Linux as a gate (`gate` job), both with default tags and with the CBR/CB7 capability tags, using the exact media tools the release ships. Separate media-tier and hardware qualification is not claimed by this gate. Neither the cross-compiled server builds nor the macOS release build run a separate Go test suite inside `release.yml`. A separate nightly run checks for data races.
   - A pull request that changes the release machinery, or a dispatch on another branch, runs the same builds as a proof: version `0.0.0`, unsealed, with no signing, no seal and no draft.
2. **Seal.** Jobs that use the Ed25519 release signing key (`PORTICO_RELEASE_SIGNING_KEY_BASE64`) run in the `release-seal` environment and wait for the maintainer's approval:
   - **The server builds (`>= 0.1.0`).** `server-seal` (Linux x64, Linux ARM64, Windows x64) and `server-macos-seal` (Apple Silicon macOS) build from isolated source snapshots and sign each build's own `manifest.json` and `manifest.sig`. On macOS with Developer ID signing enabled, `seal-macos-payload.py` re-seals the manifest after `codesign` while preserving `source-seal/`. When optional Windows Azure Trusted Signing is enabled, `server-windows-sign` runs in `release-seal` to re-seal the Windows manifest around the Authenticode signature before packaging and signing the installer. Internal `0.0.N` builds skip server sealing.
   - **The inventory (`seal`).** After every artifact is assembled, `release-manifest.json` and `release-manifest.sig` list every file of the release and record each server build's own `sealed` status. The inventory never makes an unsealed server build trusted: each server build is trusted only through its own sealed manifest.
3. **Draft.** The workflow ends at a draft GitHub release that names its commit (`Portico <version>` for `>= 0.1.0`, or `Portico <version> (internal, NOT FOR USE)` for `0.0.N`; prereleases are drafted with `--prerelease`). Publishing it creates the tag, and `release-published.yml` verifies `release-manifest.sig` and `SHA256SUMS`, writes Sigstore build-provenance attestations, and pushes the attached container image to `ghcr.io/porticomediaserver/portico-server`. Nothing is pushed or published before the maintainer publishes.

**Internal builds (`0.0.N`)** are unsealed:
- Their server and container file names say `UNSEALED-NOT-FOR-USE`.
- Their `portico-update-manifest.json` lists no builds in its channel feed (`signed: false`).
- Their gate runs `server`'s default tier with the media tools the release ships, disc tests included.
- The server does not install updates automatically today. When an updater exists, it must verify the sealed manifest.

**Signing:**
- **Windows Server and Desktop (optional Azure Artifact Signing via OIDC):** Authenticode-signs `portico-server.exe` and `Portico-Media-Server-Windows-x64-Setup.exe` (via `Azure/artifact-signing-action`) and `Portico-Desktop-Windows-x64.exe` (via `Microsoft.ArtifactSigning.Client` + `signtool` invoked by `scripts/package-desktop.py sign-windows`, excluding IMDS/IDE credentials in OIDC mode so `AzureCliCredential` resolves immediately) using `Azure/login` (OIDC, `id-token: write`, zero client secrets) when all six GitHub repository variables are configured:
  - `AZURE_CLIENT_ID` (Entra ID App Registration client ID with federated credentials for `release-seal` / `main`)
  - `AZURE_TENANT_ID`
  - `AZURE_SUBSCRIPTION_ID`
  - `AZURE_SIGNING_ENDPOINT` (regional Artifact Signing URI, e.g. `https://eus.codesigning.azure.net`)
  - `AZURE_SIGNING_ACCOUNT_NAME`
  - `AZURE_SIGNING_CERT_PROFILE`
  - When any of these are absent (including all PR proof runs, or before `AZURE_SIGNING_CERT_PROFILE` is set), Windows Authenticode signing skips gracefully (noted in the workflow summary and draft notes); Windows server packages are still built and sealed (for `>= 0.1.0`), and the Windows desktop installer carries the `-UNSIGNED-NOT-FOR-USE` suffix.
- **Android:** one Portico app signing key, shared by GitHub downloads and Google Play.
- **Apple:** App Store Connect automatic signing for iPhone, iPad and Apple TV, and Developer ID plus notarisation for both the macOS server (`.app`, `.pkg`, and `.dmg`) and the macOS Desktop app (inside-out Hardened Runtime signing of nested `mpv` / `lib/*.dylib` and `Portico.app`, plus a signed and notarised `.dmg`).
- **Roku:** `Portico-Roku.zip` is built deterministically in CI; signing to a Roku Channel Store `.pkg` is performed against a physical Roku in Developer Mode using `apps/roku/tools/sign-pkg.py`.
- **Fire TV (Vega OS):** CI verifies tests, typecheck, manifest/icon/release-flag/licence integrity, and the production `kepler` Metro JS bundle. `.vpkg` release artifacts (`Portico-FireTV-Vega-armv7.vpkg` for Fire TV Stick HD / 4K Select) are built locally with the proprietary Amazon Vega SDK using `scripts/package-vega.py build` (optional local developer X.509 signing via `vpt sign --resign`; Amazon Appstore re-signs uploaded `.vpkg` files on ingestion).
- Each signing step skips gracefully when its credentials aren't configured.

## The media tools (FFmpeg)

The server runs three programs beside it: `ffmpeg`, `ffprobe` and `portico-disc`, Portico's Blu-ray and DVD reader. A release builds them from its own commit (`.github/workflows/media-tools-bundle.yml`, called by the release workflow) with `third_party/ffmpeg/build.sh`:

- **What they are.** FFmpeg from jellyfin-ffmpeg at the tag in `third_party/ffmpeg/upstream.lock`, built with jellyfin-ffmpeg's own builder, plus Portico's four FFmpeg patches, four library recipes and two patches that stop the disc libraries loading a decryption module. FDK AAC is removed, and the build refuses `--enable-nonfree`. The result is GPL-3.0-or-later. Nothing in it can decrypt a commercial disc.
- **Where.** Every server build (Linux x64 and ARM64, Windows x64, macOS on Apple Silicon) and the container image. The macOS app is code-signed and notarised with the tools inside it.
- **What travels with them.** Each server package has `third_party/ffmpeg/` whole: the three programs, `NOTICE.md`, `LICENSES/` (the GPL text and every built-in library's own licence text) and `manifest.json` (`schemaVersion: 2` — every library, its licence and exact source, and each file's SHA-256). The release builder refuses a bundle whose files differ from its manifest. Linux packages and the container image also carry music analysis (Sonic) in `third_party/ffmpeg/bin`: the pinned bundle from `third_party/portico-sonic/runtime.lock.json`, checked against its own manifest (`scripts/sonic-bundle.py`), with its licences and the helper's source.
- **The source offer.** Every release that carries them attaches their complete source: `jellyfin-ffmpeg-8.1.3-1-source.tar.gz` (the tagged source, its builder included), `portico-media-tools-<platform>-library-sources.tar.zst` (every library's source as built), and this repository's `third_party/ffmpeg` and `third_party/portico-disc` at the release commit (the patches, recipes, helper source and the build script). `build.sh prepare <platform>` lays them out the way they were built. Releases also attach the corresponding source and `THIRD-PARTY-NOTICES.txt` for the Android media engine (`third_party/media-engine`, `portico-media-engine-android-source-*.tar`) and the Apple subtitle engine (`third_party/apple-subtitles`, LGPL-2.1+, `portico-apple-subtitles-source-r*.tar` and `apple-subtitles-THIRD-PARTY-NOTICES.txt`).
- **Changing FFmpeg** means changing `upstream.lock` (and the patches if they stop applying), then proving the build with `media-tools.yml` before a release takes it.

## The desktop app's bundled mpv

The Windows x64 installer and the macOS Apple Silicon app carry pinned `mpv` (staged and verified by `scripts/package-desktop.py`), so they play files the app's web view can't; Linux `.deb` and `.rpm` packages declare system `mpv` (and `zenity | kdialog` on Debian/Ubuntu) as package dependencies instead.

- **Pinned versions and SHA-256 verification.** `apps/desktop/mpv.lock.json` pins the exact upstream `mpv` binary archives, `mpv` source tarball, and (on macOS) Khronos MoltenVK binary and source tarballs with SHA-256 digests and sizes. `scripts/package-desktop.py stage-mpv` verifies every download before staging and writes `mpv/manifest.json`.
- **Licence and corresponding source.** `mpv` is GPL-2.0-or-later and MoltenVK is Apache-2.0. Every Windows and macOS Desktop package bundles `mpv/LICENSES/` (`GPL-2.0.txt`, `MPV-Copyright.txt`, `NOTICE.md`, plus `MoltenVK-LICENSE.txt` on macOS), and every release attaches the corresponding GPL-2.0+ source archives (`portico-desktop-mpv-windows-x64-source-v*.tar` and `portico-desktop-mpv-macos-arm64-source-v*.tar`).
- **Not Portico's FFmpeg.** The bundled `mpv` uses the FFmpeg its pinned upstream build came with, not Portico's own qualified server FFmpeg build. Its codecs and fixes can differ from the server's.
- **On macOS**, `mpv` draws through Vulkan via MoltenVK. The app ships `libMoltenVK.dylib` (thinned to `arm64`, with `@loader_path/libMoltenVK.dylib`) and `MoltenVK_icd.json` in `Portico.app/Contents/Resources/mpv/lib`, sets `VK_DRIVER_FILES` (and `VK_ICD_FILENAMES`) when it starts `mpv`, and signs every nested binary and dylib inside-out with Hardened Runtime when Developer ID credentials are configured. CI checks `otool -L` and that `mpv` opens `VO: [gpu-next]` on MoltenVK (GitHub's virtual GPU crashes MoltenVK at the first frame, so real-Mac visual playback is verified by hand).

## What a release builds

A Portico release is built from one commit on `main`; publishing its draft creates the `v<version>` tag (e.g. `v0.1.0`). The release workflow builds the media tools, runs the server gate and web build, and produces:

- A Windows x64 server installer (`Portico-Media-Server-Windows-x64-Setup.exe`), plus a portable ZIP (`Portico-Media-Server-Windows-x64-Portable.zip`) — no Windows ARM64 build for V1
- An Apple Silicon macOS server PKG (`Portico-Media-Server-macOS-arm64.pkg`), and a DMG (`Portico-Media-Server-macOS-arm64.dmg`) that contains it
- Linux x64 and ARM64 server `.tar.gz` bundles, DEB files and RPM files
- A Linux amd64/arm64 server container image (`portico-server-image.oci.tar`) pushed to GitHub Container Registry on publish
- Cross-platform Desktop apps: Windows x64 NSIS installer (`Portico-Desktop-Windows-x64.exe`), macOS Apple Silicon DMG (`Portico-Desktop-macOS-arm64.dmg`), Linux x64 `.deb` and `.rpm` (`portico-desktop-linux-x64.{deb,rpm}`), and GPL-2.0+ corresponding source archives for bundled `mpv` (+ MoltenVK)
- Deterministic Roku release package (`Portico-Roku.zip`), validated against Channel Store requirements and ready for physical-Roku `.pkg` signing via `apps/roku/tools/sign-pkg.py`
- Fire TV (Vega OS) release verification gate (tests, typecheck, manifest/icon/licence validation, and production `kepler` JS bundle); `.vpkg` packages for Amazon Appstore submission (`armv7`) are built locally with the Vega SDK via `scripts/package-vega.py build`
- Android & Fire TV APKs/AAB, iOS & tvOS archives/IPAs, and their corresponding media engine and LGPL-2.1+ Apple subtitle source archives and notices

Each server binary is built from an isolated copy of `server/` (`github.com/PorticoMediaServer/portico/server`, command `./cmd/portico-server`) and sealed with a signed manifest by [the release builder](scripts/build-server-release.py). The verifier checks its linked build identity and the Hosted Services root the binary uses. Every shipped build uses the same Go build tags from `scripts/release-build-tags.py`: `release`, plus the `portico_rar7z` and `portico_cb7` reader tags. The release is built and tested with those tags, and the verifier rejects any binary built with a different set.

The workflow then writes SHA-256 checksums (`SHA256SUMS`), an SPDX SBOM (`portico-release.spdx.json`), and a machine-readable release asset manifest (`portico-update-manifest.json`), seals the inventory (`release-manifest.json` / `.sig`), and leaves a draft GitHub release; Sigstore build provenance is written when it is published.

## Download links and update checking

- **For people:** GitHub's `/releases/latest` link is the permanent download link. Sealed release asset names don't include a version so permanent download URLs stay stable.
- **Built-in server update checker:** `server/internal/updates` checks GitHub's Releases API (`https://api.github.com/repos/PorticoMediaServer/portico/releases/latest`) once a day (and when requested in **Settings › General** — configurable to Automatically, Never, or an owner-supplied address). It compares `tag_name` against the running server's `buildinfo.Version` using SemVer 2.0.0 ordering. Development and proof builds (`0.0.0-dev`, `0.0.0`, or any `-dev` version) are recognized as dev builds and never report updates available. The server only notifies the owner and never installs updates automatically.
- **Machine-readable asset manifest:** `portico-update-manifest.json` (attached to each release by `scripts/write-public-update-manifest.mjs`) lists the release version, channel (`stable` or `beta`), seal status (`signed: true` on sealed `>= 0.1.0` releases; `signed: false` with an empty channel list on `0.0.N` unsealed builds), and stable download URLs for every shipped server asset. `automaticInstallationAllowed` stays `false` until update rollback has been tested.

## What the signatures prove

- `build-server-release.py` needs an Ed25519 private key plus a separately pinned public key (`trust/release-public-key.bin`) that matches it. It refuses missing or unsafe key files, and never makes up a signing identity.
- On macOS, `seal-macos-payload.py` records the final binary hashes after Apple Developer ID code signing and preserves the original source seal in `source-seal/`.
- On Windows (when Azure Trusted Signing is configured), `seal-windows-payload.py` verifies the source seal before Authenticode signing, verifies the Go build identity is unchanged after signing, and re-seals `manifest.json` and `manifest.sig` with `sourceSeal` provenance.
- `seal-release-artifacts.py` signs the finished artifact inventory.

These Ed25519 release signatures are separate from Windows Authenticode, Apple notarization and installer verification. They don't by themselves show that the production signing keys are held securely, or that you've set up a trusted installer key of your own.

## Container image

- **Sealed releases (`>= 0.1.0`):** `release.yml` builds the `Dockerfile`'s `sealed` stage from the sealed Linux `amd64` and `arm64` server payloads (carrying `manifest.json`, `manifest.sig`, `third_party/ffmpeg/manifest.json` schemaVersion 2, Sonic, and rclone) and stamps `proof: "sealed"` in `/opt/portico/release.json` and `/opt/portico/web/portico-build.json` along with `LABEL tv.getportico.release="sealed"`. When the draft is published, `release-published.yml` verifies `release-manifest.sig`, confirms both Linux server manifests are sealed non-development builds, and pushes both `ghcr.io/porticomediaserver/portico-server:<version>` and `:latest` (for non-prerelease versions).
- **Internal (`0.0.N`) and proof (`0.0.0`) runs:** `release.yml` builds the `unsealed` stage (`portico-server-image-UNSEALED-NOT-FOR-USE.oci.tar`), which never updates `:latest`.
- The full runtime dependency inventory is in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Passing the release tests doesn't prove a build works on physical Apple or Android devices, or with a particular GPU.


## Package manager and NAS catalog distribution

After publishing a sealed release (`>= 0.1.0`), `scripts/generate-distribution-manifests.py` generates release-ready manifests directly from the published `SHA256SUMS` file and GHCR image digest:

- **Homebrew Cask** (`packaging/homebrew/`): `Casks/portico.rb` and `Casks/portico-server.rb` for `PorticoMediaServer/homebrew-tap`.
- **Windows `winget`** (`packaging/winget/`): Schema 1.6.0 multi-file YAML sets for `Portico.Desktop` and `Portico.Server` (`microsoft/winget-pkgs`).
- **Flathub / Flatpak** (`packaging/flatpak/`): `tv.getportico.Desktop.yml`, AppStream 1.0 `tv.getportico.Desktop.metainfo.xml`, and `tv.getportico.Desktop.desktop`.
- **Unraid Community Applications & TrueNAS SCALE**: `unraid` stages `PorticoMediaServer/unraid-templates`, and `truenas` stages a digest-pinned `ix-dev/community/portico/` tree for `truenas/apps`.

See [packaging/DISTRIBUTION.md](packaging/DISTRIBUTION.md) for exact commands and validation checks.

## API compatibility evidence

Before the first stable 1.0 tag, complete the [actual-tool qualification matrix](docs/integration-qualification.md). Freeze
the reviewed producer schema/corpus with its exact client parser pin. Later
releases must pass both released-parser/current-producer and
current-parser/released-producer directions, including error/precondition,
continuation/resync, offline receipt and Cast projection coverage. Current
contract regeneration and synthetic unknown-field tests alone are insufficient.
No 1.0 compatibility baseline or qualified smaller automation vocabulary exists
yet; do not label development recordings or source research as release acceptance.
