#!/usr/bin/env python3
"""Prepare entry-bound dependency roots for historical ratchet commits.

Inspects the dependency_environment of the current checkout against every
historical commit evaluated by the live ratchets (merge-base, predecessor,
and merge-queue increments). Exits 0 and prints nothing when all historical
commits share the checkout's dependency environment. Otherwise materializes
and installs each distinct historical dependency root under --dest and prints
their os.pathsep-separated paths on stdout.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import posixpath
import shutil
import subprocess
import sys

from ratchet_base import merge_base, queue_increments
from ratchet_runtime import (
    Budget,
    DEPENDENCY_FIELDS,
    GitBlobs,
    INSTALLED_APPS,
    RatchetFailure,
    TOOL_ROOT,
    _manifest_workspaces,
    _read_regular_file,
    dependency_environment,
    dependency_input,
    environment_key,
    installed_directories,
    read_dependency_environment,
)

LOCKFILE_NAMES = ('package-lock.json', 'npm-shrinkwrap.json')


def _default_installer(cwd, label, command):
    print(f'Installing historical dependencies for {label} in {cwd}', file=sys.stderr, flush=True)
    subprocess.run(command, cwd=cwd, check=True, stdout=sys.stderr, stderr=sys.stderr)


def _current_workspaces(root):
    tracked = subprocess.run(
        ['git', 'ls-files', '-z', '--', 'package.json'],
        cwd=root,
        check=True,
        capture_output=True,
    ).stdout.decode().split('\0')
    if 'package.json' not in tracked:
        return []
    data, _ = _read_regular_file(root, 'package.json', 'dependency input')
    return _manifest_workspaces(data)


def _walk_file_specs(value, out):
    if isinstance(value, str):
        if value.startswith('file:'):
            out.append(value)
    elif isinstance(value, dict):
        for child in value.values():
            _walk_file_specs(child, out)
    elif isinstance(value, list):
        for child in value:
            _walk_file_specs(child, out)


def _resolve_local_file_spec(manifest_path, base_dir, spec):
    raw = spec[len('file:'):]
    if not raw:
        return None
    if raw.startswith('/'):
        raise RatchetFailure(f'Absolute file dependency is forbidden: {manifest_path} -> {spec}')
    joined = posixpath.normpath(posixpath.join(base_dir, raw) if base_dir else raw)
    if joined in ('', '.', '..') or joined.startswith('../') or joined.startswith('/'):
        raise RatchetFailure(f'Local file dependency escapes repository root: {manifest_path} -> {spec}')
    return joined


def _extract_local_file_paths(manifest_path, data):
    name = Path(manifest_path).name
    if name not in {'package.json', *LOCKFILE_NAMES}:
        return []
    try:
        parsed = json.loads(data)
    except (json.JSONDecodeError, UnicodeError) as error:
        raise RatchetFailure(f'Invalid dependency JSON {manifest_path}: {error}') from error
    if not isinstance(parsed, dict):
        return []
    parent = posixpath.dirname(manifest_path)
    resolved_paths = []
    if name == 'package.json':
        specs = []
        for field in DEPENDENCY_FIELDS:
            if field in parsed:
                _walk_file_specs(parsed[field], specs)
        for spec in specs:
            joined = _resolve_local_file_spec(manifest_path, parent, spec)
            if joined:
                resolved_paths.append(joined)
    else:
        packages = parsed.get('packages')
        if isinstance(packages, dict):
            for pkg_key, pkg_meta in packages.items():
                if not isinstance(pkg_meta, dict):
                    continue
                resolved_val = pkg_meta.get('resolved')
                if isinstance(resolved_val, str) and resolved_val.startswith('file:'):
                    joined = _resolve_local_file_spec(manifest_path, parent, resolved_val)
                    if joined:
                        resolved_paths.append(joined)
                if pkg_key == '' or (not pkg_key.startswith('node_modules/') and '/node_modules/' not in pkg_key):
                    pkg_dir = posixpath.join(parent, pkg_key) if parent and pkg_key else (pkg_key or parent)
                    pkg_specs = []
                    for field in DEPENDENCY_FIELDS:
                        if field in pkg_meta:
                            _walk_file_specs(pkg_meta[field], pkg_specs)
                    for spec in pkg_specs:
                        joined = _resolve_local_file_spec(manifest_path, pkg_dir, spec)
                        if joined:
                            resolved_paths.append(joined)
    return list(dict.fromkeys(resolved_paths))


def _resolve_commit(root, ref):
    return subprocess.run(
        ['git', 'rev-parse', '--verify', ref + '^{commit}'],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def _historical_commits(root, base=None, predecessor=None, queue_head=None):
    if queue_head and not base:
        raise ValueError('--queue-head requires --base')
    base = _resolve_commit(root, base) if base else None
    predecessor = _resolve_commit(root, predecessor) if predecessor else None
    queue_head = _resolve_commit(root, queue_head) if queue_head else None
    commits = []
    if queue_head:
        for parent, entry in queue_increments(root, predecessor or base, queue_head):
            commits.append(parent)
            commits.append(entry)
    for ref in (base, predecessor):
        if ref:
            commits.append(merge_base(root, ref))
    return list(dict.fromkeys(commits))


def _materialize_regular_blobs(git, entries, paths, destination):
    wanted = {}
    for path in sorted(paths):
        mode, kind, oid = entries[path]
        if mode not in {'100644', '100755'} or kind != 'blob':
            raise RatchetFailure(f'Historical dependency input {path} is not a regular blob; symlinks are forbidden')
        wanted[path] = (mode, oid)
    blobs = git.load(oid for _, oid in wanted.values())
    for path, (mode, oid) in wanted.items():
        at = destination / path
        at.parent.mkdir(parents=True, exist_ok=True)
        at.write_bytes(blobs[oid])
        at.chmod(0o755 if mode == '100755' else 0o644)


def _install_root_or_link(root, target, commit, hist_env, cur_env, hist_workspaces, cur_workspaces, installer):
    hist_root_dirs = {'.', *hist_workspaces}
    cur_root_dirs = {'.', *cur_workspaces}
    hist_root_env = {p: h for p, h in hist_env.items() if str(Path(p).parent) in hist_root_dirs}
    cur_root_env = {p: h for p, h in cur_env.items() if str(Path(p).parent) in cur_root_dirs}
    if hist_root_env == cur_root_env and set(hist_workspaces) == set(cur_workspaces):
        if (root / 'node_modules').is_dir():
            os.symlink((root / 'node_modules').resolve(), target / 'node_modules')
            for workspace in sorted(hist_workspaces):
                ws_modules = root / workspace / 'node_modules'
                if ws_modules.is_dir():
                    (target / workspace).mkdir(parents=True, exist_ok=True)
                    os.symlink(ws_modules.resolve(), target / workspace / 'node_modules')
        return
    if any((target / name).is_file() for name in LOCKFILE_NAMES):
        installer(target, 'root', ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'])
    elif hist_root_env:
        raise RatchetFailure(
            f'Cannot install historical root dependencies for {commit[:12]}: missing package-lock.json or npm-shrinkwrap.json'
        )


def _install_app_or_link(root, target, commit, app, hist_env, cur_env, installer):
    hist_app_env = {p: h for p, h in hist_env.items() if str(Path(p).parent) == app}
    cur_app_env = {p: h for p, h in cur_env.items() if str(Path(p).parent) == app}
    if not hist_app_env:
        return
    if hist_app_env == cur_app_env and (root / app / 'node_modules').is_dir():
        (target / app).mkdir(parents=True, exist_ok=True)
        os.symlink((root / app / 'node_modules').resolve(), target / app / 'node_modules')
        return
    if any((target / app / name).is_file() for name in LOCKFILE_NAMES):
        installer(
            target / app,
            app,
            ['npm', 'ci', '--ignore-scripts', '--legacy-peer-deps', '--workspaces=false', '--no-audit', '--no-fund'],
        )
    else:
        raise RatchetFailure(
            f'Cannot install historical dependencies for {app} at {commit[:12]}: missing package-lock.json or npm-shrinkwrap.json'
        )


def prepare_dependency_roots(root, dest, base=None, predecessor=None, queue_head=None, installer=None):
    root = Path(root).resolve()
    dest = Path(dest)
    installer = installer or _default_installer
    commits = _historical_commits(root, base=base, predecessor=predecessor, queue_head=queue_head)
    if not commits:
        return []

    cur_env = read_dependency_environment(root, git_tracked=True)
    cur_key = environment_key(cur_env)
    cur_workspaces = _current_workspaces(root)

    git = GitBlobs(root, Budget(360))
    seen = {cur_key}
    prepared = []

    for commit in commits:
        _, entries = git.tree(commit)
        dep_entries = {p: record for p, record in entries.items() if dependency_input(p)}
        for path, (mode, kind, _) in dep_entries.items():
            if mode not in {'100644', '100755'} or kind != 'blob':
                raise RatchetFailure(f'Historical dependency input {path} is not a regular blob; symlinks are forbidden')
        blobs = git.load(record[2] for record in dep_entries.values())
        hist_records = {p: (mode, oid, blobs[oid]) for p, (mode, _, oid) in dep_entries.items()}
        hist_env = dependency_environment(hist_records)
        hist_key = environment_key(hist_env)
        if hist_key in seen:
            continue
        seen.add(hist_key)

        env_hash = hashlib.sha256(json.dumps(list(hist_key), separators=(',', ':')).encode()).hexdigest()[:24]
        dest.mkdir(parents=True, exist_ok=True)
        target = dest.resolve() / env_hash
        if target.exists() or target.is_symlink():
            if target.is_symlink() or target.is_file():
                target.unlink()
            else:
                shutil.rmtree(target)
        target.mkdir()
        try:
            hist_installed = installed_directories(hist_records)
            hist_workspaces = _manifest_workspaces(hist_records['package.json'][2]) if 'package.json' in hist_records else []
            local_refs = set()
            for path, (mode, _, data) in hist_records.items():
                if str(Path(path).parent) not in hist_installed:
                    continue
                at = target / path
                at.parent.mkdir(parents=True, exist_ok=True)
                at.write_bytes(data)
                at.chmod(0o755 if mode == '100755' else 0o644)
                for local_path in _extract_local_file_paths(path, data):
                    if local_path in entries:
                        local_refs.add(local_path)
                    else:
                        prefix = local_path + '/'
                        for entry_path in entries:
                            if entry_path.startswith(prefix):
                                local_refs.add(entry_path)
            if local_refs:
                _materialize_regular_blobs(git, entries, local_refs, target)

            _install_root_or_link(root, target, commit, hist_env, cur_env, hist_workspaces, cur_workspaces, installer)
            for app in INSTALLED_APPS:
                _install_app_or_link(root, target, commit, app, hist_env, cur_env, installer)

            verified = environment_key(read_dependency_environment(target, git_tracked=False))
            if verified != hist_key:
                raise RatchetFailure(f'Prepared dependency root for {commit[:12]} failed environment verification')
            prepared.append(target)
        except Exception:
            shutil.rmtree(target, ignore_errors=True)
            raise

    return prepared


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base')
    parser.add_argument('--predecessor')
    parser.add_argument('--queue-head')
    parser.add_argument('--dest', required=True)
    parser.add_argument('--root', default=str(TOOL_ROOT))
    args = parser.parse_args(argv)
    try:
        prepared = prepare_dependency_roots(
            args.root,
            args.dest,
            base=args.base,
            predecessor=args.predecessor,
            queue_head=args.queue_head,
        )
    except (ValueError, OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f'Ratchet dependency preparation failed: {error}', file=sys.stderr)
        return 1
    if prepared:
        print(os.pathsep.join(str(path) for path in prepared))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
