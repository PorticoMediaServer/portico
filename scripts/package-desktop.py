#!/usr/bin/env python3
"""Reusable Portico Desktop packaging, pinned mpv staging, GPL source-offer, and signing helper.

Designed to be called from both `.github/workflows/desktop.yml` (proof builds) and
`.github/workflows/release.yml` (official release builds). Uses only the Python standard library.

Subcommands:
  stage-mpv            Download, SHA-256 verify, and stage pinned mpv (+ MoltenVK on macOS) and
                       GPL-2.0+/Apache-2.0 notices into apps/desktop/src-tauri/mpv.
  verify-staged        Verify a staged mpv directory against its manifest.json and required notices.
  source-offer         Collect pinned mpv (+ MoltenVK) source tarballs, lockfile, and notices into
                       a deterministic tar archive + SHA256SUMS beside release installers.
  tauri-config-overlay Write a Tauri --config JSON overlay for the target platform (resources +
                       optional Windows Azure Trusted Signing signCommand).
  sign-macos           Sign Portico.app (and every nested mpv binary/dylib) inside-out with Hardened
                       Runtime when PORTICO_MACOS_SIGNING_IDENTITY is set, optionally notarize and
                       staple, and optionally wrap in a signed/notarized UDZO DMG.
  sign-windows         Sign Windows PE binaries (.exe/.dll) with Azure Trusted Signing via signtool
                       when AZURE_SIGNING_* (or AZURE_TRUSTED_SIGNING_*) variables are configured;
                       skips gracefully on unsigned proof builds.
  build                End-to-end Desktop release/proof packaging orchestrator for Windows x64,
                       macOS ARM64, and Linux x64.
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import io
import json
import math
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
DESKTOP_DIR = ROOT / "apps" / "desktop"
TAURI_DIR = DESKTOP_DIR / "src-tauri"
DEFAULT_LOCK = DESKTOP_DIR / "mpv.lock.json"
DEFAULT_LICENSES = TAURI_DIR / "licenses"
DEFAULT_ENTITLEMENTS = TAURI_DIR / "entitlements.plist"
DEFAULT_TIMESTAMP_URL = "http://timestamp.acs.microsoft.com"

MOLTENVK_ICD_JSON = {
    "file_format_version": "1.0.0",
    "ICD": {
        "library_path": "./libMoltenVK.dylib",
        "api_version": "1.4.0",
        "is_portability_driver": True,
    },
}

MACOS_FORBIDDEN_LINK_PREFIXES = (
    "/opt/homebrew",
    "/usr/local",
    "/Cellar",
    "@rpath/libMoltenVK.dylib",
)


def fail(message: str) -> None:
    raise SystemExit(f"package-desktop: {message}")


def log(message: str) -> None:
    print(f"[package-desktop] {message}", flush=True)


def sha256_file(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_lock(path: pathlib.Path) -> dict:
    if not path.is_file():
        fail(f"lockfile not found: {path}")
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("schemaVersion") != 1:
        fail(f"unsupported mpv.lock.json schemaVersion: {data.get('schemaVersion')!r}")
    return data


def download_verified(
    url: str,
    dest: pathlib.Path,
    expected_sha256: str,
    expected_size: int | None = None,
    attempts: int = 4,
) -> pathlib.Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file():
        actual = sha256_file(dest)
        if actual == expected_sha256 and (expected_size is None or dest.stat().st_size == expected_size):
            log(f"cache hit (verified): {dest.name}")
            return dest
        log(f"cache checksum mismatch for {dest.name}, re-downloading")
        dest.unlink()

    part = dest.with_name(f".{dest.name}.{os.getpid()}.part")
    last_err: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            log(f"downloading {url} (attempt {attempt}/{attempts})")
            req = urllib.request.Request(url, headers={"User-Agent": "portico-desktop-packager/1.0"})
            with urllib.request.urlopen(req, timeout=180) as response, part.open("wb") as out:
                shutil.copyfileobj(response, out, length=128 * 1024)
            actual = sha256_file(part)
            size = part.stat().st_size
            if actual != expected_sha256:
                part.unlink(missing_ok=True)
                fail(
                    f"SHA-256 mismatch for {url}: expected {expected_sha256}, got {actual}"
                )
            if expected_size is not None and size != expected_size:
                part.unlink(missing_ok=True)
                fail(f"size mismatch for {url}: expected {expected_size}, got {size}")
            part.replace(dest)
            log(f"verified {dest.name} ({size} bytes, sha256={actual[:16]}...)")
            return dest
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_err = exc
            part.unlink(missing_ok=True)
            if attempt < attempts:
                delay = 2 ** attempt
                log(f"download error ({exc}); retrying in {delay}s")
                time.sleep(delay)
    fail(f"failed to download {url} after {attempts} attempts: {last_err}")
    raise AssertionError("unreachable")


def write_checked_bytes(path: pathlib.Path, data: bytes, executable: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    if executable:
        path.chmod(0o755)


def copy_licenses(platform: str, dest_licenses: pathlib.Path, licenses_dir: pathlib.Path) -> list[str]:
    dest_licenses.mkdir(parents=True, exist_ok=True)
    files = ["GPL-2.0.txt", "MPV-Copyright.txt", "NOTICE.md"]
    if platform in ("macos-arm64", "all"):
        files.append("MoltenVK-LICENSE.txt")
    for name in files:
        src = licenses_dir / name
        if not src.is_file():
            fail(f"required license file missing: {src}")
        shutil.copy2(src, dest_licenses / name)
    return files


def build_file_inventory(root_dir: pathlib.Path) -> list[dict]:
    entries = []
    for path in sorted(p for p in root_dir.rglob("*") if p.is_file() and p.name != "manifest.json"):
        rel = path.relative_to(root_dir).as_posix()
        entries.append(
            {
                "path": rel,
                "size": path.stat().st_size,
                "sha256": sha256_file(path),
            }
        )
    return entries


def run_cmd(cmd: list[str], cwd: pathlib.Path | None = None, env: dict[str, str] | None = None) -> None:
    log("+ " + " ".join(cmd))
    subprocess.run(cmd, cwd=cwd, env=env, check=True)


def verify_macos_dylib_links(dest: pathlib.Path) -> None:
    targets = [dest / "mpv", *sorted((dest / "lib").glob("*.dylib"))]
    cmd = ["otool", "-L", *[str(p) for p in targets]]
    result = subprocess.run(cmd, check=True, capture_output=True, text=True)
    offenders = []
    current = ""
    for line in result.stdout.splitlines():
        if line.endswith(":"):
            current = line[:-1]
            continue
        dep = line.strip().split(" ", 1)[0]
        if any(dep.startswith(prefix) or prefix in dep for prefix in MACOS_FORBIDDEN_LINK_PREFIXES):
            offenders.append(f"{current} -> {dep}")
    if offenders:
        fail("bundled macOS mpv references external/unrelocated paths:\n  " + "\n  ".join(offenders))
    log(f"verified otool -L links across {len(targets)} macOS Mach-O binaries")


def prepare_macos_moltenvk(dylib_path: pathlib.Path) -> None:
    # Thin universal Khronos libMoltenVK.dylib to arm64 when running on macOS arm64.
    info = subprocess.run(["lipo", "-info", str(dylib_path)], check=True, capture_output=True, text=True).stdout
    if "arm64" in info and "Non-fat" not in info:
        thin_tmp = dylib_path.with_suffix(".arm64.dylib")
        run_cmd(["lipo", "-thin", "arm64", str(dylib_path), "-output", str(thin_tmp)])
        thin_tmp.replace(dylib_path)
    dylib_path.chmod(0o755)
    run_cmd(["install_name_tool", "-id", "@loader_path/libMoltenVK.dylib", str(dylib_path)])
    # Ad-hoc sign so unsigned proof builds can load libMoltenVK.dylib on Apple Silicon.
    run_cmd(["codesign", "--force", "-s", "-", str(dylib_path)])


def stage_mpv(
    platform: str,
    dest: pathlib.Path,
    lock_path: pathlib.Path,
    cache_dir: pathlib.Path,
    licenses_dir: pathlib.Path,
    skip_macos_tools: bool = False,
) -> pathlib.Path:
    lock = load_lock(lock_path)
    mpv_spec = lock["mpv"]
    if platform not in mpv_spec["platforms"]:
        fail(f"unsupported stage-mpv platform {platform!r}; expected one of {sorted(mpv_spec['platforms'])}")
    plat_spec = mpv_spec["platforms"][platform]

    archive = download_verified(
        plat_spec["url"],
        cache_dir / plat_spec["file"],
        plat_spec["sha256"],
        plat_spec.get("size"),
    )

    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True, exist_ok=True)

    components: list[dict] = [
        {
            "name": "mpv",
            "version": mpv_spec["version"],
            "license": mpv_spec["license"],
            "binaryUrl": plat_spec["url"],
            "binarySha256": plat_spec["sha256"],
            "sourceUrl": mpv_spec["source"]["url"],
            "sourceSha256": mpv_spec["source"]["sha256"],
        }
    ]

    if platform == "windows-x64":
        with zipfile.ZipFile(archive) as zf:
            names = set(zf.namelist())
            bin_member = plat_spec["binaryMember"]
            lic_member = plat_spec["licenseMember"]
            if bin_member not in names:
                fail(f"{archive.name} missing expected member {bin_member}")
            if lic_member not in names:
                fail(f"{archive.name} missing expected license member {lic_member}")
            write_checked_bytes(dest / "mpv.exe", zf.read(bin_member), executable=True)
            upstream_gpl = zf.read(lic_member).replace(b"\r\n", b"\n")
            checked_in_gpl = (licenses_dir / "GPL-2.0.txt").read_bytes().replace(b"\r\n", b"\n")
            if upstream_gpl != checked_in_gpl:
                fail("upstream LICENSE.GPL in Windows mpv archive differs from apps/desktop/src-tauri/licenses/GPL-2.0.txt")
        copy_licenses(platform, dest / "LICENSES", licenses_dir)

    elif platform == "macos-arm64":
        mvk_spec = lock["moltenvk"]
        mvk_mac = mvk_spec["macos"]
        mvk_archive = download_verified(
            mvk_mac["url"],
            cache_dir / mvk_mac["file"],
            mvk_mac["sha256"],
            mvk_mac.get("size"),
        )
        lib_dir = dest / "lib"
        lib_dir.mkdir(parents=True, exist_ok=True)

        with zipfile.ZipFile(archive) as zf:
            inner_member = plat_spec["innerTarMember"]
            if inner_member not in zf.namelist():
                fail(f"{archive.name} missing expected inner tarball {inner_member}")
            inner_bytes = zf.read(inner_member)

        lib_prefix = plat_spec["libPrefix"]
        bin_member = plat_spec["binaryMember"]
        found_bin = False
        dylib_count = 0
        with tarfile.open(fileobj=io.BytesIO(inner_bytes), mode="r:gz") as tf:
            for member in tf.getmembers():
                if not member.isfile():
                    continue
                if member.name == bin_member:
                    extracted = tf.extractfile(member)
                    assert extracted is not None
                    write_checked_bytes(dest / "mpv", extracted.read(), executable=True)
                    found_bin = True
                elif member.name.startswith(lib_prefix):
                    leaf = member.name[len(lib_prefix):]
                    if "/" in leaf or leaf.startswith(".") or not leaf.endswith(".dylib"):
                        continue
                    extracted = tf.extractfile(member)
                    assert extracted is not None
                    write_checked_bytes(lib_dir / leaf, extracted.read(), executable=True)
                    dylib_count += 1
        if not found_bin or dylib_count == 0:
            fail(f"macOS mpv extraction incomplete (found_bin={found_bin}, dylib_count={dylib_count})")

        with tarfile.open(mvk_archive, mode="r:*") as tf:
            mvk_member = tf.getmember(mvk_mac["dylibMember"])
            mvk_file = tf.extractfile(mvk_member)
            assert mvk_file is not None
            write_checked_bytes(lib_dir / "libMoltenVK.dylib", mvk_file.read(), executable=True)

            lic_member = tf.getmember(mvk_mac["licenseMember"])
            lic_file = tf.extractfile(lic_member)
            assert lic_file is not None
            if lic_file.read() != (licenses_dir / "MoltenVK-LICENSE.txt").read_bytes():
                fail("upstream MoltenVK LICENSE differs from apps/desktop/src-tauri/licenses/MoltenVK-LICENSE.txt")

        (lib_dir / "MoltenVK_icd.json").write_text(
            json.dumps(MOLTENVK_ICD_JSON, indent=2) + "\n", encoding="utf-8"
        )

        if sys.platform == "darwin" and not skip_macos_tools:
            prepare_macos_moltenvk(lib_dir / "libMoltenVK.dylib")
            verify_macos_dylib_links(dest)

        copy_licenses(platform, dest / "LICENSES", licenses_dir)
        components.append(
            {
                "name": "moltenvk",
                "version": mvk_spec["version"],
                "license": mvk_spec["license"],
                "binaryUrl": mvk_mac["url"],
                "binarySha256": mvk_mac["sha256"],
                "sourceUrl": mvk_spec["source"]["url"],
                "sourceSha256": mvk_spec["source"]["sha256"],
            }
        )

    manifest = {
        "schemaVersion": 1,
        "platform": platform,
        "components": components,
        "files": build_file_inventory(dest),
    }
    manifest_path = dest / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    log(f"staged {len(manifest['files'])} files for {platform} in {dest}")
    return manifest_path


def verify_staged(platform: str, dest: pathlib.Path) -> None:
    manifest_path = dest / "manifest.json"
    if not manifest_path.is_file():
        fail(f"missing staged manifest: {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("platform") != platform:
        fail(f"manifest platform mismatch: expected {platform}, got {manifest.get('platform')!r}")

    required = {
        "LICENSES/GPL-2.0.txt",
        "LICENSES/MPV-Copyright.txt",
        "LICENSES/NOTICE.md",
    }
    if platform == "windows-x64":
        required.add("mpv.exe")
    elif platform == "macos-arm64":
        required.update(
            {
                "mpv",
                "lib/libMoltenVK.dylib",
                "lib/MoltenVK_icd.json",
                "LICENSES/MoltenVK-LICENSE.txt",
            }
        )
    else:
        fail(f"unsupported verify-staged platform {platform!r}")

    recorded: dict[str, dict] = {}
    for entry in manifest.get("files", []):
        recorded[entry["path"]] = entry

    missing = sorted(required - set(recorded))
    if missing:
        fail(f"staged {platform} bundle missing required files: {', '.join(missing)}")

    actual_paths = {
        p.relative_to(dest).as_posix()
        for p in dest.rglob("*")
        if p.is_file() and p.name != "manifest.json"
    }
    if actual_paths != set(recorded):
        extra = sorted(actual_paths - set(recorded))
        absent = sorted(set(recorded) - actual_paths)
        fail(f"staged {platform} file list mismatch (extra={extra}, missing={absent})")

    for rel, entry in sorted(recorded.items()):
        file_path = dest / rel
        digest = sha256_file(file_path)
        size = file_path.stat().st_size
        if digest != entry["sha256"] or size != entry["size"]:
            fail(f"staged {platform} integrity mismatch for {rel}")

    if platform == "macos-arm64":
        icd = json.loads((dest / "lib" / "MoltenVK_icd.json").read_text(encoding="utf-8"))
        if icd.get("ICD", {}).get("library_path") != "./libMoltenVK.dylib":
            fail("MoltenVK_icd.json must point to ./libMoltenVK.dylib")

    log(f"verified staged {platform} bundle ({len(recorded)} files)")


def refresh_staged_mpv_manifest(mpv_dir: pathlib.Path) -> bool:
    manifest_path = mpv_dir / "manifest.json"
    if not manifest_path.is_file():
        return False
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return False
    if (
        not isinstance(manifest, dict)
        or isinstance(manifest.get("schemaVersion"), bool)
        or manifest.get("schemaVersion") != 1
        or manifest.get("platform") not in ("windows-x64", "macos-arm64")
    ):
        return False
    manifest["signed"] = True
    manifest["files"] = build_file_inventory(mpv_dir)
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    log(f"refreshed signed manifest {manifest_path}")
    return True


def _add_tar_bytes(tf: tarfile.TarFile, arcname: str, data: bytes, mode: int = 0o644) -> None:
    info = tarfile.TarInfo(name=arcname)
    info.size = len(data)
    info.mode = mode
    info.mtime = 0
    info.uid = 0
    info.gid = 0
    info.uname = ""
    info.gname = ""
    tf.addfile(info, io.BytesIO(data))


def _add_tar_file(tf: tarfile.TarFile, arcname: str, path: pathlib.Path, mode: int = 0o644) -> None:
    info = tarfile.TarInfo(name=arcname)
    info.size = path.stat().st_size
    info.mode = mode
    info.mtime = 0
    info.uid = 0
    info.gid = 0
    info.uname = ""
    info.gname = ""
    with path.open("rb") as handle:
        tf.addfile(info, handle)


def create_source_offer(
    platform: str,
    out_dir: pathlib.Path,
    lock_path: pathlib.Path,
    cache_dir: pathlib.Path,
    licenses_dir: pathlib.Path,
) -> pathlib.Path:
    if platform not in ("windows-x64", "macos-arm64", "all"):
        fail(f"unsupported source-offer platform {platform!r}")
    lock = load_lock(lock_path)
    mpv_spec = lock["mpv"]
    mpv_src = mpv_spec["source"]

    downloaded: list[tuple[str, pathlib.Path]] = [
        (
            mpv_src["file"],
            download_verified(
                mpv_src["url"],
                cache_dir / mpv_src["file"],
                mpv_src["sha256"],
                mpv_src.get("size"),
            ),
        )
    ]
    if platform in ("macos-arm64", "all"):
        mvk_src = lock["moltenvk"]["source"]
        downloaded.append(
            (
                mvk_src["file"],
                download_verified(
                    mvk_src["url"],
                    cache_dir / mvk_src["file"],
                    mvk_src["sha256"],
                    mvk_src.get("size"),
                ),
            )
        )

    out_dir.mkdir(parents=True, exist_ok=True)
    version = mpv_spec["version"]
    stem = f"portico-desktop-mpv-{platform}-source-v{version}"
    tar_path = out_dir / f"{stem}.tar"

    readme_lines = [
        f"Corresponding source archive for Portico Desktop bundled mpv ({platform}), v{version}.",
        "",
        "Contents:",
        "  archives/        Pinned upstream source tarballs exactly as fetched; SHA-256 checksums",
        "                   are recorded in mpv.lock.json.",
        "  LICENSES/        GNU GPL v2.0 licence text, mpv Copyright notice, MoltenVK Apache-2.0",
        "                   licence text (on macOS/all), and Portico Desktop NOTICE.md.",
        "  mpv.lock.json    Pinned upstream binary and source release URLs and SHA-256 digests.",
        "",
        "mpv is licensed under the GNU General Public License, version 2 or later (GPL-2.0-or-later).",
    ]
    readme_bytes = ("\n".join(readme_lines) + "\n").encode("utf-8")

    with tempfile.TemporaryDirectory(prefix="portico-desktop-src-") as tmp:
        lic_stage = pathlib.Path(tmp) / "LICENSES"
        lic_files = copy_licenses(platform, lic_stage, licenses_dir)
        with tarfile.open(tar_path, mode="w", format=tarfile.PAX_FORMAT) as tf:
            _add_tar_bytes(tf, f"{stem}/README.txt", readme_bytes)
            _add_tar_file(tf, f"{stem}/mpv.lock.json", lock_path)
            for name in sorted(lic_files):
                _add_tar_file(tf, f"{stem}/LICENSES/{name}", lic_stage / name)
            for filename, path in sorted(downloaded):
                _add_tar_file(tf, f"{stem}/archives/{filename}", path)

    digest = sha256_file(tar_path)
    (out_dir / f"{tar_path.name}.sha256").write_text(f"{digest}  {tar_path.name}\n", encoding="utf-8")
    log(f"wrote source offer {tar_path} (sha256={digest[:16]}...)")
    return tar_path


def azure_signing_config(env: dict[str, str] | None = None) -> dict[str, str] | None:
    environ = os.environ if env is None else env
    endpoint = (
        environ.get("AZURE_SIGNING_ENDPOINT") or environ.get("AZURE_TRUSTED_SIGNING_ENDPOINT") or ""
    ).strip()
    account = (
        environ.get("AZURE_SIGNING_ACCOUNT_NAME")
        or environ.get("AZURE_SIGNING_ACCOUNT")
        or environ.get("AZURE_TRUSTED_SIGNING_ACCOUNT")
        or ""
    ).strip()
    profile = (
        environ.get("AZURE_SIGNING_CERT_PROFILE") or environ.get("AZURE_TRUSTED_SIGNING_CERT_PROFILE") or ""
    ).strip()
    if not (endpoint and account and profile):
        return None
    timestamp = (
        environ.get("AZURE_SIGNING_TIMESTAMP_URL")
        or environ.get("AZURE_TRUSTED_SIGNING_TIMESTAMP_URL")
        or DEFAULT_TIMESTAMP_URL
    ).strip()
    return {
        "Endpoint": endpoint,
        "CodeSigningAccountName": account,
        "CertificateProfileName": profile,
        "TimestampUrl": timestamp,
    }


def locate_signtool() -> str:
    found = shutil.which("signtool.exe") or shutil.which("signtool")
    if found:
        return found
    candidates = sorted(
        glob.glob(r"C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe"),
        reverse=True,
    )
    if candidates:
        return candidates[0]
    fail("signtool.exe not found on PATH or in Windows Kits 10")
    raise AssertionError("unreachable")


def locate_azure_dlib(
    env: dict[str, str] | None = None,
    search_roots: list[str] | None = None,
) -> str:
    environ = os.environ if env is None else env
    explicit = (environ.get("AZURE_SIGNING_DLIB") or environ.get("AZURE_TRUSTED_SIGNING_DLIB") or "").strip()
    if explicit:
        if not pathlib.Path(explicit).is_file():
            fail(f"AZURE_SIGNING_DLIB does not exist: {explicit}")
        return explicit
    roots = (
        [
            environ.get("LOCALAPPDATA", ""),
            environ.get("USERPROFILE", ""),
            r"C:\Program Files",
            r"C:\ProgramData",
        ]
        if search_roots is None
        else search_roots
    )
    for pkg_pattern in ("Microsoft.ArtifactSigning.Client*", "Microsoft.Trusted.Signing.Client*"):
        for root in roots:
            if not root:
                continue
            matches = sorted(
                glob.glob(
                    os.path.join(root, "**", pkg_pattern, "bin", "x64", "Azure.CodeSigning.Dlib.dll"),
                    recursive=True,
                ),
                reverse=True,
            )
            if matches:
                return matches[0]
    fail(
        "Azure.CodeSigning.Dlib.dll not found; set AZURE_SIGNING_DLIB or install Microsoft.ArtifactSigning.Client"
    )
    raise AssertionError("unreachable")


def sign_windows(paths: list[pathlib.Path], dry_run: bool = False, check_configured: bool = False) -> int:
    cfg = azure_signing_config()
    if check_configured:
        return 0 if cfg is not None else 1
    if cfg is None:
        log("skipping Windows code signing (Azure Trusted Signing env vars not configured)")
        return 0
    if not paths:
        fail("sign-windows requires at least one path")
    for path in paths:
        if not path.is_file():
            fail(f"cannot sign missing file: {path}")

    metadata: dict[str, object] = {
        "Endpoint": cfg["Endpoint"].rstrip("/"),
        "CodeSigningAccountName": cfg["CodeSigningAccountName"],
        "CertificateProfileName": cfg["CertificateProfileName"],
    }
    if not os.environ.get("AZURE_CLIENT_SECRET", "").strip():
        metadata["ExcludeCredentials"] = [
            "ManagedIdentityCredential",
            "WorkloadIdentityCredential",
            "InteractiveBrowserCredential",
            "VisualStudioCredential",
            "VisualStudioCodeCredential",
            "SharedTokenCacheCredential",
            "AzurePowerShellCredential",
            "AzureDeveloperCliCredential",
        ]
    if dry_run:
        log(f"dry-run Azure Trusted Signing metadata={json.dumps(metadata)} targets={[str(p) for p in paths]}")
        return 0

    signtool = locate_signtool()
    dlib = locate_azure_dlib()
    with tempfile.TemporaryDirectory(prefix="portico-azure-sign-") as tmp:
        meta_path = pathlib.Path(tmp) / "metadata.json"
        meta_path.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
        for path in paths:
            run_cmd(
                [
                    signtool,
                    "sign",
                    "/v",
                    "/fd",
                    "SHA256",
                    "/tr",
                    cfg["TimestampUrl"],
                    "/td",
                    "SHA256",
                    "/dlib",
                    dlib,
                    "/dmdf",
                    str(meta_path),
                    str(path),
                ]
            )
            run_cmd([signtool, "verify", "/pa", "/v", str(path)])
            refresh_staged_mpv_manifest(path.parent)
    return 0


def macos_signing_config(env: dict[str, str] | None = None) -> tuple[str, dict[str, str] | None]:
    environ = os.environ if env is None else env
    identity = environ.get("PORTICO_MACOS_SIGNING_IDENTITY", "").strip()
    key_file = environ.get("PORTICO_NOTARY_KEY_FILE", "").strip()
    key_id = environ.get("PORTICO_NOTARY_KEY_ID", "").strip()
    issuer = environ.get("PORTICO_NOTARY_ISSUER", "").strip()
    notary = None
    if key_file and key_id and issuer:
        notary = {"key_file": key_file, "key_id": key_id, "issuer": issuer}
    return identity, notary


def _dmg_size_mb(src_folder: pathlib.Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(src_folder):
        for name in files:
            st = os.lstat(os.path.join(root, name))
            if stat.S_ISREG(st.st_mode):
                total += max(st.st_size, getattr(st, "st_blocks", 0) * 512)
    return math.ceil(total * 1.35 / (1024 * 1024)) + 128


def create_macos_dmg(app_path: pathlib.Path, out_dmg: pathlib.Path, volume_name: str = "Portico") -> None:
    out_dmg.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="portico-desktop-dmg-") as tmp:
        stage = pathlib.Path(tmp) / "dmg-root"
        stage.mkdir()
        shutil.copytree(app_path, stage / app_path.name, symlinks=True)
        os.symlink("/Applications", stage / "Applications")

        # Reject stray Finder metadata files before imaging.
        for bad in stage.rglob("*"):
            if bad.name == ".DS_Store" or bad.name.startswith("._"):
                bad.unlink()

        size_mb = _dmg_size_mb(stage)
        delays = [2, 4, 8, 12]
        max_attempts = 5
        for attempt in range(1, max_attempts + 1):
            out_dmg.unlink(missing_ok=True)
            cmd = [
                "hdiutil",
                "create",
                "-volname",
                volume_name,
                "-srcfolder",
                str(stage),
                "-size",
                f"{size_mb}m",
                "-nospotlight",
                "-ov",
                "-format",
                "UDZO",
                str(out_dmg),
            ]
            log("+ " + " ".join(cmd))
            res = subprocess.run(cmd, capture_output=True, text=True)
            if res.returncode == 0 and out_dmg.is_file():
                log(f"created DMG {out_dmg} ({out_dmg.stat().st_size} bytes)")
                return
            combined = (res.stdout or "") + "\n" + (res.stderr or "")
            log(f"hdiutil create failed on attempt {attempt}/{max_attempts}: {combined.strip()}")
            out_dmg.unlink(missing_ok=True)
            if attempt >= max_attempts:
                fail(f"hdiutil create failed after {max_attempts} attempts")
            if "No space left on device" in combined or "ENOSPC" in combined:
                size_mb += 256
            time.sleep(delays[attempt - 1])


def _notarize_and_staple(target: pathlib.Path, notary: dict[str, str], is_app: bool = False) -> None:
    submit_target = target
    tmp_dir: tempfile.TemporaryDirectory[str] | None = None
    try:
        if is_app:
            tmp_dir = tempfile.TemporaryDirectory(prefix="portico-notarize-")
            submit_target = pathlib.Path(tmp_dir.name) / f"{target.stem}.zip"
            run_cmd(["ditto", "-c", "-k", "--keepParent", str(target), str(submit_target)])
        run_cmd(
            [
                "xcrun",
                "notarytool",
                "submit",
                str(submit_target),
                "--key",
                notary["key_file"],
                "--key-id",
                notary["key_id"],
                "--issuer",
                notary["issuer"],
                "--wait",
                "--timeout",
                "30m",
            ]
        )
        run_cmd(["xcrun", "stapler", "staple", str(target)])
    finally:
        if tmp_dir is not None:
            tmp_dir.cleanup()


def sign_macos(
    app_path: pathlib.Path,
    entitlements: pathlib.Path,
    create_dmg_path: pathlib.Path | None = None,
    dry_run: bool = False,
) -> int:
    if not app_path.is_dir():
        fail(f"macOS app bundle not found: {app_path}")
    if not entitlements.is_file():
        fail(f"entitlements.plist not found: {entitlements}")

    identity, notary = macos_signing_config()
    mpv_dir = app_path / "Contents" / "Resources" / "mpv"
    dylibs = sorted((mpv_dir / "lib").glob("*.dylib")) if (mpv_dir / "lib").is_dir() else []
    mpv_bin = mpv_dir / "mpv"

    if identity:
        if dry_run:
            log(
                f"dry-run macOS sign: identity={identity!r}, dylibs={len(dylibs)}, "
                f"mpv={mpv_bin.is_file()}, notary={notary is not None}, dmg={create_dmg_path}"
            )
            return 0
        # Inside-out Hardened Runtime signing: nested dylibs -> mpv executable -> Portico.app.
        for dylib in dylibs:
            run_cmd(
                [
                    "codesign",
                    "--force",
                    "--options",
                    "runtime",
                    "--timestamp",
                    "--sign",
                    identity,
                    str(dylib),
                ]
            )
        if mpv_bin.is_file():
            run_cmd(
                [
                    "codesign",
                    "--force",
                    "--options",
                    "runtime",
                    "--timestamp",
                    "--entitlements",
                    str(entitlements),
                    "--sign",
                    identity,
                    str(mpv_bin),
                ]
            )
        # Refresh mpv/manifest.json with final post-codesign hashes BEFORE sealing Portico.app.
        refresh_staged_mpv_manifest(mpv_dir)
        run_cmd(
            [
                "codesign",
                "--force",
                "--options",
                "runtime",
                "--timestamp",
                "--entitlements",
                str(entitlements),
                "--sign",
                identity,
                str(app_path),
            ]
        )
        run_cmd(["codesign", "--verify", "--deep", "--strict", "--verbose=2", str(app_path)])
        if notary is not None:
            _notarize_and_staple(app_path, notary, is_app=True)
        else:
            log("signed Portico.app (notarization skipped: PORTICO_NOTARY_* not set)")
    else:
        log("skipping macOS Developer ID signing (PORTICO_MACOS_SIGNING_IDENTITY not set)")

    if create_dmg_path is not None:
        if dry_run:
            log(f"dry-run create DMG -> {create_dmg_path}")
            return 0
        create_macos_dmg(app_path, create_dmg_path)
        if identity:
            run_cmd(["codesign", "--force", "--timestamp", "--sign", identity, str(create_dmg_path)])
            if notary is not None:
                _notarize_and_staple(create_dmg_path, notary, is_app=False)
    return 0


def build_tauri_config_overlay(platform: str, env: dict[str, str] | None = None) -> dict:
    overlay: dict = {}
    if platform in ("windows-x64", "macos-arm64"):
        overlay.setdefault("bundle", {})["resources"] = {"mpv/": "mpv/"}
    if platform == "windows-x64" and azure_signing_config(env) is not None:
        overlay.setdefault("bundle", {}).setdefault("windows", {})["signCommand"] = {
            "cmd": sys.executable,
            "args": [str(pathlib.Path(__file__).resolve()), "sign-windows", "--paths", "%1"],
        }
    return overlay


def write_tauri_config_overlay(platform: str, out_path: pathlib.Path) -> pathlib.Path:
    overlay = build_tauri_config_overlay(platform)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(overlay, indent=2) + "\n", encoding="utf-8")
    log(f"wrote Tauri config overlay for {platform} -> {out_path}")
    return out_path


def write_sha256sums(out_dir: pathlib.Path) -> pathlib.Path:
    lines = []
    for path in sorted(p for p in out_dir.iterdir() if p.is_file() and p.name != "SHA256SUMS" and not p.name.endswith(".sha256")):
        lines.append(f"{sha256_file(path)}  {path.name}")
    sums = out_dir / "SHA256SUMS"
    sums.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    return sums


def build_platform(
    platform: str,
    out_dir: pathlib.Path,
    lock_path: pathlib.Path,
    cache_dir: pathlib.Path,
    licenses_dir: pathlib.Path,
    entitlements: pathlib.Path,
    debug: bool = False,
    version: str | None = None,
    build_number: int | None = None,
) -> None:
    if platform not in ("windows-x64", "macos-arm64", "linux-x64"):
        fail(f"unsupported build platform {platform!r}")

    out_dir.mkdir(parents=True, exist_ok=True)
    if version is not None:
        if build_number is None:
            fail("--build-number is required when --version is passed")
        run_cmd(
            [
                sys.executable,
                str(ROOT / "scripts" / "release-version.py"),
                "stamp",
                "--version",
                version,
                "--build",
                str(build_number),
                "--product",
                "desktop",
            ],
            cwd=ROOT,
        )

    mpv_dest = TAURI_DIR / "mpv"
    if platform in ("windows-x64", "macos-arm64"):
        stage_mpv(platform, mpv_dest, lock_path, cache_dir, licenses_dir)
        verify_staged(platform, mpv_dest)
        create_source_offer(platform, out_dir, lock_path, cache_dir, licenses_dir)
    elif mpv_dest.exists():
        shutil.rmtree(mpv_dest)

    npm = (shutil.which("npm.cmd") or "npm.cmd") if os.name == "nt" else "npm"
    npx = (shutil.which("npx.cmd") or "npx.cmd") if os.name == "nt" else "npx"
    run_cmd([npm, "run", "build:web"], cwd=DESKTOP_DIR)

    with tempfile.TemporaryDirectory(prefix="portico-tauri-cfg-") as tmp:
        overlay_path = write_tauri_config_overlay(platform, pathlib.Path(tmp) / "overlay.json")
        if platform == "windows-x64":
            bundles = "nsis"
        elif platform == "macos-arm64":
            # Build Portico.app via Tauri, then sign nested mpv/dylibs inside-out and wrap in DMG.
            bundles = "app"
        else:
            bundles = "deb,rpm"

        # @tauri-apps/api is frozen at 2.11.x by ci/ratchet_runtime.py while the Rust crate is 2.12.5.
        tauri_cmd = [
            npx,
            "--no-install",
            "tauri",
            "build",
            "--ci",
            "--ignore-version-mismatches",
            "--bundles",
            bundles,
            "--config",
            str(overlay_path),
        ]
        if platform == "macos-arm64":
            # sign-macos handles inside-out Hardened Runtime signing for nested mpv/lib/*.dylib + Portico.app.
            tauri_cmd.append("--no-sign")
        if debug:
            tauri_cmd.append("--debug")
        tauri_cmd.extend(["--", "--locked"])
        run_cmd(tauri_cmd, cwd=DESKTOP_DIR)

    profile_dir = TAURI_DIR / "target" / ("debug" if debug else "release")
    bundle_dir = profile_dir / "bundle"

    if platform == "windows-x64":
        signed = azure_signing_config() is not None
        suffix = "" if signed else "-UNSIGNED-NOT-FOR-USE"
        setups = sorted((bundle_dir / "nsis").glob("*-setup.exe"))
        if not setups:
            fail(f"no NSIS installer found in {bundle_dir / 'nsis'}")
        dest_exe = out_dir / f"Portico-Desktop-Windows-x64{suffix}.exe"
        shutil.copy2(setups[0], dest_exe)
        log(f"collected {dest_exe}")

    elif platform == "macos-arm64":
        app_path = bundle_dir / "macos" / "Portico.app"
        identity, _ = macos_signing_config()
        suffix = "" if identity else "-UNSIGNED-NOT-FOR-USE"
        dmg_path = out_dir / f"Portico-Desktop-macOS-arm64{suffix}.dmg"
        sign_macos(app_path, entitlements, create_dmg_path=dmg_path)
        log(f"collected {dmg_path}")

    elif platform == "linux-x64":
        debs = sorted((bundle_dir / "deb").glob("*.deb"))
        rpms = sorted((bundle_dir / "rpm").glob("*.rpm"))
        if not debs:
            fail(f"no .deb package found in {bundle_dir / 'deb'}")
        shutil.copy2(debs[0], out_dir / "portico-desktop-linux-x64.deb")
        if rpms:
            shutil.copy2(rpms[0], out_dir / "portico-desktop-linux-x64.rpm")
        log(f"collected Linux packages in {out_dir}")

    write_sha256sums(out_dir)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_stage = sub.add_parser("stage-mpv", help="Download, verify, and stage pinned mpv + licenses")
    p_stage.add_argument("--platform", required=True, choices=["windows-x64", "macos-arm64"])
    p_stage.add_argument("--dest", type=pathlib.Path, default=TAURI_DIR / "mpv")
    p_stage.add_argument("--lock", type=pathlib.Path, default=DEFAULT_LOCK)
    p_stage.add_argument("--cache-dir", type=pathlib.Path, default=ROOT / ".cache" / "desktop-mpv")
    p_stage.add_argument("--licenses-dir", type=pathlib.Path, default=DEFAULT_LICENSES)
    p_stage.add_argument("--skip-macos-tools", action="store_true")

    p_verify = sub.add_parser("verify-staged", help="Verify staged mpv directory and manifest hashes")
    p_verify.add_argument("--platform", required=True, choices=["windows-x64", "macos-arm64"])
    p_verify.add_argument("--dest", type=pathlib.Path, default=TAURI_DIR / "mpv")

    p_src = sub.add_parser("source-offer", help="Build corresponding GPL-2.0+ source offer archive")
    p_src.add_argument("--platform", required=True, choices=["windows-x64", "macos-arm64", "all"])
    p_src.add_argument("--out-dir", type=pathlib.Path, required=True)
    p_src.add_argument("--lock", type=pathlib.Path, default=DEFAULT_LOCK)
    p_src.add_argument("--cache-dir", type=pathlib.Path, default=ROOT / ".cache" / "desktop-mpv")
    p_src.add_argument("--licenses-dir", type=pathlib.Path, default=DEFAULT_LICENSES)

    p_overlay = sub.add_parser("tauri-config-overlay", help="Write Tauri --config JSON overlay")
    p_overlay.add_argument("--platform", required=True, choices=["windows-x64", "macos-arm64", "linux-x64"])
    p_overlay.add_argument("--out", type=pathlib.Path, required=True)

    p_mac = sub.add_parser("sign-macos", help="Sign/notarize Portico.app (+ nested mpv) and build DMG")
    p_mac.add_argument("--app", type=pathlib.Path, required=True)
    p_mac.add_argument("--entitlements", type=pathlib.Path, default=DEFAULT_ENTITLEMENTS)
    p_mac.add_argument("--create-dmg", type=pathlib.Path)
    p_mac.add_argument("--dry-run", action="store_true")

    p_win = sub.add_parser("sign-windows", help="Sign Windows binaries with Azure Trusted Signing")
    p_win.add_argument("--paths", nargs="*", type=pathlib.Path, default=[])
    p_win.add_argument("--dry-run", action="store_true")
    p_win.add_argument("--check-configured", action="store_true")

    p_build = sub.add_parser("build", help="End-to-end Desktop build, mpv staging, source offer, and signing")
    p_build.add_argument("--platform", required=True, choices=["windows-x64", "macos-arm64", "linux-x64"])
    p_build.add_argument("--out-dir", type=pathlib.Path, required=True)
    p_build.add_argument("--lock", type=pathlib.Path, default=DEFAULT_LOCK)
    p_build.add_argument("--cache-dir", type=pathlib.Path, default=ROOT / ".cache" / "desktop-mpv")
    p_build.add_argument("--licenses-dir", type=pathlib.Path, default=DEFAULT_LICENSES)
    p_build.add_argument("--entitlements", type=pathlib.Path, default=DEFAULT_ENTITLEMENTS)
    p_build.add_argument("--debug", action="store_true")
    p_build.add_argument("--version")
    p_build.add_argument("--build-number", type=int)

    args = parser.parse_args(argv)
    if args.command == "stage-mpv":
        stage_mpv(args.platform, args.dest, args.lock, args.cache_dir, args.licenses_dir, args.skip_macos_tools)
        return 0
    if args.command == "verify-staged":
        verify_staged(args.platform, args.dest)
        return 0
    if args.command == "source-offer":
        create_source_offer(args.platform, args.out_dir, args.lock, args.cache_dir, args.licenses_dir)
        return 0
    if args.command == "tauri-config-overlay":
        write_tauri_config_overlay(args.platform, args.out)
        return 0
    if args.command == "sign-macos":
        return sign_macos(args.app, args.entitlements, args.create_dmg, args.dry_run)
    if args.command == "sign-windows":
        return sign_windows(args.paths, args.dry_run, args.check_configured)
    if args.command == "build":
        build_platform(
            args.platform,
            args.out_dir,
            args.lock,
            args.cache_dir,
            args.licenses_dir,
            args.entitlements,
            args.debug,
            args.version,
            args.build_number,
        )
        return 0
    fail(f"unknown command {args.command!r}")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
