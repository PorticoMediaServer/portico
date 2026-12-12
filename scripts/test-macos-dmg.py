#!/usr/bin/env python3
"""Verify DMG sizing, pkg-root reclamation, retry escalation, cleanup, and diagnostics in scripts/package-macos.sh."""
import json
import math
import os
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
PACKAGE_SCRIPT = ROOT / "scripts/package-macos.sh"

STUB_HDIUTIL = """#!/usr/bin/env python3
import json
import os
import pathlib
import sys

state_file = pathlib.Path(os.environ["HDIUTIL_STATE_FILE"])
log_file = pathlib.Path(os.environ["HDIUTIL_LOG_FILE"])
fail_count = int(os.environ.get("HDIUTIL_FAIL_COUNT", "0"))
fail_code = int(os.environ.get("HDIUTIL_FAIL_CODE", "1"))
fail_stderr = os.environ.get("HDIUTIL_FAIL_STDERR", "hdiutil: create failed - Resource busy")
skip_create_on_first = os.environ.get("HDIUTIL_SKIP_CREATE_FIRST", "0") == "1"
min_size_mb = int(os.environ.get("HDIUTIL_MIN_SIZE_MB", "0"))

attempt = int(state_file.read_text()) + 1 if state_file.exists() else 1
state_file.write_text(str(attempt))

argv = sys.argv[1:]
dmg = pathlib.Path(argv[-1])
size_arg = argv[argv.index("-size") + 1] if "-size" in argv else None
size_mb = int(size_arg[:-1]) if size_arg and size_arg.endswith("m") else None
existed_before = dmg.exists()
pkg_root_exists = (dmg.parent / "pkg-root").exists()

with log_file.open("a") as log:
    log.write(json.dumps({
        "attempt": attempt,
        "argv": argv,
        "sizeArg": size_arg,
        "sizeMb": size_mb,
        "existedBefore": existed_before,
        "pkgRootExists": pkg_root_exists,
    }) + "\\n")

if min_size_mb > 0 and (size_mb is None or size_mb < min_size_mb):
    dmg.write_bytes(b"partial corrupt dmg")
    sys.stderr.write(
        "could not access /Volumes/Portico Media Server/"
        "Portico-Media-Server-macOS-arm64-UNSEALED-NOT-FOR-USE.pkg - No space left on device\\n"
        "hdiutil: create failed - No space left on device\\n"
    )
    sys.exit(fail_code)

if attempt <= fail_count:
    dmg.write_bytes(b"partial corrupt dmg")
    sys.stderr.write(fail_stderr + "\\n")
    sys.exit(fail_code)

if skip_create_on_first and attempt == 1:
    sys.stdout.write("hdiutil: no output file written\\n")
    sys.exit(0)

dmg.write_bytes(f"valid dmg attempt {attempt}".encode())
sys.stdout.write(f"created: {dmg}\\n")
"""

STUB_SLEEP = """#!/usr/bin/env python3
import os
import pathlib
import sys

with pathlib.Path(os.environ["SLEEP_LOG_FILE"]).open("a") as log:
    log.write(" ".join(sys.argv[1:]) + "\\n")
"""

STUB_PKGBUILD = """#!/usr/bin/env python3
import os
import pathlib
import sys

target = pathlib.Path(sys.argv[-1])
size_bytes = int(os.environ.get("PKGBUILD_SIZE_BYTES", "0"))
if size_bytes > 0:
    header = b"xar!fixture-pkg"
    with target.open("wb") as stream:
        stream.write(header)
        remaining = max(0, size_bytes - len(header))
        chunk = b"P" * (1024 * 1024)
        while remaining >= len(chunk):
            stream.write(chunk)
            remaining -= len(chunk)
        if remaining:
            stream.write(b"P" * remaining)
else:
    target.write_bytes(b"xar!fixture-pkg")
"""

STUB_SYNC = """#!/usr/bin/env sh
exit 0
"""


class MacOSDmgCreationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.payload = self.root / "payload"
        self.out = self.root / "out"
        self.tools = self.root / "tools"
        self.tools.mkdir()
        self.out.mkdir()
        (self.payload / "third_party/ffmpeg/bin").mkdir(parents=True)
        (self.payload / "third_party/rclone").mkdir(parents=True)
        (self.payload / "portico-server").write_bytes(b"fixture server")
        (self.payload / "third_party/ffmpeg/bin/ffmpeg").write_bytes(b"fixture ffmpeg")
        (self.payload / "third_party/rclone/rclone").write_bytes(b"fixture rclone")
        (self.payload / "manifest.json").write_text(json.dumps({"sealed": False}))

        self.hdiutil_state = self.root / "hdiutil.state"
        self.hdiutil_log = self.root / "hdiutil.jsonl"
        self.sleep_log = self.root / "sleep.log"

        for name, body in (
            ("hdiutil", STUB_HDIUTIL),
            ("sleep", STUB_SLEEP),
            ("pkgbuild", STUB_PKGBUILD),
            ("sync", STUB_SYNC),
        ):
            tool = self.tools / name
            tool.write_text(body)
            tool.chmod(0o700)

        self.env = {
            **os.environ,
            "PATH": str(self.tools) + os.pathsep + os.environ["PATH"],
            "PORTICO_UNSEALED": "1",
            "HDIUTIL_STATE_FILE": str(self.hdiutil_state),
            "HDIUTIL_LOG_FILE": str(self.hdiutil_log),
            "SLEEP_LOG_FILE": str(self.sleep_log),
        }
        for key in (
            "PORTICO_MACOS_SIGNING_IDENTITY",
            "PORTICO_MACOS_INSTALLER_IDENTITY",
            "PORTICO_NOTARY_KEY_FILE",
            "PORTICO_NOTARY_KEY_ID",
            "PORTICO_NOTARY_ISSUER",
        ):
            self.env.pop(key, None)

    def run_package(self, remove_env=(), **extra_env):
        env = {**self.env, **extra_env}
        for key in remove_env:
            env.pop(key, None)
        return subprocess.run(
            ["bash", str(PACKAGE_SCRIPT), "0.1.0", str(self.payload), str(self.out), "42"],
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )

    def read_hdiutil_calls(self):
        return [json.loads(line) for line in self.hdiutil_log.read_text().splitlines() if line]

    def read_sleeps(self):
        if not self.sleep_log.exists():
            return []
        return [line.strip() for line in self.sleep_log.read_text().splitlines() if line.strip()]

    def expected_dmg(self, unsealed=True):
        suffix = "-UNSEALED-NOT-FOR-USE" if unsealed else ""
        return self.out / f"Portico-Media-Server-macOS-arm64{suffix}.dmg"

    def test_first_attempt_success_sizes_dmg_reclaims_pkg_root_and_sets_flags(self):
        payload_bytes = 10 * 1024 * 1024
        result = self.run_package(PKGBUILD_SIZE_BYTES=str(payload_bytes))
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.read_hdiutil_calls()
        self.assertEqual(len(calls), 1)
        call = calls[0]
        argv = call["argv"]
        self.assertFalse(call["pkgRootExists"], "pkg-root must be reclaimed before hdiutil runs")
        self.assertFalse((self.out / "pkg-root").exists())
        self.assertNotIn("-quiet", argv)
        self.assertEqual(argv[0], "create")
        self.assertIn("-nospotlight", argv)
        self.assertIn("-ov", argv)
        self.assertEqual(argv[argv.index("-volname") + 1], "Portico Media Server")
        self.assertEqual(argv[argv.index("-srcfolder") + 1], str(self.out / "dmg-root"))
        self.assertEqual(argv[argv.index("-format") + 1], "UDZO")
        self.assertIsNotNone(call["sizeArg"])
        self.assertTrue(call["sizeArg"].endswith("m"), call["sizeArg"])
        expected_min_mb = math.ceil(payload_bytes * 1.35 / (1024 * 1024)) + 128
        self.assertGreaterEqual(call["sizeMb"], expected_min_mb)
        self.assertEqual(argv[-1], str(self.expected_dmg()))
        self.assertEqual(self.read_sleeps(), [])
        self.assertEqual(self.expected_dmg().read_bytes(), b"valid dmg attempt 1")

    def test_enospc_retries_escalate_size_and_emit_disk_diagnostics(self):
        payload_bytes = 4 * 1024 * 1024
        base_min_mb = math.ceil(payload_bytes * 1.35 / (1024 * 1024)) + 128
        # Require +512 MiB over base so attempts 1 and 2 hit ENOSPC and attempt 3 succeeds.
        result = self.run_package(
            PKGBUILD_SIZE_BYTES=str(payload_bytes),
            HDIUTIL_MIN_SIZE_MB=str(base_min_mb + 512),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.read_hdiutil_calls()
        self.assertEqual(len(calls), 3)
        self.assertEqual([call["existedBefore"] for call in calls], [False, False, False])
        self.assertEqual([call["pkgRootExists"] for call in calls], [False, False, False])
        sizes = [call["sizeMb"] for call in calls]
        self.assertGreaterEqual(sizes[0], base_min_mb)
        self.assertEqual(sizes[1], sizes[0] + 256)
        self.assertEqual(sizes[2], sizes[0] + 512)
        self.assertEqual(self.read_sleeps(), ["2", "4"])
        self.assertIn("No space left on device", result.stderr)
        self.assertIn(f"increasing DMG size to {sizes[1]}m for retry after ENOSPC", result.stderr)
        self.assertIn(f"increasing DMG size to {sizes[2]}m for retry after ENOSPC", result.stderr)
        self.assertIn("Portico-Media-Server-macOS-arm64-UNSEALED-NOT-FOR-USE.pkg", result.stderr)
        self.assertIn("Filesystem", result.stderr)
        self.assertIn("hdiutil create succeeded on attempt 3/5", result.stderr)
        self.assertEqual(self.expected_dmg().read_bytes(), b"valid dmg attempt 3")

    def test_transient_failures_retry_clean_partial_dmg_and_surface_stderr(self):
        result = self.run_package(HDIUTIL_FAIL_COUNT="2", HDIUTIL_FAIL_CODE="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.read_hdiutil_calls()
        self.assertEqual(len(calls), 3)
        self.assertEqual([call["existedBefore"] for call in calls], [False, False, False])
        self.assertEqual(len({call["sizeMb"] for call in calls}), 1)
        self.assertEqual(self.read_sleeps(), ["2", "4"])
        self.assertIn("hdiutil create failed on attempt 1/5 (exit 1)", result.stderr)
        self.assertIn("hdiutil create failed on attempt 2/5 (exit 1)", result.stderr)
        self.assertIn("hdiutil: create failed - Resource busy", result.stderr)
        self.assertIn("hdiutil create succeeded on attempt 3/5", result.stderr)
        self.assertEqual(self.expected_dmg().read_bytes(), b"valid dmg attempt 3")

    def test_exhausted_retries_report_error_clean_partial_dmg_and_preserve_exit_code(self):
        result = self.run_package(HDIUTIL_FAIL_COUNT="10", HDIUTIL_FAIL_CODE="16")
        self.assertEqual(result.returncode, 16)
        calls = self.read_hdiutil_calls()
        self.assertEqual(len(calls), 5)
        self.assertEqual([call["existedBefore"] for call in calls], [False] * 5)
        self.assertEqual(self.read_sleeps(), ["2", "4", "8", "12"])
        self.assertIn("hdiutil create failed on attempt 5/5 (exit 16)", result.stderr)
        self.assertIn("hdiutil: create failed - Resource busy", result.stderr)
        self.assertFalse(self.expected_dmg().exists(), "partial DMG must be removed after failed creation")

    def test_zero_exit_without_output_file_retries_until_dmg_exists(self):
        result = self.run_package(HDIUTIL_SKIP_CREATE_FIRST="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.read_hdiutil_calls()
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.read_sleeps(), ["2"])
        self.assertIn("exited 0 without creating", result.stderr)
        self.assertIn("hdiutil create succeeded on attempt 2/5", result.stderr)
        self.assertEqual(self.expected_dmg().read_bytes(), b"valid dmg attempt 2")

    def test_non_unsealed_build_preserves_pkg_root_for_verifiers(self):
        result = self.run_package(remove_env=("PORTICO_UNSEALED",))
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.read_hdiutil_calls()
        self.assertEqual(len(calls), 1)
        self.assertTrue(calls[0]["pkgRootExists"])
        self.assertTrue(
            (self.out / "pkg-root/Applications/Portico Media Server.app/Contents/Info.plist").is_file()
        )
        self.assertEqual(self.expected_dmg(unsealed=False).read_bytes(), b"valid dmg attempt 1")


if __name__ == "__main__":
    unittest.main()
