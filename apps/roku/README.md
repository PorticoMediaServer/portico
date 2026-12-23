# Portico for Roku

The Roku app: plain BrightScript and SceneGraph, drawn for a 1920x1080 screen. It follows the TV
mock-ups and the same behaviour as the other Portico apps; `packages/client-core` and the API
contract are the reference, since none of that code can run on a Roku.

## Structure & local checks

- `manifest`, `source/`, `components/`, `images/`, `fonts/` are the runtime app.
- `source/Theme.brs` holds every colour, type size and shared measurement; `source/Present.brs`
  holds how a title is worded and pictured. `components/kit/` holds the shared pieces every screen
  is built from (backdrop, rail, shelf, card, hero, buttons, notice).
- `components/tasks/ApiTask` makes every request to the server (including authenticated binary
  trickplay sprite-sheet fetches to `tmp:/`).
- `source/Trickplay.brs` and `components/screens/PlayerScreen` implement visual trickplay scrub
  previews using `GET /v1/items/{id}/scrub-previews` (Roku Channel Store Certification Requirement
  4.7), gated on the server's `scrub-previews` capability with graceful fallback when unavailable.
- `images/` is generated: `python3 apps/roku/tools/make-assets.py` draws the backdrop, scrims, focus
  ring, masks, generated covers and icons from the shared design tokens. Roku cannot blur, draw a
  gradient or round a picture's corners, so those are pictures.
- Run static compile checks and tests before packaging:
  ```bash
  bash apps/roku/tools/check.sh
  bash apps/roku/tools/test.sh
  ```

There is no Roku simulator. Visual layout, focus movement, playback, and `.pkg` signing are verified
on a physical Roku device.

## Release packaging

Build a clean, reproducible release `.zip` without modifying `apps/roku/manifest`:

```bash
python3 scripts/package-roku.py \
  --version 0.1.0 \
  --build "$(git rev-list --count HEAD)" \
  --output /tmp/portico-roku-0.1.0.zip \
  --sha256-file /tmp/portico-roku-0.1.0.zip.sha256
```

`scripts/package-roku.py`:
- Stamps `major_version=<X>`, `minor_version=<Y>`, and `build_version=<N>` into the packaged
  `manifest` only (matching `scripts/release-version.py` conventions; source `apps/roku/manifest`
  stays untouched).
- Excludes dev-only files: `components/screens/KitScreen.brs`, `components/screens/KitScreen.xml`,
  `tools/`, `tests/`, `README.md`, and hidden/temporary files.
- Validates required Channel Store manifest keys (`supports_input_launch=1`, `rsg_version`,
  `ui_resolutions`, `splash_color`), exact in-package artwork sizes (`mm_icon_focus_fhd` 540x405,
  `mm_icon_focus_hd` 290x218, `splash_screen_fhd` 1920x1080, `splash_screen_hd` 1280x720), and
  Roku's 4 MB package size cap.
- Produces a deterministic zip (sorted POSIX paths, fixed timestamps/permissions) and prints its
  SHA-256 digest.

> **Versioning note for Roku Channel Store:** Every `.pkg` uploaded to the Roku Developer Dashboard
> must strictly increment `(major_version, minor_version, build_version)` over the previous upload.
> Wave 1 `0.1.0` builds (`0.1.<build>`) are suited for sideloading and Roku Beta Channels; if Roku
> Channel Store QA requires `major_version >= 1` for a public production listing, package the public
> store build with `--version 1.0.0` (or higher).

## Signing a `.pkg` & Roku Channel Store submission

Roku does not provide an offline `.pkg` signer: Channel Store `.pkg` files must be encrypted and
signed directly on a physical Roku device in Developer Mode using the channel's hardware signing
key.

### 1. Developer account & Roku device setup

1. Enroll in the [Roku Developer Program](https://developer.roku.com/) and create the **Portico**
   channel in the Developer Dashboard (use a **Beta Channel** for Wave 1 testing before creating
   the public production listing).
2. Enable **Developer Mode** on a physical Roku device on your LAN:
   - Remote sequence: `Home x3, Up x2, Right, Left, Right, Left, Right`.
   - Note the device IP address, enable Installer, reboot, and set a strong Developer Mode web
     password (`rokudev`). Store it in your password manager.

### 2. Generate and back up the signing key (`genkey`) — one time

The signing key ties your Roku Developer ID (`Dev ID`) to the channel and preserves users'
`roRegistry` sign-in storage across updates. **If the key is lost, you cannot update the published
channel.**

1. Connect to the Roku's developer console on port `8080`:
   ```bash
   telnet <roku-ip> 8080
   ```
2. Run `genkey` and record both the printed **Password** and **Dev ID** in your password manager:
   ```text
   > genkey
   Password: <signing-password>
   DevID: <dev-id>
   ```
3. Immediately sign an initial release `.zip` (step 3 below) and archive **both** the resulting
   `.pkg` file and `<signing-password>` in your secure offline release backup. That `.pkg` is what
   Roku uses to restore the same signing key onto any replacement Roku via `rekey`.
4. To load the backed-up key onto another Roku later:
   ```bash
   ROKU_DEV_HOST=<new-roku-ip> python3 apps/roku/tools/sign-pkg.py rekey \
     --pkg /secure/backup/portico-key-backup.pkg
   ```

### 3. Sign the release `.pkg`

Provide credentials via environment variables (or omit them to be prompted interactively via
`getpass`; never commit passwords):

```bash
export ROKU_DEV_HOST=192.168.1.50
export ROKU_DEV_PASSWORD='<dev-web-password>'
export ROKU_SIGNING_PASSWORD='<genkey-signing-password>'

python3 apps/roku/tools/sign-pkg.py sign \
  --zip /tmp/portico-roku-0.1.0.zip \
  --output /tmp/portico-roku-0.1.0.pkg \
  --sha256-file /tmp/portico-roku-0.1.0.pkg.sha256
```

`sign-pkg.py` validates that the `.zip` is a clean release archive (no `KitScreen` / `tools/` /
`tests/`), sideloads it via `/plugin_install`, triggers `/plugin_package`, downloads the signed
`.pkg`, verifies it is a valid binary package within Roku's 4 MB cap, and prints its SHA-256.

To sideload a build for on-device QA without signing a `.pkg`:
```bash
ROKU_DEV_HOST=192.168.1.50 python3 apps/roku/tools/sign-pkg.py sideload \
  --zip /tmp/portico-roku-0.1.0.zip
```

### 4. Channel Store listing metadata & submission

Prepare these fields and assets in the Roku Developer Dashboard before submitting the signed `.pkg`:

- **Channel poster (Store icon):** 540x405 PNG/JPEG (`apps/roku/images/channel-icon-fhd.png` is
  already 540x405; verify broadcast-safe colors and safe zones).
- **Screenshots:** Up to 6 FHD screenshots (`1920x1080`, JPEG or PNG) captured from the Roku
  Developer Web Server screenshot utility (`Home`, `Title/Show`, `Library`, `Player`, `Live TV`,
  `Settings`).
- **URLs & disclosures:**
  - Privacy Policy: `https://getportico.tv/privacy`
  - Terms of Use: `https://getportico.tv/terms`
  - Account Management / Deletion: `https://web.getportico.tv/account` and
    `https://getportico.tv/account-deletion/`
  - Support / Website: `https://getportico.tv`
- **Review credentials & automated tests:**
  - Upload the signed `.pkg` and run Roku's **Static Analysis Tool** first (must report 0 errors).
  - Provide a dedicated demo/review server account in the Reviewer Notes (since Portico connects to
    a user's own Portico server or Portico Account), plus a Roku Remote Tool navigation script for
    Automated Channel Behavior Analysis if requested by the dashboard.

## Channel Store certification checklist

| Requirement | Status in `apps/roku/` |
| --- | --- |
| **Launch & dialog beacons** (`AppLaunchComplete`, `AppDialogInitiate`, `AppDialogComplete`) | Implemented in `MainScene.brs`. Every launch exit path fires `AppLaunchComplete` once (Sign-In, `server_changed` error, Home rows/empty/error/unreachable, and cold-launch deep links). Interactive pre-home profile/PIN selection fires paired `AppDialogInitiate` / `AppDialogComplete` before `AppLaunchComplete`. |
| **Deep linking** (`launchArgs` + `roInput`, `supports_input_launch=1`) | Implemented in `main.brs` + `MainScene.brs`. Handles `movie`, `episode`, `series` (plays `nextEpisode` or S1E1), `season` (opens ShowScreen on season), `live` (tunes channel), and generic/omitted `mediaType` (opens details page). Queues deep links across sign-in and unreachable startup recovery; gracefully stays on Home if `contentId` is missing or 404. |
| **Back-to-exit confirmation** | Implemented in `MainScene.brs` (`askExit` -> `exitApp = true` -> clean exit from `main.brs`). |
| **Closed captions / globalCaptionMode** | `PlayerScreen.brs` saves `GetCaptionsMode()`, temporarily sets `m.video.globalCaptionMode = "On"` only when the viewer explicitly selects a subtitle/caption track inside Portico, and restores the prior mode on Off or player exit (`leave()` / `onCloseNow()`). While the player overlay is up, captions are drawn above it with the Video node's `captionRenderArea` (Roku OS 15.3 and later). |
| **Account deletion disclosure** | Displayed in **Settings > Profile & account > Manage or delete account** (`web.getportico.tv/account` and `getportico.tv/account-deletion/`) and **Settings > This device > About Portico**. |
| **Package size & dev exclusions** | Enforced by `scripts/package-roku.py` (<= 4 MB cap, `KitScreen`/`tools/`/`tests/` excluded; `MainScene.brs` guards missing `KitScreen`). |
| **Trickplay scrub previews (Req 4.7)** | Implemented in `source/Trickplay.brs`, `components/screens/PlayerScreen.{xml,brs}`, and `components/tasks/ApiTask.brs`. When the server advertises `scrub-previews` in `GET /v1/system`, VOD playback asynchronously fetches `GET /v1/items/{id}/scrub-previews?version=<versionId>`, downloads the active authenticated sprite sheet JPEG via `ApiTask` to `tmp:/` only while scrubbing, and renders a framed, edge-clamped preview tile with timestamp above the scrub thumb (clearing `Poster.uri` immediately when scrubbing ends and falling back cleanly to the timestamp-only scrubber for Live TV or unavailable titles). |
