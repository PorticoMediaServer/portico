#!/usr/bin/env python3
"""Sign, rekey, or sideload Portico for Roku on a physical Roku in Developer Mode.

Roku Channel Store requires signing a .pkg directly on a physical Roku device
whose hardware signing key was created with `genkey` (or loaded via `rekey`).

Credentials are NEVER hardcoded and are read only from environment variables or
interactive prompts (getpass):
  ROKU_DEV_HOST          Roku device IP or hostname on your LAN (or --host)
  ROKU_DEV_USER          Developer web username (default: rokudev)
  ROKU_DEV_PASSWORD      Developer Mode web password (prompted if unset)
  ROKU_SIGNING_PASSWORD  genkey / rekey signing password (prompted if unset)

Examples:
  # Sign a packaged release zip into a Channel Store .pkg:
  ROKU_DEV_HOST=192.168.1.50 python3 apps/roku/tools/sign-pkg.py sign \\
      --zip /tmp/portico-roku-0.1.0.zip \\
      --output /tmp/portico-roku-0.1.0.pkg

  # Rekey a replacement Roku device from an existing signed backup .pkg:
  ROKU_DEV_HOST=192.168.1.50 python3 apps/roku/tools/sign-pkg.py rekey \\
      --pkg /secure/backup/portico-key-backup.pkg

  # Sideload a zip onto a physical Roku for QA:
  ROKU_DEV_HOST=192.168.1.50 python3 apps/roku/tools/sign-pkg.py sideload \\
      --zip /tmp/portico-roku-0.1.0.zip
"""
from __future__ import annotations

import argparse
import getpass
import hashlib
import html
import os
import pathlib
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile

MIN_PKG_BYTES = 1024
MAX_PKG_BYTES = 4 * 1024 * 1024  # Roku Channel Store 4 MB package limit
DEFAULT_TIMEOUT = 60

DEV_ONLY_PREFIXES = ('tools/', 'tests/')
DEV_ONLY_FILES = frozenset({
    'README.md',
    'components/screens/KitScreen.brs',
    'components/screens/KitScreen.xml',
})

HOST_RE = re.compile(r'^[A-Za-z0-9.\-:[\]]+$')
PKG_HREF_RE = re.compile(r'''href=["']/?(pkgs/[^"'<>]+\.pkg)["']''', re.IGNORECASE)
PKG_TEXT_RE = re.compile(r'\b(pkgs/[A-Za-z0-9._/%-]+\.pkg)\b', re.IGNORECASE)
DEV_ID_RE = re.compile(r'Dev\s*ID\s*[:=]\s*([A-Fa-f0-9]{16,64})', re.IGNORECASE)
RED_FONT_RE = re.compile(r'<font[^>]*color=["\']?red["\']?[^>]*>(.*?)</font>', re.IGNORECASE | re.DOTALL)
ROKU_MSG_RE = re.compile(r'Roku\.Message\.render\([^,]+,\s*["\']([^"\']+)["\']', re.IGNORECASE)
TAG_RE = re.compile(r'<[^>]+>')


class SignError(RuntimeError):
    """Raised when validation, device communication, or signing fails."""


def normalize_host(raw: str) -> str:
    host = raw.strip()
    if not host:
        raise SignError('Roku host is required (pass --host or set ROKU_DEV_HOST)')
    if host.startswith('https://'):
        raise SignError('Roku Developer Web Server uses plain HTTP on your LAN; pass the IP/hostname without https://')
    if host.startswith('http://'):
        host = host[len('http://'):]
    host = host.rstrip('/')
    if '/' in host or '?' in host or '#' in host or not HOST_RE.match(host):
        raise SignError(f'invalid Roku host {raw!r}; expected LAN IP or hostname (e.g. 192.168.1.50)')
    return host


def read_secret(env_var: str, prompt: str) -> str:
    value = os.environ.get(env_var, '')
    if value:
        return value
    if not sys.stdin.isatty():
        raise SignError(f'{env_var} is not set and stdin is not interactive')
    entered = getpass.getpass(prompt)
    if not entered:
        raise SignError(f'{env_var} cannot be empty')
    return entered


def parse_manifest_bytes(raw: bytes) -> dict[str, str]:
    entries: dict[str, str] = {}
    for line in raw.decode('utf-8', errors='replace').splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith('#') or '=' not in stripped:
            continue
        k, v = stripped.split('=', 1)
        entries[k.strip()] = v.strip()
    return entries


def validate_release_zip(zip_path: pathlib.Path, allow_dev_zip: bool = False) -> dict[str, str]:
    if not zip_path.is_file():
        raise SignError(f'zip file not found: {zip_path}')
    try:
        with zipfile.ZipFile(zip_path, 'r') as zf:
            names = zf.namelist()
            if 'manifest' not in names:
                raise SignError(f'{zip_path} does not contain a root manifest file')
            if not allow_dev_zip:
                for name in names:
                    if name in DEV_ONLY_FILES or name.startswith(DEV_ONLY_PREFIXES):
                        raise SignError(
                            f'{zip_path} contains dev-only file {name!r}; '
                            'package a release zip with scripts/package-roku.py (or pass --allow-dev-zip)'
                        )
            manifest = parse_manifest_bytes(zf.read('manifest'))
    except zipfile.BadZipFile as exc:
        raise SignError(f'{zip_path} is not a valid zip archive: {exc}') from exc

    for key in ('title', 'major_version', 'minor_version', 'build_version'):
        if not manifest.get(key):
            raise SignError(f'{zip_path}: manifest is missing required key {key!r}')
    if (
        manifest['major_version'] == '0'
        and manifest['minor_version'] == '0'
        and manifest['build_version'] == '0'
    ):
        raise SignError(f'{zip_path}: manifest version cannot be 0.0.0')
    return manifest


def encode_multipart(
    fields: list[tuple[str, str]],
    files: list[tuple[str, str, bytes, str]] | None = None,
    boundary: str | None = None,
) -> tuple[bytes, str]:
    """Encode form fields and binary file uploads as multipart/form-data."""
    bound = boundary or f'----PorticoRokuForm{uuid.uuid4().hex}'
    parts: list[bytes] = []
    for name, value in fields:
        parts.append(f'--{bound}\r\n'.encode('ascii'))
        parts.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode('utf-8'))
        parts.append(value.encode('utf-8'))
        parts.append(b'\r\n')
    for field_name, filename, payload, content_type in files or []:
        safe_name = filename.replace('"', '_')
        parts.append(f'--{bound}\r\n'.encode('ascii'))
        parts.append(
            f'Content-Disposition: form-data; name="{field_name}"; filename="{safe_name}"\r\n'.encode('utf-8')
        )
        parts.append(f'Content-Type: {content_type}\r\n\r\n'.encode('ascii'))
        parts.append(payload)
        parts.append(b'\r\n')
    parts.append(f'--{bound}--\r\n'.encode('ascii'))
    body = b''.join(parts)
    return body, f'multipart/form-data; boundary={bound}'


def extract_roku_message(html_text: str) -> str:
    """Extract the most informative status/error snippet from a Roku dev-web HTML page."""
    red = RED_FONT_RE.findall(html_text)
    if red:
        cleaned = ' '.join(html.unescape(TAG_RE.sub(' ', ' '.join(red))).split())
        if cleaned:
            return cleaned
    msgs = ROKU_MSG_RE.findall(html_text)
    if msgs:
        return '; '.join(html.unescape(m).strip() for m in msgs if m.strip())
    plain = ' '.join(html.unescape(TAG_RE.sub(' ', html_text)).split())
    return plain[:300] if plain else 'empty response from Roku device'


def parse_install_result(html_text: str) -> str:
    lower = html_text.lower()
    if 'install success' in lower:
        return 'Install Success'
    if 'identical to previous version' in lower:
        return 'Identical to previous version (already sideloaded)'
    if 'install failure' in lower or 'failure:' in lower or 'invalid' in lower or 'error' in lower:
        raise SignError(f'Roku sideload failed: {extract_roku_message(html_text)}')
    raise SignError(f'unexpected response from /plugin_install: {extract_roku_message(html_text)}')


def parse_package_result(html_text: str) -> str:
    match = PKG_HREF_RE.search(html_text) or PKG_TEXT_RE.search(html_text)
    if match:
        return match.group(1).lstrip('/')
    msg = extract_roku_message(html_text)
    if 'password' in msg.lower():
        raise SignError(f'Roku rejected signing password: {msg}')
    if 'key' in msg.lower():
        raise SignError(f'Roku device has no signing key (run genkey on port 8080 or rekey first): {msg}')
    raise SignError(f'Roku packaging failed: {msg}')


def parse_rekey_result(html_text: str) -> str:
    lower = html_text.lower()
    if 'failure' in lower or 'invalid' in lower or 'error' in lower or 'not a valid' in lower:
        raise SignError(f'Roku rekey failed: {extract_roku_message(html_text)}')
    dev_id = DEV_ID_RE.search(html_text)
    if 'success' in lower or dev_id:
        return f'Rekey succeeded (Dev ID: {dev_id.group(1)})' if dev_id else 'Rekey succeeded'
    raise SignError(f'unexpected response from /plugin_inspect: {extract_roku_message(html_text)}')


def verify_signed_pkg(data: bytes, label: str = 'signed .pkg') -> str:
    size = len(data)
    if size < MIN_PKG_BYTES:
        raise SignError(f'{label} is unexpectedly small ({size} bytes; expected >= {MIN_PKG_BYTES} bytes)')
    if size > MAX_PKG_BYTES:
        raise SignError(
            f'{label} is {size} bytes ({size / (1024 * 1024):.2f} MiB), '
            f'exceeding Roku Channel Store 4 MiB limit ({MAX_PKG_BYTES} bytes)'
        )
    head = data[:256].lstrip().lower()
    if head.startswith((b'<!doctype', b'<html', b'<head', b'<body', b'<?xml')):
        raise SignError(f'{label} appears to be HTML/XML rather than a binary Roku .pkg file')
    return hashlib.sha256(data).hexdigest()


class RokuDevClient:
    """HTTP Digest client for a physical Roku device's Developer Web Server."""

    def __init__(self, host: str, username: str, password: str, timeout: int = DEFAULT_TIMEOUT) -> None:
        self.base_url = f'http://{normalize_host(host)}'
        self.timeout = timeout
        pwd_mgr = urllib.request.HTTPPasswordMgrWithDefaultRealm()
        pwd_mgr.add_password(None, self.base_url + '/', username, password)
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPDigestAuthHandler(pwd_mgr),
            urllib.request.HTTPBasicAuthHandler(pwd_mgr),
        )

    def _request(self, path: str, data: bytes | None = None, content_type: str | None = None) -> bytes:
        url = f'{self.base_url}/{path.lstrip("/")}'
        headers: dict[str, str] = {}
        if content_type is not None:
            headers['Content-Type'] = content_type
        req = urllib.request.Request(url, data=data, headers=headers, method='POST' if data is not None else 'GET')
        try:
            with self.opener.open(req, timeout=self.timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code == 401:
                raise SignError(
                    f'authentication failed against {self.base_url} (HTTP 401); '
                    'check Developer Mode is enabled and ROKU_DEV_PASSWORD matches the device password'
                ) from exc
            body = exc.read().decode('utf-8', errors='replace')
            raise SignError(f'Roku returned HTTP {exc.code} for /{path.lstrip("/")}: {extract_roku_message(body)}') from exc
        except urllib.error.URLError as exc:
            raise SignError(
                f'could not reach Roku at {self.base_url}: {exc.reason}; '
                'check the device is awake, on the same LAN, and in Developer Mode'
            ) from exc

    def check_connection(self) -> None:
        self._request('')

    def sideload(self, zip_path: pathlib.Path) -> str:
        body, ctype = encode_multipart(
            fields=[('mysubmit', 'Install'), ('passwd', '')],
            files=[('archive', zip_path.name, zip_path.read_bytes(), 'application/zip')],
        )
        raw = self._request('plugin_install', data=body, content_type=ctype)
        return parse_install_result(raw.decode('utf-8', errors='replace'))

    def rekey(self, pkg_path: pathlib.Path, signing_password: str) -> str:
        if not pkg_path.is_file():
            raise SignError(f'rekey package not found: {pkg_path}')
        pkg_bytes = pkg_path.read_bytes()
        verify_signed_pkg(pkg_bytes, label=str(pkg_path))
        body, ctype = encode_multipart(
            fields=[('mysubmit', 'Rekey'), ('passwd', signing_password)],
            files=[('archive', pkg_path.name, pkg_bytes, 'application/octet-stream')],
        )
        raw = self._request('plugin_inspect', data=body, content_type=ctype)
        return parse_rekey_result(raw.decode('utf-8', errors='replace'))

    def package(self, app_name: str, signing_password: str, pkg_time_ms: int | None = None) -> bytes:
        ts = pkg_time_ms if pkg_time_ms is not None else int(time.time() * 1000)
        body, ctype = encode_multipart(
            fields=[
                ('mysubmit', 'Package'),
                ('app_name', app_name),
                ('passwd', signing_password),
                ('pkg_time', str(ts)),
            ],
        )
        raw = self._request('plugin_package', data=body, content_type=ctype)
        rel_pkg_path = parse_package_result(raw.decode('utf-8', errors='replace'))
        return self._request(rel_pkg_path)


def write_atomic(output_path: pathlib.Path, payload: bytes) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix='.portico-roku-', suffix='.pkg.tmp', dir=str(output_path.parent))
    os.close(fd)
    tmp_path = pathlib.Path(tmp_name)
    try:
        tmp_path.write_bytes(payload)
        os.replace(tmp_path, output_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def cmd_sign(args: argparse.Namespace) -> int:
    manifest = validate_release_zip(args.zip, allow_dev_zip=args.allow_dev_zip)
    manifest_version = f"{manifest['major_version']}.{manifest['minor_version']}.{manifest['build_version']}"
    app_name = args.app_name or f"{manifest['title']} {manifest_version}"
    zip_sha256 = hashlib.sha256(args.zip.read_bytes()).hexdigest()

    host = normalize_host(args.host or os.environ.get('ROKU_DEV_HOST', ''))
    dev_user = args.dev_user or os.environ.get('ROKU_DEV_USER', 'rokudev')
    dev_password = read_secret('ROKU_DEV_PASSWORD', f'Roku developer password ({dev_user}@{host}): ')
    signing_password = read_secret('ROKU_SIGNING_PASSWORD', 'Roku signing key password (genkey passwd): ')

    client = RokuDevClient(host, dev_user, dev_password, timeout=args.timeout)
    client.check_connection()

    if args.rekey_pkg is not None:
        rekey_status = client.rekey(args.rekey_pkg, signing_password)
        print(f'rekey={rekey_status}')

    install_status = client.sideload(args.zip)
    print(f'sideload={install_status}')

    pkg_bytes = client.package(app_name=app_name, signing_password=signing_password)
    pkg_sha256 = verify_signed_pkg(pkg_bytes, label=str(args.output))
    write_atomic(args.output, pkg_bytes)

    if args.sha256_file is not None:
        args.sha256_file.parent.mkdir(parents=True, exist_ok=True)
        args.sha256_file.write_text(f'{pkg_sha256}  {args.output.name}\n', encoding='utf-8')

    print(f'output={args.output}')
    print(f'app_name={app_name}')
    print(f'manifest_version={manifest_version}')
    print(f'size_bytes={len(pkg_bytes)}')
    print(f'sha256={pkg_sha256}')
    print(f'source_zip_sha256={zip_sha256}')
    return 0


def cmd_rekey(args: argparse.Namespace) -> int:
    host = normalize_host(args.host or os.environ.get('ROKU_DEV_HOST', ''))
    dev_user = args.dev_user or os.environ.get('ROKU_DEV_USER', 'rokudev')
    dev_password = read_secret('ROKU_DEV_PASSWORD', f'Roku developer password ({dev_user}@{host}): ')
    signing_password = read_secret('ROKU_SIGNING_PASSWORD', 'Roku signing key password (genkey passwd): ')

    client = RokuDevClient(host, dev_user, dev_password, timeout=args.timeout)
    client.check_connection()
    status = client.rekey(args.pkg, signing_password)
    print(status)
    return 0


def cmd_sideload(args: argparse.Namespace) -> int:
    manifest = validate_release_zip(args.zip, allow_dev_zip=True)
    host = normalize_host(args.host or os.environ.get('ROKU_DEV_HOST', ''))
    dev_user = args.dev_user or os.environ.get('ROKU_DEV_USER', 'rokudev')
    dev_password = read_secret('ROKU_DEV_PASSWORD', f'Roku developer password ({dev_user}@{host}): ')

    client = RokuDevClient(host, dev_user, dev_password, timeout=args.timeout)
    client.check_connection()
    status = client.sideload(args.zip)
    manifest_version = f"{manifest['major_version']}.{manifest['minor_version']}.{manifest['build_version']}"
    print(f'sideload={status}')
    print(f'manifest_version={manifest_version}')
    return 0


def add_common_device_args(subparser: argparse.ArgumentParser) -> None:
    subparser.add_argument('--host', default='', help='Roku LAN IP or hostname (or set ROKU_DEV_HOST)')
    subparser.add_argument('--dev-user', default='', help='Roku developer web username (default: rokudev or ROKU_DEV_USER)')
    subparser.add_argument('--timeout', type=int, default=DEFAULT_TIMEOUT, help=f'HTTP timeout in seconds (default: {DEFAULT_TIMEOUT})')


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description='Sign, rekey, or sideload Portico for Roku using a physical Roku in Developer Mode.',
    )
    sub = parser.add_subparsers(dest='command', required=True)

    p_sign = sub.add_parser('sign', help='Upload a packaged release .zip, sign it on the Roku, and download the verified .pkg')
    add_common_device_args(p_sign)
    p_sign.add_argument('--zip', required=True, type=pathlib.Path, help='Release .zip built by scripts/package-roku.py')
    p_sign.add_argument('-o', '--output', required=True, type=pathlib.Path, help='Output path for the signed .pkg')
    p_sign.add_argument('--app-name', default='', help='Package display name/version label (default: "<title> <major.minor.build>")')
    p_sign.add_argument('--rekey-pkg', type=pathlib.Path, default=None, help='Optional backup .pkg to rekey the Roku before signing')
    p_sign.add_argument('--sha256-file', type=pathlib.Path, default=None, help='Optional path to write a sha256sum file for the .pkg')
    p_sign.add_argument('--allow-dev-zip', action='store_true', help='Allow signing a zip containing dev-only files (not for Store releases)')
    p_sign.set_defaults(func=cmd_sign)

    p_rekey = sub.add_parser('rekey', help='Rekey a physical Roku device from an existing signed backup .pkg')
    add_common_device_args(p_rekey)
    p_rekey.add_argument('--pkg', required=True, type=pathlib.Path, help='Signed backup .pkg created with the original signing key')
    p_rekey.set_defaults(func=cmd_rekey)

    p_side = sub.add_parser('sideload', help='Sideload a .zip onto a physical Roku for QA')
    add_common_device_args(p_side)
    p_side.add_argument('--zip', required=True, type=pathlib.Path, help='Packaged .zip to sideload')
    p_side.set_defaults(func=cmd_sideload)

    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except SignError as exc:
        print(f'sign-pkg: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
