#!/usr/bin/env python3
"""The one version and build number a Portico release stamps into every product.

Every product in a Portico release shares one SemVer version chosen by the person who
starts the release workflow:
  - 0.0.0: proof run (PR or branch dispatch), unsealed, never drafted.
  - 0.0.N: internal release, unsealed (UNSEALED-NOT-FOR-USE).
  - >= 0.1.0 (e.g. 0.1.0, 0.1.1, 1.0.0, optional -beta.N / -rc.N prereleases):
    sealed public release.

The build number is the release commit's position on main (`git rev-list --count`), the
same for every product. Main is append-only, so it only rises, and the same commit
always gets the same number.

  release-version.py identity --version 0.1.0 --commit <sha> [--existing v0.0.1,...]
      Checks the version and that the commit is on origin/main; prints version=, tag=,
      build=, sealed= and prerelease= lines (for $GITHUB_OUTPUT).
  release-version.py identity --proof --commit <sha>
      A proof run (a pull request, or a dispatch on a branch): version 0.0.0, sealed=false,
      no draft, and the commit need not be on main; the build number is still its commit count.
  release-version.py stamp --version 0.1.0 --build N --product vega|desktop|roku
      Writes the version into that product's manifest in this checkout (never committed).
      Android and Apple take theirs as build arguments instead (see RELEASING.md).
"""
import argparse
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
NUMERIC = r'(?:0|[1-9][0-9]*)'
PRERELEASE_IDENT = r'(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
PRERELEASE = rf'{PRERELEASE_IDENT}(?:\.{PRERELEASE_IDENT})*'
SEMVER = re.compile(rf'^({NUMERIC})\.({NUMERIC})\.({NUMERIC})(?:-({PRERELEASE}))?$')
TAG = re.compile(rf'^v({NUMERIC})\.({NUMERIC})\.({NUMERIC})(?:-({PRERELEASE}))?(?:\+[0-9A-Za-z.-]+)?$')
ANDROID_MAX_VERSION_CODE = 2_100_000_000


def fail(message):
    raise SystemExit('release-version: ' + message)


def parse_semver(version):
    match = SEMVER.match(version)
    if not match:
        fail(f'{version!r} is not a valid SemVer release version (e.g. 0.1.0, 0.1.0-beta.1, 0.0.1)')
    core = tuple(int(match.group(i)) for i in (1, 2, 3))
    pre = tuple(match.group(4).split('.')) if match.group(4) else ()
    if core[:2] == (0, 0) and pre:
        fail(f'{version!r} is not allowed: 0.0.x internal/proof versions cannot have prerelease labels')
    return core, pre


def sort_key(core, pre):
    """SemVer 2.0.0 §11 precedence sort key."""
    if not pre:
        return (core, 1, ())
    parts = tuple((0, int(part)) if part.isascii() and part.isdigit() else (1, part) for part in pre)
    return (core, 0, parts)


def parse(version):
    return sort_key(*parse_semver(version))


def is_sealed(version):
    core, _ = parse_semver(version)
    return core[:2] >= (0, 1)


def is_prerelease(version):
    _, pre = parse_semver(version)
    return bool(pre)


def check_version(version, existing):
    candidate = parse(version)
    released = []
    for tag in existing:
        match = TAG.match(tag)
        if match:
            core = tuple(int(match.group(i)) for i in (1, 2, 3))
            pre = tuple(match.group(4).split('.')) if match.group(4) else ()
            released.append((sort_key(core, pre), tag[1:]))
    if released:
        highest_key, highest_label = max(released, key=lambda item: item[0])
        if candidate <= highest_key:
            fail(f'{version} is not higher than the highest existing release or tag ({highest_label})')
    return version


def git(*args):
    return subprocess.run(['git', '-C', str(ROOT), *args], check=True, capture_output=True, text=True).stdout.strip()


def build_number(commit, main_ref='origin/main', proof=False):
    if not proof and subprocess.run(['git', '-C', str(ROOT), 'merge-base', '--is-ancestor', commit, main_ref]).returncode != 0:
        fail(f'{commit} is not on {main_ref}; a release is built only from main')
    number = int(git('rev-list', '--count', commit))
    if not 1 <= number <= ANDROID_MAX_VERSION_CODE:
        fail(f'build number {number} is outside 1..{ANDROID_MAX_VERSION_CODE}')
    return number


def stamp(product, version, build, root=ROOT):
    core, _ = parse_semver(version)
    if product == 'vega':
        path = root / 'apps/vega/manifest.toml'
        text = path.read_text()
        # Only the [package] table's version; [os.version] and module versions stay.
        pattern = re.compile(r'(\[package\][^\[]*?\nversion = )"[^"]*"', re.S)
        new, count = pattern.subn(lambda m: m.group(1) + json.dumps(version), text, count=1)
        if count != 1:
            fail(f'{path} has no [package] version')
        path.write_text(new)
        pkg_path = root / 'apps/vega/package.json'
        if pkg_path.is_file():
            pkg = json.loads(pkg_path.read_text())
            pkg['version'] = version
            pkg_path.write_text(json.dumps(pkg, indent=2) + '\n')
    elif product == 'desktop':
        path = root / 'apps/desktop/src-tauri/tauri.conf.json'
        conf = json.loads(path.read_text())
        conf['version'] = version
        path.write_text(json.dumps(conf, indent=2) + '\n')
    elif product == 'roku':
        path = root / 'apps/roku/manifest'
        text = path.read_text()
        major, minor, _patch = core
        for key, value in (('major_version', major), ('minor_version', minor), ('build_version', build)):
            text, count = re.subn(rf'(?m)^({key}=).*$', rf'\g<1>{value}', text, count=1)
            if count != 1:
                fail(f'{path} has no {key}')
        path.write_text(text)
    else:
        fail(f'unknown product {product!r}')
    return path


def main(argv=None):
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='command', required=True)
    identity = sub.add_parser('identity')
    identity.add_argument('--version')
    identity.add_argument('--proof', action='store_true')
    identity.add_argument('--commit', required=True)
    identity.add_argument('--existing', default='', help='comma-separated existing tags and release tag names')
    identity.add_argument('--main-ref', default='origin/main')
    stamping = sub.add_parser('stamp')
    stamping.add_argument('--version', required=True)
    stamping.add_argument('--build', required=True, type=int)
    stamping.add_argument('--product', required=True, choices=['vega', 'desktop', 'roku'])
    args = parser.parse_args(argv)
    if args.command == 'identity':
        if args.proof:
            version, build = '0.0.0', build_number(args.commit, proof=True)
            sealed, prerelease = False, False
        else:
            if not args.version:
                fail('--version is required for a release')
            version = check_version(args.version, [t for t in args.existing.split(',') if t])
            build = build_number(args.commit, args.main_ref)
            sealed = is_sealed(version)
            prerelease = is_prerelease(version)
        print(
            f'version={version}\n'
            f'tag=v{version}\n'
            f'build={build}\n'
            f'sealed={str(sealed).lower()}\n'
            f'prerelease={str(prerelease).lower()}'
        )
    else:
        parse_semver(args.version)
        print(stamp(args.product, args.version, args.build))


if __name__ == '__main__':
    sys.exit(main())
