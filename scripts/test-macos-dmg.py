#!/usr/bin/env python3
"""Verify DMG creation retry, cleanup, flags, and error diagnostics in scripts/package-macos.sh."""
import json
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

attempt = int(state_file.read_text()) + 1 if state_file.exists() else 1
state_file.write_text(str(attempt))

dmg = pathlib.Path(sys.argv[-1])
existed_before = dmg.exists()
with log_file.open("a") as log:
    log.write(json.dumps({
        "attempt": attempt,
        "argv": sys.argv[1:],
        "existedBefore": existed_before,
    }) + "\\n")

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
import pathlib
import sys

pathlib.Path(sys.argv[-1]).write_bytes(b"xar!fixture-pkg")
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

    def run_package(self, **extra_env):
        env = {**self.env, **extra_env}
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

    def expected_dmg(self):
        return self.out / "Portico-Media-Server-macOS-arm64-UNSEALED-NOT-FOR-USE.dmg"

    def test_first_attempt_success_omits_quiet_and_disables_spotlight(self):
        result = self.run_package()
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.read_hdiutil_calls()
        self.assertEqual(len(calls), 1)
        argv = calls[0]["argv"]
        self.assertNotIn("-quiet", argv)
        self.assertEqual(argv[0], "create")
        self.assertIn("-nospotlight", argv)
        self.assertIn("-ov", argv)
        self.assertEqual(argv[argv.index("-volname") + 1], "Portico Media Server")
        self.assertEqual(argv[argv.index("-srcfolder") + 1], str(self.out / "dmg-root"))
        self.assertEqual(argv[argv.index("-format") + 1], "UDZO")
        self.assertEqual(argv[-1], str(self.expected_dmg()))
        self.assertEqual(self.read_sleeps(), [])
        self.assertEqual(self.expected_dmg().read_bytes(), b"valid dmg attempt 1")

    def test_transient_failures_retry_clean_partial_dmg_and_surface_stderr(self):
        result = self.run_package(HDIUTIL_FAIL_COUNT="2", HDIUTIL_FAIL_CODE="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.read_hdiutil_calls()
        self.assertEqual(len(calls), 3)
        self.assertEqual([call["existedBefore"] for call in calls], [False, False, False])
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


if __name__ == "__main__":
    unittest.main()
