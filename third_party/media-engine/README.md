# Portico media engine

This folder builds the native libraries the Android app adds to Media3 (ExoPlayer), from pinned
source: FFmpeg's audio decoders, and libass with the text libraries it needs to draw styled
subtitles. The Android player is Media3 itself. These libraries fill two gaps in it: audio
formats the device has no decoder for, and ASS/SSA subtitles drawn with their own fonts,
positions and effects.

The apps for iOS and tvOS use the system player and do not use anything built here.

## Licensing in plain words

Portico is MIT-licensed. Third-party GPL code cannot be part of it, and LGPL code can only be used
the way the LGPL expects: as **separate, replaceable dynamic libraries**, with the licence texts
and the **corresponding source** shipped with the app.

FFmpeg is configured as **LGPL 2.1 or later** (`--disable-gpl --disable-version3
--disable-nonfree`), every library is its own `.so`, and `collect-notices.sh` produces the notices
and the source bundle a release must carry.

## What is built

| Component | Version | Licence | Why |
|---|---|---|---|
| FFmpeg | 8.1.3 | LGPL-2.1-or-later | Audio decoding for Media3: `libavcodec`, `libswresample` and `libavutil` only. |
| libass | 0.17.5 | ISC | Styled (ASS/SSA) subtitles. Built with a patch that falls back to any loaded font (see Patches). |
| FreeType | 2.15.0 | FTL | Font rasterising for libass. |
| HarfBuzz | 14.6.0 | MIT | Text shaping for libass. |
| FriBidi | 1.0.17 | LGPL-2.1-or-later | Right-to-left text for libass. |
| libunibreak | 8.0 | Zlib | Unicode line breaking for libass (CJK text without spaces wraps correctly). |
| libiconv | 1.19 | LGPL-2.1-or-later | Character set conversion for libass. Android's own iconv starts at API 28 and the app supports API 24. Only the library is built, not its GPL command-line program. |

Every source URL, SHA-256 and tool version is in `sources.lock.json`. zlib is the platform's own
`libz.so`.

### What FFmpeg contains

Everything is switched off (`--disable-everything`) and these audio decoders are switched on:
AC-3, ALAC, FLAC, Opus, Vorbis, MP2, MP3, AAC and PCM. There is no demuxer, network code, filter,
scaler, video decoder, hardware decoder, encoder or muxer. Media3 reads the file and the device
decodes the video.

The decoders for E-AC-3, TrueHD, MLP and DTS (`eac3`, `truehd`, `mlp`, `dca`) are left out because
those formats are under patent, and `verify.py` fails a build that contains one. Such a track plays
through the device's own decoder or is passed to a receiver that decodes it; where neither is
possible, the app's capability report lets the server convert the audio and leave the video as it is.

## Layout

```
sources.lock.json      every pinned source and tool
lib/common.sh          the shared recipe (FFmpeg, libass and text library options, neutral paths)
build-android.sh       four ABIs, one .so per library
patches/               changes to upstream sources (see below)
verify.py              checks a finished build (licences, linking, contents, manifest)
manifest/android.json  the recorded dependency graph verify.py compares a build with
check-ffmpeg-pin.py    checks that this FFmpeg and the server's share an upstream version
collect-notices.sh     licence notices and the corresponding source bundle
test_source_bundle.py  tests for the source bundle checks
work/  out/            build products (not in Git)
```

## Build (Ubuntu or macOS)

Prerequisites: the Android SDK with NDK **27.1.12297006** (the app's `ndkVersion`; `sdkmanager
"ndk;27.1.12297006"`), `python3` (with `venv`), `pkg-config`, `make`, `curl` and a C compiler
for the build tools. No root access is needed: meson and ninja (pip, in a venv) and nasm (from
source) are installed at their pinned versions into the work folder.

```bash
third_party/media-engine/build-android.sh                  # all four ABIs
third_party/media-engine/build-android.sh --abis x86_64    # one emulator architecture
MEDIA_ENGINE_JOBS=4 MEDIA_ENGINE_WORK_DIR=/big/disk/work third_party/media-engine/build-android.sh
```

The output is `out/android/` (`MEDIA_ENGINE_OUT_DIR` moves `out`):

- `lib/<abi>/*.so`: nine libraries per ABI, stripped, with plain SONAMEs such as `libavcodec.so`
  and 16 KB page alignment;
- `include/`: the headers of the three FFmpeg libraries and libass;
- `meta/<abi>/`: FFmpeg's configuration and component list;
- `notices/`, `source/` and `manifest.json`.

Each component is rebuilt only when its pin, its recipe or an earlier component changes; `--clean`
starts over.

## How the app uses it

`apps/native/android/portico-media` is the Gradle module that packages these libraries, together
with a small JNI library compiled against the headers: `portico_ffmpeg_audio_jni.c` for audio and
`portico_libass_jni.c` for subtitles. It looks in `out/android` here; `-PporticoMediaEngineDir=`
points it at a build elsewhere. A missing library, header or notice stops the app's build with
instructions.

libass never searches the device's font folder, which would read tens of megabytes of fonts into
memory. The app gives it the fonts attached to the title and the system fonts the text needs.

## Verify

`verify.py android` runs at the end of each build; run it again any time. It reads ELF files
directly (no other tools) and checks:

- FFmpeg's licence is "LGPL version 2.1 or later" and its configuration has no gpl, version3 or
  nonfree part;
- no forbidden library is linked or embedded (dependency names, symbols and tell-tale strings), and
  FFmpeg has none of the decoders left out above;
- exactly the expected libraries exist, each names itself correctly, and every dependency is one of
  ours or an allowed system library;
- plain SONAMEs, 16 KB alignment, stripped;
- the audio decoders the app relies on are present, with no encoders or muxers;
- the required headers, the notices and the source bundle exist;
- the dependency graph matches `manifest/android.json`;
- no library contains the work folder, the home folder, or any `/home/` or `/Users/` path.

`--update-expected` records the manifest again after an intended change; `--work` names the work
folder when it is not the default.

## Neutral build paths

The libraries carry no folder of the machine that built them, wherever the work folder is. Every C
and C++ compile maps the work folder to `/portico-media-engine` and the NDK to `/toolchain`
(`-ffile-prefix-map`, `-fdebug-prefix-map`, `-fmacro-prefix-map`), and the configuration strings
FFmpeg reports about itself are rewritten in their generated headers before compiling. `verify.py`
fails a build if any path is left.

## Releasing: notices and corresponding source

`collect-notices.sh` (run by the build script) writes `out/android/notices/` and
`out/android/source/portico-media-engine-android-source-r<revision>.tar` (the source archives
exactly as pinned, this recipe and its patches) with its SHA-256. The notices go into the app
automatically as `assets/media-engine/THIRD-PARTY-NOTICES.txt`. **Each release must publish the
source bundle** next to the app; the notice text says it is published with each release.

To replace one of the LGPL libraries in an app, change its source or recipe, build it with this
folder, and package the app again with the result.

## Updating a component

1. Change its `version`, `url`, `file` and `sha256` in `sources.lock.json` (download it and run
   `sha256sum`), and bump `revision`.
2. FFmpeg: keep it on the upstream version the server's build is based on (`upstreamVersion` in
   `third_party/ffmpeg/sources.lock.json`), so a decoder fix taken for one is not missing from the
   other. `./check-ffmpeg-pin.py ../ffmpeg/sources.lock.json` fails when they differ. Take the archive
   from ffmpeg.org and check its signature; never use the server's Jellyfin tree, which is GPL.
3. Check that the patches still apply (the build stops if one does not).
4. Rebuild; `verify.py android` must pass. If the dependency graph changed on purpose, review it
   and run `verify.py android --update-expected`.
5. A new tool version: change it in `tools`; the script reinstalls it.

## Patches

- `patches/libass/0001-fall-back-to-any-loaded-font-with-the-glyph.patch`: libass looks for a font
  that has a missing character through the system's font provider, and on Android it has none. With
  this, when neither the requested family nor the default family has the character, any loaded font
  that does (one attached to the title, or a system font the app added) is used before the default
  font file, the closest weight and slant first. A line that mixes scripts, Arabic and Latin say,
  then draws every letter. Written for Portico; ISC like libass.
