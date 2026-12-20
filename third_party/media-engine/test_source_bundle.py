"""Corresponding-source requirements remain specific to the recipe being verified."""
import importlib.util
import io
import json
import pathlib
import tarfile
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("media_engine_verify", HERE / "verify.py")
verify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify)
LOCK = json.loads((HERE / "sources.lock.json").read_text())
SOURCES = {entry["file"] for entry in LOCK["components"].values() if "android" in entry["platforms"] and not entry.get("prebuilt")}
SOURCES.update(sub["file"] for entry in LOCK["components"].values() if "android" in entry["platforms"] for sub in entry.get("subsources", {}).values())
PATCHES = {path.name for path in (HERE / "patches").rglob("*.patch")}
RECIPE = {"sources.lock.json", "build-android.sh", "common.sh"}


class SourceBundleTest(unittest.TestCase):
    def check_bundle(self, members, notices=True):
        with tempfile.TemporaryDirectory(prefix="source-bundle-") as directory:
            out = pathlib.Path(directory)
            source = out / "android/source"
            source.mkdir(parents=True)
            with tarfile.open(source / f"portico-media-engine-android-source-r{LOCK['revision']}.tar", "w") as archive:
                for name in sorted(members):
                    body = b"test source member\n"
                    entry = tarfile.TarInfo(f"source/{name}")
                    entry.size = len(body)
                    archive.addfile(entry, io.BytesIO(body))
            if notices:
                folder = out / "android/notices"
                folder.mkdir()
                (folder / "THIRD-PARTY-NOTICES.txt").write_text("\n".join(f"{name} {entry['version']}" for name, entry in LOCK["components"].items() if "android" in entry["platforms"]))
            report = verify.Report()
            verify.check_notices(report, out, "android")
            return report

    def test_android_corresponding_source_uses_its_own_recipe_without_an_apple_build(self):
        members = SOURCES | PATCHES | RECIPE
        self.assertNotIn("build-apple.sh", members)
        self.assertEqual([], self.check_bundle(members).failures)

    def test_every_android_recipe_input_is_still_required_even_if_apple_script_is_present(self):
        for required in RECIPE:
            with self.subTest(required=required):
                report = self.check_bundle((SOURCES | PATCHES | RECIPE | {"build-apple.sh"}) - {required})
                self.assertIn(f"android: the source bundle lacks {required}", report.failures)

    def test_every_selected_component_and_subsource_archive_is_still_required(self):
        for required in SOURCES:
            with self.subTest(required=required):
                report = self.check_bundle((SOURCES | PATCHES | RECIPE) - {required})
                self.assertIn(f"android: the source bundle lacks {required}", report.failures)

    def test_every_checked_patch_is_still_required(self):
        for patch in PATCHES:
            with self.subTest(patch=patch):
                report = self.check_bundle((SOURCES | PATCHES | RECIPE) - {patch})
                self.assertIn(f"android: the source bundle lacks patch {patch}", report.failures)

    def test_missing_notices_still_fail(self):
        report = self.check_bundle(SOURCES | PATCHES | RECIPE, notices=False)
        self.assertTrue(any("is missing (run collect-notices.sh)" in failure for failure in report.failures))

    def test_libdovi_vendored_crates_is_rejected_in_source_bundle(self):
        report = self.check_bundle(SOURCES | PATCHES | RECIPE | {"libdovi-vendored-crates.tar"})
        self.assertIn("android: the source bundle must not contain libdovi-vendored-crates.tar", report.failures)


class PatentCleanVerificationTest(unittest.TestCase):
    def _minimal_ffmpeg_meta(self, meta: pathlib.Path, extra_decoders=(), config_extra=""):
        meta.mkdir(parents=True, exist_ok=True)
        cfg = (
            '#define FFMPEG_LICENSE "LGPL version 2.1 or later"\n'
            f'#define FFMPEG_CONFIGURATION "--disable-gpl --disable-decoder=eac3,truehd,mlp,dca{config_extra}"\n'
        )
        (meta / "ffmpeg-config.h").write_text(cfg)
        lines = []
        for kind, names in verify.REQUIRED.items():
            for name in names:
                lines.append(f"#define CONFIG_{name.upper()}_{kind.upper()} 1")
        for kind, names in verify.REQUIRED_PLATFORM["android"].items():
            for name in names:
                lines.append(f"#define CONFIG_{name.upper()}_{kind.upper()} 1")
        for name in extra_decoders:
            lines.append(f"#define CONFIG_{name.upper()}_DECODER 1")
        (meta / "ffmpeg-config_components.h").write_text("\n".join(lines) + "\n")
        return {
            "avutil": b"LGPL version 2.1 or later --disable-gpl --disable-decoder=eac3,truehd,mlp,dca" + config_extra.encode(),
            "avcodec": b"LGPL version 2.1 or later",
            "swresample": b"LGPL version 2.1 or later",
        }

    def test_ffmpeg_accepts_patent_clean_decoder_set(self):
        with tempfile.TemporaryDirectory(prefix="ffmpeg-meta-") as directory:
            meta = pathlib.Path(directory)
            libs = self._minimal_ffmpeg_meta(meta)
            report = verify.Report()
            verify.check_ffmpeg_meta(report, meta, "android", "android/arm64-v8a", libs)
            self.assertEqual([], report.failures)

    def test_ffmpeg_rejects_patented_software_audio_decoders(self):
        for decoder in ("eac3", "truehd", "mlp", "dca"):
            with self.subTest(decoder=decoder), tempfile.TemporaryDirectory(prefix="ffmpeg-meta-") as directory:
                meta = pathlib.Path(directory)
                libs = self._minimal_ffmpeg_meta(meta, extra_decoders=(decoder,))
                report = verify.Report()
                verify.check_ffmpeg_meta(report, meta, "android", "android/arm64-v8a", libs)
                self.assertTrue(any(f"FFmpeg contains forbidden decoders {decoder}" in f for f in report.failures), report.failures)

    def test_libdovi_libmpv_and_libplacebo_are_forbidden_by_dependency_symbol_and_marker(self):
        for label, dep, sym, marker in (
            ("libdovi", "libdovi.so", "dovi_parse_rpu", b"dovi_parse_rpu"),
            ("libmpv", "libmpv.so", "mpv_create", b"mpv_create"),
            ("libplacebo", "libplacebo.so", "pl_renderer_create", b"pl_renderer_create"),
        ):
            with self.subTest(label=label):
                report = verify.Report()
                verify.check_forbidden(report, "android/arm64-v8a", "libass.so", [dep], [(sym, True)], marker)
                self.assertEqual(3, len(report.failures))
                self.assertTrue(all(label in f for f in report.failures))

    def test_manifest_and_lock_exclude_retired_mpv_stack_and_libdovi(self):
        retired = ("mpv", "libplacebo", "openssl", "dav1d", "lcms2", "uchardet", "libdovi")
        for comp in retired:
            self.assertNotIn(comp, LOCK["components"])
        for stem in ("mpv", "placebo", "ssl", "crypto", "dav1d", "lcms2", "uchardet", "dovi", "avformat", "avfilter", "swscale"):
            self.assertNotIn(stem, verify.LIBRARIES)
        manifest = json.loads((HERE / "manifest/android.json").read_text())["libraries"]
        retired_libs = {
            "libmpv.so", "libplacebo.so", "libssl.so", "libcrypto.so", "libdav1d.so",
            "liblcms2.so", "libuchardet.so", "libdovi.so", "libavformat.so", "libavfilter.so", "libswscale.so",
        }
        expected_libs = {
            "libass.so", "libavcodec.so", "libavutil.so", "libswresample.so",
            "libfreetype.so", "libfribidi.so", "libharfbuzz.so", "libiconv.so", "libunibreak.so",
        }
        for abi, libs in manifest.items():
            self.assertEqual(expected_libs, set(libs), abi)
            for forbidden in retired_libs:
                self.assertNotIn(forbidden, libs, abi)
                for entry in libs.values():
                    self.assertNotIn(forbidden, entry["needs"], abi)


if __name__ == "__main__":
    unittest.main()
