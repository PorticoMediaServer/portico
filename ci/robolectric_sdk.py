"""Provision checked Robolectric SDK jars before offline JVM tests start."""
import argparse
import hashlib
import json
from pathlib import Path
import random
import re
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
REPOSITORIES = (
    'https://repo.maven.apache.org/maven2/org/robolectric/android-all-instrumented',
    'https://maven-central.storage-download.googleapis.com/maven2/org/robolectric/android-all-instrumented',
    'https://repo1.maven.org/maven2/org/robolectric/android-all-instrumented',
)
REPOSITORY = REPOSITORIES[0]
RETRYABLE_CURL_EXIT_CODES = frozenset({6, 7, 22, 28, 35, 52, 56, 92})
CURL_RETRIES = 5
CURL_RETRY_DELAY_SECONDS = 5
CURL_RETRY_MAX_TIME_SECONDS = 1800
CURL_CONNECT_TIMEOUT_SECONDS = 15
CURL_MAX_TIME_SECONDS = 600
DOWNLOAD_ROUNDS = 2
BACKOFF_BASE_SECONDS = 5.0
BACKOFF_MAX_JITTER_SECONDS = 5.0


def checked(path, digest):
    with path.open('rb') as source:
        actual = hashlib.file_digest(source, 'sha512').hexdigest()
    if actual != digest:
        raise ValueError(f'Robolectric SDK checksum mismatch: {path.name}')


def _curl_command(url, destination):
    return [
        'curl', '--fail', '--location', '--silent', '--show-error',
        '--retry', str(CURL_RETRIES), '--retry-all-errors',
        '--retry-delay', str(CURL_RETRY_DELAY_SECONDS),
        '--retry-max-time', str(CURL_RETRY_MAX_TIME_SECONDS),
        '--connect-timeout', str(CURL_CONNECT_TIMEOUT_SECONDS),
        '--max-time', str(CURL_MAX_TIME_SECONDS),
        '--output', str(destination), url,
    ]


def _format_stderr(stderr):
    if not stderr:
        return ''
    if isinstance(stderr, bytes):
        stderr = stderr.decode('utf-8', errors='replace')
    summary = ' '.join(stderr.strip().splitlines())
    return f': {summary}' if summary else ''


def _download_with_retries(version, name, destination):
    # Retry only dependency acquisition, before any test begins. A failed
    # download or checksum fails setup; no test is skipped or retried.
    attempts = [repo for _ in range(DOWNLOAD_ROUNDS) for repo in REPOSITORIES]
    total = len(attempts)
    for index, repository in enumerate(attempts, start=1):
        url = f'{repository}/{version}/{name}'
        try:
            subprocess.run(_curl_command(url, destination), check=True)
            return
        except subprocess.CalledProcessError as exc:
            destination.unlink(missing_ok=True)
            detail = _format_stderr(exc.stderr)
            retryable = exc.returncode in RETRYABLE_CURL_EXIT_CODES
            if not retryable or index == total:
                print(
                    f'Robolectric SDK download failed on attempt {index}/{total} '
                    f'for {name} from {url} (curl exit {exc.returncode}){detail}',
                    file=sys.stderr,
                    flush=True,
                )
                raise
            delay = BACKOFF_BASE_SECONDS * (2 ** (index - 1)) + random.uniform(0.0, BACKOFF_MAX_JITTER_SECONDS)
            print(
                f'Robolectric SDK download attempt {index}/{total} failed '
                f'for {name} from {url} (curl exit {exc.returncode}){detail}; '
                f'retrying in {delay:.1f}s',
                file=sys.stderr,
                flush=True,
            )
            time.sleep(delay)


def provision(directory, sdk):
    version, digest = sdk['version'], sdk['sha512']
    if not re.fullmatch(r'[A-Za-z0-9_.-]+', version) or not re.fullmatch(r'[a-f0-9]{128}', digest):
        raise ValueError('Invalid pinned Robolectric SDK')
    name = f'android-all-instrumented-{version}.jar'
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / name
    if target.exists():
        checked(target, digest)  # A cache hit is never an integrity exemption.
        return target
    with tempfile.NamedTemporaryFile(dir=directory, prefix=name + '.', delete=False) as temporary:
        pending = Path(temporary.name)
    try:
        _download_with_retries(version, name, pending)
        checked(pending, digest)
        pending.replace(target)
    finally:
        pending.unlink(missing_ok=True)
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', required=True, type=Path)
    args = parser.parse_args()
    manifest = json.loads((ROOT / 'ci/robolectric-sdk.json').read_text())
    gradle = (ROOT / 'apps/native/android/app/build.gradle').read_text()
    if f'org.robolectric:robolectric:{manifest["robolectric"]}' not in gradle:
        raise ValueError('Update the pinned SDK manifest for the configured Robolectric version')
    for sdk in manifest['sdks']:
        print(f'Checked API {sdk["api"]}: {provision(args.directory, sdk).name}')


if __name__ == '__main__':
    main()
