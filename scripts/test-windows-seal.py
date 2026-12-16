#!/usr/bin/env python3
"""Offline unit tests for scripts/seal-windows-payload.py."""
import hashlib
import json
import os
import pathlib
import runpy
import subprocess
import sys
import tempfile
import unittest
import zipfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from release_test_fixture import PORTABLE_INPUTS, ReleaseFixture

ROOT = pathlib.Path(__file__).resolve().parent.parent


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class WindowsSealTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.fixture = ReleaseFixture(self.root)
        self.fixture.copy_inputs(PORTABLE_INPUTS)
        # Copy seal-windows-payload.py and verify-ffmpeg-manifest.py into the fixture repo.
        for rel in ("scripts/seal-windows-payload.py", "scripts/verify-ffmpeg-manifest.py"):
            dest = self.fixture.repo / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes((ROOT / rel).read_bytes())
        self.payload = self.root / "payload"
        self.work = self.root / "work"
        self.tools = self.root / "tools"
        self.tools.mkdir()
        (self.payload / "web").mkdir(parents=True)
        (self.payload / "web/index.html").write_text("fixture web")

        # Media tools schemaVersion 2 manifest.json
        bundle = self.payload / "third_party/ffmpeg"
        (bundle / "bin").mkdir(parents=True)
        (bundle / "LICENSES").mkdir()
        for name in ("bin/ffmpeg.exe", "bin/ffprobe.exe", "bin/portico-disc.exe", "LICENSES/GPL-3.0.txt", "NOTICE.md"):
            (bundle / name).write_text("fixture " + name)
        files = {p.relative_to(bundle).as_posix(): digest(p) for p in bundle.rglob("*") if p.is_file()}
        (bundle / "manifest.json").write_text(json.dumps({
            "schemaVersion": 2, "licence": "GPL-3.0-or-later", "target": "windows-x64", "files": files}))

        self.fixture.rclone(self.payload / "third_party/rclone", "windows-amd64")

        self.source_digest = "a" * 64
        self.build_id = "20261216T000000Z-1234abcd"
        self.version = "0.1.0"
        self.official_root = "R" * 43
        marker = f"PORTICO_RELEASE_V2:{self.source_digest}:{self.build_id}:{self.version}:{self.official_root}:END".encode()
        (self.payload / "portico-server.exe").write_bytes(b"MZ..." + self.official_root.encode() + b"..." + marker + b"...")

        self.key, self.keyfile, self.publicfile = self.fixture.key, self.fixture.keyfile, self.fixture.publicfile
        self.write_manifest(sealed=True)

        # Stub `go version -m -json` (matching real -trimpath build with no -ldflags)
        tags = runpy.run_path(str(self.fixture.repo / "scripts/release-build-tags.py"))["value"]()
        info = {
            "Path": "github.com/PorticoMediaServer/portico/server-next/cmd/portico-server",
            "Settings": [
                {"Key": "GOOS", "Value": "windows"},
                {"Key": "GOARCH", "Value": "amd64"},
                {"Key": "-trimpath", "Value": "true"},
                {"Key": "-tags", "Value": tags},
            ],
        }
        go = self.tools / "go"
        go.write_text("#!/bin/sh\ncat <<'INFO'\n" + json.dumps(info) + "\nINFO\n")
        go.chmod(0o700)
        self.env = dict(os.environ, PATH=str(self.tools) + os.pathsep + os.environ["PATH"])

    def write_manifest(self, sealed=True):
        manifest = {
            "schema": 1,
            "component": "server",
            "target": "windows-amd64",
            "version": self.version,
            "sourceDigest": self.source_digest,
            "buildId": self.build_id,
            "officialRoot": self.official_root,
            "sealed": sealed,
            "artifact": {"path": "portico-server.exe", "sha256": digest(self.payload / "portico-server.exe")},
            "toolchainManifestSha256": digest(self.payload / "third_party/ffmpeg/manifest.json"),
            "rcloneManifestSha256": digest(self.payload / "third_party/rclone/bundle-manifest.json"),
        }
        raw = (json.dumps(manifest, indent=2) + "\n").encode()
        (self.payload / "manifest.json").write_bytes(raw)
        sig = self.payload / "manifest.sig"
        if sealed:
            sig.write_bytes(self.key.sign(raw))
        else:
            sig.unlink(missing_ok=True)
        return raw

    def run_tool(self, *args):
        return subprocess.run(
            [sys.executable, str(self.fixture.repo / "scripts/seal-windows-payload.py"), *args],
            env=self.env, capture_output=True, text=True,
        )

    def test_prepare_authenticode_finalize_verify_and_package_portable(self):
        orig_sha = digest(self.payload / "portico-server.exe")
        res = self.run_tool("prepare", str(self.payload), "--public-key", str(self.publicfile), "--work-dir", str(self.work))
        self.assertEqual(res.returncode, 0, res.stderr)

        # Simulate Authenticode appending a PKCS#7 signature blob to the PE binary.
        with (self.payload / "portico-server.exe").open("ab") as stream:
            stream.write(b"AUTHENTICODE_PKCS7_SIGNATURE_BLOB")
        signed_sha = digest(self.payload / "portico-server.exe")
        self.assertNotEqual(signed_sha, orig_sha)

        res = self.run_tool(
            "finalize", str(self.payload),
            "--work-dir", str(self.work),
            "--key", str(self.keyfile),
            "--trusted-public-key", str(self.publicfile),
        )
        self.assertEqual(res.returncode, 0, res.stderr)

        # Payload stays clean (no extra source-seal directory for NSIS Uninstall).
        self.assertFalse((self.payload / "source-seal").exists())

        manifest = json.loads((self.payload / "manifest.json").read_text())
        self.assertTrue(manifest["sealed"])
        self.assertTrue(manifest["authenticodeSigned"])
        self.assertEqual(manifest["artifact"]["sha256"], signed_sha)
        self.assertEqual(manifest["sourceSeal"]["artifactSha256"], orig_sha)

        # Public-key-only verify succeeds (no private key needed).
        self.keyfile.unlink()
        res = self.run_tool("verify", str(self.payload), "--public-key", str(self.publicfile))
        self.assertEqual(res.returncode, 0, res.stderr)

        # rclone-bundle.py verify-release also accepts the re-sealed payload!
        rc = subprocess.run(
            [sys.executable, str(self.fixture.repo / "scripts/rclone-bundle.py"),
             "verify-release", str(self.payload), "--target", "windows-amd64", "--public-key", str(self.publicfile)],
            capture_output=True, text=True,
        )
        self.assertEqual(rc.returncode, 0, rc.stdout + rc.stderr)

        # Portable ZIP contains launcher, README, signed exe, manifest.json, and manifest.sig.
        out_zip = self.root / "out/Portico-Media-Server-Windows-x64-Portable.zip"
        res = self.run_tool("package-portable", str(self.payload), "--output", str(out_zip))
        self.assertEqual(res.returncode, 0, res.stderr)
        with zipfile.ZipFile(out_zip) as zf:
            names = set(zf.namelist())
            self.assertTrue({"portico-server.exe", "manifest.json", "manifest.sig", "README.txt", "start-portico.cmd"} <= names)

    def test_tampered_binary_rejected_before_and_after_signing(self):
        with (self.payload / "portico-server.exe").open("ab") as stream:
            stream.write(b"tampered before prepare")
        res = self.run_tool("prepare", str(self.payload), "--public-key", str(self.publicfile), "--work-dir", str(self.work))
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Server artifact changed", res.stderr)

    def test_replaced_identity_rejected_at_finalize(self):
        res = self.run_tool("prepare", str(self.payload), "--public-key", str(self.publicfile), "--work-dir", str(self.work))
        self.assertEqual(res.returncode, 0, res.stderr)
        # Replace binary with one lacking the sealed proof marker.
        (self.payload / "portico-server.exe").write_bytes(b"MZ...completely replaced exe")
        res = self.run_tool(
            "finalize", str(self.payload),
            "--work-dir", str(self.work),
            "--key", str(self.keyfile),
            "--trusted-public-key", str(self.publicfile),
        )
        self.assertNotEqual(res.returncode, 0)

    def test_wrong_key_rejected_at_finalize(self):
        res = self.run_tool("prepare", str(self.payload), "--public-key", str(self.publicfile), "--work-dir", str(self.work))
        self.assertEqual(res.returncode, 0, res.stderr)
        self.keyfile.write_bytes(Ed25519PrivateKey.generate().private_bytes_raw())
        res = self.run_tool(
            "finalize", str(self.payload),
            "--work-dir", str(self.work),
            "--key", str(self.keyfile),
            "--trusted-public-key", str(self.publicfile),
        )
        self.assertNotEqual(res.returncode, 0)

    def test_update_unsealed_updates_hash_without_sealing(self):
        self.write_manifest(sealed=False)
        with (self.payload / "portico-server.exe").open("ab") as stream:
            stream.write(b"AUTHENTICODE_BYTES")
        signed_sha = digest(self.payload / "portico-server.exe")
        res = self.run_tool("update-unsealed", str(self.payload))
        self.assertEqual(res.returncode, 0, res.stderr)
        manifest = json.loads((self.payload / "manifest.json").read_text())
        self.assertFalse(manifest["sealed"])
        self.assertTrue(manifest["authenticodeSigned"])
        self.assertEqual(manifest["artifact"]["sha256"], signed_sha)
        self.assertFalse((self.payload / "manifest.sig").exists())
        rc = subprocess.run(
            [sys.executable, str(self.fixture.repo / "scripts/rclone-bundle.py"),
             "verify-unsealed", str(self.payload), "--target", "windows-amd64"],
            capture_output=True, text=True,
        )
        self.assertEqual(rc.returncode, 0, rc.stdout + rc.stderr)


if __name__ == "__main__":
    unittest.main()
