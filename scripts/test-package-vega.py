#!/usr/bin/env python3
"""Unit tests for scripts/package-vega.py."""
from __future__ import annotations

import json
import os
import pathlib
import runpy
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
PACKAGER = runpy.run_path(str(ROOT / 'scripts' / 'package-vega.py'))


def make_minimal_png(width: int, height: int) -> bytes:
    """Create a minimal valid PNG header + IHDR + IEND for dimension testing."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', crc)

    ihdr = struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IEND', b'')


class VersionBuildAndArchTests(unittest.TestCase):
    def test_parse_version_accepts_semver_and_rejects_bad_inputs(self):
        self.assertEqual(PACKAGER['parse_version']('0.1.0'), (0, 1, 0))
        self.assertEqual(PACKAGER['parse_version']('0.0.0'), (0, 0, 0))
        self.assertEqual(PACKAGER['parse_version']('0.0.5'), (0, 0, 5))
        self.assertEqual(PACKAGER['parse_version']('0.1.0-beta.1'), (0, 1, 0))
        self.assertEqual(PACKAGER['parse_version']('1.2.3-rc.12'), (1, 2, 3))
        for bad in (
            'v0.1.0', '0.1', '0.01.0', '0.0.0-dev', '0.0.1-beta.1',
            '0.1.0-', '0.1.0-beta.01', '0.1.0+build.1', '',
        ):
            with self.assertRaises(PACKAGER['PackageError'], msg=bad):
                PACKAGER['parse_version'](bad)

    def test_validate_build_bounds(self):
        self.assertEqual(PACKAGER['validate_build'](1), 1)
        self.assertEqual(PACKAGER['validate_build'](5900), 5900)
        for bad in (0, -1, 2_100_000_001, True, '5'):
            with self.assertRaises(PACKAGER['PackageError'], msg=repr(bad)):
                PACKAGER['validate_build'](bad)

    def test_parse_architectures(self):
        self.assertEqual(PACKAGER['parse_architectures']('armv7'), ['armv7'])
        self.assertEqual(PACKAGER['parse_architectures']('armv7,aarch64'), ['armv7', 'aarch64'])
        self.assertEqual(PACKAGER['parse_architectures']('armv7, armv7, aarch64'), ['armv7', 'aarch64'])
        self.assertEqual(PACKAGER['parse_architectures']('all'), ['armv7', 'aarch64', 'x86_64'])
        for bad in ('', '   ', 'mips', 'armv7,arm64'):
            with self.assertRaises(PACKAGER['PackageError'], msg=bad):
                PACKAGER['parse_architectures'](bad)

    def test_stamp_manifest_and_package_json_only_change_version(self):
        orig_manifest = (ROOT / 'apps' / 'vega' / 'manifest.toml').read_text(encoding='utf-8')
        stamped_manifest = PACKAGER['stamp_manifest_text'](orig_manifest, '0.1.0')
        self.assertIn('[package]\ntitle = "Portico"\nversion = "0.1.0"\n', stamped_manifest)
        self.assertIn('[os.version]\nmin = "1.2"\ntarget = "1.2"\n', stamped_manifest)
        self.assertEqual(stamped_manifest.count('version'), orig_manifest.count('version'))

        orig_pkg = (ROOT / 'apps' / 'vega' / 'package.json').read_text(encoding='utf-8')
        stamped_pkg = PACKAGER['stamp_package_json_text'](orig_pkg, '0.2.0-rc.1')
        parsed = json.loads(stamped_pkg)
        self.assertEqual(parsed['version'], '0.2.0-rc.1')
        expected = json.loads(orig_pkg)
        expected['version'] = '0.2.0-rc.1'
        self.assertEqual(parsed, expected)


class SourceValidationTests(unittest.TestCase):
    def copy_vega_fixture(self) -> pathlib.Path:
        tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        dst = tmp / 'vega'
        shutil.copytree(
            ROOT / 'apps' / 'vega',
            dst,
            ignore=shutil.ignore_patterns('node_modules', 'build', 'dist', '*.log'),
        )
        return dst

    def test_real_source_tree_verifies_cleanly(self):
        result = PACKAGER['verify_source'](version='0.1.0', build=5900)
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['manifest']['package_id'], 'tv.getportico.vega')
        self.assertEqual(result['manifest']['icon'], '@image/icon.png')
        self.assertEqual(result['manifest']['icon_size'], [512, 512])
        self.assertFalse(result['app']['debugConsole'])
        self.assertGreaterEqual(result['overrides_verified'], 10)
        self.assertEqual(len(result['fonts']), 5)
        self.assertGreater(result['licences']['components'], 40)

    def test_cli_verify_json_succeeds(self):
        proc = subprocess.run(
            [sys.executable, str(ROOT / 'scripts' / 'package-vega.py'), 'verify', '--version', '0.1.0', '--build', '5900', '--json'],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload['status'], 'ok')
        self.assertEqual(payload['version'], '0.1.0')
        self.assertEqual(payload['build'], 5900)

    def test_rejects_debug_console_or_debug_sink_or_hosted_url(self):
        for mutator_name, mutation in (
            ('debugConsole=true', {'debugConsole': True}),
            ('debugConsole=errors', {'debugConsole': 'errors'}),
            ('debugSink set', {'debugSink': 'http://10.0.2.2:5799'}),
            ('hostedUrl override', {'hostedUrl': 'https://staging.example.invalid'}),
        ):
            with self.subTest(mutator_name):
                dst = self.copy_vega_fixture()
                app_json = dst / 'app.json'
                data = json.loads(app_json.read_text(encoding='utf-8'))
                data['portico'].update(mutation)
                app_json.write_text(json.dumps(data, indent=2) + '\n', encoding='utf-8')
                with self.assertRaises(PACKAGER['PackageError']):
                    PACKAGER['validate_app_json'](dst)

    def test_rejects_missing_or_wrong_size_icon(self):
        dst = self.copy_vega_fixture()
        (dst / 'assets' / 'image' / 'icon.png').write_bytes(make_minimal_png(256, 256))
        with self.assertRaises(PACKAGER['PackageError']) as ctx:
            PACKAGER['validate_manifest'](dst)
        self.assertIn('512x512', str(ctx.exception))

        dst2 = self.copy_vega_fixture()
        manifest = dst2 / 'manifest.toml'
        manifest.write_text(manifest.read_text(encoding='utf-8').replace('icon = "@image/icon.png"\n', ''), encoding='utf-8')
        with self.assertRaises(PACKAGER['PackageError']) as ctx2:
            PACKAGER['validate_manifest'](dst2)
        self.assertIn('icon', str(ctx2.exception))

    def test_rejects_missing_main_category_and_non_placeholder_source_version(self):
        dst = self.copy_vega_fixture()
        manifest = dst / 'manifest.toml'
        manifest.write_text(manifest.read_text(encoding='utf-8').replace('"com.amazon.category.main", ', ''), encoding='utf-8')
        with self.assertRaises(PACKAGER['PackageError']) as ctx:
            PACKAGER['validate_manifest'](dst)
        self.assertIn('com.amazon.category.main', str(ctx.exception))

        dst2 = self.copy_vega_fixture()
        manifest2 = dst2 / 'manifest.toml'
        manifest2.write_text(PACKAGER['stamp_manifest_text'](manifest2.read_text(encoding='utf-8'), '0.1.0'), encoding='utf-8')
        with self.assertRaises(PACKAGER['PackageError']):
            PACKAGER['validate_manifest'](dst2, require_placeholder_version=True)
        # Allowed when explicitly opted in (e.g. stamped staging copy).
        info = PACKAGER['validate_manifest'](dst2, require_placeholder_version=False)
        self.assertEqual(info['manifest_version'], '0.1.0')

    def test_rejects_orphaned_override(self):
        dst = self.copy_vega_fixture()
        orphan = dst / 'src' / 'overrides' / 'native-next' / 'screens' / 'nonexistent' / 'Orphan.tsx'
        orphan.parent.mkdir(parents=True, exist_ok=True)
        orphan.write_text('export const orphan = true;\n', encoding='utf-8')
        with self.assertRaises(PACKAGER['PackageError']) as ctx:
            PACKAGER['validate_overrides'](dst, ROOT / 'apps' / 'native', ROOT / 'packages')
        self.assertIn('orphaned Vega override', str(ctx.exception))

    def test_sdk_env_stamps_portico_build_id_without_overriding_explicit_env(self):
        original = os.environ.get('PORTICO_BUILD_ID')
        try:
            os.environ.pop('PORTICO_BUILD_ID', None)
            stamped = PACKAGER['sdk_env'](6001)
            self.assertEqual(stamped['PORTICO_BUILD_ID'], '6001')

            os.environ['PORTICO_BUILD_ID'] = 'custom-9999'
            preserved = PACKAGER['sdk_env'](6001)
            self.assertEqual(preserved['PORTICO_BUILD_ID'], 'custom-9999')
        finally:
            if original is None:
                os.environ.pop('PORTICO_BUILD_ID', None)
            else:
                os.environ['PORTICO_BUILD_ID'] = original

    def test_vega_babel_config_stamps_portico_build_id(self):
        script = (
            "const cfg = require('./apps/vega/babel.config.js');"
            "const plugin = cfg.plugins.find(p => typeof p === 'function');"
            "if (!plugin) process.exit(2);"
            "let replaced = null;"
            "const visitor = plugin({types: {stringLiteral: v => ({type: 'StringLiteral', value: v})}}).visitor;"
            "visitor.Identifier({node: {name: '__PORTICO_BUILD_ID__'}, isReferencedIdentifier: () => true, replaceWith: n => { replaced = n.value; }});"
            "process.stdout.write(String(replaced));"
        )
        env = dict(os.environ, PORTICO_BUILD_ID='6001')
        proc = subprocess.run(['node', '-e', script], cwd=str(ROOT), env=env, capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertEqual(proc.stdout, '6001')

    def test_rejects_drifted_licence_inventory(self):
        dst = self.copy_vega_fixture()
        lic = dst / 'src' / 'licences' / 'vega.json'
        data = json.loads(lic.read_text(encoding='utf-8'))
        data['inputs']['LICENSE'] = '0' * 64
        lic.write_text(json.dumps(data, indent=2) + '\n', encoding='utf-8')
        with self.assertRaises(PACKAGER['PackageError']) as ctx:
            PACKAGER['validate_licences'](dst, ROOT)
        self.assertIn('drifted', str(ctx.exception))


if __name__ == '__main__':
    unittest.main()
