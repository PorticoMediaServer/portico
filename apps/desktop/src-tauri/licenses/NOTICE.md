# Third-Party Notices — Bundled mpv in Portico Desktop

Portico Desktop (`@portico/desktop`) is licensed under the MIT License. On Windows
and macOS, the packaged Desktop application bundles **mpv** as a separate player
executable launched out-of-process over mpv's JSON IPC interface.

## mpv (GPL-2.0-or-later)

- **Component:** mpv `0.42.0` (tag `v0.42.0`)
- **Licence:** GNU General Public License, version 2 or (at your option) any later version (`GPL-2.0-or-later`).
  See `GPL-2.0.txt` and `MPV-Copyright.txt` in this directory for the full licence text and copyright notice.
- **Upstream project:** <https://github.com/mpv-player/mpv>
- **Pinned release & source provenance:** Recorded with exact URLs and SHA-256 checksums in `apps/desktop/mpv.lock.json` in the Portico repository and in `manifest.json` beside the bundled binary.
- **Bundled libraries:** The official upstream `mpv` builds include FFmpeg, libplacebo, libass, and supporting media/graphics libraries under their respective open-source licences (including GPL-2.0+, LGPL-2.1+, MIT, BSD, ISC, and Zlib). On macOS, every shipped shared library lives in `mpv/lib/` and is enumerated with its SHA-256 digest in `manifest.json`.

## MoltenVK (macOS only, Apache-2.0)

- **Component:** MoltenVK `1.4.2` (tag `v1.4.2`, Khronos Group official release)
- **Licence:** Apache License, Version 2.0 (`Apache-2.0`).
  See `MoltenVK-LICENSE.txt` in this directory for the full licence text.
- **Upstream project:** <https://github.com/KhronosGroup/MoltenVK>
- **Role:** Provides the Vulkan ICD (`mpv/lib/libMoltenVK.dylib` and `mpv/lib/MoltenVK_icd.json`) on Apple Silicon macOS so `mpv --vo=gpu-next` renders through Metal.

## Corresponding Source & Written Offer

Every official Portico Desktop release that bundles `mpv` publishes the corresponding
pinned source archive (`portico-desktop-mpv-<platform>-source-v0.42.0.tar`, containing
`mpv-0.42.0.tar.gz`, `MoltenVK-1.4.2.tar.gz` on macOS, `mpv.lock.json`, and these
licence texts) alongside the release installers on the Portico Releases page
(<https://github.com/PorticoMediaServer/portico/releases>).

In accordance with Section 3(b) of the GNU General Public License v2, if you received
a Portico Desktop binary without direct access to the corresponding source archive,
Portico will provide the complete machine-readable corresponding source code for the
bundled `mpv` binary for at least three years from the date of distribution at no
charge beyond the reasonable cost of physical transfer. Request it via the Portico
project repository at <https://github.com/PorticoMediaServer/portico>.
