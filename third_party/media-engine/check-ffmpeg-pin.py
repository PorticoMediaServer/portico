#!/usr/bin/env python3
"""Checks that the media engine and the Portico server are based on the same upstream FFmpeg release.

Usage: check-ffmpeg-pin.py /path/to/server/third_party/ffmpeg/sources.lock.json

The two build different source trees on purpose. The server runs FFmpeg as a separate program
and uses Jellyfin's patched tree under the GPL. The media engine's libraries are loaded into the
app, so they are built from the plain ffmpeg.org release under LGPL 2.1 or later. Their archives
and hashes therefore never match; what must match is the upstream release underneath, so that a
decoder fix taken for one is not missing from the other. This checks that:

- the media engine's version equals the server's "upstreamVersion";
- its tag, URL and file name are that version's official ffmpeg.org release, not the server's tree;
- its licence is recorded as LGPL-2.1-or-later.

Exits 1 (and says what is wrong) when one of these does not hold, 2 when a file cannot be read.
"""
import json
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent


def problems(server: dict, ours: dict) -> list[str]:
    version = ours["version"]
    found = []
    if version != server["upstreamVersion"]:
        found.append(f"version: the server is based on {server['upstreamVersion']!r}, the media engine builds {version!r}")
    archive = f"ffmpeg-{version}.tar.xz"
    official = {"tag": f"n{version}", "url": f"https://ffmpeg.org/releases/{archive}", "file": archive}
    found += [f"{key}: {ours[key]!r} is not the upstream release's {value!r}"
              for key, value in official.items() if ours[key] != value]
    if ours["sha256"] == server["sha256"]:
        found.append("sha256: this is the server's GPL source tree, not the upstream release")
    if not ours["licence"].startswith("LGPL-2.1-or-later"):
        found.append(f"licence: {ours['licence']!r} is not LGPL-2.1-or-later")
    return found


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    try:
        server = json.loads(pathlib.Path(sys.argv[1]).read_text())["ffmpeg"]
        ours = json.loads((HERE / "sources.lock.json").read_text())["components"]["ffmpeg"]
        found = problems(server, ours)
    except (OSError, KeyError, json.JSONDecodeError) as error:
        print(f"Could not read a lock file: {error!r}", file=sys.stderr)
        return 2
    if found:
        print("The media engine's FFmpeg does not line up with the server's:", file=sys.stderr)
        print("\n".join(f"  {line}" for line in found), file=sys.stderr)
        return 1
    print(f"FFmpeg {ours['version']}: the upstream LGPL release the server's {server['tag']} is based on ({ours['sha256']}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
