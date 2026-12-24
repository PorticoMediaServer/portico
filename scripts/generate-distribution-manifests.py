#!/usr/bin/env python3
"""Deterministic package-manager and NAS catalog manifest generator for Portico.

Generates release-ready manifests from a sealed Portico release version and its
signed GitHub Release SHA256SUMS file, and stages Unraid Community Applications
and TrueNAS SCALE catalog directories. Uses only the Python standard library.

Subcommands:
  homebrew   Generate Casks/portico.rb and Casks/portico-server.rb for
             PorticoMediaServer/homebrew-tap.
  winget     Generate Winget 1.6.0 multi-file YAML manifests for
             Portico.Desktop and Portico.Server (microsoft/winget-pkgs).
  flatpak    Generate Flathub Flatpak manifest, AppStream 1.0 metainfo XML,
             and freedesktop desktop entry for tv.getportico.Desktop.
  unraid     Stage the PorticoMediaServer/unraid-templates repository tree
             from packaging/unraid/portico.xml.
  truenas    Stage packaging/truenas/truenas-apps/ for ix-dev/community/portico/
             with a versioned, digest-pinned container image reference.
  all        Generate homebrew, winget, and flatpak manifests in one run.
"""

from __future__ import annotations

import argparse
from datetime import date, datetime, timezone
import json
from pathlib import Path
import re
import shutil
import sys
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_REPO = "PorticoMediaServer/portico"
DEFAULT_UNRAID_REPO = "PorticoMediaServer/unraid-templates"
HOMEPAGE = "https://getportico.tv/"
ICON_URL = "https://getportico.tv/icon-512.png"
WINGET_SCHEMA_VERSION = "1.6.0"

ASSET_DESKTOP_MACOS = "Portico-Desktop-macOS-arm64.dmg"
ASSET_SERVER_MACOS_DMG = "Portico-Media-Server-macOS-arm64.dmg"
ASSET_SERVER_MACOS_PKG = "Portico-Media-Server-macOS-arm64.pkg"
ASSET_DESKTOP_WINDOWS = "Portico-Desktop-Windows-x64.exe"
ASSET_SERVER_WINDOWS = "Portico-Media-Server-Windows-x64-Setup.exe"
ASSET_DESKTOP_LINUX_DEB = "portico-desktop-linux-x64.deb"

NUMERIC = r"(?:0|[1-9][0-9]*)"
PRERELEASE_IDENT = r"(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
PRERELEASE = rf"{PRERELEASE_IDENT}(?:\.{PRERELEASE_IDENT})*"
SEMVER_RE = re.compile(rf"^({NUMERIC})\.({NUMERIC})\.({NUMERIC})(?:-({PRERELEASE}))?$")
SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
DIGEST_RE = re.compile(r"^sha256:([0-9a-f]{64})$")
SHA256SUMS_LINE_RE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
UNRAID_FORUM_RE = re.compile(r"^https://forums\.unraid\.net/\S+$")

DEFAULT_MPV_SOURCE = {
    "version": "0.42.0",
    "url": "https://github.com/mpv-player/mpv/archive/refs/tags/v0.42.0.tar.gz",
    "sha256": "bcfebbfa2b65a6d88dc97ea18117831072373e38b5785a2afb874ed4df5070dd",
}


class ManifestError(Exception):
    """Raised when generator inputs, checksums, or templates are invalid."""


def validate_semver(version: str, *, allow_zero_minor: bool = False) -> str:
    match = SEMVER_RE.match(version)
    if not match:
        raise ManifestError(
            f"invalid SemVer version {version!r}; expected format like 0.1.0 or 1.2.3-rc.1 (without leading 'v')"
        )
    major, minor = int(match.group(1)), int(match.group(2))
    if not allow_zero_minor and (major, minor) < (0, 1):
        raise ManifestError(
            f"refusing unsealed/internal version {version!r}; public distribution requires version >= 0.1.0"
        )
    return version


def validate_iso_date(raw: str | None) -> str:
    if raw is None:
        return datetime.now(timezone.utc).date().isoformat()
    if not ISO_DATE_RE.match(raw):
        raise ManifestError(f"invalid ISO date {raw!r}; expected YYYY-MM-DD")
    try:
        date.fromisoformat(raw)
    except ValueError as exc:
        raise ManifestError(f"invalid calendar date {raw!r}: {exc}") from exc
    return raw


def validate_repo(repo: str) -> str:
    if not REPO_RE.match(repo):
        raise ManifestError(f"invalid GitHub repository {repo!r}; expected owner/name")
    return repo


def validate_digest(digest: str) -> str:
    if not DIGEST_RE.match(digest):
        raise ManifestError(
            f"invalid OCI digest {digest!r}; expected 'sha256:<64 lowercase hex characters>'"
        )
    return digest


def validate_unraid_forum_url(url: str, label: str) -> str:
    if not UNRAID_FORUM_RE.match(url):
        raise ManifestError(
            f"invalid {label} {url!r}; must start with https://forums.unraid.net/"
        )
    return url


def parse_sha256sums(path: Path) -> dict[str, str]:
    if not path.is_file():
        raise ManifestError(f"SHA256SUMS file not found: {path}")
    checksums: dict[str, str] = {}
    raw_lines = path.read_text(encoding="utf-8").splitlines()
    for lineno, raw_line in enumerate(raw_lines, start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        match = SHA256SUMS_LINE_RE.match(line)
        if not match:
            raise ManifestError(
                f"malformed SHA256SUMS entry at {path}:{lineno}: {raw_line!r}"
            )
        digest = match.group(1).lower()
        filename = Path(match.group(2).lstrip("./")).name
        if not filename:
            raise ManifestError(f"empty filename in SHA256SUMS at {path}:{lineno}")
        existing = checksums.get(filename)
        if existing is not None and existing != digest:
            raise ManifestError(
                f"conflicting SHA-256 entries for {filename!r} in {path}:{lineno}"
            )
        checksums[filename] = digest
    if not checksums:
        raise ManifestError(f"SHA256SUMS file contains no entries: {path}")
    return checksums


def require_checksum(checksums: dict[str, str], filename: str, source: Path) -> str:
    digest = checksums.get(filename)
    if digest is None:
        raise ManifestError(
            f"required release asset {filename!r} not found in {source}"
        )
    if not SHA256_RE.match(digest):
        raise ManifestError(f"invalid SHA-256 digest for {filename!r}: {digest!r}")
    return digest.lower()


def load_mpv_source(root: Path = ROOT) -> dict[str, str]:
    lock_path = root / "apps" / "desktop" / "mpv.lock.json"
    if not lock_path.is_file():
        return dict(DEFAULT_MPV_SOURCE)
    data = json.loads(lock_path.read_text(encoding="utf-8"))
    mpv = data.get("mpv", {})
    source = mpv.get("source", {})
    url = source.get("url")
    sha256 = source.get("sha256")
    version = mpv.get("version")
    if isinstance(url, str) and isinstance(sha256, str) and isinstance(version, str):
        return {"version": version, "url": url, "sha256": sha256.lower()}
    return dict(DEFAULT_MPV_SOURCE)


def write_text(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8", newline="\n")
    return path


def yaml_quote(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def release_download_url(repo: str, version: str, asset: str) -> str:
    return f"https://github.com/{repo}/releases/download/v{version}/{asset}"


# ---------------------------------------------------------------------------
# Homebrew Cask generation
# ---------------------------------------------------------------------------


def render_homebrew_desktop_cask(
    version: str, sha256: str, repo: str = DEFAULT_REPO
) -> str:
    sha_expr = ":no_check" if sha256 == ":no_check" else f'"{sha256.lower()}"'
    return f'''# Generated by scripts/generate-distribution-manifests.py.
cask "portico" do
  version "{version}"
  sha256 {sha_expr}

  url "https://github.com/{repo}/releases/download/v#{{version}}/{ASSET_DESKTOP_MACOS}",
      verified: "github.com/{repo}/"
  name "Portico"
  desc "Desktop media client for Portico Media Server"
  homepage "{HOMEPAGE}"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :ventura"

  app "Portico.app"

  zap trash: [
    "~/Library/Application Support/tv.getportico.desktop",
    "~/Library/Caches/tv.getportico.desktop",
    "~/Library/HTTPStorages/tv.getportico.desktop",
    "~/Library/Logs/tv.getportico.desktop",
    "~/Library/Preferences/tv.getportico.desktop.plist",
    "~/Library/Saved Application State/tv.getportico.desktop.savedState",
    "~/Library/WebKit/tv.getportico.desktop",
  ]
end
'''


def render_homebrew_server_cask(
    version: str, sha256: str, repo: str = DEFAULT_REPO
) -> str:
    sha_expr = ":no_check" if sha256 == ":no_check" else f'"{sha256.lower()}"'
    return f'''# Generated by scripts/generate-distribution-manifests.py.
cask "portico-server" do
  version "{version}"
  sha256 {sha_expr}

  url "https://github.com/{repo}/releases/download/v#{{version}}/{ASSET_SERVER_MACOS_DMG}",
      verified: "github.com/{repo}/"
  name "Portico Media Server"
  desc "Self-hosted media server for movies, shows, music, and books"
  homepage "{HOMEPAGE}"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :ventura"

  pkg "{ASSET_SERVER_MACOS_PKG}"

  uninstall launchctl: "tv.getportico.server.service",
            pkgutil:   "tv.getportico.server",
            delete:    [
              "/Library/LaunchDaemons/tv.getportico.server.service.plist",
              "~/Library/LaunchAgents/tv.getportico.server.service.plist",
            ]

  zap trash: [
    "~/Library/Application Support/Portico",
    "~/Library/Caches/Portico",
    "~/Library/Logs/Portico",
    "~/Library/Preferences/tv.getportico.server.plist",
  ]

  caveats <<~EOS
    Portico Media Server runs as a LaunchAgent on port 32500.
    Open http://127.0.0.1:32500/ to finish first-run setup.
    Uninstalling keeps your server data in ~/Library/Application Support/Portico;
    run `brew uninstall --zap portico-server` to remove it as well.
  EOS
end
'''


def generate_homebrew(
    *,
    version: str,
    checksums_path: Path,
    output_dir: Path,
    repo: str = DEFAULT_REPO,
) -> list[Path]:
    validate_semver(version)
    validate_repo(repo)
    checksums = parse_sha256sums(checksums_path)
    desktop_sha = require_checksum(checksums, ASSET_DESKTOP_MACOS, checksums_path)
    server_sha = require_checksum(checksums, ASSET_SERVER_MACOS_DMG, checksums_path)

    written = [
        write_text(
            output_dir / "Casks" / "portico.rb",
            render_homebrew_desktop_cask(version, desktop_sha, repo=repo),
        ),
        write_text(
            output_dir / "Casks" / "portico-server.rb",
            render_homebrew_server_cask(version, server_sha, repo=repo),
        ),
    ]
    return written


# ---------------------------------------------------------------------------
# Windows winget 1.6.0 manifest generation
# ---------------------------------------------------------------------------


def _render_winget_version(package_id: str, version: str) -> str:
    return (
        "# Created with scripts/generate-distribution-manifests.py\n"
        f"# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.{WINGET_SCHEMA_VERSION}.schema.json\n"
        "\n"
        f"PackageIdentifier: {package_id}\n"
        f"PackageVersion: {version}\n"
        "DefaultLocale: en-US\n"
        "ManifestType: version\n"
        f"ManifestVersion: {WINGET_SCHEMA_VERSION}\n"
    )


def _render_winget_locale(
    *,
    package_id: str,
    version: str,
    package_name: str,
    short_description: str,
    description: str,
    moniker: str,
    tags: list[str],
    repo: str,
) -> str:
    tag_lines = "\n".join(f"- {tag}" for tag in tags)
    return (
        "# Created with scripts/generate-distribution-manifests.py\n"
        f"# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.{WINGET_SCHEMA_VERSION}.schema.json\n"
        "\n"
        f"PackageIdentifier: {package_id}\n"
        f"PackageVersion: {version}\n"
        "PackageLocale: en-US\n"
        "Publisher: Portico\n"
        f"PublisherUrl: {HOMEPAGE}\n"
        f"PublisherSupportUrl: https://github.com/{repo}/issues\n"
        "Author: Justin Ehler\n"
        f"PackageName: {package_name}\n"
        f"PackageUrl: {HOMEPAGE}\n"
        "License: MIT\n"
        f"LicenseUrl: https://github.com/{repo}/blob/main/LICENSE\n"
        "Copyright: Copyright (c) 2026 Justin Ehler\n"
        f"CopyrightUrl: https://github.com/{repo}/blob/main/LICENSE\n"
        f"ShortDescription: {short_description}\n"
        f"Description: {description}\n"
        f"Moniker: {moniker}\n"
        "Tags:\n"
        f"{tag_lines}\n"
        f"ReleaseNotesUrl: https://github.com/{repo}/releases/tag/v{version}\n"
        "ManifestType: defaultLocale\n"
        f"ManifestVersion: {WINGET_SCHEMA_VERSION}\n"
    )


def _render_winget_installer(
    *,
    package_id: str,
    version: str,
    installer_url: str,
    installer_sha256: str,
    release_date: str,
) -> str:
    return (
        "# Created with scripts/generate-distribution-manifests.py\n"
        f"# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.{WINGET_SCHEMA_VERSION}.schema.json\n"
        "\n"
        f"PackageIdentifier: {package_id}\n"
        f"PackageVersion: {version}\n"
        "InstallerLocale: en-US\n"
        "Platform:\n"
        "- Windows.Desktop\n"
        "MinimumOSVersion: 10.0.17763.0\n"
        "InstallerType: nullsoft\n"
        "Scope: user\n"
        "InstallModes:\n"
        "- interactive\n"
        "- silent\n"
        "- silentWithProgress\n"
        "InstallerSwitches:\n"
        "  Silent: /S\n"
        "  SilentWithProgress: /S\n"
        "UpgradeBehavior: install\n"
        f"ReleaseDate: {release_date}\n"
        "Installers:\n"
        "- Architecture: x64\n"
        f"  InstallerUrl: {installer_url}\n"
        f"  InstallerSha256: {installer_sha256.upper()}\n"
        "ManifestType: installer\n"
        f"ManifestVersion: {WINGET_SCHEMA_VERSION}\n"
    )


WINGET_PACKAGES = (
    {
        "package_id": "Portico.Desktop",
        "subdir": ("p", "Portico", "Desktop"),
        "asset": ASSET_DESKTOP_WINDOWS,
        "package_name": "Portico",
        "short_description": "Desktop media client for Portico Media Server",
        "description": (
            "Portico is the native desktop media client for Portico Media Server, "
            "with bundled mpv playback for movies, shows, music, and books."
        ),
        "moniker": "portico",
        "tags": ["books", "media-player", "movies", "mpv", "music", "streaming", "video"],
    },
    {
        "package_id": "Portico.Server",
        "subdir": ("p", "Portico", "Server"),
        "asset": ASSET_SERVER_WINDOWS,
        "package_name": "Portico Media Server",
        "short_description": "Self-hosted media server for movies, shows, music, and books",
        "description": (
            "Portico Media Server is a free, self-hosted media server for organizing "
            "and streaming your personal movies, shows, music, and books."
        ),
        "moniker": "portico-server",
        "tags": ["books", "media-server", "movies", "music", "self-hosted", "streaming"],
    },
)


def generate_winget(
    *,
    version: str,
    checksums_path: Path,
    output_dir: Path,
    release_date: str | None = None,
    repo: str = DEFAULT_REPO,
) -> list[Path]:
    validate_semver(version)
    validate_repo(repo)
    iso_date = validate_iso_date(release_date)
    checksums = parse_sha256sums(checksums_path)

    written: list[Path] = []
    for pkg in WINGET_PACKAGES:
        pkg_id = pkg["package_id"]
        sha256 = require_checksum(checksums, pkg["asset"], checksums_path)
        pkg_dir = output_dir / "manifests" / Path(*pkg["subdir"]) / version
        url = release_download_url(repo, version, pkg["asset"])

        written.append(
            write_text(
                pkg_dir / f"{pkg_id}.yaml",
                _render_winget_version(pkg_id, version),
            )
        )
        written.append(
            write_text(
                pkg_dir / f"{pkg_id}.locale.en-US.yaml",
                _render_winget_locale(
                    package_id=pkg_id,
                    version=version,
                    package_name=pkg["package_name"],
                    short_description=pkg["short_description"],
                    description=pkg["description"],
                    moniker=pkg["moniker"],
                    tags=pkg["tags"],
                    repo=repo,
                ),
            )
        )
        written.append(
            write_text(
                pkg_dir / f"{pkg_id}.installer.yaml",
                _render_winget_installer(
                    package_id=pkg_id,
                    version=version,
                    installer_url=url,
                    installer_sha256=sha256,
                    release_date=iso_date,
                ),
            )
        )
    return written


# ---------------------------------------------------------------------------
# Flathub / Flatpak generation
# ---------------------------------------------------------------------------


def render_flatpak_manifest(
    *,
    version: str,
    deb_sha256: str,
    repo: str = DEFAULT_REPO,
    mpv_source: dict[str, str] | None = None,
) -> str:
    mpv = mpv_source or load_mpv_source()
    deb_url = release_download_url(repo, version, ASSET_DESKTOP_LINUX_DEB)
    return f"""# Generated by scripts/generate-distribution-manifests.py.
app-id: tv.getportico.Desktop
runtime: org.gnome.Platform
runtime-version: "48"
sdk: org.gnome.Sdk
command: portico-desktop

finish-args:
  - --share=ipc
  - --socket=wayland
  - --socket=fallback-x11
  - --socket=pulseaudio
  - --filesystem=xdg-run/pipewire-0:ro
  - --share=network
  - --device=dri
  - --device=input
  - --talk-name=org.freedesktop.ScreenSaver
  - --talk-name=org.gnome.SessionManager
  - --own-name=org.mpris.MediaPlayer2.tv.getportico.Desktop

cleanup:
  - /include
  - /lib/pkgconfig
  - /share/man
  - /share/doc
  - "*.la"
  - "*.a"

modules:
  # Pinned upstream mpv (version {mpv["version"]}) for native hardware-accelerated playback.
  - name: mpv
    buildsystem: meson
    config-opts:
      - -Dcplayer=true
      - -Dlibmpv=false
      - -Dwayland=enabled
      - -Dx11=enabled
      - -Dpipewire=enabled
      - -Dpulse=enabled
      - -Dvaapi=enabled
      - -Dvulkan=enabled
      - -Dmanpage-build=disabled
      - -Dhtml-build=disabled
      - -Dpdf-build=disabled
    sources:
      - type: archive
        url: {mpv["url"]}
        sha256: {mpv["sha256"]}

  - name: portico-desktop
    buildsystem: simple
    only-arches:
      - x86_64
    build-commands:
      - ar x {ASSET_DESKTOP_LINUX_DEB}
      - tar -xf data.tar.*
      - install -Dm755 usr/bin/portico-desktop /app/bin/portico-desktop
      - |
        for size in 32x32 128x128 256x256 256x256@2 512x512; do
          src="usr/share/icons/hicolor/${{size}}/apps/portico-desktop.png"
          if [ -f "$src" ]; then
            install -Dm644 "$src" "/app/share/icons/hicolor/${{size}}/apps/tv.getportico.Desktop.png"
          fi
        done
        test -f /app/share/icons/hicolor/128x128/apps/tv.getportico.Desktop.png
      - install -Dm644 tv.getportico.Desktop.desktop /app/share/applications/tv.getportico.Desktop.desktop
      - install -Dm644 tv.getportico.Desktop.metainfo.xml /app/share/metainfo/tv.getportico.Desktop.metainfo.xml
    sources:
      - type: file
        url: {deb_url}
        sha256: {deb_sha256.lower()}
      - type: file
        path: tv.getportico.Desktop.desktop
      - type: file
        path: tv.getportico.Desktop.metainfo.xml
"""


def render_flatpak_desktop_entry() -> str:
    return """[Desktop Entry]
Type=Application
Name=Portico
GenericName=Media Client
Comment=Desktop media client for Portico Media Server
Exec=portico-desktop %U
Icon=tv.getportico.Desktop
Terminal=false
Categories=AudioVideo;Video;Player;
Keywords=media;movies;shows;music;books;streaming;portico;
StartupNotify=true
StartupWMClass=portico-desktop
"""


def render_flatpak_metainfo(
    *,
    releases: list[tuple[str, str]],
    repo: str = DEFAULT_REPO,
) -> str:
    root = ET.Element("component", {"type": "desktop-application"})
    ET.SubElement(root, "id").text = "tv.getportico.Desktop"
    ET.SubElement(root, "metadata_license").text = "CC0-1.0"
    ET.SubElement(root, "project_license").text = "MIT"
    ET.SubElement(root, "name").text = "Portico"
    ET.SubElement(root, "summary").text = "Desktop media client for Portico Media Server"

    developer = ET.SubElement(root, "developer", {"id": "tv.getportico"})
    ET.SubElement(developer, "name").text = "Portico"

    ET.SubElement(root, "launchable", {"type": "desktop-id"}).text = (
        "tv.getportico.Desktop.desktop"
    )

    desc = ET.SubElement(root, "description")
    ET.SubElement(desc, "p").text = (
        "Portico is the native desktop media client for Portico Media Server. "
        "Browse and play your self-hosted movies, shows, music, and books with "
        "hardware-accelerated mpv playback across Linux desktops and Steam Deck."
    )
    features = ET.SubElement(desc, "ul")
    ET.SubElement(features, "li").text = (
        "Direct Play and hardware-accelerated video playback powered by mpv"
    )
    ET.SubElement(features, "li").text = (
        "Movies, TV shows, music libraries, and audiobooks in one interface"
    )
    ET.SubElement(features, "li").text = (
        "Full keyboard, mouse, and gamepad navigation for Linux desktops and Steam Deck"
    )

    ET.SubElement(root, "url", {"type": "homepage"}).text = HOMEPAGE
    ET.SubElement(root, "url", {"type": "bugtracker"}).text = (
        f"https://github.com/{repo}/issues"
    )
    ET.SubElement(root, "url", {"type": "vcs-browser"}).text = (
        f"https://github.com/{repo}"
    )
    ET.SubElement(root, "url", {"type": "help"}).text = (
        f"https://github.com/{repo}/blob/main/INSTALLING.md"
    )

    branding = ET.SubElement(root, "branding")
    ET.SubElement(
        branding, "color", {"type": "primary", "scheme_preference": "light"}
    ).text = "#e8e3d9"
    ET.SubElement(
        branding, "color", {"type": "primary", "scheme_preference": "dark"}
    ).text = "#161618"

    screenshots = ET.SubElement(root, "screenshots")
    shot1 = ET.SubElement(screenshots, "screenshot", {"type": "default"})
    ET.SubElement(shot1, "caption").text = "Portico home view and continue watching"
    ET.SubElement(shot1, "image").text = "https://getportico.tv/media/portico-home.png"

    shot2 = ET.SubElement(screenshots, "screenshot")
    ET.SubElement(shot2, "caption").text = "Title detail view with playback options"
    ET.SubElement(shot2, "image").text = "https://getportico.tv/media/portico-detail.png"

    categories = ET.SubElement(root, "categories")
    for category in ("AudioVideo", "Video", "Player"):
        ET.SubElement(categories, "category").text = category

    keywords = ET.SubElement(root, "keywords")
    for kw in ("media", "movies", "shows", "music", "books", "streaming", "mpv"):
        ET.SubElement(keywords, "keyword").text = kw

    supports = ET.SubElement(root, "supports")
    for control in ("pointing", "keyboard", "gamepad"):
        ET.SubElement(supports, "control").text = control

    requires = ET.SubElement(root, "requires")
    ET.SubElement(requires, "display_length", {"compare": "ge"}).text = "768"

    ET.SubElement(root, "content_rating", {"type": "oars-1.1"})

    releases_el = ET.SubElement(root, "releases")
    for rel_version, rel_date in releases:
        rel_el = ET.SubElement(
            releases_el, "release", {"version": rel_version, "date": rel_date}
        )
        ET.SubElement(rel_el, "url", {"type": "details"}).text = (
            f"https://github.com/{repo}/releases/tag/v{rel_version}"
        )

    ET.indent(root, space="  ")
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(
        root, encoding="unicode"
    ) + "\n"


def _read_existing_flatpak_releases(path: Path) -> list[tuple[str, str]]:
    if not path.is_file():
        return []
    tree = ET.parse(path)
    root = tree.getroot()
    entries: list[tuple[str, str]] = []
    for rel in root.findall("./releases/release"):
        ver = rel.get("version")
        rel_date = rel.get("date")
        if ver and rel_date:
            entries.append((ver, rel_date))
    return entries


def generate_flatpak(
    *,
    version: str,
    checksums_path: Path,
    output_dir: Path,
    release_date: str | None = None,
    repo: str = DEFAULT_REPO,
) -> list[Path]:
    validate_semver(version)
    validate_repo(repo)
    iso_date = validate_iso_date(release_date)
    checksums = parse_sha256sums(checksums_path)
    deb_sha = require_checksum(checksums, ASSET_DESKTOP_LINUX_DEB, checksums_path)

    metainfo_path = output_dir / "tv.getportico.Desktop.metainfo.xml"
    existing = _read_existing_flatpak_releases(metainfo_path)
    releases = [(version, iso_date)] + [
        (ver, dt) for ver, dt in existing if ver != version
    ]

    written = [
        write_text(
            output_dir / "tv.getportico.Desktop.yml",
            render_flatpak_manifest(version=version, deb_sha256=deb_sha, repo=repo),
        ),
        write_text(
            metainfo_path,
            render_flatpak_metainfo(releases=releases, repo=repo),
        ),
        write_text(
            output_dir / "tv.getportico.Desktop.desktop",
            render_flatpak_desktop_entry(),
        ),
    ]
    return written


# ---------------------------------------------------------------------------
# Unraid Community Applications repository staging
# ---------------------------------------------------------------------------


def render_unraid_ca_profile(forum_profile_url: str) -> str:
    root = ET.Element("Maintainer")
    ET.SubElement(root, "Icon").text = ICON_URL
    ET.SubElement(root, "Profile").text = (
        "Official Unraid Docker templates for Portico Media Server — "
        "a free, self-hosted media server for movies, shows, music, and books."
    )
    ET.SubElement(root, "WebPage").text = HOMEPAGE.rstrip("/")
    ET.SubElement(root, "Forum").text = forum_profile_url
    ET.indent(root, space="  ")
    return '<?xml version="1.0" encoding="utf-8"?>\n' + ET.tostring(
        root, encoding="unicode"
    ) + "\n"


def render_unraid_repo_readme(
    *,
    forum_thread_url: str,
    template_repo: str = DEFAULT_UNRAID_REPO,
    source_repo: str = DEFAULT_REPO,
) -> str:
    return f"""# Portico Unraid Templates

Official Unraid Community Applications template repository for [Portico Media Server]({HOMEPAGE}).

- **Source repository:** <https://github.com/{source_repo}>
- **Template URL:** `https://raw.githubusercontent.com/{template_repo}/main/templates/portico.xml`
- **Support thread:** <{forum_thread_url}>
- **License:** [MIT](LICENSE)

## Updating this repository

This repository is staged from `packaging/unraid/portico.xml` in `{source_repo}` using:

```sh
python3 scripts/generate-distribution-manifests.py unraid \\
  --output-dir /path/to/unraid-templates \\
  --forum-thread-url {forum_thread_url} \\
  --forum-profile-url https://forums.unraid.net/profile/<id>-<handle>/
```
"""


def stage_unraid(
    *,
    output_dir: Path,
    forum_thread_url: str,
    forum_profile_url: str,
    template_repo: str = DEFAULT_UNRAID_REPO,
    source_repo: str = DEFAULT_REPO,
    template_date: str | None = None,
    root: Path = ROOT,
) -> list[Path]:
    validate_unraid_forum_url(forum_thread_url, "--forum-thread-url")
    validate_unraid_forum_url(forum_profile_url, "--forum-profile-url")
    validate_repo(template_repo)
    validate_repo(source_repo)
    iso_date = validate_iso_date(template_date) if template_date is not None else None

    license_src = root / "LICENSE"
    template_src = root / "packaging" / "unraid" / "portico.xml"
    if not license_src.is_file():
        raise ManifestError(f"repository LICENSE not found: {license_src}")
    if not template_src.is_file():
        raise ManifestError(f"Unraid template not found: {template_src}")

    tree = ET.parse(template_src)
    container = tree.getroot()
    if container.tag != "Container" or container.get("version") != "2":
        raise ManifestError(
            f"unexpected root element in {template_src}: <{container.tag} version={container.get('version')!r}>"
        )

    support_el = container.find("Support")
    template_url_el = container.find("TemplateURL")
    if support_el is None or template_url_el is None:
        raise ManifestError(f"{template_src} is missing <Support> or <TemplateURL>")

    support_el.text = forum_thread_url
    template_url_el.text = (
        f"https://raw.githubusercontent.com/{template_repo}/main/templates/portico.xml"
    )
    if iso_date is not None:
        date_el = container.find("Date")
        if date_el is None:
            raise ManifestError(f"{template_src} is missing <Date>")
        date_el.text = iso_date

    ET.indent(container, space="  ")
    template_xml = '<?xml version="1.0"?>\n' + ET.tostring(
        container, encoding="unicode"
    ) + "\n"

    output_dir.mkdir(parents=True, exist_ok=True)
    license_dest = output_dir / "LICENSE"
    shutil.copy2(license_src, license_dest)

    written = [
        license_dest,
        write_text(
            output_dir / "README.md",
            render_unraid_repo_readme(
                forum_thread_url=forum_thread_url,
                template_repo=template_repo,
                source_repo=source_repo,
            ),
        ),
        write_text(
            output_dir / "ca_profile.xml",
            render_unraid_ca_profile(forum_profile_url),
        ),
        write_text(output_dir / "templates" / "portico.xml", template_xml),
    ]
    return written


# ---------------------------------------------------------------------------
# TrueNAS SCALE truenas/apps catalog staging
# ---------------------------------------------------------------------------


def _update_truenas_ix_values(text: str, version: str, digest: str) -> str:
    pinned_tag = f"{version}@{digest}"
    pattern = re.compile(
        r"(?m)(^\s*repository:\s*ghcr\.io/porticomediaserver/portico-server\s*\n"
        r"\s*tag:\s*)(?:\"[^\"]*\"|'[^']*'|[^\s#]+)"
    )
    updated, count = pattern.subn(rf"\g<1>{yaml_quote(pinned_tag)}", text, count=1)
    if count != 1:
        raise ManifestError(
            "could not locate images.image.tag for ghcr.io/porticomediaserver/portico-server in ix_values.yaml"
        )
    return updated


def _update_truenas_app_yaml(
    text: str,
    *,
    version: str,
    catalog_version: str | None = None,
    lib_version: str | None = None,
) -> str:
    updated, count = re.subn(
        r"(?m)^(app_version:\s*)(?:'[^']*'|\"[^\"]*\"|[^\s#]+)",
        rf"\g<1>'{version}'",
        text,
        count=1,
    )
    if count != 1:
        raise ManifestError("could not locate app_version in app.yaml")

    if catalog_version is not None:
        validate_semver(catalog_version)
        updated, ver_count = re.subn(
            r"(?m)^(version:\s*)(?:'[^']*'|\"[^\"]*\"|[^\s#]+)",
            rf"\g<1>{catalog_version}",
            updated,
            count=1,
        )
        if ver_count != 1:
            raise ManifestError("could not locate version in app.yaml")

    if lib_version is not None:
        validate_semver(lib_version)
        current_match = re.search(
            r"(?m)^lib_version:\s*(['\"]?)([^\s#'\"]+)\1", updated
        )
        if not current_match:
            raise ManifestError("could not locate lib_version in app.yaml")
        if current_match.group(2) != lib_version:
            updated, lib_count = re.subn(
                r"(?m)^(lib_version:\s*)(?:'[^']*'|\"[^\"]*\"|[^\s#]+)",
                rf"\g<1>{lib_version}",
                updated,
                count=1,
            )
            if lib_count != 1:
                raise ManifestError("could not update lib_version in app.yaml")
            updated, hash_count = re.subn(
                r"(?m)^(lib_version_hash:\s*)(?:'[^']*'|\"[^\"]*\"|[^\s#]*)",
                r"\g<1>''",
                updated,
                count=1,
            )
            if hash_count != 1:
                raise ManifestError("could not locate lib_version_hash in app.yaml")

    return updated


def stage_truenas(
    *,
    output_dir: Path,
    version: str,
    digest: str,
    catalog_version: str | None = None,
    lib_version: str | None = None,
    root: Path = ROOT,
) -> list[Path]:
    validate_semver(version)
    validate_digest(digest)
    if catalog_version is not None:
        validate_semver(catalog_version)
    if lib_version is not None:
        validate_semver(lib_version)

    source_dir = root / "packaging" / "truenas" / "truenas-apps"
    if not source_dir.is_dir():
        raise ManifestError(f"TrueNAS app definition directory not found: {source_dir}")
    if output_dir.resolve() == source_dir.resolve():
        raise ManifestError(
            "refusing to overwrite packaging/truenas/truenas-apps in place; pass a separate --output-dir"
        )

    if output_dir.exists():
        shutil.rmtree(output_dir)

    shutil.copytree(
        source_dir,
        output_dir,
        ignore=shutil.ignore_patterns("library", "rendered", "__pycache__"),
    )

    ix_values_path = output_dir / "ix_values.yaml"
    app_yaml_path = output_dir / "app.yaml"
    if not ix_values_path.is_file() or not app_yaml_path.is_file():
        raise ManifestError("staged TrueNAS app directory is missing ix_values.yaml or app.yaml")

    write_text(
        ix_values_path,
        _update_truenas_ix_values(
            ix_values_path.read_text(encoding="utf-8"), version=version, digest=digest
        ),
    )
    write_text(
        app_yaml_path,
        _update_truenas_app_yaml(
            app_yaml_path.read_text(encoding="utf-8"),
            version=version,
            catalog_version=catalog_version,
            lib_version=lib_version,
        ),
    )

    return sorted(p for p in output_dir.rglob("*") if p.is_file())


# ---------------------------------------------------------------------------
# CLI entry point
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Generate Portico package-manager and NAS catalog release manifests."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_brew = sub.add_parser("homebrew", help="Generate Homebrew Casks for homebrew-tap")
    p_brew.add_argument("--version", required=True, help="Release SemVer (e.g. 0.1.0)")
    p_brew.add_argument("--checksums", required=True, type=Path, help="Path to release SHA256SUMS")
    p_brew.add_argument(
        "--output-dir",
        type=Path,
        default=ROOT / "packaging" / "homebrew",
        help="Destination directory (writes Casks/portico.rb and Casks/portico-server.rb)",
    )
    p_brew.add_argument("--repo", default=DEFAULT_REPO, help="GitHub owner/name")

    p_winget = sub.add_parser("winget", help="Generate Windows winget 1.6.0 manifests")
    p_winget.add_argument("--version", required=True, help="Release SemVer (e.g. 0.1.0)")
    p_winget.add_argument("--checksums", required=True, type=Path, help="Path to release SHA256SUMS")
    p_winget.add_argument(
        "--output-dir",
        type=Path,
        default=ROOT / "packaging" / "winget",
        help="Destination directory (writes manifests/p/Portico/...)",
    )
    p_winget.add_argument(
        "--release-date", default=None, help="ISO release date YYYY-MM-DD (default: today UTC)"
    )
    p_winget.add_argument("--repo", default=DEFAULT_REPO, help="GitHub owner/name")

    p_flatpak = sub.add_parser("flatpak", help="Generate Flathub Flatpak manifest and AppStream XML")
    p_flatpak.add_argument("--version", required=True, help="Release SemVer (e.g. 0.1.0)")
    p_flatpak.add_argument("--checksums", required=True, type=Path, help="Path to release SHA256SUMS")
    p_flatpak.add_argument(
        "--output-dir",
        type=Path,
        default=ROOT / "packaging" / "flatpak",
        help="Destination directory for tv.getportico.Desktop.{yml,metainfo.xml,desktop}",
    )
    p_flatpak.add_argument(
        "--release-date", default=None, help="ISO release date YYYY-MM-DD (default: today UTC)"
    )
    p_flatpak.add_argument("--repo", default=DEFAULT_REPO, help="GitHub owner/name")

    p_unraid = sub.add_parser("unraid", help="Stage PorticoMediaServer/unraid-templates repository")
    p_unraid.add_argument("--output-dir", required=True, type=Path, help="Staging directory")
    p_unraid.add_argument(
        "--forum-thread-url",
        required=True,
        help="Official Unraid Forum support thread URL (https://forums.unraid.net/...)",
    )
    p_unraid.add_argument(
        "--forum-profile-url",
        required=True,
        help="Maintainer Unraid Forum profile URL (https://forums.unraid.net/...)",
    )
    p_unraid.add_argument(
        "--template-repo",
        default=DEFAULT_UNRAID_REPO,
        help="GitHub owner/name for the CA template repository",
    )
    p_unraid.add_argument("--source-repo", default=DEFAULT_REPO, help="Main Portico GitHub owner/name")
    p_unraid.add_argument(
        "--date", default=None, help="Optional YYYY-MM-DD override for <Date> in portico.xml"
    )

    p_truenas = sub.add_parser("truenas", help="Stage ix-dev/community/portico/ for truenas/apps")
    p_truenas.add_argument("--output-dir", required=True, type=Path, help="Staging directory")
    p_truenas.add_argument("--version", required=True, help="Published container image tag SemVer")
    p_truenas.add_argument(
        "--digest",
        required=True,
        help="Published multi-arch manifest digest (sha256:<64-lowercase-hex>)",
    )
    p_truenas.add_argument(
        "--catalog-version",
        default=None,
        help="Optional catalog chart version override in app.yaml (e.g. 1.0.1)",
    )
    p_truenas.add_argument(
        "--lib-version",
        default=None,
        help="Optional truenas/apps library version (clears lib_version_hash when changed)",
    )

    p_all = sub.add_parser(
        "all", help="Generate homebrew, winget, and flatpak manifests from one SHA256SUMS"
    )
    p_all.add_argument("--version", required=True, help="Release SemVer (e.g. 0.1.0)")
    p_all.add_argument("--checksums", required=True, type=Path, help="Path to release SHA256SUMS")
    p_all.add_argument(
        "--output-dir",
        type=Path,
        default=ROOT / "packaging",
        help="Parent directory containing homebrew/, winget/, and flatpak/",
    )
    p_all.add_argument(
        "--release-date", default=None, help="ISO release date YYYY-MM-DD (default: today UTC)"
    )
    p_all.add_argument("--repo", default=DEFAULT_REPO, help="GitHub owner/name")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "homebrew":
            written = generate_homebrew(
                version=args.version,
                checksums_path=args.checksums,
                output_dir=args.output_dir,
                repo=args.repo,
            )
        elif args.command == "winget":
            written = generate_winget(
                version=args.version,
                checksums_path=args.checksums,
                output_dir=args.output_dir,
                release_date=args.release_date,
                repo=args.repo,
            )
        elif args.command == "flatpak":
            written = generate_flatpak(
                version=args.version,
                checksums_path=args.checksums,
                output_dir=args.output_dir,
                release_date=args.release_date,
                repo=args.repo,
            )
        elif args.command == "unraid":
            written = stage_unraid(
                output_dir=args.output_dir,
                forum_thread_url=args.forum_thread_url,
                forum_profile_url=args.forum_profile_url,
                template_repo=args.template_repo,
                source_repo=args.source_repo,
                template_date=args.date,
            )
        elif args.command == "truenas":
            written = stage_truenas(
                output_dir=args.output_dir,
                version=args.version,
                digest=args.digest,
                catalog_version=args.catalog_version,
                lib_version=args.lib_version,
            )
        elif args.command == "all":
            written = []
            written.extend(
                generate_homebrew(
                    version=args.version,
                    checksums_path=args.checksums,
                    output_dir=args.output_dir / "homebrew",
                    repo=args.repo,
                )
            )
            written.extend(
                generate_winget(
                    version=args.version,
                    checksums_path=args.checksums,
                    output_dir=args.output_dir / "winget",
                    release_date=args.release_date,
                    repo=args.repo,
                )
            )
            written.extend(
                generate_flatpak(
                    version=args.version,
                    checksums_path=args.checksums,
                    output_dir=args.output_dir / "flatpak",
                    release_date=args.release_date,
                    repo=args.repo,
                )
            )
        else:
            raise ManifestError(f"unknown command: {args.command}")
    except ManifestError as exc:
        print(f"generate-distribution-manifests: {exc}", file=sys.stderr)
        return 1

    for path in written:
        print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
