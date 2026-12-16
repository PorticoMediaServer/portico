"""Unit tests for the Apple subtitles LGPL-2.1-or-later verifier and notice/source bundler."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

RECIPE = Path(__file__).resolve().parent.parent


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


verify = _load("apple_subtitles_verify", RECIPE / "verify.py")
notices = _load("apple_subtitles_notices", RECIPE / "notices.py")


def _write_tar(path: Path, root_dir: str, files: dict[str, bytes]) -> str:
    mode = "w:xz" if path.name.endswith(".tar.xz") else "w:gz" if path.name.endswith(".tar.gz") else "w"
    with tarfile.open(path, mode) as tar:
        for rel, data in files.items():
            info = tarfile.TarInfo(f"{root_dir}/{rel}")
            info.size = len(data)
            info.mtime = 1790508678
            tar.addfile(info, io.BytesIO(data))
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _valid_config_h(extra_flags: str = "", overrides: dict[str, str] | None = None) -> str:
    values = {
        "FFMPEG_LICENSE": '"LGPL version 2.1 or later"',
        "FFMPEG_CONFIGURATION": f'"--disable-gpl --disable-version3 --disable-nonfree{extra_flags}"',
        "CONFIG_GPL": "0",
        "CONFIG_VERSION3": "0",
        "CONFIG_GPLV3": "0",
        "CONFIG_LGPLV3": "0",
        "CONFIG_NONFREE": "0",
    }
    if overrides:
        values.update(overrides)
    return "\n".join(f"#define {k} {v}" for k, v in values.items()) + "\n"


def _valid_components_h(extra: list[str] | None = None, drop: set[str] | None = None) -> str:
    drop = drop or set()
    lines = [f"#define CONFIG_{name} 1" for name in verify.REQUIRED_COMPONENTS if name not in drop]
    for name in extra or []:
        lines.append(f"#define CONFIG_{name} 1")
    return "\n".join(lines) + "\n"


class AppleSubtitlesLGPLTest(unittest.TestCase):
    def test_checked_lock_is_lgpl_2_1_without_gpl_or_jellyfin_lock(self):
        lock = verify.verify_lock(RECIPE)
        self.assertEqual(lock["components"]["ffmpeg"]["version"], "8.1.2")
        self.assertTrue(lock["components"]["ffmpeg"]["licence"].startswith("LGPL-2.1-or-later"))
        self.assertIn("COPYING.LGPLv2.1", lock["components"]["ffmpeg"]["licenceFiles"])
        self.assertFalse((RECIPE / "jellyfin-ffmpeg.source.lock.json").exists())
        self.assertFalse((RECIPE / "prepare-ffmpeg-source.py").exists())
        self.assertTrue((RECIPE / "licenses/LGPL-2.1.txt").is_file())

    def test_ffmpeg_config_accepts_lgpl_and_rejects_gpl_or_nonfree(self):
        with tempfile.TemporaryDirectory(prefix="apple-sub-cfg-") as tmp:
            cfg = Path(tmp) / "ffmpeg-config.h"
            cfg.write_text(_valid_config_h())
            verify.verify_ffmpeg_config(cfg)

            for macro in ("CONFIG_GPL", "CONFIG_VERSION3", "CONFIG_GPLV3", "CONFIG_LGPLV3", "CONFIG_NONFREE"):
                with self.subTest(macro=macro):
                    cfg.write_text(_valid_config_h(overrides={macro: "1"}))
                    with self.assertRaises(SystemExit):
                        verify.verify_ffmpeg_config(cfg)

            for flag in (" --enable-gpl", " --enable-version3", " --enable-nonfree", " --enable-libfdk-aac"):
                with self.subTest(flag=flag):
                    cfg.write_text(_valid_config_h(extra_flags=flag))
                    with self.assertRaises(SystemExit):
                        verify.verify_ffmpeg_config(cfg)

            cfg.write_text(_valid_config_h(overrides={"FFMPEG_LICENSE": '"GPL version 3 or later"'}))
            with self.assertRaises(SystemExit):
                verify.verify_ffmpeg_config(cfg)

    def test_ffmpeg_components_surface_is_strictly_bounded(self):
        with tempfile.TemporaryDirectory(prefix="apple-sub-comp-") as tmp:
            comp = Path(tmp) / "ffmpeg-config_components.h"
            comp.write_text(_valid_components_h())
            verify.verify_ffmpeg_components(comp)

            for required in ("PGSSUB_DECODER", "OPUS_DECODER", "MATROSKA_DEMUXER", "FILE_PROTOCOL"):
                with self.subTest(missing=required):
                    comp.write_text(_valid_components_h(drop={required}))
                    with self.assertRaises(SystemExit):
                        verify.verify_ffmpeg_components(comp)

            for forbidden in ("H264_DECODER", "HTTPS_PROTOCOL", "EAC3_DECODER", "AAC_ENCODER", "MATROSKA_MUXER"):
                with self.subTest(forbidden=forbidden):
                    comp.write_text(_valid_components_h(extra=[forbidden]))
                    with self.assertRaises(SystemExit):
                        verify.verify_ffmpeg_components(comp)

    def test_ffmpeg_binary_licence_strings_enforced(self):
        verify.verify_ffmpeg_binary("Libavcodec", b"\x00LGPL version 2.1 or later\x00", "Libavcodec")
        with self.assertRaises(SystemExit):
            verify.verify_ffmpeg_binary("Libavcodec", b"\x00no licence string\x00", "Libavcodec")
        for bad in (b"GPL version 3 or later", b"GPL version 2 or later", b"LGPL version 3 or later", b"nonfree and unredistributable"):
            with self.subTest(bad=bad):
                with self.assertRaises(SystemExit):
                    verify.verify_ffmpeg_binary("Libavcodec", b"LGPL version 2.1 or later " + bad, "Libavcodec")

    def test_notices_bundle_and_full_verify_end_to_end(self):
        real_lock = json.loads((RECIPE / "sources.lock.json").read_text())
        with tempfile.TemporaryDirectory(prefix="apple-sub-e2e-") as tmp:
            root = Path(tmp)
            recipe = root / "recipe"
            downloads = root / "downloads"
            out = root / "out"
            (recipe / "licenses").mkdir(parents=True)
            (recipe / "lib").mkdir(parents=True)
            downloads.mkdir(parents=True)

            # Copy essential recipe scripts so the corresponding source bundle includes them.
            for rel in ("build-apple.sh", "lib/common.sh", "notices.py", "verify.py", "licenses/LGPL-2.1.txt"):
                dest = recipe / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes((RECIPE / rel).read_bytes())

            # Synthesize checksum-verified component archives with their declared licence files.
            test_lock = json.loads(json.dumps(real_lock))
            for name, entry in test_lock["components"].items():
                files = {lf: f"Licence {lf} for {name}\n".encode() for lf in entry["licenceFiles"]}
                entry["sha256"] = _write_tar(downloads / entry["file"], f"{name}-{entry['version']}", files)
            (recipe / "sources.lock.json").write_text(json.dumps(test_lock, indent=2) + "\n")

            # Generate notices and corresponding source bundle.
            bundle = notices.collect_notices(recipe / "sources.lock.json", downloads, out)
            self.assertTrue(bundle.is_file())

            # Synthesize metadata and 40 framework slices for verify_build.
            for target in verify.EXPECTED_TARGETS:
                meta = out / "meta" / target
                meta.mkdir(parents=True, exist_ok=True)
                (meta / "ffmpeg-config.h").write_text(_valid_config_h())
                (meta / "ffmpeg-config_components.h").write_text(_valid_components_h())

            slices = ("ios-arm64", "ios-arm64_x86_64-simulator", "tvos-arm64", "tvos-arm64-simulator")
            for name in verify.EXPECTED_FRAMEWORKS:
                for sl in slices:
                    binary = out / "xcframeworks" / f"{name}.xcframework" / sl / f"{name}.framework" / name
                    binary.parent.mkdir(parents=True, exist_ok=True)
                    payload = b"Mach-O stub LGPL version 2.1 or later\x00" if name in verify.FFMPEG_FRAMEWORKS else b"Mach-O stub\x00"
                    binary.write_bytes(payload)

            def fake_otool(binary: Path) -> str:
                return f"{binary}:\n\t/usr/lib/libSystem.B.dylib\n\t@rpath/Libavutil.framework/Libavutil\n"

            manifest = verify.verify_build(out, recipe=recipe, otool=fake_otool)
            self.assertEqual(len(manifest), 40)
            self.assertTrue((out / "manifest.json").is_file())


if __name__ == "__main__":
    unittest.main()
