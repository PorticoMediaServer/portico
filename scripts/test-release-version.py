#!/usr/bin/env python3
"""The release version and build number (scripts/release-version.py)."""
import io
import json
import pathlib
import runpy
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout

ROOT = pathlib.Path(__file__).resolve().parent.parent
RV = runpy.run_path(str(ROOT / 'scripts/release-version.py'))


class Version(unittest.TestCase):
    def test_accepts_semver_releases_prereleases_and_internal_builds(self):
        for good in (
            '0.0.0', '0.0.1', '0.0.12',
            '0.1.0', '0.1.1', '1.0.0', '2.10.3',
            '0.1.0-alpha.1', '0.1.0-beta.1', '0.1.0-nightly.1', '0.1.0-rc.1', '1.0.0-rc.12',
        ):
            self.assertEqual(RV['check_version'](good, []), good)
        for bad in (
            '0.0.01', '0.1.01', 'v0.0.1', 'v0.1.0', '0.0', '0.1', '',
            '0.0.0-dev', '0.0.1-beta.1', '0.1.0-', '0.1.0-beta.01',
            '0.1.0-beta..1', '0.1.0+build.1',
        ):
            with self.assertRaises(SystemExit, msg=bad):
                RV['check_version'](bad, [])

    def test_sealed_and_prerelease_classification(self):
        for unsealed in ('0.0.0', '0.0.1', '0.0.99'):
            self.assertFalse(RV['is_sealed'](unsealed), unsealed)
            self.assertFalse(RV['is_prerelease'](unsealed), unsealed)
        for sealed in ('0.1.0', '0.1.1', '1.0.0'):
            self.assertTrue(RV['is_sealed'](sealed), sealed)
            self.assertFalse(RV['is_prerelease'](sealed), sealed)
        for pre in ('0.1.0-nightly.1', '0.1.0-beta.1', '0.1.0-rc.1', '1.0.0-alpha.2'):
            self.assertTrue(RV['is_sealed'](pre), pre)
            self.assertTrue(RV['is_prerelease'](pre), pre)
        self.assertEqual(RV['release_channel']('0.1.0'), 'stable')
        self.assertEqual(RV['release_channel']('0.1.0-nightly.1'), 'nightly')
        self.assertEqual(RV['release_channel']('0.1.0-beta.1'), 'beta')
        self.assertEqual(RV['release_channel']('0.1.0-rc.1'), 'beta')

    def test_higher_than_every_existing_release_tag(self):
        existing = ['v0.0.1', 'v0.0.3-rc.1', 'apikit/v0.1.1', 'ffmpeg-8.1.3-jellyfin-portico.3', 'sonic-1.20.1-mtt-1']
        with self.assertRaises(SystemExit):
            RV['check_version']('0.0.1', existing)
        # SemVer 2.0.0: 0.0.3 > 0.0.3-rc.1, and 0.1.0 > 0.0.3-rc.1
        self.assertEqual(RV['check_version']('0.0.3', existing), '0.0.3')
        self.assertEqual(RV['check_version']('0.0.4', existing), '0.0.4')
        self.assertEqual(RV['check_version']('0.1.0-beta.1', existing), '0.1.0-beta.1')
        self.assertEqual(RV['check_version']('0.1.0', existing), '0.1.0')
        # Prerelease monotonicity: beta.1 < beta.2 < beta.10 < rc.1 < release
        self.assertEqual(RV['check_version']('0.1.0-beta.2', ['v0.1.0-beta.1']), '0.1.0-beta.2')
        self.assertEqual(RV['check_version']('0.1.0-beta.10', ['v0.1.0-beta.2']), '0.1.0-beta.10')
        self.assertEqual(RV['check_version']('0.1.0-rc.1', ['v0.1.0-beta.10']), '0.1.0-rc.1')
        self.assertEqual(RV['check_version']('0.1.0', ['v0.1.0-rc.1']), '0.1.0')
        for rejected in ('0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-rc.1'):
            with self.assertRaises(SystemExit, msg=rejected):
                RV['check_version'](rejected, ['v0.1.0-rc.1'])
        for rejected in ('0.1.0-rc.2', '0.1.0'):
            with self.assertRaises(SystemExit, msg=rejected):
                RV['check_version'](rejected, ['v0.1.0'])
        with self.assertRaises(SystemExit):
            RV['check_version']('0.1.0', ['v0.1.0+meta.1'])
        self.assertEqual(RV['check_version']('0.1.1', ['v0.1.0']), '0.1.1')
        # Other products' and toolchains' tags never count as Portico releases.
        self.assertEqual(RV['check_version']('0.0.1', ['apikit/v0.1.1', 'ffmpeg-8.1.3-jellyfin-portico.3']), '0.0.1')


class BuildNumber(unittest.TestCase):
    def repo(self):
        d = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        run = lambda *a: subprocess.run(['git', '-C', str(d), *a], check=True, capture_output=True, text=True).stdout.strip()
        run('init', '-q', '-b', 'main')
        run('config', 'user.email', 't@example.invalid'); run('config', 'user.name', 'T')
        for i in range(3):
            run('commit', '-q', '--allow-empty', '-m', f'c{i}')
        run('update-ref', 'refs/remotes/origin/main', 'HEAD')
        main = run('rev-parse', 'HEAD')
        run('checkout', '-q', '-b', 'side', 'HEAD~1'); run('commit', '-q', '--allow-empty', '-m', 'side')
        side = run('rev-parse', 'HEAD')
        return d, main, side

    def test_position_on_main_and_refusal_off_main(self):
        d, main, side = self.repo()
        number = runpy.run_path(str(ROOT / 'scripts/release-version.py'), init_globals={})
        # Point the helper at the throwaway repository.
        build_number = number['build_number']
        build_number.__globals__['ROOT'] = d
        self.assertEqual(build_number(main), 3)
        self.assertEqual(build_number(main + '~1'), 2, 'the same commit always gets the same number')
        with self.assertRaises(SystemExit):
            build_number(side)
        self.assertEqual(build_number(side, proof=True), 3, 'a proof run may build a branch')

    def test_identity_cli_outputs_sealed_and_prerelease(self):
        d, main, side = self.repo()
        mod = runpy.run_path(str(ROOT / 'scripts/release-version.py'), init_globals={})
        mod['build_number'].__globals__['ROOT'] = d

        def run_cli(*argv):
            buf = io.StringIO()
            with redirect_stdout(buf):
                mod['main'](list(argv))
            return dict(line.split('=', 1) for line in buf.getvalue().strip().splitlines())

        self.assertEqual(
            run_cli('identity', '--proof', '--commit', side),
            {'version': '0.0.0', 'tag': 'v0.0.0', 'build': '3', 'sealed': 'false', 'prerelease': 'false', 'channel': 'stable'},
        )
        self.assertEqual(
            run_cli('identity', '--version', '0.0.2', '--commit', main, '--existing', 'v0.0.1'),
            {'version': '0.0.2', 'tag': 'v0.0.2', 'build': '3', 'sealed': 'false', 'prerelease': 'false', 'channel': 'stable'},
        )
        self.assertEqual(
            run_cli('identity', '--version', '0.1.0-nightly.1', '--commit', main, '--existing', 'v0.0.1'),
            {'version': '0.1.0-nightly.1', 'tag': 'v0.1.0-nightly.1', 'build': '3', 'sealed': 'true', 'prerelease': 'true', 'channel': 'nightly'},
        )
        self.assertEqual(
            run_cli('identity', '--version', '0.1.0-beta.1', '--commit', main, '--existing', 'v0.0.1'),
            {'version': '0.1.0-beta.1', 'tag': 'v0.1.0-beta.1', 'build': '3', 'sealed': 'true', 'prerelease': 'true', 'channel': 'beta'},
        )
        self.assertEqual(
            run_cli('identity', '--version', '0.1.0', '--commit', main, '--existing', 'v0.0.1,v0.1.0-rc.1'),
            {'version': '0.1.0', 'tag': 'v0.1.0', 'build': '3', 'sealed': 'true', 'prerelease': 'false', 'channel': 'stable'},
        )


class GHCRTags(unittest.TestCase):
    SEALED_MANIFEST = {
        'schema': 1,
        'serverBuilds': [
            {'target': 'linux-amd64', 'sealed': True, 'developmentEngine': False},
            {'target': 'linux-arm64', 'sealed': True, 'developmentEngine': False},
        ],
    }

    def test_stable_updates_latest_when_highest_stable(self):
        releases = [
            {'tag_name': 'v0.1.0-nightly.5', 'draft': False, 'prerelease': True},
            {'tag_name': 'v0.2.0-nightly.1', 'draft': False, 'prerelease': True},
            {'tag_name': 'v0.1.0', 'draft': False, 'prerelease': False},
        ]
        self.assertEqual(
            RV['ghcr_tags']('0.1.0', 'assets/portico-server-image.oci.tar', self.SEALED_MANIFEST, releases),
            ['latest'],
        )
        releases.append({'tag_name': 'v0.2.0', 'draft': False, 'prerelease': False})
        self.assertEqual(
            RV['ghcr_tags']('0.1.0', 'assets/portico-server-image.oci.tar', self.SEALED_MANIFEST, releases),
            [],
        )

    def test_nightly_updates_nightly_never_latest(self):
        releases = [
            {'tag_name': 'v0.1.0', 'draft': False, 'prerelease': False},
            {'tag_name': 'v0.1.1-nightly.1', 'draft': False, 'prerelease': True},
        ]
        self.assertEqual(
            RV['ghcr_tags']('0.1.1-nightly.2', 'assets/portico-server-image.oci.tar', self.SEALED_MANIFEST, releases),
            ['nightly'],
        )
        # Older nightly must not downgrade :nightly when a higher stable or nightly exists.
        self.assertEqual(
            RV['ghcr_tags']('0.1.0-nightly.9', 'assets/portico-server-image.oci.tar', self.SEALED_MANIFEST, releases),
            [],
        )

    def test_unsealed_and_internal_never_update_latest_or_nightly(self):
        unsealed_manifest = {
            'schema': 1,
            'serverBuilds': [
                {'target': 'linux-amd64', 'sealed': False, 'developmentEngine': False},
            ],
        }
        dev_manifest = {
            'schema': 1,
            'serverBuilds': [
                {'target': 'linux-amd64', 'sealed': True, 'developmentEngine': True},
            ],
        }
        self.assertEqual(RV['ghcr_tags']('0.0.3', 'assets/portico-server-image.oci.tar', self.SEALED_MANIFEST, []), [])
        self.assertEqual(
            RV['ghcr_tags']('0.1.0-nightly.1', 'assets/portico-server-image-UNSEALED-NOT-FOR-USE.oci.tar', self.SEALED_MANIFEST, []),
            [],
        )
        self.assertEqual(RV['ghcr_tags']('0.1.0', 'assets/portico-server-image.oci.tar', unsealed_manifest, []), [])
        self.assertEqual(RV['ghcr_tags']('0.1.0-nightly.1', 'assets/portico-server-image.oci.tar', dev_manifest, []), [])


class Stamp(unittest.TestCase):
    def tree(self):
        d = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        for rel in ('apps/vega/manifest.toml', 'apps/vega/package.json', 'apps/desktop/src-tauri/tauri.conf.json', 'apps/roku/manifest'):
            (d / rel).parent.mkdir(parents=True, exist_ok=True)
            (d / rel).write_text((ROOT / rel).read_text())
        return d

    def test_vega_package_version_only(self):
        d = self.tree()
        RV['stamp']('vega', '0.1.0', 207, root=d)
        text = (d / 'apps/vega/manifest.toml').read_text()
        self.assertIn('[package]\ntitle = "Portico"\nversion = "0.1.0"', text)
        original = (ROOT / 'apps/vega/manifest.toml').read_text()
        self.assertEqual(text.count('version'), original.count('version'), 'no other version line moved')
        self.assertIn('[os.version]', text)
        pkg = json.loads((d / 'apps/vega/package.json').read_text())
        self.assertEqual(pkg['version'], '0.1.0')
        before_pkg = json.loads((ROOT / 'apps/vega/package.json').read_text())
        before_pkg['version'] = '0.1.0'
        self.assertEqual(pkg, before_pkg, 'nothing else in apps/vega/package.json changed')

    def test_desktop_version(self):
        d = self.tree()
        RV['stamp']('desktop', '0.1.0-rc.1', 207, root=d)
        conf = json.loads((d / 'apps/desktop/src-tauri/tauri.conf.json').read_text())
        self.assertEqual(conf['version'], '0.1.0-rc.1')
        before = json.loads((ROOT / 'apps/desktop/src-tauri/tauri.conf.json').read_text())
        before['version'] = '0.1.0-rc.1'
        self.assertEqual(conf, before, 'nothing else changed')

    def test_roku_manifest_version(self):
        d = self.tree()
        RV['stamp']('roku', '0.1.0', 5801, root=d)
        text = (d / 'apps/roku/manifest').read_text()
        self.assertIn('major_version=0\n', text)
        self.assertIn('minor_version=1\n', text)
        self.assertIn('build_version=5801\n', text)
        self.assertIn('title=Portico\n', text)
        self.assertIn('rsg_version=1.3\n', text)


if __name__ == '__main__':
    unittest.main()
