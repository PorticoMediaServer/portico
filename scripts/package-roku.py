#!/usr/bin/env python3
"""Build a clean, reproducible Portico Roku release .zip package.

Reads apps/roku/ without modifying the working tree, stamps major_version,
minor_version, and build_version into the packaged manifest (matching
scripts/release-version.py --version <X.Y.Z[-prerelease]> --build <N> conventions), excludes
development-only files (KitScreen, tools/, tests/, README.md, dotfiles), checks
required Roku Channel Store manifest fields and exact artwork dimensions, writes
a deterministic zip archive, and reports its SHA-256 digest.

Usage:
  python3 scripts/package-roku.py --version 0.1.0 --build 5801 --output /tmp/portico-roku-0.1.0.zip
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import re
import struct
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_SOURCE = ROOT / 'apps' / 'roku'

NUMERIC_RE = r'(?:0|[1-9][0-9]*)'
PRERELEASE_IDENT_RE = r'(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
PRERELEASE_RE = rf'{PRERELEASE_IDENT_RE}(?:\.{PRERELEASE_IDENT_RE})*'
SEMVER_RE = re.compile(rf'^({NUMERIC_RE})\.({NUMERIC_RE})\.({NUMERIC_RE})(?:-({PRERELEASE_RE}))?$')
HEX_COLOR_RE = re.compile(r'^#[0-9a-fA-F]{6}$')
RSG_VERSION_RE = re.compile(r'^([0-9]+)\.([0-9]+)$')

MAX_BUILD_NUMBER = 2_100_000_000
MAX_PACKAGE_BYTES = 4 * 1024 * 1024  # Roku certification Requirement 3.7 (4 MB package cap)
ZIP_FIXED_TIMESTAMP = (1980, 1, 1, 0, 0, 0)

# Only the runtime tree is packaged; tools/, tests/, README.md, dist/, etc. are never included.
INCLUDED_DIRS = ('components', 'fonts', 'images', 'source')

# Dev-only runtime files that live inside included directories but must not ship in release builds.
EXCLUDED_RELPATHS = frozenset({
    'components/screens/KitScreen.brs',
    'components/screens/KitScreen.xml',
})

EXCLUDED_BASENAMES = frozenset({
    '__pycache__',
    'Thumbs.db',
    'desktop.ini',
})

EXCLUDED_SUFFIXES = ('.pyc', '.pyo', '.swp', '.swo', '.tmp', '~')

REQUIRED_RUNTIME_FILES = (
    'source/main.brs',
    'components/MainScene.xml',
    'components/MainScene.brs',
)

# Exact pixel dimensions required by Roku Channel Store certification / Static Analysis.
REQUIRED_ARTWORK_DIMENSIONS = {
    'mm_icon_focus_fhd': (540, 405),
    'mm_icon_focus_hd': (290, 218),
    'splash_screen_fhd': (1920, 1080),
    'splash_screen_hd': (1280, 720),
}

REQUIRED_MANIFEST_KEYS = (
    'title',
    'major_version',
    'minor_version',
    'build_version',
    'ui_resolutions',
    'mm_icon_focus_fhd',
    'mm_icon_focus_hd',
    'splash_screen_fhd',
    'splash_screen_hd',
    'splash_color',
    'rsg_version',
    'supports_input_launch',
)


class PackageError(ValueError):
    """Raised when inputs, manifest, assets, or package validation fail."""


def fail(message: str) -> None:
    raise PackageError(message)


def parse_version(version: str) -> tuple[int, int, int]:
    match = SEMVER_RE.match(version)
    if not match:
        fail(
            f'invalid --version {version!r}; expected X.Y.Z (or X.Y.Z-prerelease) '
            'with non-negative integers and no leading zeros'
        )
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


def validate_build(build: int) -> int:
    if isinstance(build, bool) or not isinstance(build, int) or not (1 <= build <= MAX_BUILD_NUMBER):
        fail(f'invalid --build {build!r}; expected integer in 1..{MAX_BUILD_NUMBER}')
    return build


def parse_manifest(text: str) -> dict[str, str]:
    entries: dict[str, str] = {}
    for lineno, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        if '=' not in line:
            fail(f'manifest line {lineno} is missing "=": {raw!r}')
        key, value = line.split('=', 1)
        key = key.strip()
        value = value.strip()
        if not key:
            fail(f'manifest line {lineno} has an empty key')
        if key in entries:
            fail(f'manifest defines duplicate key {key!r} at line {lineno}')
        entries[key] = value
    return entries


def stamp_manifest(source_text: str, version: str, build: int) -> tuple[str, dict[str, str]]:
    major, minor, _patch = parse_version(version)
    build = validate_build(build)
    if major == 0 and minor == 0 and build == 0:
        fail('stamped manifest version cannot be 0.0.0')

    # Validate syntax and duplicate keys in source manifest first.
    parse_manifest(source_text)

    updates = {
        'major_version': str(major),
        'minor_version': str(minor),
        'build_version': str(build),
    }
    seen: set[str] = set()
    out_lines: list[str] = []
    for raw in source_text.replace('\r\n', '\n').replace('\r', '\n').split('\n'):
        stripped = raw.strip()
        if stripped and not stripped.startswith('#') and '=' in stripped:
            key = stripped.split('=', 1)[0].strip()
            if key in updates:
                out_lines.append(f'{key}={updates[key]}')
                seen.add(key)
                continue
        out_lines.append(raw)

    # Drop trailing empty lines before ensuring a single trailing LF.
    while out_lines and out_lines[-1] == '':
        out_lines.pop()

    missing = [k for k in ('major_version', 'minor_version', 'build_version') if k not in seen]
    if missing:
        fail(f'source manifest is missing required version key(s): {", ".join(missing)}')

    stamped_text = '\n'.join(out_lines) + '\n'
    return stamped_text, parse_manifest(stamped_text)


def image_dimensions(data: bytes, path_label: str) -> tuple[str, int, int]:
    """Read (format, width, height) for a PNG or JPEG image using Python stdlib only."""
    # PNG: 8-byte signature + length (4) + 'IHDR' (4) + width (4) + height (4)
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        if len(data) < 24 or data[12:16] != b'IHDR':
            fail(f'{path_label}: corrupt PNG header')
        width, height = struct.unpack('>II', data[16:24])
        if width <= 0 or height <= 0:
            fail(f'{path_label}: invalid PNG dimensions {width}x{height}')
        return 'PNG', width, height

    # JPEG: SOI (0xFF 0xD8), then scan segments for a SOF marker carrying dimensions.
    if data.startswith(b'\xff\xd8'):
        sof_markers = {
            0xC0, 0xC1, 0xC2, 0xC3,
            0xC5, 0xC6, 0xC7,
            0xC9, 0xCA, 0xCB,
            0xCD, 0xCE, 0xCF,
        }
        standalone = {0x01, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9}
        pos = 2
        length = len(data)
        while pos < length:
            while pos < length and data[pos] != 0xFF:
                pos += 1
            while pos < length and data[pos] == 0xFF:
                pos += 1
            if pos >= length:
                break
            marker = data[pos]
            pos += 1
            if marker in standalone:
                continue
            if marker == 0xDA:  # Start of Scan; dimensions must appear before SOS
                break
            if pos + 2 > length:
                break
            seg_len = struct.unpack('>H', data[pos:pos + 2])[0]
            if seg_len < 2 or pos + seg_len > length:
                fail(f'{path_label}: corrupt JPEG segment length')
            if marker in sof_markers:
                if seg_len < 7:
                    fail(f'{path_label}: truncated JPEG SOF segment')
                height, width = struct.unpack('>HH', data[pos + 3:pos + 7])
                if width <= 0 or height <= 0:
                    fail(f'{path_label}: invalid JPEG dimensions {width}x{height}')
                return 'JPEG', width, height
            pos += seg_len
        fail(f'{path_label}: could not read JPEG dimensions (no SOF marker found)')

    fail(f'{path_label}: unsupported image format (Roku requires PNG or JPEG)')
    raise AssertionError('unreachable')


def should_exclude(relpath: str) -> bool:
    if relpath in EXCLUDED_RELPATHS:
        return True
    parts = relpath.split('/')
    for part in parts:
        if not part or part.startswith('.') or part in EXCLUDED_BASENAMES:
            return True
    if parts[-1].endswith(EXCLUDED_SUFFIXES):
        return True
    return False


def collect_files(source_dir: pathlib.Path) -> list[tuple[str, pathlib.Path]]:
    source_root = source_dir.resolve()
    if not source_root.is_dir():
        fail(f'source directory does not exist: {source_dir}')

    collected: list[tuple[str, pathlib.Path]] = []
    for top in INCLUDED_DIRS:
        top_dir = source_root / top
        if not top_dir.is_dir():
            fail(f'required Roku directory missing: {top}/')
        for dirpath, dirnames, filenames in os.walk(top_dir):
            dirnames[:] = sorted(
                d for d in dirnames
                if not d.startswith('.') and d not in EXCLUDED_BASENAMES
            )
            for fname in sorted(filenames):
                full_path = pathlib.Path(dirpath) / fname
                rel = full_path.relative_to(source_root).as_posix()
                if should_exclude(rel):
                    continue
                if full_path.is_symlink():
                    target = full_path.resolve()
                    try:
                        target.relative_to(source_root)
                    except ValueError:
                        fail(f'symlink escapes source tree: {rel} -> {target}')
                if not full_path.is_file():
                    continue
                collected.append((rel, full_path))

    collected.sort(key=lambda item: item[0])
    return collected


def validate_package(
    manifest: dict[str, str],
    files_by_rel: dict[str, pathlib.Path],
) -> None:
    # 1. Required manifest keys.
    for key in REQUIRED_MANIFEST_KEYS:
        if not manifest.get(key):
            fail(f'manifest is missing required non-empty attribute {key!r}')

    # 2. Version values must be valid integers and not 0.0.0.
    try:
        maj = int(manifest['major_version'])
        min_ = int(manifest['minor_version'])
        bld = int(manifest['build_version'])
    except ValueError as exc:
        fail(f'manifest version fields must be integers: {exc}')
    if maj < 0 or min_ < 0 or bld < 1:
        fail(f'manifest version fields must satisfy major>=0, minor>=0, build>=1 (got {maj}.{min_}.{bld})')

    # 3. UI resolutions, splash color, RSG version, and roInput deep-link flag.
    resolutions = {r.strip().lower() for r in manifest['ui_resolutions'].split(',') if r.strip()}
    if 'fhd' not in resolutions:
        fail(f'manifest ui_resolutions must include "fhd" (got {manifest["ui_resolutions"]!r})')
    if not HEX_COLOR_RE.match(manifest['splash_color']):
        fail(f'manifest splash_color must be #RRGGBB (got {manifest["splash_color"]!r})')
    rsg_match = RSG_VERSION_RE.match(manifest['rsg_version'])
    if not rsg_match or (int(rsg_match.group(1)), int(rsg_match.group(2))) < (1, 2):
        fail(f'manifest rsg_version must be >= 1.2 (got {manifest["rsg_version"]!r})')
    if manifest['supports_input_launch'] != '1':
        fail(f'manifest supports_input_launch must be "1" for Roku deep-linking certification (got {manifest["supports_input_launch"]!r})')

    # 4. Core runtime files must be present and dev-only exclusions absent.
    for required in REQUIRED_RUNTIME_FILES:
        if required not in files_by_rel:
            fail(f'required runtime file missing from package: {required}')
    for excluded in EXCLUDED_RELPATHS:
        if excluded in files_by_rel:
            fail(f'dev-only file must not be included in release package: {excluded}')

    # 5. Required Channel Store artwork assets exist inside package and match exact pixel sizes.
    for key, expected_size in REQUIRED_ARTWORK_DIMENSIONS.items():
        uri = manifest[key]
        if not uri.startswith('pkg:/'):
            fail(f'manifest {key} must start with "pkg:/" (got {uri!r})')
        rel = uri[len('pkg:/'):]
        if rel not in files_by_rel:
            fail(f'manifest {key}={uri!r} references missing asset {rel!r}')
        fmt, width, height = image_dimensions(files_by_rel[rel].read_bytes(), f'{key} ({rel})')
        if (width, height) != expected_size:
            fail(
                f'manifest {key} ({rel}) has dimensions {width}x{height} ({fmt}), '
                f'expected exact Roku size {expected_size[0]}x{expected_size[1]}'
            )


def write_deterministic_zip(
    output_path: pathlib.Path,
    entries: list[tuple[str, bytes]],
) -> tuple[int, str]:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    sorted_entries = sorted(entries, key=lambda item: item[0])

    fd, tmp_name = tempfile.mkstemp(prefix='.portico-roku-', suffix='.zip.tmp', dir=str(output_path.parent))
    os.close(fd)
    tmp_path = pathlib.Path(tmp_name)
    try:
        with zipfile.ZipFile(tmp_path, mode='w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
            for arcname, payload in sorted_entries:
                info = zipfile.ZipInfo(filename=arcname, date_time=ZIP_FIXED_TIMESTAMP)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.create_system = 3  # Unix
                info.external_attr = (0o100644 & 0xFFFF) << 16
                zf.writestr(info, payload)

        size_bytes = tmp_path.stat().st_size
        if size_bytes > MAX_PACKAGE_BYTES:
            fail(
                f'packaged zip is {size_bytes} bytes ({size_bytes / (1024 * 1024):.2f} MiB), '
                f'exceeding Roku Channel Store 4 MiB package limit ({MAX_PACKAGE_BYTES} bytes)'
            )

        digest = hashlib.sha256(tmp_path.read_bytes()).hexdigest()
        os.replace(tmp_path, output_path)
        return size_bytes, digest
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def build_package(
    version: str,
    build: int,
    output: pathlib.Path,
    source_dir: pathlib.Path = DEFAULT_SOURCE,
    sha256_file: pathlib.Path | None = None,
) -> dict[str, object]:
    manifest_path = source_dir / 'manifest'
    if not manifest_path.is_file():
        fail(f'source manifest not found: {manifest_path}')

    stamped_manifest_text, manifest_fields = stamp_manifest(
        manifest_path.read_text(encoding='utf-8'),
        version=version,
        build=build,
    )

    files = collect_files(source_dir)
    files_by_rel = dict(files)
    validate_package(manifest_fields, files_by_rel)

    entries: list[tuple[str, bytes]] = [('manifest', stamped_manifest_text.encode('utf-8'))]
    for rel, path in files:
        entries.append((rel, path.read_bytes()))

    size_bytes, digest = write_deterministic_zip(output, entries)
    if sha256_file is not None:
        sha256_file.parent.mkdir(parents=True, exist_ok=True)
        sha256_file.write_text(f'{digest}  {output.name}\n', encoding='utf-8')

    manifest_version = (
        f"{manifest_fields['major_version']}."
        f"{manifest_fields['minor_version']}."
        f"{manifest_fields['build_version']}"
    )
    return {
        'output': str(output),
        'version': version,
        'build': build,
        'manifest_version': manifest_version,
        'file_count': len(entries),
        'size_bytes': size_bytes,
        'sha256': digest,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description='Build a deterministic, Channel-Store-validated Portico Roku release .zip.',
    )
    parser.add_argument('--version', required=True, help='Release version X.Y.Z or X.Y.Z-prerelease (e.g. 0.1.0, 0.1.0-beta.1)')
    parser.add_argument('--build', required=True, type=int, help='Positive monotonic build number (e.g. git rev-list --count)')
    parser.add_argument(
        '-o', '--output',
        type=pathlib.Path,
        help='Output .zip path (default: portico-roku-<version>.zip in current directory)',
    )
    parser.add_argument(
        '--source',
        type=pathlib.Path,
        default=DEFAULT_SOURCE,
        help='Path to Roku app source directory (default: apps/roku)',
    )
    parser.add_argument(
        '--sha256-file',
        type=pathlib.Path,
        default=None,
        help='Optional path to write a sha256sum-formatted checksum file',
    )
    parser.add_argument('--json', action='store_true', dest='as_json', help='Emit machine-readable JSON summary')
    args = parser.parse_args(argv)

    output = args.output if args.output is not None else pathlib.Path(f'portico-roku-{args.version}.zip')
    try:
        result = build_package(
            version=args.version,
            build=args.build,
            output=output,
            source_dir=args.source,
            sha256_file=args.sha256_file,
        )
    except PackageError as exc:
        print(f'package-roku: {exc}', file=sys.stderr)
        return 1

    if args.as_json:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        print(f"output={result['output']}")
        print(f"version={result['version']}")
        print(f"build={result['build']}")
        print(f"manifest_version={result['manifest_version']}")
        print(f"files={result['file_count']}")
        print(f"size_bytes={result['size_bytes']}")
        print(f"sha256={result['sha256']}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
