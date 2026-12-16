"""Extract notices only from checksum-verified pinned archives; build the LGPL corresponding source bundle."""
import hashlib
import io
import json
from pathlib import Path
import shutil
import sys
import tarfile

SKIP_RECIPE_PARTS = {"work", "out", "Frameworks", "__pycache__"}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _tar_bytes(tar: tarfile.TarFile, arcname: str, data: bytes, mtime: int, mode: int = 0o644) -> None:
    info = tarfile.TarInfo(arcname)
    info.size = len(data)
    info.mtime = mtime
    info.mode = mode
    info.uid = 0
    info.gid = 0
    info.uname = ""
    info.gname = ""
    tar.addfile(info, io.BytesIO(data))


def _tar_file(tar: tarfile.TarFile, path: Path, arcname: str, mtime: int) -> None:
    info = tar.gettarinfo(str(path), arcname=arcname)
    info.mtime = mtime
    info.uid = 0
    info.gid = 0
    info.uname = ""
    info.gname = ""
    with path.open("rb") as stream:
        tar.addfile(info, stream)


def collect_notices(lock_path: Path, downloads: Path, out: Path) -> Path:
    lock = json.loads(lock_path.read_text())
    recipe = lock_path.parent
    revision = lock["revision"]
    mtime = int(lock.get("sourceDateEpoch", 0))
    notices = out / "notices"
    source = out / "source"
    if notices.exists():
        shutil.rmtree(notices)
    if source.exists():
        shutil.rmtree(source)
    notices.mkdir(parents=True, exist_ok=True)
    source.mkdir(parents=True, exist_ok=True)

    bundle_stem = f"portico-apple-subtitles-source-r{revision}"
    bundle_name = f"{bundle_stem}.tar"
    bundle_path = source / bundle_name

    lgpl = [name for name, entry in lock["components"].items() if "LGPL" in entry["licence"]]
    combined = [
        "Portico Apple subtitles — third-party notices",
        "=" * 45,
        "",
        f"Built from sources.lock.json revision {revision} for Apple (iOS and tvOS).",
        "",
        "Each component below is built as a separate dynamic framework (Lib*.xcframework).",
        "The components licensed under the GNU Lesser General Public License, version 2.1 or",
        f"(at your option) any later version, are: {', '.join(lgpl)}.",
        "You may modify them and relink or replace the frameworks with your own builds.",
        "Complete corresponding source code and the exact build recipe are published as",
        f"{bundle_name} alongside each release.",
        "",
    ]

    verified_archives: list[Path] = []
    for name, entry in lock["components"].items():
        archive = downloads / entry["file"]
        if not archive.is_file():
            raise SystemExit(f"Missing downloaded archive: {name} ({archive})")
        if sha256_file(archive) != entry["sha256"]:
            raise SystemExit(f"Checksum mismatch: {name}")
        verified_archives.append(archive)
        combined.append("-" * 78)
        combined.append(f"{name} {entry['version']}")
        combined.append(f"Licence: {entry['licence']}")
        combined.append(f"Source: {entry['url']}")
        combined.append("")
        with tarfile.open(archive) as tar:
            members = {m.name.split("/", 1)[-1]: m for m in tar.getmembers() if m.isfile()}
            for licence in entry["licenceFiles"]:
                if licence not in members:
                    raise SystemExit(f"Missing licence: {name}/{licence}")
                extracted = tar.extractfile(members[licence])
                if extracted is None:
                    raise SystemExit(f"Unreadable licence: {name}/{licence}")
                data = extracted.read()
                dest = notices / name / licence
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
                combined.append(f"--- {name}/{licence} ---")
                combined.append(data.decode("utf-8", errors="replace").rstrip())
                combined.append("")

    (notices / "THIRD-PARTY-NOTICES.txt").write_text("\n".join(combined) + "\n")

    readme = (
        f"Corresponding source for Portico Apple subtitles, sources.lock.json revision {revision}.\n\n"
        "archives/   pinned upstream source archives exactly as downloaded; their SHA-256 sums\n"
        "            are in recipe/sources.lock.json.\n"
        "recipe/     the build recipe: build-apple.sh, lib/common.sh, notices.py, verify.py,\n"
        "            licenses/LGPL-2.1.txt, core/, apple/Package.swift, test/ and README.md.\n\n"
        "To rebuild offline on macOS with Xcode:\n"
        "  mkdir -p recipe/work/downloads\n"
        "  cp archives/* recipe/work/downloads/\n"
        "  recipe/build-apple.sh\n"
    ).encode("utf-8")

    with tarfile.open(bundle_path, "w") as tar:
        _tar_bytes(tar, f"{bundle_stem}/README.txt", readme, mtime)
        for archive in sorted(verified_archives, key=lambda p: p.name):
            _tar_file(tar, archive, f"{bundle_stem}/archives/{archive.name}", mtime)
        for path in sorted(recipe.rglob("*")):
            rel = path.relative_to(recipe)
            if path.is_file() and not (set(rel.parts) & SKIP_RECIPE_PARTS):
                _tar_file(tar, path, f"{bundle_stem}/recipe/{rel.as_posix()}", mtime)

    (source / "SHA256SUMS").write_text(f"{sha256_file(bundle_path)}  {bundle_name}\n")
    return bundle_path


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        raise SystemExit("Usage: notices.py <sources.lock.json> <downloads-dir> <out-dir>")
    lock_path, downloads, out = map(Path, argv[1:])
    collect_notices(lock_path, downloads, out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
