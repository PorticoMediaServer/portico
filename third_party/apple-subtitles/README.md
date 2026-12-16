# Portico Apple Subtitles & Opus Libraries

Pinned, App Store–compatible dynamic frameworks for iOS and tvOS subtitle rendering (`libass` + PGS/VobSub/DVB bitmap decoding) and Ogg Opus audio decoding. `AVPlayer` owns all video/audio playback; no player engine, video decoder, or network protocol is built here.

## Licence Policy (LGPL-2.1-or-later)

Every component is built under permissive licences (`MIT`, `ISC`, `Zlib`, `FTL`) or **LGPL-2.1-or-later** (`FFmpeg` configured with `--disable-gpl --disable-version3 --disable-nonfree`, and `FriBidi`). No GPL or nonfree components are enabled.

Each library is packaged as its own dynamic `.xcframework` (`Libavcodec`, `Libavformat`, `Libavutil`, `Libswresample`, `Libporticosubtitle`, `Libass`, `Libfreetype`, `Libharfbuzz`, `Libfribidi`, `Libunibreak`) so users can modify and relink/replace LGPL components in accordance with LGPL-2.1 §6.

The full LGPL-2.1 text is kept in [licenses/LGPL-2.1.txt](licenses/LGPL-2.1.txt). Every build runs `notices.py` to generate:

- `out/apple/notices/THIRD-PARTY-NOTICES.txt` (embedded in `Libporticosubtitle.framework`)
- `out/apple/source/portico-apple-subtitles-source-r<revision>.tar` (complete corresponding source archives + this build recipe)
- `out/apple/source/SHA256SUMS`

## Building & Verifying (macOS with Xcode)

```sh
third_party/apple-subtitles/build-apple.sh
python3 -I third_party/apple-subtitles/verify.py third_party/apple-subtitles/out/apple
```

Unit tests for the verifier and notice/source bundler (runs on Linux or macOS):

```sh
python3 -m unittest discover -s third_party/apple-subtitles/test -p 'test_*.py'
```
