#!/usr/bin/env python3
"""Unit tests for scripts/generate-distribution-manifests.py and committed
package-manager / NAS catalog reference templates.

Run with python3 scripts/test-distribution-manifests.py.
"""

from __future__ import annotations

import ast
import importlib.util
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET

try:
    import yaml
except ImportError:  # pragma: no cover - optional in minimal stdlib-only environments
    yaml = None

ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = ROOT / "scripts" / "generate-distribution-manifests.py"

SPEC = importlib.util.spec_from_file_location("generate_distribution_manifests", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
GEN = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = GEN
SPEC.loader.exec_module(GEN)


SHA_DESKTOP_MACOS = "1" * 64
SHA_SERVER_MACOS = "2" * 64
SHA_DESKTOP_WIN = "a" * 32 + "b" * 32
SHA_SERVER_WIN = "c" * 32 + "d" * 32
SHA_DESKTOP_DEB = "e" * 32 + "f" * 32
CONTAINER_DIGEST = "sha256:" + "9" * 64


def write_sample_checksums(directory: Path, *, omit: set[str] | None = None) -> Path:
    omit = omit or set()
    entries = [
        (SHA_DESKTOP_MACOS, GEN.ASSET_DESKTOP_MACOS),
        (SHA_SERVER_MACOS, GEN.ASSET_SERVER_MACOS_DMG),
        (SHA_DESKTOP_WIN, GEN.ASSET_DESKTOP_WINDOWS),
        (SHA_SERVER_WIN, GEN.ASSET_SERVER_WINDOWS),
        (SHA_DESKTOP_DEB, GEN.ASSET_DESKTOP_LINUX_DEB),
    ]
    lines = [
        "# Signed Portico release SHA-256 checksums",
        *[f"{digest}  {name}" for digest, name in entries if name not in omit],
    ]
    path = directory / "SHA256SUMS"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def assert_balanced_ruby_cask(test: unittest.TestCase, path: Path) -> None:
    text = path.read_text(encoding="utf-8")
    # Verify do/end block balance and bracket balance even when ruby is unavailable.
    do_count = len(re.findall(r"\bdo\b", text))
    end_count = len(re.findall(r"(?m)^\s*end\s*$", text))
    test.assertGreaterEqual(do_count, 2, f"{path.name}: expected cask and livecheck blocks")
    test.assertEqual(do_count, end_count, f"{path.name}: unbalanced do/end blocks")
    test.assertEqual(text.count("["), text.count("]"), f"{path.name}: unbalanced []")

    ruby = shutil.which("ruby")
    if ruby:
        proc = subprocess.run(
            [ruby, "-c", str(path)], capture_output=True, text=True, check=False
        )
        test.assertEqual(proc.returncode, 0, f"ruby -c failed for {path}: {proc.stderr}")


class StdlibOnlyTests(unittest.TestCase):
    def test_generator_uses_only_stdlib_imports(self):
        tree = ast.parse(SCRIPT_PATH.read_text(encoding="utf-8"))
        stdlib_names = set(sys.stdlib_module_names) | {"__future__"}
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imported.add(alias.name.split(".")[0])
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
        third_party = sorted(imported - stdlib_names)
        self.assertEqual(third_party, [], f"Non-stdlib imports found: {third_party}")


class HomebrewGenerationTests(unittest.TestCase):
    def test_generate_homebrew_casks_and_sha256_substitution(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            sums = write_sample_checksums(tmp_path)
            out_dir = tmp_path / "homebrew-tap"

            written = GEN.generate_homebrew(
                version="1.2.3", checksums_path=sums, output_dir=out_dir
            )
            self.assertEqual(
                [p.relative_to(out_dir).as_posix() for p in written],
                ["Casks/portico.rb", "Casks/portico-server.rb"],
            )

            desktop_rb = (out_dir / "Casks/portico.rb").read_text(encoding="utf-8")
            self.assertIn('cask "portico" do', desktop_rb)
            self.assertIn('version "1.2.3"', desktop_rb)
            self.assertIn(f'sha256 "{SHA_DESKTOP_MACOS}"', desktop_rb)
            self.assertIn(
                'url "https://github.com/PorticoMediaServer/portico/releases/download/v#{version}/Portico-Desktop-macOS-arm64.dmg"',
                desktop_rb,
            )
            self.assertIn('app "Portico.app"', desktop_rb)
            self.assertIn("~/Library/Application Support/tv.getportico.desktop", desktop_rb)
            self.assertIn("~/Library/Preferences/tv.getportico.desktop.plist", desktop_rb)
            self.assertIn("strategy :github_latest", desktop_rb)
            self.assertIn("depends_on arch: :arm64", desktop_rb)
            assert_balanced_ruby_cask(self, out_dir / "Casks/portico.rb")

            server_rb = (out_dir / "Casks/portico-server.rb").read_text(encoding="utf-8")
            self.assertIn('cask "portico-server" do', server_rb)
            self.assertIn('version "1.2.3"', server_rb)
            self.assertIn(f'sha256 "{SHA_SERVER_MACOS}"', server_rb)
            self.assertIn(
                'url "https://github.com/PorticoMediaServer/portico/releases/download/v#{version}/Portico-Media-Server-macOS-arm64.dmg"',
                server_rb,
            )
            self.assertIn('pkg "Portico-Media-Server-macOS-arm64.pkg"', server_rb)
            self.assertIn('launchctl: "tv.getportico.server.service"', server_rb)
            self.assertIn('pkgutil:   "tv.getportico.server"', server_rb)
            self.assertIn("strategy :github_latest", server_rb)
            assert_balanced_ruby_cask(self, out_dir / "Casks/portico-server.rb")

    def test_committed_homebrew_reference_files(self):
        readme = (ROOT / "packaging/homebrew/README.md").read_text(encoding="utf-8")
        self.assertIn("brew install --cask porticomediaserver/tap/portico", readme)
        self.assertIn("brew install --cask porticomediaserver/tap/portico-server", readme)
        assert_balanced_ruby_cask(self, ROOT / "packaging/homebrew/Casks/portico.rb")
        assert_balanced_ruby_cask(self, ROOT / "packaging/homebrew/Casks/portico-server.rb")


class WingetGenerationTests(unittest.TestCase):
    def test_generate_winget_1_6_0_manifests(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            sums = write_sample_checksums(tmp_path)
            out_dir = tmp_path / "winget-pkgs"

            written = GEN.generate_winget(
                version="0.4.0",
                checksums_path=sums,
                output_dir=out_dir,
                release_date="2026-12-23",
            )
            self.assertEqual(len(written), 6)

            expected = [
                (
                    "Portico.Desktop",
                    "Desktop",
                    GEN.ASSET_DESKTOP_WINDOWS,
                    SHA_DESKTOP_WIN.upper(),
                    "Portico",
                ),
                (
                    "Portico.Server",
                    "Server",
                    GEN.ASSET_SERVER_WINDOWS,
                    SHA_SERVER_WIN.upper(),
                    "Portico Media Server",
                ),
            ]

            for pkg_id, leaf, asset, expected_sha, expected_name in expected:
                pkg_dir = out_dir / "manifests" / "p" / "Portico" / leaf / "0.4.0"
                version_file = pkg_dir / f"{pkg_id}.yaml"
                locale_file = pkg_dir / f"{pkg_id}.locale.en-US.yaml"
                installer_file = pkg_dir / f"{pkg_id}.installer.yaml"

                for f in (version_file, locale_file, installer_file):
                    self.assertTrue(f.is_file(), f"Missing Winget manifest: {f}")

                self.assertIn("winget-manifest.version.1.6.0.schema.json", version_file.read_text())
                self.assertIn("winget-manifest.defaultLocale.1.6.0.schema.json", locale_file.read_text())
                self.assertIn("winget-manifest.installer.1.6.0.schema.json", installer_file.read_text())

                if yaml is not None:
                    v_doc = yaml.safe_load(version_file.read_text(encoding="utf-8"))
                    l_doc = yaml.safe_load(locale_file.read_text(encoding="utf-8"))
                    i_doc = yaml.safe_load(installer_file.read_text(encoding="utf-8"))

                    self.assertEqual(v_doc["PackageIdentifier"], pkg_id)
                    self.assertEqual(v_doc["PackageVersion"], "0.4.0")
                    self.assertEqual(v_doc["DefaultLocale"], "en-US")
                    self.assertEqual(v_doc["ManifestType"], "version")
                    self.assertEqual(v_doc["ManifestVersion"], "1.6.0")

                    self.assertEqual(l_doc["PackageIdentifier"], pkg_id)
                    self.assertEqual(l_doc["PackageName"], expected_name)
                    self.assertEqual(l_doc["License"], "MIT")
                    self.assertEqual(l_doc["ManifestType"], "defaultLocale")
                    self.assertEqual(l_doc["ManifestVersion"], "1.6.0")

                    self.assertEqual(i_doc["PackageIdentifier"], pkg_id)
                    self.assertEqual(i_doc["InstallerType"], "nullsoft")
                    self.assertEqual(i_doc["Scope"], "user")
                    self.assertEqual(
                        i_doc["InstallerSwitches"],
                        {"Silent": "/S", "SilentWithProgress": "/S"},
                    )
                    self.assertEqual(str(i_doc["ReleaseDate"]), "2026-12-23")
                    self.assertEqual(i_doc["ManifestType"], "installer")
                    self.assertEqual(i_doc["ManifestVersion"], "1.6.0")

                    installers = i_doc["Installers"]
                    self.assertEqual(len(installers), 1)
                    self.assertEqual(installers[0]["Architecture"], "x64")
                    self.assertEqual(
                        installers[0]["InstallerUrl"],
                        f"https://github.com/PorticoMediaServer/portico/releases/download/v0.4.0/{asset}",
                    )
                    sha_val = installers[0]["InstallerSha256"]
                    self.assertRegex(sha_val, r"^[0-9A-F]{64}$")
                    self.assertEqual(sha_val, expected_sha)

    def test_committed_winget_reference_manifests(self):
        for pkg_id, leaf in (("Portico.Desktop", "Desktop"), ("Portico.Server", "Server")):
            base = ROOT / "packaging/winget/manifests/p/Portico" / leaf / "0.1.0"
            for suffix in (".yaml", ".locale.en-US.yaml", ".installer.yaml"):
                path = base / f"{pkg_id}{suffix}"
                self.assertTrue(path.is_file(), f"Missing committed template: {path}")
                if yaml is not None:
                    doc = yaml.safe_load(path.read_text(encoding="utf-8"))
                    self.assertEqual(doc["ManifestVersion"], "1.6.0")


class FlatpakGenerationTests(unittest.TestCase):
    def test_generate_flatpak_and_release_history_updates(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            sums = write_sample_checksums(tmp_path)
            out_dir = tmp_path / "flatpak"

            GEN.generate_flatpak(
                version="0.1.0",
                checksums_path=sums,
                output_dir=out_dir,
                release_date="2026-12-23",
            )
            # Second release should prepend 0.2.0 ahead of 0.1.0 without duplicating.
            GEN.generate_flatpak(
                version="0.2.0",
                checksums_path=sums,
                output_dir=out_dir,
                release_date="2027-01-15",
            )
            # Re-running 0.2.0 with a new date replaces 0.2.0 in place.
            GEN.generate_flatpak(
                version="0.2.0",
                checksums_path=sums,
                output_dir=out_dir,
                release_date="2027-01-16",
            )

            yml_path = out_dir / "tv.getportico.Desktop.yml"
            xml_path = out_dir / "tv.getportico.Desktop.metainfo.xml"
            desktop_path = out_dir / "tv.getportico.Desktop.desktop"

            if yaml is not None:
                manifest = yaml.safe_load(yml_path.read_text(encoding="utf-8"))
                self.assertEqual(manifest["app-id"], "tv.getportico.Desktop")
                self.assertEqual(manifest["runtime"], "org.gnome.Platform")
                self.assertEqual(manifest["command"], "portico-desktop")
                finish = set(manifest["finish-args"])
                for flag in (
                    "--socket=wayland",
                    "--socket=fallback-x11",
                    "--socket=pulseaudio",
                    "--filesystem=xdg-run/pipewire-0:ro",
                    "--share=network",
                    "--device=dri",
                    "--device=input",
                ):
                    self.assertIn(flag, finish)
                modules = {m["name"]: m for m in manifest["modules"]}
                self.assertIn("mpv", modules)
                self.assertIn("portico-desktop", modules)
                self.assertEqual(modules["portico-desktop"]["only-arches"], ["x86_64"])
                deb_src = modules["portico-desktop"]["sources"][0]
                self.assertEqual(
                    deb_src["url"],
                    "https://github.com/PorticoMediaServer/portico/releases/download/v0.2.0/portico-desktop-linux-x64.deb",
                )
                self.assertEqual(deb_src["sha256"], SHA_DESKTOP_DEB)

            root = ET.fromstring(xml_path.read_text(encoding="utf-8"))
            self.assertEqual(root.tag, "component")
            self.assertEqual(root.get("type"), "desktop-application")
            self.assertEqual(root.findtext("id"), "tv.getportico.Desktop")
            self.assertEqual(root.findtext("project_license"), "MIT")
            self.assertEqual(root.findtext("metadata_license"), "CC0-1.0")
            self.assertEqual(
                [el.text for el in root.findall("./categories/category")],
                ["AudioVideo", "Video", "Player"],
            )
            rating = root.find("content_rating")
            self.assertIsNotNone(rating)
            self.assertEqual(rating.get("type"), "oars-1.1")

            images = [el.text for el in root.findall("./screenshots/screenshot/image")]
            self.assertTrue(images)
            for img in images:
                self.assertTrue(img.startswith("https://getportico.tv/media/"), img)

            releases = [
                (el.get("version"), el.get("date"))
                for el in root.findall("./releases/release")
            ]
            self.assertEqual(releases, [("0.2.0", "2027-01-16"), ("0.1.0", "2026-12-23")])

            desktop_text = desktop_path.read_text(encoding="utf-8")
            self.assertIn("Exec=portico-desktop %U", desktop_text)
            self.assertIn("Icon=tv.getportico.Desktop", desktop_text)
            self.assertIn("Categories=AudioVideo;Video;Player;", desktop_text)

            appstreamcli = shutil.which("appstreamcli")
            if appstreamcli:
                proc = subprocess.run(
                    [appstreamcli, "validate", "--pedantic", "--no-net", str(xml_path)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, f"appstreamcli failed: {proc.stdout}\n{proc.stderr}")

            dfv = shutil.which("desktop-file-validate")
            if dfv:
                proc = subprocess.run(
                    [dfv, str(desktop_path)], capture_output=True, text=True, check=False
                )
                self.assertEqual(proc.returncode, 0, f"desktop-file-validate failed: {proc.stdout}\n{proc.stderr}")

    def test_committed_flatpak_files_validate(self):
        xml_path = ROOT / "packaging/flatpak/tv.getportico.Desktop.metainfo.xml"
        desktop_path = ROOT / "packaging/flatpak/tv.getportico.Desktop.desktop"
        ET.fromstring(xml_path.read_text(encoding="utf-8"))

        appstreamcli = shutil.which("appstreamcli")
        if appstreamcli:
            proc = subprocess.run(
                [appstreamcli, "validate", "--pedantic", "--no-net", str(xml_path)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"appstreamcli failed: {proc.stdout}\n{proc.stderr}")

        dfv = shutil.which("desktop-file-validate")
        if dfv:
            proc = subprocess.run(
                [dfv, str(desktop_path)], capture_output=True, text=True, check=False
            )
            self.assertEqual(proc.returncode, 0, f"desktop-file-validate failed: {proc.stdout}\n{proc.stderr}")


class UnraidStagingTests(unittest.TestCase):
    def test_stage_unraid_repository_tree(self):
        thread_url = "https://forums.unraid.net/topic/999999-support-portico-media-server/"
        profile_url = "https://forums.unraid.net/profile/12345-portico/"

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "unraid-templates"
            GEN.stage_unraid(
                output_dir=out_dir,
                forum_thread_url=thread_url,
                forum_profile_url=profile_url,
                template_date="2026-12-23",
            )

            self.assertEqual(
                (out_dir / "LICENSE").read_text(encoding="utf-8"),
                (ROOT / "LICENSE").read_text(encoding="utf-8"),
            )
            self.assertIn("MIT License", (out_dir / "LICENSE").read_text(encoding="utf-8"))
            self.assertTrue((out_dir / "README.md").is_file())
            self.assertIn(thread_url, (out_dir / "README.md").read_text(encoding="utf-8"))

            ca_profile = ET.fromstring((out_dir / "ca_profile.xml").read_text(encoding="utf-8"))
            self.assertEqual(ca_profile.tag, "Maintainer")
            self.assertEqual(ca_profile.findtext("Icon"), "https://getportico.tv/icon-512.png")
            self.assertEqual(ca_profile.findtext("WebPage"), "https://getportico.tv")
            self.assertEqual(ca_profile.findtext("Forum"), profile_url)
            self.assertTrue((ca_profile.findtext("Profile") or "").strip())

            tpl = ET.fromstring((out_dir / "templates/portico.xml").read_text(encoding="utf-8"))
            self.assertEqual(tpl.tag, "Container")
            self.assertEqual(tpl.get("version"), "2")
            self.assertEqual(tpl.findtext("Support"), thread_url)
            self.assertEqual(
                tpl.findtext("TemplateURL"),
                "https://raw.githubusercontent.com/PorticoMediaServer/unraid-templates/main/templates/portico.xml",
            )
            self.assertEqual(tpl.findtext("Date"), "2026-12-23")
            self.assertEqual(tpl.findtext("Privileged"), "false")
            configs = {c.get("Target"): c for c in tpl.findall("Config")}
            self.assertIn("/config", configs)
            self.assertIn("/transcode", configs)
            self.assertIn("/dev/dri", configs)

    def test_unraid_publishing_doc_uses_mit_license(self):
        publishing = (ROOT / "packaging/unraid/PUBLISHING.md").read_text(encoding="utf-8")
        self.assertIn("MIT", publishing)
        self.assertNotIn("GPL-3.0", publishing)


class TrueNASStagingTests(unittest.TestCase):
    def test_stage_truenas_pins_digest_and_updates_app_yaml(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "ix-dev" / "community" / "portico"
            GEN.stage_truenas(
                output_dir=out_dir,
                version="0.2.1",
                digest=CONTAINER_DIGEST,
                catalog_version="1.0.2",
                lib_version="2.4.0",
            )

            self.assertTrue((out_dir / "templates/docker-compose.yaml").is_file())
            self.assertTrue((out_dir / "questions.yaml").is_file())
            self.assertTrue((out_dir / "item.yaml").is_file())
            self.assertTrue((out_dir / "README.md").is_file())

            ix_text = (out_dir / "ix_values.yaml").read_text(encoding="utf-8")
            app_text = (out_dir / "app.yaml").read_text(encoding="utf-8")
            self.assertIn(f'tag: "0.2.1@{CONTAINER_DIGEST}"', ix_text)

            if yaml is not None:
                ix_values = yaml.safe_load(ix_text)
                app_yaml = yaml.safe_load(app_text)

                self.assertEqual(
                    ix_values["images"]["image"]["repository"],
                    "ghcr.io/porticomediaserver/portico-server",
                )
                self.assertEqual(
                    ix_values["images"]["image"]["tag"],
                    f"0.2.1@{CONTAINER_DIGEST}",
                )
                self.assertIn("container_utils_image", ix_values["images"])
                self.assertIn("@sha256:", ix_values["images"]["container_utils_image"]["tag"])

                self.assertEqual(app_yaml["app_version"], "0.2.1")
                self.assertEqual(app_yaml["version"], "1.0.2")
                self.assertEqual(app_yaml["lib_version"], "2.4.0")
                self.assertEqual(app_yaml["lib_version_hash"], "")

    def test_stage_truenas_preserves_lib_hash_when_lib_version_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "portico"
            GEN.stage_truenas(
                output_dir=out_dir,
                version="0.1.0",
                digest=CONTAINER_DIGEST,
            )
            if yaml is not None:
                source_app = yaml.safe_load(
                    (ROOT / "packaging/truenas/truenas-apps/app.yaml").read_text(encoding="utf-8")
                )
                staged_app = yaml.safe_load((out_dir / "app.yaml").read_text(encoding="utf-8"))
                self.assertEqual(staged_app["lib_version_hash"], source_app["lib_version_hash"])
                self.assertEqual(staged_app["version"], source_app["version"])


class CliAndErrorHandlingTests(unittest.TestCase):
    def test_all_subcommand_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            sums = write_sample_checksums(tmp_path)
            out_dir = tmp_path / "dist-manifests"

            proc = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "all",
                    "--version",
                    "0.3.0",
                    "--checksums",
                    str(sums),
                    "--release-date",
                    "2026-12-23",
                    "--output-dir",
                    str(out_dir),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue((out_dir / "homebrew/Casks/portico.rb").is_file())
            self.assertTrue((out_dir / "homebrew/Casks/portico-server.rb").is_file())
            self.assertTrue(
                (out_dir / "winget/manifests/p/Portico/Desktop/0.3.0/Portico.Desktop.installer.yaml").is_file()
            )
            self.assertTrue(
                (out_dir / "winget/manifests/p/Portico/Server/0.3.0/Portico.Server.installer.yaml").is_file()
            )
            self.assertTrue((out_dir / "flatpak/tv.getportico.Desktop.yml").is_file())
            self.assertTrue((out_dir / "flatpak/tv.getportico.Desktop.metainfo.xml").is_file())
            self.assertTrue((out_dir / "flatpak/tv.getportico.Desktop.desktop").is_file())

    def test_missing_asset_in_checksums_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            sums = write_sample_checksums(tmp_path, omit={GEN.ASSET_SERVER_WINDOWS})
            with self.assertRaisesRegex(GEN.ManifestError, GEN.ASSET_SERVER_WINDOWS):
                GEN.generate_winget(
                    version="0.1.0", checksums_path=sums, output_dir=tmp_path / "winget"
                )

            sums_no_mac = write_sample_checksums(tmp_path, omit={GEN.ASSET_DESKTOP_MACOS})
            with self.assertRaisesRegex(GEN.ManifestError, GEN.ASSET_DESKTOP_MACOS):
                GEN.generate_homebrew(
                    version="0.1.0", checksums_path=sums_no_mac, output_dir=tmp_path / "brew"
                )

            sums_no_deb = write_sample_checksums(tmp_path, omit={GEN.ASSET_DESKTOP_LINUX_DEB})
            with self.assertRaisesRegex(GEN.ManifestError, GEN.ASSET_DESKTOP_LINUX_DEB):
                GEN.generate_flatpak(
                    version="0.1.0", checksums_path=sums_no_deb, output_dir=tmp_path / "fp"
                )

    def test_malformed_and_conflicting_checksums_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bad = tmp_path / "BAD_SHA256SUMS"
            bad.write_text("not-a-valid-sha  Portico-Desktop-macOS-arm64.dmg\n", encoding="utf-8")
            with self.assertRaisesRegex(GEN.ManifestError, "malformed SHA256SUMS"):
                GEN.parse_sha256sums(bad)

            short = tmp_path / "SHORT_SHA256SUMS"
            short.write_text(("a" * 63) + "  Portico-Desktop-macOS-arm64.dmg\n", encoding="utf-8")
            with self.assertRaisesRegex(GEN.ManifestError, "malformed SHA256SUMS"):
                GEN.parse_sha256sums(short)

            conflict = tmp_path / "CONFLICT_SHA256SUMS"
            conflict.write_text(
                f"{'a' * 64}  {GEN.ASSET_DESKTOP_MACOS}\n{'b' * 64}  ./{GEN.ASSET_DESKTOP_MACOS}\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(GEN.ManifestError, "conflicting SHA-256"):
                GEN.parse_sha256sums(conflict)

            empty = tmp_path / "EMPTY_SHA256SUMS"
            empty.write_text("# comment only\n\n", encoding="utf-8")
            with self.assertRaisesRegex(GEN.ManifestError, "contains no entries"):
                GEN.parse_sha256sums(empty)

            with self.assertRaisesRegex(GEN.ManifestError, "not found"):
                GEN.parse_sha256sums(tmp_path / "DOES_NOT_EXIST")

    def test_invalid_inputs_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            sums = write_sample_checksums(tmp_path)

            for bad_ver in ("v0.1.0", "0.0.0", "0.0.4", "1.2", "latest"):
                with self.assertRaises(GEN.ManifestError):
                    GEN.generate_homebrew(
                        version=bad_ver, checksums_path=sums, output_dir=tmp_path / "brew"
                    )

            with self.assertRaisesRegex(GEN.ManifestError, "ISO date"):
                GEN.generate_winget(
                    version="0.1.0",
                    checksums_path=sums,
                    output_dir=tmp_path / "winget",
                    release_date="12-23-2026",
                )

            with self.assertRaisesRegex(GEN.ManifestError, "forums.unraid.net"):
                GEN.stage_unraid(
                    output_dir=tmp_path / "unraid",
                    forum_thread_url="https://github.com/PorticoMediaServer/portico/issues",
                    forum_profile_url="https://forums.unraid.net/profile/1-portico/",
                )

            for bad_digest in ("sha256:1234", "md5:" + "0" * 32, "sha256:" + "A" * 64):
                with self.assertRaisesRegex(GEN.ManifestError, "OCI digest"):
                    GEN.stage_truenas(
                        output_dir=tmp_path / "truenas",
                        version="0.1.0",
                        digest=bad_digest,
                    )

            with self.assertRaisesRegex(GEN.ManifestError, "in place"):
                GEN.stage_truenas(
                    output_dir=ROOT / "packaging/truenas/truenas-apps",
                    version="0.1.0",
                    digest=CONTAINER_DIGEST,
                )


if __name__ == "__main__":
    unittest.main()
