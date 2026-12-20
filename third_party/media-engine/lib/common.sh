# Android media-engine recipe helpers. Sourced by build-android.sh, never run.

set -euo pipefail

ME_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ME_LOCK="$ME_ROOT/sources.lock.json"
ME_WORK="${MEDIA_ENGINE_WORK_DIR:-$ME_ROOT/work}"
ME_OUT="${MEDIA_ENGINE_OUT_DIR:-$ME_ROOT/out}"
ME_JOBS="${MEDIA_ENGINE_JOBS:-8}"
ME_DOWNLOADS="$ME_WORK/downloads"
ME_TOOLS="$ME_WORK/tools"
ME_LOGS="$ME_WORK/logs"

me_say() { printf '\033[1m[media-engine]\033[0m %s\n' "$*" >&2; }
me_die() { printf '\033[1;31m[media-engine] error:\033[0m %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------------------------
# Neutral paths. A release library must not carry the build machine's folders (the work
# directory, the person's home folder, where the toolchain is installed): they say nothing useful
# to anyone else and make two builds of the same sources differ.
#
# verify.py fails a build in which any library still contains the work directory, the home
# folder, or a /home/ or /Users/ path.
ME_NEUTRAL_WORK=/portico-media-engine
ME_NEUTRAL_TOOLCHAIN=/toolchain

# A folder as the compiler may see it: as given, and with symbolic links resolved.
me_path_forms() {
    local real
    printf '%s\n' "$1"
    real=$(cd "$1" 2>/dev/null && pwd -P) || return 0
    [[ "$real" == "$1" ]] || printf '%s\n' "$real"
}

# "from=to" pairs for the compilers: the work directory and the toolchain folder (the NDK, or
# another configured toolchain folder). They never contain each other, so the order does not matter.
me_path_map_pairs() {  # <toolchain dir>
    local form
    mkdir -p "$ME_WORK"
    while read -r form; do printf '%s=%s\n' "$form" "$ME_NEUTRAL_WORK"; done < <(me_path_forms "$ME_WORK")
    [[ -n "${1:-}" ]] && while read -r form; do printf '%s=%s\n' "$form" "$ME_NEUTRAL_TOOLCHAIN"; done < <(me_path_forms "$1")
    return 0
}

me_path_map_cflags() {  # <toolchain dir> -> flags for every C/C++ compile
    local pair out=""
    while read -r pair; do
        # The flags travel through word-split variables (CFLAGS, configure lines): a folder with a
        # space cannot be named this way. verify.py then reports any such path that is left.
        [[ "$pair" == *[[:space:]]* ]] && { me_say "Not mapping a folder with a space in its name: ${pair%%=*}"; continue; }
        out+="-ffile-prefix-map=$pair -fdebug-prefix-map=$pair -fmacro-prefix-map=$pair "
    done < <(me_path_map_pairs "$1")
    printf '%s' "${out% }"
}

# Rewrites generated files (configuration headers) so they name neutral folders instead of this
# machine's: the work directory, the recipe folder, the toolchain folder, then the home folder.
me_neutralize() {  # <toolchain dir> <file>...
    local toolchain="$1"; shift
    python3 -I - "$ME_WORK" "$ME_ROOT" "$toolchain" "${HOME:-}" "$ME_NEUTRAL_WORK" "$ME_NEUTRAL_TOOLCHAIN" "$@" <<'EOF'
import os, sys
work, root, toolchain, home, neutral_work, neutral_toolchain, *files = sys.argv[1:]
pairs = []
def add(path, to):
    if not path:
        return
    for form in {path, os.path.realpath(path)}:
        pairs.append((form.rstrip("/"), to))
add(work, neutral_work)
add(root, "/portico-media-engine-recipe")
add(toolchain, neutral_toolchain)
add(home, "~")
pairs.sort(key=lambda p: len(p[0]), reverse=True)  # the longest (most specific) folder first
def neutral(text):
    for old, new in pairs:
        if old:
            text = text.replace(old, new)
    return text
for name in files:
    with open(name, encoding="utf-8", errors="surrogateescape") as f:
        text = f.read()
    text = neutral(text)
    with open(name, "w", encoding="utf-8", errors="surrogateescape") as f:
        f.write(text)
EOF
}

# Free space check: stop early rather than half way through.
me_check_disk() {
    local need_gb="${1:-10}" free_kb
    mkdir -p "$ME_WORK"
    free_kb=$(df -Pk "$ME_WORK" | awk 'NR==2 {print $4}')
    (( free_kb / 1048576 >= need_gb )) || me_die "Less than ${need_gb} GB free under $ME_WORK."
}

# lock <component> <field> -> prints the value from sources.lock.json (empty when absent)
me_lock() {
    python3 -I - "$ME_LOCK" "$@" <<'EOF'
import json, sys
data = json.load(open(sys.argv[1]))
node = data["tools"] if sys.argv[2] == "tool" else data["components"]
keys = sys.argv[3:] if sys.argv[2] == "tool" else sys.argv[2:]
for key in keys:
    node = node.get(key, {}) if isinstance(node, dict) else {}
print(node if isinstance(node, str) else ("" if node == {} else json.dumps(node)))
EOF
}

# Components of a platform, in lock order.
me_components() {
    python3 -I - "$ME_LOCK" "$1" <<'EOF'
import json, sys
for name, entry in json.load(open(sys.argv[1]))["components"].items():
    if sys.argv[2] in entry["platforms"]:
        print(name)
EOF
}

me_sha256() {
    if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# fetch <file> <url> <sha256>: download once into the downloads folder, then always verify.
me_fetch() {
    local file="$1" url="$2" sum="$3" path="$ME_DOWNLOADS/$1"
    mkdir -p "$ME_DOWNLOADS"
    if [[ ! -f "$path" ]]; then
        me_say "Downloading $file"
        curl -fL --retry 3 --connect-timeout 30 -o "$path.part" "$url" || { rm -f "$path.part"; me_die "Could not download $url"; }
        mv "$path.part" "$path"
    fi
    local actual; actual=$(me_sha256 "$path")
    [[ "$actual" == "$sum" ]] || me_die "$file does not match its pinned SHA-256 (expected $sum, got $actual). Delete it to download again."
}

# Fetches and verifies every source (and sub-source) a platform needs, before anything is built.
me_fetch_all() {
    local platform="$1" name
    python3 -I - "$ME_LOCK" "$platform" <<'EOF' > "$ME_WORK/fetch-list.txt"
import json, sys
data = json.load(open(sys.argv[1]))
for name, entry in data["components"].items():
    if sys.argv[2] not in entry["platforms"]:
        continue
    print(entry["file"], entry["url"], entry["sha256"])
    for sub in entry.get("subsources", {}).values():
        print(sub["file"], sub["url"], sub["sha256"])
EOF
    while read -r file url sum; do me_fetch "$file" "$url" "$sum"; done < "$ME_WORK/fetch-list.txt"
}

# extract <component> -> fresh source tree at $ME_WORK/src/<component>, patches applied.
me_extract() {
    local name="$1" file dest
    file=$(me_lock "$name" file)
    dest="$ME_WORK/src/$name"
    rm -rf "$dest"; mkdir -p "$dest"
    tar -xf "$ME_DOWNLOADS/$file" -C "$dest" --strip-components=1
    # Sub-sources (git submodules upstream) go where the upstream tree expects them.
    python3 -I - "$ME_LOCK" "$name" <<'EOF' > "$ME_WORK/sub-list.txt"
import json, sys
entry = json.load(open(sys.argv[1]))["components"][sys.argv[2]]
for path, sub in entry.get("subsources", {}).items():
    print(path, sub["file"])
EOF
    local path subfile
    while read -r path subfile; do
        rm -rf "${dest:?}/$path"; mkdir -p "$dest/$path"
        tar -xf "$ME_DOWNLOADS/$subfile" -C "$dest/$path" --strip-components=1
    done < "$ME_WORK/sub-list.txt"
    local patch
    for patch in "$ME_ROOT/patches/$name"/*.patch; do
        [[ -f "$patch" ]] || continue
        me_say "Patching $name: $(basename "$patch")"
        patch -d "$dest" -p1 --forward --quiet < "$patch" || me_die "Patch $(basename "$patch") does not apply to $name."
    done
}

# Tools pinned in the lock, installed under the work directory: meson and ninja (pip, in a
# venv), nasm (from its pinned source).
me_tools() {
    local venv="$ME_TOOLS/venv"
    local meson ninja
    meson=$(me_lock tool meson version); ninja=$(me_lock tool ninja version)
    if [[ ! -x "$venv/bin/meson" ]] || [[ "$("$venv/bin/meson" --version)" != "$meson" ]] \
        || ! "$venv/bin/ninja" --version 2>/dev/null | grep -q "^$ninja"; then
        me_say "Installing meson $meson, ninja $ninja"
        python3 -m venv "$venv"
        "$venv/bin/pip" install --quiet --disable-pip-version-check "meson==$meson" "ninja==$ninja"
    fi
    export PATH="$venv/bin:$PATH"

    local nasm_version; nasm_version=$(me_lock tool nasm version)
    if [[ ! -x "$ME_TOOLS/nasm/bin/nasm" ]] || ! "$ME_TOOLS/nasm/bin/nasm" -v | grep -q "version $nasm_version "; then
        me_say "Building nasm $nasm_version"
        me_fetch "$(me_lock tool nasm file)" "$(me_lock tool nasm url)" "$(me_lock tool nasm sha256)"
        rm -rf "$ME_TOOLS/nasm-src"; mkdir -p "$ME_TOOLS/nasm-src"
        tar -xf "$ME_DOWNLOADS/$(me_lock tool nasm file)" -C "$ME_TOOLS/nasm-src" --strip-components=1
        ( cd "$ME_TOOLS/nasm-src" && ./configure --prefix="$ME_TOOLS/nasm" >/dev/null \
            && make -j"$ME_JOBS" nasm ndisasm >/dev/null && mkdir -p "$ME_TOOLS/nasm/bin" \
            && cp nasm ndisasm "$ME_TOOLS/nasm/bin/" ) || me_die "nasm did not build."
        rm -rf "$ME_TOOLS/nasm-src"
    fi
    export PATH="$ME_TOOLS/nasm/bin:$PATH"

    command -v pkg-config >/dev/null || me_die "pkg-config is missing (Ubuntu: apt install pkgconf; Mac: brew install pkgconf)."
}

# ---------------------------------------------------------------------------------------------
# The shared recipe.

# FFmpeg: LGPL 2.1 (no gpl, version3 or nonfree), shared libraries, lean patent-clean audio
# decoding subset ONLY (libavcodec, libswresample, libavutil): expired-patent AC-3 and open/PCM
# codecs only; patented software Dolby/DTS decoders (eac3, truehd, mlp, dca) are strictly
# excluded. No video decoders, no demuxers, no muxers, no encoders, no filters, no network.
me_ffmpeg_common_flags() {
    printf '%s\n' \
        --disable-gpl --disable-version3 --disable-nonfree \
        --disable-autodetect \
        --enable-shared --disable-static --enable-pic \
        --disable-programs --disable-doc --disable-debug \
        --disable-avdevice --disable-devices \
        --disable-avformat --disable-avfilter --disable-swscale \
        --disable-everything \
        --enable-avcodec --enable-swresample --enable-avutil \
        --disable-network \
        --enable-decoder=ac3,alac,flac,opus,vorbis,mp2,mp3,mp3float,aac,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_f64be,pcm_u8,pcm_alaw,pcm_mulaw,pcm_bluray,pcm_dvd \
        --disable-decoder=eac3,truehd,mlp,dca \
        --enable-pthreads \
        --disable-iconv --disable-bzlib --disable-lzma --disable-zlib --disable-libxml2 --disable-sdl2 \
        --disable-xlib --disable-libxcb --disable-vulkan --disable-securetransport \
        --disable-jni --disable-mediacodec \
        --enable-optimizations --enable-runtime-cpudetect
}

me_libass_common_flags() {
    printf '%s\n' -Dtest=disabled -Dcompare=disabled -Dprofile=disabled -Dfuzz=disabled \
        -Dcheckasm=disabled -Dfontconfig=disabled -Ddirectwrite=disabled -Dlibunibreak=enabled
}

me_harfbuzz_common_flags() {
    printf '%s\n' -Dglib=disabled -Dgobject=disabled -Dcairo=disabled -Dchafa=disabled -Dicu=disabled \
        -Dgraphite2=disabled -Dfreetype=disabled -Dfontations=disabled -Dtests=disabled \
        -Dintrospection=disabled -Ddocs=disabled -Dutilities=disabled -Dbenchmark=disabled \
        -Dsubset=disabled -Draster=disabled -Dvector=disabled -Dgpu=disabled -Dgpu_demo=disabled \
        -Dwasm=disabled -Dpng=disabled -Dzlib=disabled -Dcoretext=disabled -Dwith_libstdcxx=false
}

me_freetype_common_flags() {
    printf '%s\n' -Dzlib=system -Dbzip2=disabled -Dpng=disabled -Dharfbuzz=disabled \
        -Dbrotli=disabled -Derror_strings=false -Dtests=disabled
}

me_fribidi_common_flags() {
    printf '%s\n' -Ddocs=false -Dbin=false -Dtests=false
}

# Writes a short record of how a platform was built: versions from the lock, tool versions seen.
me_write_build_info() {
    local platform="$1" dest="$2"
    python3 -I - "$ME_LOCK" "$platform" "$dest" <<'EOF'
import json, sys, subprocess, platform as host
lock = json.load(open(sys.argv[1]))
def run(*cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, check=True).stdout.splitlines()[0].strip()
    except Exception:
        return None
info = {
    "platform": sys.argv[2],
    "lockRevision": lock["revision"],
    "components": {k: v["version"] for k, v in lock["components"].items() if sys.argv[2] in v["platforms"]},
    "toolsSeen": {
        "meson": run("meson", "--version"), "ninja": run("ninja", "--version"),
        "nasm": run("nasm", "-v"), "pkg-config": run("pkg-config", "--version"),
    },
    "buildHost": host.platform(),
}
json.dump(info, open(sys.argv[3], "w"), indent=2, sort_keys=True)
EOF
}
