# Portico Desktop Flatpak (`tv.getportico.Desktop`)

Flatpak packaging files for submitting Portico Desktop (`x86_64`, targeting Linux desktops and Steam Deck) to [Flathub](https://flathub.org/):

- `tv.getportico.Desktop.yml` — Flatpak builder manifest targeting `org.gnome.Platform` 48, compiling pinned upstream `mpv` alongside the released `portico-desktop` binary with Wayland/X11, PulseAudio/PipeWire, DRI GPU, network, and gamepad (`--device=input`) permissions.
- `tv.getportico.Desktop.metainfo.xml` — AppStream 1.0 metadata (MIT project license, CC0-1.0 metadata license, OARS 1.1 content rating, screenshots, and release history).
- `tv.getportico.Desktop.desktop` — freedesktop desktop entry.

## Updating for a release

After publishing a sealed release (`>= 0.1.0`), download `SHA256SUMS` and update the Flatpak manifest and AppStream `<releases>` entry:

```sh
python3 scripts/generate-distribution-manifests.py flatpak \
  --version 0.1.0 \
  --checksums /path/to/SHA256SUMS \
  --release-date 2026-12-23 \
  --output-dir packaging/flatpak
```

## Local validation and build

Validate the desktop entry and AppStream metadata:

```sh
desktop-file-validate packaging/flatpak/tv.getportico.Desktop.desktop
appstreamcli validate --pedantic packaging/flatpak/tv.getportico.Desktop.metainfo.xml
```

Build and test locally with `flatpak-builder`:

```sh
flatpak install -y flathub org.gnome.Platform//48 org.gnome.Sdk//48
flatpak-builder --force-clean --user --install build-dir \
  packaging/flatpak/tv.getportico.Desktop.yml
flatpak run tv.getportico.Desktop
```

Run the Flathub linter before opening a submission PR against `flathub/flathub`:

```sh
flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest \
  packaging/flatpak/tv.getportico.Desktop.yml
```
