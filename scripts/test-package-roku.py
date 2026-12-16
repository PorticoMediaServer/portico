#!/usr/bin/env python3
"""Unit tests for scripts/package-roku.py and apps/roku/tools/sign-pkg.py."""
from __future__ import annotations

import hashlib
import pathlib
import runpy
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
import zlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
PACKAGER = runpy.run_path(str(ROOT / 'scripts' / 'package-roku.py'))
SIGNER = runpy.run_path(str(ROOT / 'apps' / 'roku' / 'tools' / 'sign-pkg.py'))


def make_minimal_png(width: int, height: int) -> bytes:
    """Create a minimal valid PNG header + IHDR + IEND for dimension testing."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', crc)

    ihdr = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IEND', b'')


def make_minimal_jpeg(width: int, height: int) -> bytes:
    """Create a minimal JPEG SOI + APP0 + SOF0 + EOI byte stream for dimension testing."""
    app0 = b'\xff\xe0' + struct.pack('>H', 16) + b'JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00'
    sof0_payload = struct.pack('>BHHB', 8, height, width, 1) + b'\x01\x11\x00'
    sof0 = b'\xff\xc0' + struct.pack('>H', len(sof0_payload) + 2) + sof0_payload
    return b'\xff\xd8' + app0 + sof0 + b'\xff\xd9'


class VersionAndManifestTests(unittest.TestCase):
    def test_parse_version_accepts_semver_and_rejects_bad_inputs(self):
        self.assertEqual(PACKAGER['parse_version']('0.1.0'), (0, 1, 0))
        self.assertEqual(PACKAGER['parse_version']('0.0.0'), (0, 0, 0))
        self.assertEqual(PACKAGER['parse_version']('1.23.45'), (1, 23, 45))
        self.assertEqual(PACKAGER['parse_version']('0.1.0-beta.1'), (0, 1, 0))
        self.assertEqual(PACKAGER['parse_version']('0.1.0-rc.12'), (0, 1, 0))
        self.assertEqual(PACKAGER['parse_version']('1.23.45-alpha.0'), (1, 23, 45))
        self.assertEqual(PACKAGER['parse_version']('2.0.0-beta-1.rc'), (2, 0, 0))
        for bad in (
            'v0.1.0', '0.1', '0.01.0', '0.1.0-', '0.1.0-beta.01', '0.1.0-beta..1',
            '0.1.0+build.1', '-1.0.0', '', '1.2.3.4',
        ):
            with self.assertRaises(PACKAGER['PackageError'], msg=bad):
                PACKAGER['parse_version'](bad)

    def test_validate_build_bounds(self):
        self.assertEqual(PACKAGER['validate_build'](1), 1)
        self.assertEqual(PACKAGER['validate_build'](5801), 5801)
        for bad in (0, -1, 2_100_000_001, True, '5'):
            with self.assertRaises(PACKAGER['PackageError'], msg=repr(bad)):
                PACKAGER['validate_build'](bad)

    def test_stamp_manifest_updates_only_version_fields(self):
        original = (ROOT / 'apps' / 'roku' / 'manifest').read_text(encoding='utf-8')
        stamped, fields = PACKAGER['stamp_manifest'](original, version='0.1.0', build=5801)
        self.assertEqual(fields['major_version'], '0')
        self.assertEqual(fields['minor_version'], '1')
        self.assertEqual(fields['build_version'], '5801')
        self.assertEqual(fields['title'], 'Portico')
        self.assertEqual(fields['supports_input_launch'], '1')
        self.assertTrue(stamped.endswith('\n'))
        self.assertNotIn('\r', stamped)
        # Source file on disk remains untouched.
        self.assertEqual((ROOT / 'apps' / 'roku' / 'manifest').read_text(encoding='utf-8'), original)

    def test_prerelease_version_stamps_core_major_minor_and_packages_cleanly(self):
        original = (ROOT / 'apps' / 'roku' / 'manifest').read_text(encoding='utf-8')
        stamped, fields = PACKAGER['stamp_manifest'](original, version='0.1.0-beta.1', build=5801)
        self.assertEqual(fields['major_version'], '0')
        self.assertEqual(fields['minor_version'], '1')
        self.assertEqual(fields['build_version'], '5801')
        self.assertIn('major_version=0\n', stamped)
        self.assertIn('minor_version=1\n', stamped)
        self.assertIn('build_version=5801\n', stamped)

        tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        out = tmp / 'portico-roku-prerelease.zip'
        res = PACKAGER['build_package']('0.1.0-beta.1', 5801, out)
        self.assertEqual(res['version'], '0.1.0-beta.1')
        self.assertEqual(res['manifest_version'], '0.1.5801')
        with zipfile.ZipFile(out, 'r') as zf:
            manifest_text = zf.read('manifest').decode('utf-8')
            self.assertIn('major_version=0\n', manifest_text)
            self.assertIn('minor_version=1\n', manifest_text)
            self.assertIn('build_version=5801\n', manifest_text)

    def test_stamp_manifest_rejects_duplicate_keys(self):
        bad = 'title=Portico\nmajor_version=1\nminor_version=0\nbuild_version=1\ntitle=Dup\n'
        with self.assertRaises(PACKAGER['PackageError']):
            PACKAGER['stamp_manifest'](bad, version='0.1.0', build=10)

    def test_image_dimensions_parses_png_and_jpeg(self):
        self.assertEqual(PACKAGER['image_dimensions'](make_minimal_png(540, 405), 'icon'), ('PNG', 540, 405))
        self.assertEqual(PACKAGER['image_dimensions'](make_minimal_jpeg(1920, 1080), 'splash'), ('JPEG', 1920, 1080))
        with self.assertRaises(PACKAGER['PackageError']):
            PACKAGER['image_dimensions'](b'GIF89a...', 'gif')


class PackageBuildTests(unittest.TestCase):
    def copy_roku_tree(self) -> pathlib.Path:
        tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        dst = tmp / 'roku'
        shutil.copytree(ROOT / 'apps' / 'roku', dst)
        return dst

    def test_real_app_packages_cleanly_deterministically_and_excludes_dev_files(self):
        tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        out1 = tmp / 'portico-1.zip'
        out2 = tmp / 'portico-2.zip'
        sha_file = tmp / 'portico-1.zip.sha256'
        source_manifest_before = (ROOT / 'apps' / 'roku' / 'manifest').read_text(encoding='utf-8')

        res1 = PACKAGER['build_package']('0.1.0', 5801, out1, sha256_file=sha_file)
        res2 = PACKAGER['build_package']('0.1.0', 5801, out2)

        # Deterministic byte-for-byte output and SHA-256.
        self.assertEqual(res1['sha256'], res2['sha256'])
        self.assertEqual(out1.read_bytes(), out2.read_bytes())
        self.assertEqual(res1['manifest_version'], '0.1.5801')
        self.assertEqual(
            sha_file.read_text(encoding='utf-8'),
            f"{res1['sha256']}  {out1.name}\n",
        )
        # Source apps/roku/manifest must not be dirtied.
        self.assertEqual((ROOT / 'apps' / 'roku' / 'manifest').read_text(encoding='utf-8'), source_manifest_before)

        with zipfile.ZipFile(out1, 'r') as zf:
            names = zf.namelist()
            self.assertEqual(names, sorted(names), 'zip entries must be lexicographically sorted')
            self.assertIn('manifest', names)
            self.assertIn('source/main.brs', names)
            self.assertIn('components/MainScene.xml', names)
            self.assertIn('components/MainScene.brs', names)
            self.assertIn('images/channel-icon-fhd.png', names)
            self.assertIn('images/channel-icon-hd.png', names)
            self.assertIn('images/splash-fhd.jpg', names)
            self.assertIn('images/splash-hd.jpg', names)
            # Dev-only exclusions.
            self.assertNotIn('components/screens/KitScreen.brs', names)
            self.assertNotIn('components/screens/KitScreen.xml', names)
            self.assertNotIn('README.md', names)
            self.assertFalse(any(n.startswith('tools/') for n in names))
            self.assertFalse(any(n.startswith('tests/') for n in names))
            # Fixed timestamps and stamped manifest contents.
            for info in zf.infolist():
                self.assertEqual(info.date_time, (1980, 1, 1, 0, 0, 0))
            manifest_text = zf.read('manifest').decode('utf-8')
            self.assertIn('major_version=0\n', manifest_text)
            self.assertIn('minor_version=1\n', manifest_text)
            self.assertIn('build_version=5801\n', manifest_text)

    def test_excludes_dotfiles_and_junk_inside_included_dirs(self):
        src = self.copy_roku_tree()
        (src / 'images' / '.DS_Store').write_bytes(b'junk')
        (src / 'source' / 'scratch.tmp').write_text('tmp', encoding='utf-8')
        out = src.parent / 'out.zip'
        PACKAGER['build_package']('0.1.0', 42, out, source_dir=src)
        with zipfile.ZipFile(out, 'r') as zf:
            names = set(zf.namelist())
        self.assertNotIn('images/.DS_Store', names)
        self.assertNotIn('source/scratch.tmp', names)

    def test_rejects_wrong_artwork_dimensions(self):
        src = self.copy_roku_tree()
        (src / 'images' / 'channel-icon-hd.png').write_bytes(make_minimal_png(300, 200))
        out = src.parent / 'bad-icon.zip'
        with self.assertRaises(PACKAGER['PackageError']) as ctx:
            PACKAGER['build_package']('0.1.0', 42, out, source_dir=src)
        self.assertIn('290x218', str(ctx.exception))
        self.assertFalse(out.exists())

    def test_rejects_missing_splash_asset(self):
        src = self.copy_roku_tree()
        (src / 'images' / 'splash-hd.jpg').unlink()
        out = src.parent / 'missing-splash.zip'
        with self.assertRaises(PACKAGER['PackageError']) as ctx:
            PACKAGER['build_package']('0.1.0', 42, out, source_dir=src)
        self.assertIn('splash_screen_hd', str(ctx.exception))
        self.assertFalse(out.exists())

    def test_rejects_missing_supports_input_launch(self):
        src = self.copy_roku_tree()
        manifest = (src / 'manifest').read_text(encoding='utf-8').replace('supports_input_launch=1', 'supports_input_launch=0')
        (src / 'manifest').write_text(manifest, encoding='utf-8')
        out = src.parent / 'bad-manifest.zip'
        with self.assertRaises(PACKAGER['PackageError']) as ctx:
            PACKAGER['build_package']('0.1.0', 42, out, source_dir=src)
        self.assertIn('supports_input_launch', str(ctx.exception))

    def test_cli_invocation_json_output(self):
        tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        out = tmp / 'cli.zip'
        proc = subprocess.run(
            [sys.executable, str(ROOT / 'scripts' / 'package-roku.py'), '--version', '0.1.0', '--build', '123', '--output', str(out), '--json'],
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertIn('"manifest_version": "0.1.123"', proc.stdout)
        self.assertEqual(hashlib.sha256(out.read_bytes()).hexdigest(), __import__('json').loads(proc.stdout)['sha256'])


class SignPkgHelperTests(unittest.TestCase):
    def test_normalize_host(self):
        self.assertEqual(SIGNER['normalize_host']('192.168.1.50'), '192.168.1.50')
        self.assertEqual(SIGNER['normalize_host']('http://192.168.1.50/'), '192.168.1.50')
        for bad in ('', 'https://192.168.1.50', '192.168.1.50/plugin_install', '192.168.1.50?x=1'):
            with self.assertRaises(SIGNER['SignError'], msg=bad):
                SIGNER['normalize_host'](bad)

    def test_parse_install_package_and_rekey_responses(self):
        self.assertEqual(SIGNER['parse_install_result']('<font color="red">Install Success.</font>'), 'Install Success')
        self.assertIn('Identical', SIGNER['parse_install_result']('Application Received: Identical to previous version'))
        with self.assertRaises(SIGNER['SignError']):
            SIGNER['parse_install_result']('<font color="red">Install Failure: No manifest.</font>')

        self.assertEqual(
            SIGNER['parse_package_result']('<a href="pkgs/portico_0.1.5801.pkg">portico_0.1.5801.pkg</a>'),
            'pkgs/portico_0.1.5801.pkg',
        )
        with self.assertRaises(SIGNER['SignError']):
            SIGNER['parse_package_result']('<font color="red">Package Failure: Invalid Password.</font>')

        self.assertIn(
            'abcdef0123456789',
            SIGNER['parse_rekey_result']('Success. Dev ID: abcdef0123456789'),
        )
        with self.assertRaises(SIGNER['SignError']):
            SIGNER['parse_rekey_result']('<font color="red">Failure: Invalid signing password</font>')

    def test_verify_signed_pkg_rejects_html_and_tiny_files(self):
        valid_pkg = b'\x02\x1b\xb6\x05' + (b'\x00\xff' * 1024)
        self.assertEqual(SIGNER['verify_signed_pkg'](valid_pkg), hashlib.sha256(valid_pkg).hexdigest())
        with self.assertRaises(SIGNER['SignError']):
            SIGNER['verify_signed_pkg'](b'short')
        with self.assertRaises(SIGNER['SignError']):
            SIGNER['verify_signed_pkg'](b'<!DOCTYPE html><html><body>Error</body></html>' + b' ' * 2048)

    def test_validate_release_zip_blocks_kit_screen(self):
        tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        clean_zip = tmp / 'clean.zip'
        PACKAGER['build_package']('0.1.0', 77, clean_zip)
        manifest = SIGNER['validate_release_zip'](clean_zip)
        self.assertEqual(manifest['build_version'], '77')

        dirty_zip = tmp / 'dirty.zip'
        with zipfile.ZipFile(dirty_zip, 'w') as zf:
            zf.writestr('manifest', 'title=Portico\nmajor_version=0\nminor_version=1\nbuild_version=77\n')
            zf.writestr('components/screens/KitScreen.brs', 'sub init()\nend sub\n')
        with self.assertRaises(SIGNER['SignError']):
            SIGNER['validate_release_zip'](dirty_zip)

    def test_encode_multipart_contains_fields_and_file(self):
        body, ctype = SIGNER['encode_multipart'](
            [('mysubmit', 'Package'), ('app_name', 'Portico 0.1.5801')],
            [('archive', 'app.zip', b'PK\x03\x04test', 'application/zip')],
            boundary='TESTBOUNDARY',
        )
        self.assertEqual(ctype, 'multipart/form-data; boundary=TESTBOUNDARY')
        self.assertIn(b'name="mysubmit"\r\n\r\nPackage\r\n', body)
        self.assertIn(b'name="archive"; filename="app.zip"\r\nContent-Type: application/zip\r\n\r\nPK\x03\x04test\r\n', body)
        self.assertTrue(body.endswith(b'--TESTBOUNDARY--\r\n'))


if __name__ == '__main__':
    unittest.main()
