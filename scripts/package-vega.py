#!/usr/bin/env python3
"""Verify and package Portico for Fire TV (Vega OS) release builds.

Uses only the Python standard library (Python 3.11+ with tomllib).

Two operating modes match Portico's Wave 1 release architecture:
  1. CI verification (`verify`): runs on standard GitHub-hosted Ubuntu runners with
     Node.js only (no proprietary Vega SDK required). Validates manifest.toml,
     app.json release flags (debugConsole=false, no debugSink, empty hostedUrl),
     exact 512x512 PNG package icon, shared font sources, override target integrity
     (catching stale/orphaned overrides before Metro fails), open-source licence
     inventory hashes (apps/vega/src/licences/vega.json), and optionally builds the
     production `kepler` JavaScript bundle via Metro (`--bundle-check`).
  2. Local `.vpkg` release build (`build`): runs on a maintainer workstation with
     the Amazon Vega SDK (`vega` CLI) installed. Runs `verify`, temporarily stamps
     both `manifest.toml` and `package.json` without leaving working-tree changes,
     copies the Manrope font faces, invokes `react-native build-vega` in Release
     mode for the requested architecture(s) (default: `armv7` for physical Fire TV
     Stick HD / 4K Select hardware), validates each `.vpkg` with `vpt validate
     --validate-third-party` and `vpt info`, optionally applies local developer
     X.509 signing via `vpt sign --resign`, and copies release-named `.vpkg`
     artifacts + `SHA256SUMS` to `--out-dir`.

Usage:
  python3 scripts/package-vega.py verify --version 0.1.0 --build 5900 --bundle-check
  python3 scripts/package-vega.py build --version 0.1.0 --build 5900 --arch armv7 --out-dir /tmp/portico-vega-release
  python3 scripts/package-vega.py validate-vpkg /tmp/portico-vega-release/Portico-FireTV-Vega-armv7.vpkg --expected-version 0.1.0
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import tomllib

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_SOURCE = ROOT / 'apps' / 'vega'
SHARED_NATIVE = ROOT / 'apps' / 'native'
PACKAGES_DIR = ROOT / 'packages'

NUMERIC_RE = r'(?:0|[1-9][0-9]*)'
PRERELEASE_IDENT_RE = r'(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
PRERELEASE_RE = rf'{PRERELEASE_IDENT_RE}(?:\.{PRERELEASE_IDENT_RE})*'
SEMVER_RE = re.compile(rf'^({NUMERIC_RE})\.({NUMERIC_RE})\.({NUMERIC_RE})(?:-({PRERELEASE_RE}))?$')
OS_VERSION_RE = re.compile(r'^([0-9]+)\.([0-9]+)$')

MAX_BUILD_NUMBER = 2_100_000_000
SUPPORTED_ARCHS = ('armv7', 'aarch64', 'x86_64')
DEFAULT_RELEASE_ARCH = 'armv7'

EXPECTED_PACKAGE_ID = 'tv.getportico.vega'
EXPECTED_COMPONENT_ID = 'tv.getportico.vega.main'
EXPECTED_TITLE = 'Portico'
EXPECTED_PACKAGE_NAME = 'portico-vega'

REQUIRED_ICON_DIMENSIONS = (512, 512)
MAX_ICON_BYTES = 1024 * 1024  # Amazon Vega manifest icon limit (1 MiB)

REQUIRED_FONTS = {
    'manrope-400.ttf': 'Manrope-Regular.ttf',
    'manrope-500.ttf': 'Manrope-Medium.ttf',
    'manrope-600.ttf': 'Manrope-SemiBold.ttf',
    'manrope-700.ttf': 'Manrope-Bold.ttf',
    'manrope-800.ttf': 'Manrope-ExtraBold.ttf',
}

REQUIRED_CATEGORIES = (
    'com.amazon.category.main',
    'com.amazon.category.kepler.media',
)

REQUIRED_PRIVILEGES = (
    'com.amazon.devconf.privilege.accessibility',
    'com.amazon.network.privilege.net-info',
)

REQUIRED_SERVICES = (
    'com.amazon.inputmethod.service',
    'com.amazon.network.service',
    'com.amazon.media.server',
    'com.amazon.mediametrics.service',
    'com.amazon.media.playersession.service',
    'com.amazon.mediabuffer.service',
    'com.amazon.mediatransform.service',
    'com.amazon.audio.stream',
    'com.amazon.audio.control',
    'com.amazon.audio.system',
    'com.amazon.gipc.uuid.*',
)

REQUIRED_NPM_DEPS = (
    '@amazon-devices/react-native-kepler',
    '@amazon-devices/react-native-w3cmedia',
    '@amazon-devices/kepler-file-system',
    '@amazon-devices/keplercrypto',
    '@amazon-devices/kepler-media-controls',
    '@amazon-devices/keplerscript-netmgr-lib',
    '@amazon-devices/react-native-device-info',
)

MIN_BUNDLE_BYTES = 100 * 1024


class PackageError(ValueError):
    """Raised when inputs, manifest, assets, overrides, or packaging validation fail."""


def fail(message: str) -> None:
    raise PackageError(message)


def parse_version(version: str) -> tuple[int, int, int]:
    match = SEMVER_RE.match(version)
    if not match:
        fail(
            f'invalid --version {version!r}; expected X.Y.Z (or X.Y.Z-prerelease) '
            'with non-negative integers and no leading zeros'
        )
    core = (int(match.group(1)), int(match.group(2)), int(match.group(3)))
    if core[:2] == (0, 0) and match.group(4):
        fail(f'invalid --version {version!r}; 0.0.x internal/proof versions cannot have prerelease labels')
    return core


def validate_build(build: int) -> int:
    if isinstance(build, bool) or not isinstance(build, int) or not (1 <= build <= MAX_BUILD_NUMBER):
        fail(f'invalid --build {build!r}; expected integer in 1..{MAX_BUILD_NUMBER}')
    return build


def parse_architectures(spec: str) -> list[str]:
    if not spec or not spec.strip():
        fail('--arch cannot be empty')
    raw = [part.strip() for part in spec.split(',') if part.strip()]
    if raw == ['all']:
        return list(SUPPORTED_ARCHS)
    seen: list[str] = []
    for arch in raw:
        if arch not in SUPPORTED_ARCHS:
            fail(f'unsupported architecture {arch!r}; expected comma-separated subset of {", ".join(SUPPORTED_ARCHS)} or "all"')
        if arch not in seen:
            seen.append(arch)
    if not seen:
        fail('--arch resolved to no architectures')
    return seen


def png_dimensions(data: bytes, path_label: str) -> tuple[int, int]:
    """Read (width, height) from a PNG IHDR chunk using Python stdlib only."""
    if not data.startswith(b'\x89PNG\r\n\x1a\n'):
        fail(f'{path_label}: expected a PNG image')
    if len(data) < 24 or data[12:16] != b'IHDR':
        fail(f'{path_label}: corrupt PNG header')
    width, height = struct.unpack('>II', data[16:24])
    if width <= 0 or height <= 0:
        fail(f'{path_label}: invalid PNG dimensions {width}x{height}')
    return width, height


def sha256_file(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(65536), b''):
            digest.update(chunk)
    return digest.hexdigest()


def stamp_manifest_text(text: str, version: str) -> str:
    parse_version(version)
    pattern = re.compile(r'(\[package\][^\[]*?\nversion = )"[^"]*"', re.S)
    updated, count = pattern.subn(lambda m: m.group(1) + json.dumps(version), text, count=1)
    if count != 1:
        fail('manifest.toml has no [package] version line to stamp')
    return updated


def stamp_package_json_text(text: str, version: str) -> str:
    parse_version(version)
    data = json.loads(text)
    if not isinstance(data, dict) or 'version' not in data:
        fail('package.json has no top-level version field to stamp')
    data['version'] = version
    return json.dumps(data, indent=2) + '\n'


def _parse_os_version(raw: object, label: str) -> tuple[int, int]:
    if not isinstance(raw, str):
        fail(f'manifest.toml [os.version].{label} must be a string')
    match = OS_VERSION_RE.match(raw)
    if not match:
        fail(f'manifest.toml [os.version].{label}={raw!r} must be "<major>.<minor>"')
    return int(match.group(1)), int(match.group(2))


def validate_manifest(source_dir: pathlib.Path, *, require_placeholder_version: bool = True) -> dict[str, object]:
    manifest_path = source_dir / 'manifest.toml'
    if not manifest_path.is_file():
        fail(f'manifest.toml not found: {manifest_path}')
    try:
        manifest = tomllib.loads(manifest_path.read_text(encoding='utf-8'))
    except tomllib.TOMLDecodeError as exc:
        fail(f'manifest.toml TOML syntax error: {exc}')

    if manifest.get('schema-version') != 1:
        fail(f'manifest.toml schema-version must be 1 (got {manifest.get("schema-version")!r})')

    pkg = manifest.get('package')
    if not isinstance(pkg, dict):
        fail('manifest.toml is missing [package] table')
    if pkg.get('title') != EXPECTED_TITLE:
        fail(f'manifest.toml [package].title must be {EXPECTED_TITLE!r} (got {pkg.get("title")!r})')
    if pkg.get('id') != EXPECTED_PACKAGE_ID:
        fail(f'manifest.toml [package].id must be {EXPECTED_PACKAGE_ID!r} (got {pkg.get("id")!r})')

    pkg_version = pkg.get('version')
    if not isinstance(pkg_version, str):
        fail('manifest.toml [package].version must be a string')
    parse_version(pkg_version)
    if require_placeholder_version and pkg_version != '0.0.0':
        fail(f'source manifest.toml [package].version must stay placeholder "0.0.0" (got {pkg_version!r})')

    icon = pkg.get('icon')
    if not isinstance(icon, str) or not icon.startswith('@image/'):
        fail(f'manifest.toml [package].icon must be defined as "@image/<file>.png" (got {icon!r})')
    icon_rel = icon[len('@image/'):]
    if not icon_rel or '/' in icon_rel or '\\' in icon_rel or '..' in icon_rel:
        fail(f'manifest.toml [package].icon has invalid asset name: {icon!r}')
    icon_path = source_dir / 'assets' / 'image' / icon_rel
    if not icon_path.is_file():
        fail(f'manifest.toml [package].icon={icon!r} references missing file {icon_path}')
    icon_bytes = icon_path.read_bytes()
    if len(icon_bytes) > MAX_ICON_BYTES:
        fail(f'package icon {icon_path} is {len(icon_bytes)} bytes, exceeding 1 MiB Vega limit')
    width, height = png_dimensions(icon_bytes, str(icon_path))
    if (width, height) != REQUIRED_ICON_DIMENSIONS:
        fail(
            f'package icon {icon_path} has dimensions {width}x{height}, '
            f'expected exact Vega size {REQUIRED_ICON_DIMENSIONS[0]}x{REQUIRED_ICON_DIMENSIONS[1]}'
        )

    os_section = manifest.get('os')
    os_ver = os_section.get('version') if isinstance(os_section, dict) else None
    if not isinstance(os_ver, dict):
        fail('manifest.toml is missing [os.version] table')
    os_min = _parse_os_version(os_ver.get('min'), 'min')
    os_target = _parse_os_version(os_ver.get('target'), 'target')
    if os_min > os_target:
        fail(f'manifest.toml [os.version] min ({os_ver["min"]}) exceeds target ({os_ver["target"]})')

    needs_modules = manifest.get('needs', {}).get('module', [])
    module_ids = {m.get('id') for m in needs_modules if isinstance(m, dict)}
    expected_os_module = f'/com.amazon.vega.os@IVega_{os_min[0]}_{os_min[1]}'
    if expected_os_module not in module_ids:
        fail(f'manifest.toml [[needs.module]] must include {expected_os_module!r}')

    wants = manifest.get('wants', {})
    privilege_ids = {p.get('id') for p in wants.get('privilege', []) if isinstance(p, dict)}
    for priv in REQUIRED_PRIVILEGES:
        if priv not in privilege_ids:
            fail(f'manifest.toml [[wants.privilege]] is missing required privilege {priv!r}')
    service_ids = {s.get('id') for s in wants.get('service', []) if isinstance(s, dict)}
    for svc in REQUIRED_SERVICES:
        if svc not in service_ids:
            fail(f'manifest.toml [[wants.service]] is missing required service {svc!r}')

    offers_services = {s.get('id') for s in manifest.get('offers', {}).get('service', []) if isinstance(s, dict)}
    if 'com.amazon.gipc.uuid.*' not in offers_services:
        fail('manifest.toml [[offers.service]] must include "com.amazon.gipc.uuid.*"')

    interactive = manifest.get('components', {}).get('interactive', [])
    main_component = next((c for c in interactive if isinstance(c, dict) and c.get('id') == EXPECTED_COMPONENT_ID), None)
    if main_component is None:
        fail(f'manifest.toml [[components.interactive]] is missing component id {EXPECTED_COMPONENT_ID!r}')
    if main_component.get('launch-type') != 'singleton':
        fail(f'manifest.toml main component launch-type must be "singleton" (got {main_component.get("launch-type")!r})')
    if not isinstance(main_component.get('runtime-module'), str) or not main_component['runtime-module']:
        fail('manifest.toml main component is missing runtime-module')
    categories = set(main_component.get('categories', []))
    for cat in REQUIRED_CATEGORIES:
        if cat not in categories:
            fail(f'manifest.toml main component categories missing required {cat!r}')

    extras = manifest.get('extras', [])
    has_media_interface = False
    for extra in extras:
        if not isinstance(extra, dict):
            continue
        if extra.get('key') == 'interface.provider' and extra.get('component-id') == EXPECTED_COMPONENT_ID:
            interfaces = extra.get('value', {}).get('application', {}).get('interface', [])
            if any(isinstance(i, dict) and i.get('interface_name') == 'com.amazon.kepler.media.IMediaPlaybackServer' for i in interfaces):
                has_media_interface = True
    if not has_media_interface:
        fail('manifest.toml [[extras]] must declare com.amazon.kepler.media.IMediaPlaybackServer for main component')

    return {
        'package_id': pkg['id'],
        'title': pkg['title'],
        'manifest_version': pkg_version,
        'component_id': EXPECTED_COMPONENT_ID,
        'icon': icon,
        'icon_size': [width, height],
        'icon_bytes': len(icon_bytes),
        'os_min': os_ver['min'],
        'os_target': os_ver['target'],
    }


def validate_app_json(source_dir: pathlib.Path) -> dict[str, object]:
    app_json_path = source_dir / 'app.json'
    if not app_json_path.is_file():
        fail(f'app.json not found: {app_json_path}')
    try:
        data = json.loads(app_json_path.read_text(encoding='utf-8'))
    except json.JSONDecodeError as exc:
        fail(f'app.json JSON syntax error: {exc}')

    if data.get('name') != EXPECTED_COMPONENT_ID:
        fail(f'app.json name must be {EXPECTED_COMPONENT_ID!r} (got {data.get("name")!r})')
    if data.get('displayName') != EXPECTED_TITLE:
        fail(f'app.json displayName must be {EXPECTED_TITLE!r} (got {data.get("displayName")!r})')

    portico = data.get('portico')
    if not isinstance(portico, dict):
        fail('app.json is missing "portico" settings object')
    if portico.get('debugConsole') is not False:
        fail(f'app.json portico.debugConsole must be false for release (got {portico.get("debugConsole")!r})')
    debug_sink = portico.get('debugSink')
    if debug_sink not in (None, ''):
        fail(f'app.json portico.debugSink must be empty or omitted for release (got {debug_sink!r})')
    if portico.get('hostedUrl') != '':
        fail(f'app.json portico.hostedUrl must be "" (shared default) for release (got {portico.get("hostedUrl")!r})')
    if not isinstance(portico.get('animations'), bool):
        fail(f'app.json portico.animations must be a boolean (got {portico.get("animations")!r})')

    return {
        'name': data['name'],
        'displayName': data['displayName'],
        'debugConsole': portico['debugConsole'],
        'animations': portico['animations'],
    }


def validate_package_json_and_bridge(source_dir: pathlib.Path) -> dict[str, object]:
    pkg_path = source_dir / 'package.json'
    if not pkg_path.is_file():
        fail(f'package.json not found: {pkg_path}')
    pkg = json.loads(pkg_path.read_text(encoding='utf-8'))

    if pkg.get('name') != EXPECTED_PACKAGE_NAME:
        fail(f'package.json name must be {EXPECTED_PACKAGE_NAME!r} (got {pkg.get("name")!r})')
    if pkg.get('private') is not True:
        fail('package.json private must be true')
    kepler = pkg.get('kepler')
    if not isinstance(kepler, dict):
        fail('package.json is missing "kepler" metadata block')
    if kepler.get('projectType') != 'application':
        fail(f'package.json kepler.projectType must be "application" (got {kepler.get("projectType")!r})')
    if kepler.get('appName') != EXPECTED_TITLE:
        fail(f'package.json kepler.appName must be {EXPECTED_TITLE!r} (got {kepler.get("appName")!r})')
    if 'tv' not in kepler.get('targets', []):
        fail(f'package.json kepler.targets must include "tv" (got {kepler.get("targets")!r})')

    deps = pkg.get('dependencies', {})
    for dep in REQUIRED_NPM_DEPS:
        if dep not in deps:
            fail(f'package.json dependencies is missing required Vega runtime package {dep!r}')

    modules_ts = source_dir / 'src' / 'bridge' / 'modules.ts'
    if not modules_ts.is_file():
        fail(f'bridge modules file not found: {modules_ts}')
    modules_text = modules_ts.read_text(encoding='utf-8')
    bundle_match = re.search(r"bundleId:\s*'([^']+)'", modules_text)
    if not bundle_match or bundle_match.group(1) != EXPECTED_PACKAGE_ID:
        fail(
            f'src/bridge/modules.ts PorticoAccountAuth.bundleId must match {EXPECTED_PACKAGE_ID!r} '
            f'(got {bundle_match.group(1) if bundle_match else None!r})'
        )

    return {'package_name': pkg['name'], 'package_version': pkg.get('version'), 'bundle_id': bundle_match.group(1)}


def validate_overrides(source_dir: pathlib.Path, native_dir: pathlib.Path, packages_dir: pathlib.Path) -> int:
    """Ensure every Vega override maps to an actual shared source file (no stale/orphaned overrides)."""
    overrides_dir = source_dir / 'src' / 'overrides'
    if not overrides_dir.is_dir():
        fail(f'overrides directory missing: {overrides_dir}')

    roots = [
        (overrides_dir / 'native-next', native_dir / 'src-next'),
        (overrides_dir / 'packages', packages_dir),
    ]
    checked = 0
    for override_root, target_root in roots:
        if not override_root.is_dir():
            continue
        for file_path in sorted(override_root.rglob('*')):
            if not file_path.is_file():
                continue
            if file_path.suffix not in ('.ts', '.tsx'):
                continue
            rel = file_path.relative_to(override_root)
            stem = rel.with_suffix('')
            matches = [
                target_root / f'{stem.as_posix()}{ext}'
                for ext in ('.ts', '.tsx', '.js', '.jsx')
                if (target_root / f'{stem.as_posix()}{ext}').is_file()
            ]
            if not matches:
                fail(
                    f'orphaned Vega override {file_path.relative_to(source_dir).as_posix()}: '
                    f'no matching target under {target_root}'
                )
            checked += 1

    if checked == 0:
        fail('no Vega overrides were found under src/overrides')
    return checked


def validate_fonts(native_dir: pathlib.Path) -> list[str]:
    assets_dir = native_dir / 'assets'
    found: list[str] = []
    for src_name in sorted(REQUIRED_FONTS):
        font_path = assets_dir / src_name
        if not font_path.is_file() or font_path.stat().st_size == 0:
            fail(f'required shared font asset missing or empty: {font_path}')
        found.append(src_name)
    return found


def validate_licences(source_dir: pathlib.Path, repo_root: pathlib.Path) -> dict[str, object]:
    licences_path = source_dir / 'src' / 'licences' / 'vega.json'
    if not licences_path.is_file():
        fail(f'Vega licence inventory not found: {licences_path}')
    try:
        data = json.loads(licences_path.read_text(encoding='utf-8'))
    except json.JSONDecodeError as exc:
        fail(f'vega.json JSON syntax error: {exc}')

    if data.get('client') != 'vega':
        fail(f'vega.json client must be "vega" (got {data.get("client")!r})')
    components = data.get('components')
    texts = data.get('texts')
    inputs = data.get('inputs')
    if not isinstance(components, list) or not components:
        fail('vega.json has no components')
    if not isinstance(texts, list) or not texts:
        fail('vega.json has no licence texts')
    if not isinstance(inputs, dict) or len(inputs) < 4:
        fail('vega.json inputs hash table is incomplete')

    first = components[0]
    if first.get('id') != 'portico' or first.get('licence') != 'MIT':
        fail(f'vega.json first component must be portico/MIT (got {first.get("id")!r}/{first.get("licence")!r})')

    for comp in components:
        if comp.get('textPending'):
            fail(f'vega.json component {comp.get("id")!r} has unresolved textPending stub')
        text_idx = comp.get('text')
        has_text = isinstance(text_idx, int) and 0 <= text_idx < len(texts) and isinstance(texts[text_idx], str)
        has_url = bool(comp.get('textAtUrl') and comp.get('url'))
        if not (has_text or has_url):
            fail(f'vega.json component {comp.get("id")!r} has neither embedded licence text nor textAtUrl')

    for rel, expected_digest in sorted(inputs.items()):
        target = repo_root / rel
        if not target.is_file():
            fail(f'vega.json recorded input missing: {rel}')
        actual = sha256_file(target)
        if actual != expected_digest:
            fail(
                f'vega.json licence inventory drifted: {rel} SHA-256 changed '
                '(run: node --experimental-strip-types apps/native/scripts/licences.mts --client vega)'
            )

    return {'components': len(components), 'texts': len(texts), 'inputs': len(inputs)}


def run_metro_bundle_check(
    source_dir: pathlib.Path,
    *,
    max_workers: int = 1,
    build: int | None = None,
) -> dict[str, object]:
    """Verify the production `kepler` JS bundle compiles cleanly via Metro without requiring the Vega SDK."""
    if not (source_dir / 'node_modules' / 'metro').is_dir():
        fail(
            f'Metro is not installed in {source_dir / "node_modules"}; '
            'run `(cd apps/vega && npm ci --legacy-peer-deps --workspaces=false)` first'
        )
    if max_workers < 1:
        fail(f'invalid --max-workers {max_workers!r}; expected >= 1')

    tmp_dir = pathlib.Path(tempfile.mkdtemp(prefix='portico-vega-bundle-'))
    out_bundle = tmp_dir / 'index.js'
    out_map = tmp_dir / 'index.map'
    script = r"""
const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
(async () => {
  const appDir = process.argv[1];
  const outFile = process.argv[2];
  const maxWorkers = Number(process.argv[3]) || 2;
  const req = createRequire(path.join(appDir, 'package.json'));
  const Metro = req('metro');
  const config = await Metro.loadConfig({cwd: appDir, config: path.join(appDir, 'metro.config.js')});
  const realModules = fs.realpathSync(path.join(appDir, 'node_modules'));
  const watchFolders = Array.from(new Set([...(config.watchFolders || []), realModules]));
  await Metro.runBuild(
    {...config, watchFolders, maxWorkers},
    {entry: path.join(appDir, 'index.js'), platform: 'kepler', dev: false, minify: false, out: outFile, sourceMap: true},
  );
})().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"""
    try:
        proc = subprocess.run(
            ['node', '-e', script, str(source_dir.resolve()), str(out_bundle), str(max_workers)],
            cwd=str(source_dir),
            env=sdk_env(build),
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout).strip()
            fail(f'Metro production bundle check failed (exit {proc.returncode}):\n{detail}')
        if not out_bundle.is_file():
            fail('Metro bundle check succeeded without writing index.bundle')
        size = out_bundle.stat().st_size
        if size < MIN_BUNDLE_BYTES:
            fail(f'Metro bundle unexpectedly small: {size} bytes (expected >= {MIN_BUNDLE_BYTES})')
        if not out_map.is_file():
            fail('Metro bundle check did not emit index.bundle.map')
        bundle_text = out_bundle.read_text(encoding='utf-8', errors='replace')
        if EXPECTED_COMPONENT_ID not in bundle_text:
            fail(f'Metro bundle does not contain expected registered component id {EXPECTED_COMPONENT_ID!r}')
        source_map = json.loads(out_map.read_text(encoding='utf-8'))
        sources = source_map.get('sources', [])
        if not isinstance(sources, list) or len(sources) < 50:
            fail(f'Metro source map looks incomplete ({len(sources) if isinstance(sources, list) else 0} sources)')
        return {'bundle_bytes': size, 'source_count': len(sources)}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def verify_source(
    *,
    source_dir: pathlib.Path = DEFAULT_SOURCE,
    native_dir: pathlib.Path = SHARED_NATIVE,
    packages_dir: pathlib.Path = PACKAGES_DIR,
    repo_root: pathlib.Path = ROOT,
    version: str | None = None,
    build: int | None = None,
    require_placeholder_version: bool = True,
    bundle_check: bool = False,
    max_workers: int = 2,
) -> dict[str, object]:
    if version is not None:
        parse_version(version)
    if build is not None:
        validate_build(build)

    manifest_info = validate_manifest(source_dir, require_placeholder_version=require_placeholder_version)
    app_info = validate_app_json(source_dir)
    pkg_info = validate_package_json_and_bridge(source_dir)
    override_count = validate_overrides(source_dir, native_dir, packages_dir)
    fonts = validate_fonts(native_dir)
    licence_info = validate_licences(source_dir, repo_root)

    result: dict[str, object] = {
        'status': 'ok',
        'version': version,
        'build': build,
        'manifest': manifest_info,
        'app': app_info,
        'package': pkg_info,
        'overrides_verified': override_count,
        'fonts': fonts,
        'licences': licence_info,
    }
    if bundle_check:
        result['bundle'] = run_metro_bundle_check(source_dir, max_workers=max_workers, build=build)
    return result


def sdk_env(build: int | None = None) -> dict[str, str]:
    env = dict(os.environ)
    if sys.platform == 'darwin':
        env['PATH'] = f"/bin:/usr/bin:{env.get('PATH', '')}"
    if build is not None and not env.get('PORTICO_BUILD_ID'):
        env['PORTICO_BUILD_ID'] = str(build)
    return env


def ensure_vega_cli() -> str:
    env = sdk_env()
    vega_bin = shutil.which('vega', path=env.get('PATH'))
    if not vega_bin:
        fail(
            'Vega CLI (`vega`) not found on PATH. '
            'Install the Amazon Vega SDK (0.24+) to build or validate .vpkg packages locally.'
        )
    proc = subprocess.run([vega_bin, '--version'], env=env, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        fail(f'`vega --version` failed: {(proc.stderr or proc.stdout).strip()}')
    return proc.stdout.strip()


def validate_vpkg(
    vpkg_path: pathlib.Path,
    *,
    expected_id: str = EXPECTED_PACKAGE_ID,
    expected_version: str | None = None,
    expected_build: int | None = None,
) -> dict[str, object]:
    if not vpkg_path.is_file():
        fail(f'.vpkg file not found: {vpkg_path}')
    ensure_vega_cli()
    env = sdk_env()

    val = subprocess.run(
        ['vega', 'exec', 'vpt', 'validate', '--validate-third-party', str(vpkg_path)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if val.returncode != 0:
        fail(f'vpt validate failed for {vpkg_path}:\n{(val.stdout + val.stderr).strip()}')

    info = subprocess.run(
        ['vega', 'exec', 'vpt', 'info', str(vpkg_path)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if info.returncode != 0:
        fail(f'vpt info failed for {vpkg_path}:\n{(info.stdout + info.stderr).strip()}')
    info_text = info.stdout + '\n' + info.stderr
    if expected_id and expected_id not in info_text:
        fail(f'vpt info for {vpkg_path} does not report expected package id {expected_id!r}:\n{info_text.strip()}')
    if expected_version and f'v{expected_version}' not in info_text:
        fail(f'vpt info for {vpkg_path} does not report expected version v{expected_version!r}:\n{info_text.strip()}')
    if expected_build is not None and f'b{expected_build}' not in info_text:
        fail(f'vpt info for {vpkg_path} does not report expected build number b{expected_build}:\n{info_text.strip()}')

    contents = subprocess.run(
        ['vega', 'exec', 'vpt', 'show-contents', str(vpkg_path)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if contents.returncode != 0:
        fail(f'vpt show-contents failed for {vpkg_path}:\n{(contents.stdout + contents.stderr).strip()}')
    entries = {line.strip() for line in contents.stdout.splitlines() if line.strip()}
    required_entries = [
        'manifest.toml',
        'assets/image/icon.png',
        'bundle/index.hermes.bundle',
        'bundle/index.bundle',
        *[f'assets/fonts/{font_name}' for font_name in REQUIRED_FONTS.values()],
    ]
    missing_entries = [entry for entry in required_entries if entry not in entries]
    if missing_entries:
        fail(f'.vpkg {vpkg_path} is missing required archive entry/entries: {", ".join(missing_entries)}')

    return {
        'path': str(vpkg_path),
        'size_bytes': vpkg_path.stat().st_size,
        'sha256': sha256_file(vpkg_path),
        'vpt_info': info.stdout.strip(),
        'entry_count': len(entries),
    }


def sign_vpkg(vpkg_path: pathlib.Path, privkey: pathlib.Path, cert: pathlib.Path) -> None:
    if not privkey.is_file():
        fail(f'signing private key not found: {privkey}')
    if not cert.is_file():
        fail(f'signing certificate not found: {cert}')
    ensure_vega_cli()
    env = sdk_env()
    with tempfile.TemporaryDirectory(prefix='portico-vega-sign-') as tmp_name:
        tmp = pathlib.Path(tmp_name)
        pulled = tmp / 'digest.json.sig'
        signed = tmp / 'signed-digest.json.sig'
        for cmd in (
            ['vega', 'exec', 'vpt', 'pull', '--json-signature', str(vpkg_path), str(pulled)],
            ['vega', 'exec', 'vpt', 'sign', '--resign', str(pulled), str(privkey), str(cert), str(signed)],
            ['vega', 'exec', 'vpt', 'push', '--json-signature', str(signed), str(vpkg_path)],
        ):
            proc = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
            if proc.returncode != 0:
                fail(f'Vega signing step failed ({cmd[2]} {cmd[3]}):\n{(proc.stdout + proc.stderr).strip()}')


def stage_fonts(source_dir: pathlib.Path, native_dir: pathlib.Path) -> None:
    fonts_dir = source_dir / 'assets' / 'fonts'
    fonts_dir.mkdir(parents=True, exist_ok=True)
    for src_name, dst_name in REQUIRED_FONTS.items():
        shutil.copy2(native_dir / 'assets' / src_name, fonts_dir / dst_name)


def build_vpkg(
    *,
    version: str,
    build: int,
    archs: list[str],
    out_dir: pathlib.Path,
    source_dir: pathlib.Path = DEFAULT_SOURCE,
    native_dir: pathlib.Path = SHARED_NATIVE,
    packages_dir: pathlib.Path = PACKAGES_DIR,
    repo_root: pathlib.Path = ROOT,
    max_workers: int = 2,
    privkey: pathlib.Path | None = None,
    cert: pathlib.Path | None = None,
    clean_build: bool = False,
) -> dict[str, object]:
    parse_version(version)
    validate_build(build)
    if (privkey is None) != (cert is None):
        fail('both --privkey and --cert are required when signing a .vpkg')

    verify_summary = verify_source(
        source_dir=source_dir,
        native_dir=native_dir,
        packages_dir=packages_dir,
        repo_root=repo_root,
        version=version,
        build=build,
        require_placeholder_version=True,
        bundle_check=False,
    )
    sdk_version = ensure_vega_cli()

    if any(ch.isspace() for ch in str(source_dir.resolve())):
        fail(
            f'checkout path contains whitespace ({source_dir.resolve()}); '
            'build from a path without spaces or mirror the checkout first'
        )

    stage_fonts(source_dir, native_dir)

    manifest_path = source_dir / 'manifest.toml'
    pkg_path = source_dir / 'package.json'
    orig_manifest = manifest_path.read_bytes()
    orig_pkg = pkg_path.read_bytes()
    env = sdk_env(build)

    try:
        manifest_path.write_text(stamp_manifest_text(orig_manifest.decode('utf-8'), version), encoding='utf-8')
        pkg_path.write_text(stamp_package_json_text(orig_pkg.decode('utf-8'), version), encoding='utf-8')

        cmd = [
            'npx', 'react-native', 'build-vega',
            '--build-type', 'Release',
            '--target', ','.join(archs),
            '--build-version', version,
            '--build-number', str(build),
            '--check-manifest', 'true',
            '--max-workers', str(max_workers),
        ]
        proc = subprocess.run(cmd, cwd=str(source_dir), env=env, check=False)
        if proc.returncode != 0:
            fail(f'react-native build-vega exited with {proc.returncode}')
    finally:
        manifest_path.write_bytes(orig_manifest)
        pkg_path.write_bytes(orig_pkg)

    out_dir.mkdir(parents=True, exist_ok=True)
    artifacts: list[dict[str, object]] = []
    checksum_lines: list[str] = []
    for arch in archs:
        built = source_dir / 'build' / f'{arch}-release' / f'{EXPECTED_PACKAGE_NAME}_{arch}.vpkg'
        if not built.is_file():
            fail(f'expected built .vpkg not found: {built}')

        dest_name = f'Portico-FireTV-Vega-{arch}.vpkg'
        dest_path = out_dir / dest_name
        fd, tmp_name = tempfile.mkstemp(prefix='.portico-vega-', suffix='.vpkg', dir=str(out_dir))
        os.close(fd)
        tmp_path = pathlib.Path(tmp_name)
        try:
            shutil.copy2(built, tmp_path)
            signed = False
            if privkey is not None and cert is not None:
                sign_vpkg(tmp_path, privkey, cert)
                signed = True
            vpt_result = validate_vpkg(
                tmp_path,
                expected_id=EXPECTED_PACKAGE_ID,
                expected_version=version,
                expected_build=build,
            )
            os.replace(tmp_path, dest_path)
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise

        digest = str(vpt_result['sha256'])
        checksum_lines.append(f'{digest}  {dest_name}')
        artifacts.append({
            'arch': arch,
            'file': str(dest_path),
            'name': dest_name,
            'size_bytes': int(vpt_result['size_bytes']),
            'sha256': digest,
            'signed': signed,
        })

    checksums_path = out_dir / 'SHA256SUMS'
    checksums_path.write_text('\n'.join(sorted(checksum_lines, key=lambda line: line.split('  ', 1)[1])) + '\n', encoding='utf-8')

    if clean_build:
        shutil.rmtree(source_dir / 'build', ignore_errors=True)
        shutil.rmtree(source_dir / 'assets' / 'fonts', ignore_errors=True)

    return {
        'status': 'ok',
        'version': version,
        'build': build,
        'sdk': sdk_version,
        'out_dir': str(out_dir),
        'checksums': str(checksums_path),
        'artifacts': artifacts,
        'verified': verify_summary,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Verify and build Portico Fire TV (Vega OS) release packages.')
    sub = parser.add_subparsers(dest='command', required=True)

    v_cmd = sub.add_parser('verify', help='Validate Vega manifest, app.json flags, icon, overrides, licences, and optional Metro bundle')
    v_cmd.add_argument('--version', default=None, help='Optional release version to validate (X.Y.Z or X.Y.Z-prerelease)')
    v_cmd.add_argument('--build', type=int, default=None, help='Optional build number to validate (1..2100000000)')
    v_cmd.add_argument('--source', type=pathlib.Path, default=DEFAULT_SOURCE, help='Path to apps/vega (default: apps/vega)')
    v_cmd.add_argument('--allow-non-placeholder-version', action='store_true', help='Allow manifest.toml [package].version != 0.0.0')
    v_cmd.add_argument('--bundle-check', action='store_true', help='Run Metro production kepler bundle build (no Vega SDK required)')
    v_cmd.add_argument('--max-workers', type=int, default=2, help='Metro worker count for --bundle-check (default: 2)')
    v_cmd.add_argument('--json', action='store_true', dest='as_json', help='Emit machine-readable JSON output')

    b_cmd = sub.add_parser('build', help='Build, validate, and optionally sign release .vpkg artifact(s) using local Vega SDK')
    b_cmd.add_argument('--version', required=True, help='Release version X.Y.Z or X.Y.Z-prerelease (e.g. 0.1.0)')
    b_cmd.add_argument('--build', required=True, type=int, help='Positive monotonic build number (e.g. git rev-list --count)')
    b_cmd.add_argument('--arch', default=DEFAULT_RELEASE_ARCH, help='Target architecture(s): armv7, aarch64, x86_64, comma list, or "all" (default: armv7)')
    b_cmd.add_argument('--out-dir', type=pathlib.Path, required=True, help='Output directory for release .vpkg file(s) and SHA256SUMS')
    b_cmd.add_argument('--source', type=pathlib.Path, default=DEFAULT_SOURCE, help='Path to apps/vega (default: apps/vega)')
    b_cmd.add_argument('--max-workers', type=int, default=2, help='Metro worker count (default: 2)')
    b_cmd.add_argument('--privkey', type=pathlib.Path, default=None, help='Optional X.509 private key PEM for local vpt signing (or PORTICO_VEGA_SIGNING_KEY)')
    b_cmd.add_argument('--cert', type=pathlib.Path, default=None, help='Optional X.509 certificate PEM for local vpt signing (or PORTICO_VEGA_SIGNING_CERT)')
    b_cmd.add_argument('--clean-build', action='store_true', help='Remove apps/vega/build and staged assets/fonts after copying outputs')
    b_cmd.add_argument('--json', action='store_true', dest='as_json', help='Emit machine-readable JSON output')

    p_cmd = sub.add_parser('validate-vpkg', help='Validate an existing .vpkg with Vega vpt validate and vpt info')
    p_cmd.add_argument('vpkg', type=pathlib.Path, help='Path to .vpkg archive')
    p_cmd.add_argument('--expected-id', default=EXPECTED_PACKAGE_ID, help=f'Expected package id (default: {EXPECTED_PACKAGE_ID})')
    p_cmd.add_argument('--expected-version', default=None, help='Optional expected package version')
    p_cmd.add_argument('--expected-build', type=int, default=None, help='Optional expected integer build number')
    p_cmd.add_argument('--json', action='store_true', dest='as_json', help='Emit machine-readable JSON output')

    args = parser.parse_args(argv)
    try:
        if args.command == 'verify':
            result = verify_source(
                source_dir=args.source,
                version=args.version,
                build=args.build,
                require_placeholder_version=not args.allow_non_placeholder_version,
                bundle_check=args.bundle_check,
                max_workers=args.max_workers,
            )
        elif args.command == 'build':
            privkey = args.privkey or (pathlib.Path(os.environ['PORTICO_VEGA_SIGNING_KEY']) if os.environ.get('PORTICO_VEGA_SIGNING_KEY') else None)
            cert = args.cert or (pathlib.Path(os.environ['PORTICO_VEGA_SIGNING_CERT']) if os.environ.get('PORTICO_VEGA_SIGNING_CERT') else None)
            result = build_vpkg(
                version=args.version,
                build=args.build,
                archs=parse_architectures(args.arch),
                out_dir=args.out_dir,
                source_dir=args.source,
                max_workers=args.max_workers,
                privkey=privkey,
                cert=cert,
                clean_build=args.clean_build,
            )
        else:
            result = validate_vpkg(
                args.vpkg,
                expected_id=args.expected_id,
                expected_version=args.expected_version,
                expected_build=args.expected_build,
            )
    except PackageError as exc:
        print(f'package-vega: {exc}', file=sys.stderr)
        return 1

    if args.as_json:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        if args.command == 'verify':
            m = result['manifest']
            print(f"status=ok")
            print(f"package_id={m['package_id']}")
            print(f"icon={m['icon']} ({m['icon_size'][0]}x{m['icon_size'][1]}, {m['icon_bytes']} bytes)")
            print(f"overrides_verified={result['overrides_verified']}")
            print(f"licences_components={result['licences']['components']}")
            if 'bundle' in result:
                print(f"bundle_bytes={result['bundle']['bundle_bytes']}")
                print(f"bundle_sources={result['bundle']['source_count']}")
        elif args.command == 'build':
            print(f"version={result['version']}")
            print(f"build={result['build']}")
            print(f"checksums={result['checksums']}")
            for art in result['artifacts']:
                print(f"artifact[{art['arch']}]={art['file']} size_bytes={art['size_bytes']} sha256={art['sha256']} signed={str(art['signed']).lower()}")
        else:
            print(f"path={result['path']}")
            print(f"size_bytes={result['size_bytes']}")
            print(f"sha256={result['sha256']}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
