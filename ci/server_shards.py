#!/usr/bin/env python3
"""Split the server module's packages across the `server` matrix in merge.yml.

The packages with the slowest tests are pinned to a part. `rest` is defined as every
package that no other part pins, so a new package is always tested without an edit here,
and no package can be tested twice. A pin that names no package fails: after a rename or
removal the slow package would otherwise move into `rest` unnoticed.

Usage, from server/:
  python3 ../ci/server_shards.py PART    print the part's import paths, one per line
"""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODULE = 'github.com/PorticoMediaServer/portico/server'
REST = 'rest'
# Balanced by measured test time. Move a package here when it makes `rest` the slowest part.
PINNED = {
    'engine': ['internal/mediaengine'],
    'streaming': ['internal/streaming'],
    'api': ['internal/api', 'internal/db'],
    'media': ['internal/artwork', 'internal/audiofacts', 'internal/decoder', 'internal/mediaanalysis',
              'internal/mediaexec', 'internal/mediafacts', 'internal/segments', 'internal/streaming/vod'],
}
PARTS = [*PINNED, REST]


def packages():
    """Every package in the module. A failing `go list` raises instead of yielding a partial list.

    `-find` skips resolving imports, so listing needs no module downloads.
    """
    return subprocess.run(['go', 'list', '-find', './...'], cwd=ROOT / 'server', check=True,
                          stdout=subprocess.PIPE, text=True).stdout.split()


def partition(everything):
    """Map each part to its packages: disjoint, never empty, and together exactly `everything`."""
    parts = {part: [f'{MODULE}/{path}' for path in paths] for part, paths in PINNED.items()}
    pinned = [package for part in parts.values() for package in part]
    if len(pinned) != len(set(pinned)): raise ValueError('a package is pinned to two parts')
    missing = sorted(set(pinned) - set(everything))
    if missing: raise ValueError('pinned packages do not exist: ' + ', '.join(missing))
    parts[REST] = [package for package in everything if package not in set(pinned)]
    # `go test` without arguments tests only the current directory, so an empty part would pass.
    if not parts[REST]: raise ValueError('no packages left for ' + REST)
    return parts


if __name__ == '__main__':
    if len(sys.argv) != 2 or sys.argv[1] not in PARTS: sys.exit('usage: server_shards.py ' + '|'.join(PARTS))
    print('\n'.join(partition(packages())[sys.argv[1]]))
