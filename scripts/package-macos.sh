#!/usr/bin/env bash
# Turn the macOS payload (scripts/package-release.sh darwin arm64 …) into
# Portico Media Server.app inside a DMG. Runs on macOS.
#   scripts/package-macos.sh VERSION PAYLOAD_DIR OUT_DIR BUILD_NUMBER
set -euo pipefail
export COPYFILE_DISABLE=1
if [[ $# -ne 4 ]]; then echo "usage: $0 VERSION PAYLOAD_DIR OUT_DIR BUILD_NUMBER" >&2; exit 2; fi
VERSION="$1"; PAYLOAD="$2"; OUT="$3"; BUILD_NUMBER="$4"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# PORTICO_UNSEALED=1: an --unsealed build (scripts/package-release.sh). Its binaries are code-signed
# when an identity is given but never sealed, and the file names say UNSEALED-NOT-FOR-USE.
SUFFIX=""
if [[ "${PORTICO_UNSEALED:-}" == 1 ]]; then
  python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("sealed") is False else 1)' "$PAYLOAD/manifest.json" || { echo "PORTICO_UNSEALED=1 needs an unsealed build" >&2; exit 1; }
  SUFFIX="-UNSEALED-NOT-FOR-USE"
fi
DMG_ROOT="$OUT/dmg-root"
APP="$DMG_ROOT/Portico Media Server.app"
rm -rf "${DMG_ROOT:?}"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/server" "$APP/Contents/Resources/launchd"
cp -R "$PAYLOAD/." "$APP/Contents/Resources/server/"
cp "$ROOT/packaging/macos/tv.getportico.server.service.plist" "$ROOT/packaging/macos/uninstall.sh" "$APP/Contents/Resources/launchd/"
sed -e "s/__PORTICO_VERSION__/$VERSION/g" -e "s/__PORTICO_BUILD__/$BUILD_NUMBER/g" "$ROOT/packaging/macos/Info.plist" > "$APP/Contents/Info.plist"
cp "$ROOT/packaging/macos/launcher.sh" "$APP/Contents/MacOS/Portico Media Server"
chmod +x "$APP/Contents/MacOS/Portico Media Server" "$APP/Contents/Resources/server/portico-server" "$APP/Contents/Resources/server/third_party/ffmpeg/bin/"* "$APP/Contents/Resources/server/third_party/rclone/rclone"
cp "$ROOT/packaging/macos/PorticoServer.icns" "$APP/Contents/Resources/PorticoServer.icns"
notarize() {
  xcrun notarytool submit "$1" --key "$PORTICO_NOTARY_KEY_FILE" --key-id "${PORTICO_NOTARY_KEY_ID:?}" --issuer "${PORTICO_NOTARY_ISSUER:?}" --wait --timeout 30m
  xcrun stapler staple "$1"
}
notarize_app() {
  local app="$1"
  local zip="$OUT/notarize-app.zip"
  rm -f "$zip"
  ditto -c -k --keepParent "$app" "$zip"
  xcrun notarytool submit "$zip" --key "$PORTICO_NOTARY_KEY_FILE" --key-id "${PORTICO_NOTARY_KEY_ID:?}" --issuer "${PORTICO_NOTARY_ISSUER:?}" --wait --timeout 30m
  xcrun stapler staple "$app"
  rm -f "$zip"
}
if [[ -n "${PORTICO_MACOS_SIGNING_IDENTITY:-}" && "${PORTICO_UNSEALED:-}" == 1 ]]; then
  # Code-signed, hardened and time-stamped, but not sealed: there is no release seal to renew.
  for exe in "$APP/Contents/Resources/server/portico-server" "$APP/Contents/Resources/server/third_party/ffmpeg/bin/"* "$APP/Contents/Resources/server/third_party/rclone/rclone"; do
    codesign --force --options runtime --timestamp --sign "$PORTICO_MACOS_SIGNING_IDENTITY" "$exe"
  done
  codesign --force --options runtime --timestamp --sign "$PORTICO_MACOS_SIGNING_IDENTITY" "$APP"
  codesign --verify --deep --strict "$APP"
  if [[ -n "${PORTICO_NOTARY_KEY_FILE:-}" ]]; then
    # Notarise and staple the app itself; the PKG around it is signed only with a Developer ID
    # Installer identity (PORTICO_MACOS_INSTALLER_IDENTITY), which may be absent.
    notarize_app "$APP"
  fi
elif [[ -n "${PORTICO_MACOS_SIGNING_IDENTITY:-}" ]]; then
  : "${PORTICO_RELEASE_SIGNING_KEY_FILE:?A private release key is required to seal codesigned binaries}"
  PUBLIC_KEY_FILE="${PORTICO_RELEASE_PUBLIC_KEY_FILE:?A pinned public release key is required}"
  python3 "$ROOT/scripts/seal-macos-payload.py" "$APP/Contents/Resources/server" --key "$PORTICO_RELEASE_SIGNING_KEY_FILE" --identity "$PORTICO_MACOS_SIGNING_IDENTITY" --trusted-public-key "$PUBLIC_KEY_FILE"
  codesign --force --options runtime --timestamp --sign "$PORTICO_MACOS_SIGNING_IDENTITY" "$APP"
  codesign --verify --deep --strict "$APP"
  python3 "$ROOT/scripts/seal-macos-payload.py" "$APP/Contents/Resources/server" --public-key "$PUBLIC_KEY_FILE" --verify
  if [[ -n "${PORTICO_NOTARY_KEY_FILE:-}" ]]; then
    notarize_app "$APP"
    python3 "$ROOT/scripts/seal-macos-payload.py" "$APP/Contents/Resources/server" --public-key "$PUBLIC_KEY_FILE" --verify
  elif [[ "${PORTICO_SKIP_NOTARIZATION:-}" != 1 && ( "$PORTICO_MACOS_SIGNING_IDENTITY" == *"Developer ID"* || -n "${PORTICO_NOTARY_KEY_ID:-}" || -n "${PORTICO_NOTARY_ISSUER:-}" || "${PORTICO_REQUIRE_NOTARIZATION:-}" == 1 ) ]]; then
    echo "sealed release signing requires notarization credentials (PORTICO_NOTARY_KEY_FILE, PORTICO_NOTARY_KEY_ID, PORTICO_NOTARY_ISSUER)" >&2
    exit 1
  else
    echo "warning: skipping macOS app notarization for local/test build (PORTICO_NOTARY_KEY_FILE is not set)" >&2
  fi
fi
if find "$DMG_ROOT" -type f \( -name '._*' -o -name '.DS_Store' \) | grep -q .; then echo "macOS package contains Finder metadata" >&2; exit 1; fi

PKG_ROOT="$OUT/pkg-root"
rm -rf "${PKG_ROOT:?}"
mkdir -p "$PKG_ROOT/Applications"
mv "$APP" "$PKG_ROOT/Applications/"
chmod +x "$ROOT/packaging/macos/package-scripts/"* "$PKG_ROOT/Applications/Portico Media Server.app/Contents/Resources/launchd/uninstall.sh"
sign=()
if [[ -n "${PORTICO_MACOS_INSTALLER_IDENTITY:-}" ]]; then sign=(--sign "$PORTICO_MACOS_INSTALLER_IDENTITY"); fi
pkgbuild --component-plist "$ROOT/packaging/macos/components.plist" --root "$PKG_ROOT" --identifier tv.getportico.server --version "$VERSION" --install-location / --scripts "$ROOT/packaging/macos/package-scripts" ${sign[@]+"${sign[@]}"} "$OUT/Portico-Media-Server-macOS-arm64$SUFFIX.pkg"
# With a Developer ID Installer identity the PKG is signed above; notarise and staple it too.
if [[ -n "${PORTICO_NOTARY_KEY_FILE:-}" && -n "${PORTICO_MACOS_INSTALLER_IDENTITY:-}" ]]; then
  pkgutil --check-signature "$OUT/Portico-Media-Server-macOS-arm64$SUFFIX.pkg"
  notarize "$OUT/Portico-Media-Server-macOS-arm64$SUFFIX.pkg"
fi

# Reclaim pkg-root on unsealed CI release builds before DMG creation to free runner disk space.
# Sealed and unsigned-qualification verifiers inspect "$OUT/pkg-root" after this script exits.
if [[ "${PORTICO_UNSEALED:-}" == 1 ]]; then
  rm -rf "${PKG_ROOT:?}"
fi

dmg_size_mb() {
  local srcfolder="$1"
  python3 -c '
import math, os, stat, sys
total = 0
for root, _dirs, files in os.walk(sys.argv[1]):
    for name in files:
        st = os.lstat(os.path.join(root, name))
        if stat.S_ISREG(st.st_mode):
            total += max(st.st_size, getattr(st, "st_blocks", 0) * 512)
print(math.ceil(total * 1.35 / (1024 * 1024)) + 128)
' "$srcfolder"
}

create_dmg() {
  local volname="$1"
  local srcfolder="$2"
  local dmg="$3"
  local attempt=1
  local max_attempts=5
  local delays=(2 4 8 12)
  local size_mb=""
  local output=""
  local status=0
  local delay=0

  size_mb="$(dmg_size_mb "$srcfolder")"

  while true; do
    rm -f "$dmg"
    output=""
    if output="$(hdiutil create -volname "$volname" -srcfolder "$srcfolder" -size "${size_mb}m" -nospotlight -ov -format UDZO "$dmg" 2>&1)"; then
      if [[ -f "$dmg" ]]; then
        if [[ $attempt -gt 1 ]]; then
          echo "hdiutil create succeeded on attempt $attempt/$max_attempts [size ${size_mb}m]" >&2
        fi
        return 0
      fi
      status=1
      echo "hdiutil create failed on attempt $attempt/$max_attempts (exited 0 without creating $dmg) [size ${size_mb}m]" >&2
    else
      status=$?
      echo "hdiutil create failed on attempt $attempt/$max_attempts (exit $status) [size ${size_mb}m]" >&2
    fi

    if [[ -n "$output" ]]; then
      printf '%s\n' "$output" >&2
    fi
    df -h >&2 || true
    ls -la "$srcfolder" >&2 || true
    rm -f "$dmg"

    if [[ $attempt -ge $max_attempts ]]; then
      return "$status"
    fi

    case "$output" in
      *[Nn]"o space left on device"*|*ENOSPC*)
        size_mb=$((size_mb + 256))
        echo "increasing DMG size to ${size_mb}m for retry after ENOSPC" >&2
        ;;
    esac

    delay="${delays[$((attempt - 1))]}"
    echo "retrying hdiutil create in ${delay}s..." >&2
    sync || true
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

rm -rf "${DMG_ROOT:?}"
mkdir -p "$DMG_ROOT"
cp "$OUT/Portico-Media-Server-macOS-arm64$SUFFIX.pkg" "$DMG_ROOT/"
create_dmg "Portico Media Server" "$DMG_ROOT" "$OUT/Portico-Media-Server-macOS-arm64$SUFFIX.dmg"
# The disk image is signed with the Developer ID Application identity and notarised as well.
if [[ -n "${PORTICO_NOTARY_KEY_FILE:-}" && -n "${PORTICO_MACOS_SIGNING_IDENTITY:-}" ]]; then
  codesign --force --timestamp --sign "$PORTICO_MACOS_SIGNING_IDENTITY" "$OUT/Portico-Media-Server-macOS-arm64$SUFFIX.dmg"
  notarize "$OUT/Portico-Media-Server-macOS-arm64$SUFFIX.dmg"
fi
