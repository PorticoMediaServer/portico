"""Fail closed on the Apple subtitle library's LGPL-2.1-or-later compliance and dependency surface."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile

EXPECTED_TARGETS = {
    "ios-arm64",
    "ios-simulator-arm64",
    "ios-simulator-x86_64",
    "tvos-arm64",
    "tvos-simulator-arm64",
}
STEMS = {
    "avcodec",
    "avformat",
    "avutil",
    "swresample",
    "porticosubtitle",
    "ass",
    "freetype",
    "harfbuzz",
    "fribidi",
    "unibreak",
}
FFMPEG_FRAMEWORKS = {"Libavcodec", "Libavformat", "Libavutil", "Libswresample"}
EXPECTED_FRAMEWORKS = {"Lib" + s for s in STEMS}

REQUIRED_COMPONENTS = [
    "PGSSUB_DECODER",
    "DVDSUB_DECODER",
    "DVBSUB_DECODER",
    "OPUS_DECODER",
    "SUP_DEMUXER",
    "VOBSUB_DEMUXER",
    "MATROSKA_DEMUXER",
    "OGG_DEMUXER",
    "DVDSUB_PARSER",
    "DVBSUB_PARSER",
    "OPUS_PARSER",
    "FILE_PROTOCOL",
]
FORBIDDEN_COMPONENTS = [
    "H264_DECODER",
    "HEVC_DECODER",
    "HTTP_PROTOCOL",
    "HTTPS_PROTOCOL",
    "LIBFDK_AAC_DECODER",
    "LIBFDK_AAC_ENCODER",
    "EAC3_DECODER",
    "TRUEHD_DECODER",
    "MLP_DECODER",
    "DCA_DECODER",
]
FORBIDDEN_FFMPEG_CONFIG = [
    "--enable-gpl",
    "--enable-version3",
    "--enable-nonfree",
    "--enable-libfdk-aac",
    "--enable-libx264",
    "--enable-libx265",
    "--enable-gnutls",
    "--enable-mbedtls",
    "--enable-gmp",
    "--enable-libbluray",
    "--enable-libsmbclient",
    "--enable-libdovi",
]
FORBIDDEN_ZERO_DEFINES = ["GPL", "VERSION3", "GPLV3", "LGPLV3", "NONFREE"]
FORBIDDEN_BINARY_LICENCES = (
    b"GPL version 2 or later",
    b"GPL version 3 or later",
    b"LGPL version 3 or later",
    b"nonfree and unredistributable",
)


def _define(text: str, name: str) -> str | None:
    match = re.search(r'#define\s+' + re.escape(name) + r'\s+(?:"((?:[^"\\]|\\.)*)"|(\S+))', text)
    if not match:
        return None
    if match.group(1) is not None:
        return bytes(match.group(1), "utf-8").decode("unicode_escape")
    return match.group(2)


def verify_lock(recipe: Path) -> dict:
    lock = json.loads((recipe / "sources.lock.json").read_text())
    ffmpeg = lock["components"]["ffmpeg"]
    licence = ffmpeg.get("licence", "")
    if not licence.startswith("LGPL-2.1-or-later"):
        raise SystemExit(f"FFmpeg lock licence must start with LGPL-2.1-or-later, got {licence!r}")
    if re.search(r"(?<!L)GPL", licence):
        raise SystemExit(f"FFmpeg lock licence must not reference GPL: {licence!r}")
    licence_files = set(ffmpeg.get("licenceFiles", []))
    if "COPYING.LGPLv2.1" not in licence_files:
        raise SystemExit("FFmpeg lock licenceFiles must include COPYING.LGPLv2.1")
    if licence_files & {"COPYING.GPLv2", "COPYING.GPLv3", "COPYING.LGPLv3"}:
        raise SystemExit(f"FFmpeg lock licenceFiles must not include GPL/v3 texts: {sorted(licence_files)}")
    if "sourceLock" in ffmpeg:
        raise SystemExit("Apple subtitle lock must not reference a GPL Jellyfin sourceLock")
    if not (recipe / "licenses" / "LGPL-2.1.txt").is_file():
        raise SystemExit("Missing licenses/LGPL-2.1.txt in apple-subtitles recipe")
    return lock


def verify_ffmpeg_config(config_h: Path) -> None:
    general = config_h.read_text()
    licence = _define(general, "FFMPEG_LICENSE")
    if licence != "LGPL version 2.1 or later":
        raise SystemExit(f"FFmpeg licence is {licence!r}, expected 'LGPL version 2.1 or later': {config_h}")
    for macro in FORBIDDEN_ZERO_DEFINES:
        value = _define(general, f"CONFIG_{macro}")
        if value != "0":
            raise SystemExit(f"Expected CONFIG_{macro} 0 (got {value!r}): {config_h}")
    configuration = _define(general, "FFMPEG_CONFIGURATION") or ""
    for flag in FORBIDDEN_FFMPEG_CONFIG:
        if re.search(re.escape(flag) + r"(\s|$)", configuration):
            raise SystemExit(f"FFmpeg configured with forbidden flag {flag}: {config_h}")


def verify_ffmpeg_components(components_h: Path) -> None:
    text = components_h.read_text()
    for required in REQUIRED_COMPONENTS:
        if not re.search(r"#define CONFIG_" + required + r" 1\b", text):
            raise SystemExit(f"Missing {required}: {components_h}")
    for forbidden in FORBIDDEN_COMPONENTS:
        if re.search(r"#define CONFIG_" + forbidden + r" 1\b", text):
            raise SystemExit(f"Unexpected forbidden feature {forbidden}: {components_h}")
    if re.search(r"#define CONFIG_[A-Z0-9_]+_(ENCODER|MUXER) 1\b", text):
        raise SystemExit(f"Unexpected encoder or muxer enabled: {components_h}")


def verify_ffmpeg_binary(name: str, blob: bytes, label: str) -> None:
    if name not in FFMPEG_FRAMEWORKS:
        return
    if b"LGPL version 2.1 or later" not in blob:
        raise SystemExit(f"{label} does not carry the LGPL 2.1 licence string")
    stripped = blob.replace(b"LGPL version 2.1 or later", b"")
    for forbidden in FORBIDDEN_BINARY_LICENCES:
        if forbidden in stripped:
            raise SystemExit(f"{label} carries forbidden licence string {forbidden.decode()!r}")


def verify_notices_and_source(out: Path, lock: dict) -> None:
    notices_file = out / "notices/THIRD-PARTY-NOTICES.txt"
    if not notices_file.is_file():
        raise SystemExit("Missing notices/THIRD-PARTY-NOTICES.txt")
    notices_text = notices_file.read_text()
    if "LGPL-2.1-or-later" not in notices_text and "Lesser General Public License, version 2.1" not in notices_text:
        raise SystemExit("THIRD-PARTY-NOTICES.txt does not document LGPL-2.1-or-later")
    if "GPL-3.0-or-later" in notices_text:
        raise SystemExit("THIRD-PARTY-NOTICES.txt must not claim GPL-3.0-or-later")
    for name, entry in lock["components"].items():
        if f"{name} {entry['version']}" not in notices_text:
            raise SystemExit(f"THIRD-PARTY-NOTICES.txt does not cover {name} {entry['version']}")
    if not (out / "notices/ffmpeg/COPYING.LGPLv2.1").is_file():
        raise SystemExit("Missing extracted notices/ffmpeg/COPYING.LGPLv2.1")

    bundle_name = f"portico-apple-subtitles-source-r{lock['revision']}.tar"
    bundle = out / "source" / bundle_name
    if not bundle.is_file():
        raise SystemExit(f"Missing corresponding source bundle: {bundle}")
    sums_file = out / "source/SHA256SUMS"
    if not sums_file.is_file():
        raise SystemExit("Missing source/SHA256SUMS")
    expected_sum = hashlib.sha256(bundle.read_bytes()).hexdigest()
    recorded_lines = [line.strip() for line in sums_file.read_text().splitlines() if line.strip()]
    if f"{expected_sum}  {bundle_name}" not in recorded_lines:
        raise SystemExit(f"source/SHA256SUMS does not match {bundle_name}")

    with tarfile.open(bundle) as tar:
        members = {Path(m).name for m in tar.getnames()}
    for name, entry in lock["components"].items():
        if entry["file"] not in members:
            raise SystemExit(f"Corresponding source bundle lacks {name} archive {entry['file']}")
    for required_recipe in ("sources.lock.json", "build-apple.sh", "common.sh", "notices.py", "verify.py", "LGPL-2.1.txt"):
        if required_recipe not in members:
            raise SystemExit(f"Corresponding source bundle lacks recipe file {required_recipe}")


def verify_build(out: Path, recipe: Path | None = None, otool=None) -> list[dict]:
    recipe = recipe or Path(__file__).resolve().parent
    lock = verify_lock(recipe)

    configs = sorted((out / "meta").glob("*/ffmpeg-config_components.h"))
    if {c.parent.name for c in configs} != EXPECTED_TARGETS:
        raise SystemExit("Expected configuration headers for all five Apple targets")
    for config in configs:
        verify_ffmpeg_components(config)
        verify_ffmpeg_config(config.with_name("ffmpeg-config.h"))

    if otool is None:
        otool = lambda binary: subprocess.check_output(["otool", "-L", str(binary)], text=True)

    manifest = []
    for xc in sorted((out / "xcframeworks").glob("*.xcframework")):
        if xc.stem not in EXPECTED_FRAMEWORKS:
            raise SystemExit(f"Unexpected framework {xc}")
        for binary in sorted(xc.glob("*/*.framework/" + xc.stem)):
            links = otool(binary)
            for line in links.splitlines():
                if not line[:1].isspace():
                    continue
                dep = line.strip().split(" ")[0]
                if dep.startswith(("/System/Library/", "/usr/lib/")):
                    continue
                if not any(dep == f"@rpath/{name}.framework/{name}" for name in EXPECTED_FRAMEWORKS):
                    raise SystemExit(f"Unexpected dependency {dep}: {binary}")
            blob = binary.read_bytes()
            verify_ffmpeg_binary(xc.stem, blob, str(binary.relative_to(out)))
            manifest.append({
                "path": str(binary.relative_to(out)),
                "sha256": hashlib.sha256(blob).hexdigest(),
                "bytes": binary.stat().st_size,
            })

    if {xc.stem for xc in (out / "xcframeworks").glob("*.xcframework")} != EXPECTED_FRAMEWORKS or len(manifest) != 40:
        raise SystemExit("Missing framework slice")

    verify_notices_and_source(out, lock)
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        raise SystemExit("Usage: verify.py <out-apple-dir>")
    manifest = verify_build(Path(argv[1]))
    print(f"Verified {len(manifest)} subtitle framework slices (LGPL-2.1-or-later)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
