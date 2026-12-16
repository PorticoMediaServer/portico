#!/usr/bin/env python3
"""Verify and re-seal a Windows x64 server payload around Authenticode signing."""
import argparse
import hashlib
import json
import os
import pathlib
import re
import runpy
import shlex
import subprocess
import sys
import zipfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

ROOT = pathlib.Path(__file__).resolve().parent.parent
RCLONE = runpy.run_path(str(ROOT / "scripts/rclone-bundle.py"))
BUILDER = runpy.run_path(str(ROOT / "scripts/build-server-release.py"))
tags_are_official = BUILDER["tags_are_official"]
media_tools = BUILDER["media_tools"]
engine_manifest = BUILDER["engine_manifest"]
verify_media_tools = BUILDER["verify_media_tools"]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def artifact_identity(artifact):
    """Read Go buildinfo and proof marker using `go` directly (works on Windows and POSIX)."""
    env = BUILDER["controlled_env"]()
    info = json.loads(subprocess.check_output(["go", "version", "-m", "-json", str(artifact)], text=True, env=env))
    settings = {entry["Key"]: entry.get("Value", "") for entry in info.get("Settings", [])}
    if any(key in settings for key in ("-overlay", "-toolexec", "-modfile", "-pkgdir")):
        raise ValueError("Unexpected compiler input override")
    args = shlex.split(settings.get("-ldflags", ""))
    embedded = {}
    for index, arg in enumerate(args):
        if arg == "-X" and index + 1 < len(args):
            key, separator, value = args[index + 1].partition("=")
            if separator:
                embedded[key] = value
    raw = artifact.read_bytes()
    proofs = set(re.findall(rb"PORTICO_RELEASE_V2:([a-f0-9]{64}):([A-Za-z0-9_-]+):([0-9A-Za-z.+-]+):([A-Za-z0-9_-]+):END", raw))
    module = info.get("Path", "").split("/cmd/")[0]
    if module != "github.com/PorticoMediaServer/portico/server-next":
        raise ValueError("Unexpected application module")
    prefix = module + "/internal/buildinfo."
    trust_symbol = module + "/internal/hosted.OfficialRoot"
    if "-ldflags" not in settings:
        if len(proofs) != 1:
            raise ValueError("A release binary built without recorded -ldflags must carry exactly one identity proof")
        source, build_id, version, root = (x.decode() for x in next(iter(proofs)))
        if raw.count(root.encode()) < 2:
            raise ValueError("The proof marker names a trust root the binary does not otherwise carry")
        embedded = {
            prefix + "SourceDigest": source,
            prefix + "BuildID": build_id,
            prefix + "Version": version,
            trust_symbol: root,
        }
    expected = tuple(embedded.get(k, "").encode() for k in (prefix + "SourceDigest", prefix + "BuildID", prefix + "Version", trust_symbol))
    if proofs and proofs != {expected}:
        raise ValueError("Proof marker disagrees with compiler build identity")
    return embedded, settings


def check_components(directory, manifest, expect_sealed):
    if manifest.get("component") != "server" or manifest.get("target") != "windows-amd64":
        raise ValueError("Expected a Windows x64 server payload")
    if expect_sealed:
        if manifest.get("sealed") is not True or manifest.get("engine", {}).get("development"):
            raise ValueError("An unsealed build or development engine never verifies as sealed")
    else:
        if manifest.get("sealed") is not False or (directory / "manifest.sig").exists():
            raise ValueError("Expected an unsealed Windows server payload without manifest.sig")
    if manifest["artifact"]["path"] != "portico-server.exe":
        raise ValueError("Invalid server artifact path")
    binary = directory / "portico-server.exe"
    if binary.is_symlink() or not binary.is_file():
        raise ValueError("Missing portico-server.exe")
    bundle = directory / "third_party/ffmpeg"
    toolchain_path = engine_manifest(bundle)
    if digest(toolchain_path) != manifest["toolchainManifestSha256"]:
        raise ValueError("Toolchain manifest changed")
    if media_tools(bundle):
        verify_media_tools(bundle, "windows-x64")
    else:
        subprocess.run([sys.executable, str(ROOT / "scripts/verify-ffmpeg-manifest.py"), str(bundle)], check=True)
        if json.loads(toolchain_path.read_text())["target"] != "windows-x64":
            raise ValueError("Toolchain target does not match the server")
    rclone = directory / "third_party/rclone"
    if digest(rclone / "bundle-manifest.json") != manifest["rcloneManifestSha256"]:
        raise ValueError("rclone manifest changed")
    RCLONE["verify"](rclone, "windows-amd64")
    embedded, settings = artifact_identity(binary)
    prefix = "github.com/PorticoMediaServer/portico/server-next/internal/buildinfo."
    for symbol, field in [("SourceDigest", "sourceDigest"), ("BuildID", "buildId"), ("Version", "version")]:
        if embedded.get(prefix + symbol) != manifest[field]:
            raise ValueError("Embedded build identity does not match the manifest")
    if not tags_are_official("server", settings.get("-tags")) or settings.get("GOOS") != "windows" or settings.get("GOARCH") != "amd64":
        raise ValueError("Invalid compiler target or release mode")
    if settings.get("-trimpath") != "true":
        raise ValueError("Release was built without -trimpath")
    if embedded.get("github.com/PorticoMediaServer/portico/server-next/internal/hosted.OfficialRoot") != manifest.get("officialRoot"):
        raise ValueError("Official trust root changed")
    return binary, (embedded, settings)


def verify_payload(directory, public_key):
    raw = (directory / "manifest.json").read_bytes()
    public_key.verify((directory / "manifest.sig").read_bytes(), raw)
    manifest = json.loads(raw)
    binary, identity = check_components(directory, manifest, expect_sealed=True)
    if digest(binary) != manifest["artifact"]["sha256"]:
        raise ValueError("Server artifact changed")
    return manifest, identity


def prepare_payload(directory, public_key, work_dir):
    manifest, _ = verify_payload(directory, public_key)
    if "sourceSeal" in manifest:
        raise ValueError("Payload already has an Authenticode derivative seal")
    work_dir.mkdir(parents=True, exist_ok=True)
    for name in ("manifest.json", "manifest.sig"):
        (work_dir / name).write_bytes((directory / name).read_bytes())


def finalize_payload(directory, work_dir, key):
    public_key = key.public_key()
    orig_manifest_bytes = (work_dir / "manifest.json").read_bytes()
    orig_sig_bytes = (work_dir / "manifest.sig").read_bytes()
    public_key.verify(orig_sig_bytes, orig_manifest_bytes)
    if (directory / "manifest.json").read_bytes() != orig_manifest_bytes or (directory / "manifest.sig").read_bytes() != orig_sig_bytes:
        raise ValueError("Payload manifest changed before finalize")
    manifest = json.loads(orig_manifest_bytes)
    if "sourceSeal" in manifest:
        raise ValueError("Payload already has an Authenticode derivative seal")
    binary, _ = check_components(directory, manifest, expect_sealed=True)
    orig_artifact_sha = manifest["artifact"]["sha256"]
    signed_artifact_sha = digest(binary)
    manifest["artifact"]["sha256"] = signed_artifact_sha
    manifest["authenticodeSigned"] = True
    manifest["sourceSeal"] = {
        "artifactSha256": orig_artifact_sha,
        "manifestSha256": hashlib.sha256(orig_manifest_bytes).hexdigest(),
        "manifestSigSha256": hashlib.sha256(orig_sig_bytes).hexdigest(),
    }
    raw = (json.dumps(manifest, indent=2) + "\n").encode()
    (directory / "manifest.json").write_bytes(raw)
    (directory / "manifest.sig").write_bytes(key.sign(raw))
    verify_payload(directory, public_key)


def update_unsealed(directory):
    manifest = json.loads((directory / "manifest.json").read_bytes())
    binary, _ = check_components(directory, manifest, expect_sealed=False)
    manifest["artifact"]["sha256"] = digest(binary)
    manifest["authenticodeSigned"] = True
    (directory / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")


def load_private_key(key_path, trusted_public_key_path):
    if key_path.is_symlink() or not key_path.is_file():
        raise ValueError("An existing private release signing key is required")
    if os.name != "nt" and key_path.stat().st_mode & 0o077:
        raise ValueError("Release signing key permissions are unsafe")
    key = Ed25519PrivateKey.from_private_bytes(key_path.read_bytes())
    if trusted_public_key_path.read_bytes() != key.public_key().public_bytes_raw():
        raise ValueError("Provide the pinned release public key matching the approved signer")
    return key


def package_portable(directory, output_zip):
    output_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output_zip, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(directory.rglob("*")):
            if path.is_file():
                archive.write(path, path.relative_to(directory).as_posix())
        for name in ("README.txt", "start-portico.cmd"):
            archive.write(ROOT / "packaging/portable" / name, name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_prep = sub.add_parser("prepare")
    p_prep.add_argument("directory", type=pathlib.Path)
    p_prep.add_argument("--public-key", type=pathlib.Path, required=True)
    p_prep.add_argument("--work-dir", type=pathlib.Path, required=True)

    p_fin = sub.add_parser("finalize")
    p_fin.add_argument("directory", type=pathlib.Path)
    p_fin.add_argument("--work-dir", type=pathlib.Path, required=True)
    p_fin.add_argument("--key", type=pathlib.Path, required=True)
    p_fin.add_argument("--trusted-public-key", type=pathlib.Path, required=True)

    p_ver = sub.add_parser("verify")
    p_ver.add_argument("directory", type=pathlib.Path)
    p_ver.add_argument("--public-key", type=pathlib.Path, required=True)

    p_uns = sub.add_parser("update-unsealed")
    p_uns.add_argument("directory", type=pathlib.Path)

    p_zip = sub.add_parser("package-portable")
    p_zip.add_argument("directory", type=pathlib.Path)
    p_zip.add_argument("--output", type=pathlib.Path, required=True)

    args = parser.parse_args()
    if args.command == "prepare":
        pub = Ed25519PublicKey.from_public_bytes(args.public_key.read_bytes())
        prepare_payload(args.directory, pub, args.work_dir)
    elif args.command == "finalize":
        key = load_private_key(args.key, args.trusted_public_key)
        finalize_payload(args.directory, args.work_dir, key)
    elif args.command == "verify":
        pub = Ed25519PublicKey.from_public_bytes(args.public_key.read_bytes())
        verify_payload(args.directory, pub)
    elif args.command == "update-unsealed":
        update_unsealed(args.directory)
    elif args.command == "package-portable":
        package_portable(args.directory, args.output)


if __name__ == "__main__":
    main()
