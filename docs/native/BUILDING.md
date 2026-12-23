# Portico for iPhone, iPad, Apple TV, Android and Android TV

The React Native (react-native-tvos) client for Portico. It builds on:

- `packages/client-core`: the headless services (sessions, content
  projections, detail, show workspace, search, saved, guide, playback).
- `packages/design`: colour, spacing and icon tokens.
- `Native/`: the Apple AVPlayer engine, audio, keychain, networking and system
  modules, with their JavaScript bindings in `src-next/platform/`.
- `android/`: the same native modules for Android, in Kotlin, under the same
  names (Media3 for playback, the Keystore for records). Every screen is shared;
  only this layer differs.

## Layout

| Folder | Role |
| --- | --- |
| `src-next/kit` | The design system: theme, icons, artwork, cards, controls, focus, overlays and states. |
| `src-next/platform` | Bindings to the native modules, sessions and accounts, playback, Play On, downloads, device settings. |
| `src-next/shell` | The app frame: start-up, the television rail, the handheld tab bar, the playback layer. |
| `src-next/screens` | Destinations: accounts, Home, Library, Search, Saved, Watch, Read, Downloads, People, Settings. |
| `src-next/tv`, `src-next/dev` | Television-only pieces; development galleries and measurement hosts. |
| `ios/` | iPhone/iPad Xcode project (`tv.getportico.app`). |
| `tvos/` | Apple TV Xcode project (`tv.getportico.app`). |
| `android/` | Android project (application ID `tv.getportico.app`; code namespace `tv.getportico.portico`): phones, tablets, Android TV, and Fire TV as the `firetv` flavor. |

## Product rules baked in

- Television keeps the left rail; iPhone uses a bottom tab bar (Home ·
  Library · Live TV · Saved · Search) with Search/Account in the header.
- Every library opens on Discover · Browse · Collections · Categories tabs
  authored by the server. The client never ranks or groups content.
- Server administration is not in the apps. Settings holds device
  preferences, account/profile, server connections and a web hand-off.
- Pause/Play is the only filled transport control. Option boxes are Audio ·
  Subtitles · Quality · Speed · Sleep, collapsed to one sheet on phones.
- Handheld audio continues in a compact mini bar; television shows a
  top-right now-playing pill. Video is full-screen only.

## Running

```bash
npm install --legacy-peer-deps
npm start                         # Metro on port 19424
# tvOS
cd tvos && pod install && xcodebuild -workspace Portico.xcworkspace -scheme Portico -sdk appletvsimulator -destination 'name=Apple TV' build
# iOS
cd ios && pod install && xcodebuild -workspace Portico.xcworkspace -scheme Portico -sdk iphonesimulator -destination 'name=iPhone 17' build
```

Debug builds load JS from `127.0.0.1:19424`. `npx tsc --noEmit` must stay
clean.

The pinned `@react-native-community/blur` 4.4.1 Apple source is patched by
`npm` postinstall and again before autolinking in both Podfiles. The offline
`node scripts/patch-apple-blur.mjs` hook accepts only the exact pinned version
and known original/patched source hashes; unexpected inputs abort setup.
Review the patch when changing the dependency. `npm run test:apple-blur-patch`
checks controlled copies without changing installed dependencies. The patch
definition and upstream MIT notice are in `scripts/patches/`.

Apple blur uses normal public `UIBlurEffect` materials selected by `blurType`.
Current callers select `dark` (`UIBlurEffectStyleDark`) on iOS and tvOS.
`blurAmount` remains accepted and bridged, but all values (including 0 and the
default 10) use that material's UIKit-controlled intensity; 0 does not disable
the effect. This trades numeric radius control for the public style API.
Existing translucent fills, style mappings and reduced-transparency fallback
remain in place. Android's numeric behavior is unchanged. Apple is **written,
not built**; this source candidate does not establish visual equivalence.

**Release builds for the simulators** embed the JS bundle and need no Metro:
`-configuration Release -sdk iphonesimulator` (or `appletvsimulator`) with
`CODE_SIGN_IDENTITY=-`. Don't use `CODE_SIGNING_ALLOWED=NO`: it drops the
entitlements, so the keychain (credentials, the TV activation key) and the app
group fail and every sign-in screen shows an error.

**After moving or re-cloning the checkout, run `pod install` again** (for `ios/`
and `tvos/`). The generated `build/generated/autolinking/autolinking.json` holds
absolute paths. A stale copy makes codegen find no libraries: it writes an
empty component registry, so safe-area-context, svg, screens and reanimated fall
back to old-style views. In a Release build that meant a blank screen and a
crash at launch (`RCTEventEmitter.receiveEvent`), because the production bundle
has nothing registered to receive old-style view events.
`src-next/platform/legacy-events.ts` now drops such events with a warning instead of
crashing.

## Apple playback (iPhone, iPad, Apple TV)

Apple uses AVPlayer through `Native/ENGINE-CONTRACT.md`. There is no Apple engine chooser.
Rich subtitle overlays use libass and the exact Jellyfin FFmpeg 8.1.3-1 source with all
100 pinned patches; the same separate recipe supplies the Opus decoder for music. Video
decoding remains in AVPlayer.

Build the pinned sources in `third_party/apple-subtitles` before opening either Xcode project.
Its local Swift package, `third_party/apple-subtitles/apple/Package.swift`, exposes
`PorticoSubtitleEngine` from the generated xcframeworks. Built frameworks are not checked in:

```bash
third_party/apple-subtitles/build-apple.sh  # from the repository root
cd apps/native/ios && pod install          # also run in tvos/
```

The recipe records source, patch and build receipts alongside its output. Apple licence
generation reads this recipe's own source lock and notices. Device output capabilities and
HDR acceptance require runtime evidence; a successful simulator build does not establish them.

Xcode resolves Node through the checked `.xcode.env` and the build's `PATH`. A developer may
create an ignored `.xcode.env.local` for their own Node path; machine-specific paths are not
part of the checked source.

## Android playback (phones, tablets, Android TV, Fire TV)

Android plays everything with Media3 (ExoPlayer); there is no second engine and no Player setting.
`PorticoPlaybackModule`, `PorticoPlaybackController` and `PorticoPlayerView`, in
`android/app/src/main/java/tv/getportico/portico/native/`, put it behind
`Native/ENGINE-CONTRACT.md`. The device decodes video. Two things Media3 does not do on its own come
from the Gradle module `android/portico-media`:

- **Audio the device has no decoder for.** `PorticoFfmpegAudioRenderer` decodes AC-3, ALAC, FLAC,
  Opus, Vorbis, MP2, MP3, AAC and PCM with an LGPL-2.1 FFmpeg. E-AC-3, TrueHD, MLP and DTS are never
  decoded in software, because those formats are under patent: the device's own decoder or a
  receiver plays them (`PorticoPassthroughAudio.kt`), or the server converts the audio.
- **Styled ASS/SSA subtitles.** `PorticoLibassController` and `PorticoLibassSubtitleView` draw them
  with libass, using the fonts attached to the title. Media3 itself reads plain text and bitmap
  subtitles (PGS, VobSub, DVB).

**Where the libraries come from.** The Android media engine
([`third_party/media-engine`](../../third_party/media-engine/README.md)) builds FFmpeg's
`libavcodec`, `libswresample` and `libavutil`, and libass with its text libraries, from pinned source
for the four architectures the app ships (`arm64-v8a armeabi-v7a x86 x86_64`), with the NDK the app
uses. Each is its own `.so`, so the LGPL ones can be replaced. `android/portico-media/build.gradle`
packages them from `third_party/media-engine/out/android`, with the licence notices as
`assets/media-engine/THIRD-PARTY-NOTICES.txt`, and stops with instructions when they are missing. The
JNI bridges (`portico-media/src/main/cpp/portico_ffmpeg_audio_jni.c` and `portico_libass_jni.c`,
compiled by the NDK through CMake into `libportico_media_jni.so`) are ours.

```bash
third_party/media-engine/build-android.sh   # from the repository root, once
cd apps/native/android
./gradlew :app:assembleGoogleDebug
```

Notes:

- **One emulator architecture**: `build-android.sh --abis x86_64` and build the app with
  `-PreactNativeArchitectures=x86_64`.
- **A build elsewhere**: `-PporticoMediaEngineDir=/path/to/out/android` (the folder holding
  `lib/<abi>/*.so`, `include/` and `notices/`).
- **What a device can play** is reported to the server from its decoders, its audio output and these
  libraries (`PorticoCapabilities.kt`, `src-next/platform/playback/capability-document.ts`). If the
  JNI library cannot be loaded, the app does not claim software audio decoding or ASS/SSA, and the
  server converts instead.
- **Which FFmpeg.** The engine builds the plain ffmpeg.org release under LGPL 2.1 or later. The server
  runs Jellyfin's patched FFmpeg, under the GPL, as a separate program; that tree must never be linked
  into the app. Both are kept on the same upstream version:
  `python3 third_party/media-engine/check-ffmpeg-pin.py third_party/ffmpeg/sources.lock.json`.

## Android

One Gradle project for phones, tablets and televisions (the manifest has both the
phone and the Leanback launcher). Two product flavors: `google` (devices with
Google Play services; includes Google Cast) and `firetv` (Fire OS; no Play
services, no Cast).

```bash
npm install --legacy-peer-deps
npm start                                             # Metro on port 19424 (debug builds only)
cd android
./gradlew :app:assembleGoogleDebug                    # or assembleFiretvDebug
./gradlew :app:assembleGoogleRelease                  # embeds the JS bundle; needs no Metro
adb install app/build/outputs/apk/google/debug/app-google-debug.apk
adb reverse tcp:19424 tcp:19424                       # Metro, for a debug build on an emulator
```

- **JDK 17** (the React Native Gradle plugin pins it) and the Android SDK
  (platform 36, NDK 27). Add `-PreactNativeArchitectures=arm64-v8a` to build one
  ABI.
- **An APK for an emulator with no Metro.** The same file draws the phone and
  television layouts. `node scripts/package-android-emulator.mjs --variant
  googleDebug --abi x86_64 --reader-bundle <PorticoReader.bundle>` builds with
  `-PporticoEmbeddedJs=true`: the debug variants leave React Native's
  `debuggableVariants`, so its own bundle task packages
  `assets/index.android.bundle`, and `BuildConfig.PORTICO_EMBEDDED_JAVASCRIPT`
  stops the app asking Metro for the script. The script runs in its own process
  group under `/tmp/portico-gradle.lock`: the lock covers the build, the checks
  and the artifact, and a timeout or a signal reaches the whole group, so Gradle,
  the JVM and CMake cannot outlive it. It keeps Gradle's output in `build.log`
  beside the artifact, verifies that the APK carries the JavaScript and the same
  Reader tree it staged, writes exactly the bytes it verified, and prints one
  JSON summary with the artifact's SHA-256. Release variants embed the bundle
  already; the variable the Reader stager reads is `PORTICO_READER_BUNDLE_DIR`. A worktree does not carry `third_party/media-engine/out`,
  so point `--media-engine-dir` at an engine build verified by `verify.py` (for example
  the main checkout's) when the one here is absent.
- **A server on the development machine**: plain HTTP is accepted only for
  loopback at sign-in, so forward it (`adb reverse tcp:32500 tcp:32500`) and
  sign in to `127.0.0.1:32500`.
- **Television layout.** Android TV reports 960×540 dp where tvOS has
  1920×1080 pt. `TelevisionDisplay.kt` overrides the density at start-up so the
  shared screens lay out in the tvOS space unchanged.
- **Native modules** live in
  `android/app/src/main/java/tv/getportico/portico/native/` and keep the Apple
  names, methods and events (`PorticoRuntime`, `PorticoNetwork`,
  `PorticoPlaybackModule` + the `PorticoPlayer` view, `PorticoSystemMedia`,
  `PorticoDownloads`, `PorticoTopShelf`, …). A module that does not apply to a
  kind of device is absent there (`PorticoDownloads` on a television,
  `PorticoTopShelf` on a phone, `PorticoCast` on Fire TV), and the shared code
  hides the feature.
- **Deep links** for checks: `adb shell am start -a android.intent.action.VIEW -d "portico://item/<id>" tv.getportico.app`
  (`portico://play/<id>`, `portico://device`).
- **Debug builds keep the fast-forward key** for React Native's developer menu;
  test that key on a release build.
- **Release signing**: the release build type is signed with the debug keystore
  until a release key exists. Cast needs `-PporticoCastApplicationId=<id>`;
  Hosted sign-in needs `-PporticoHostedUrl=<origin>`.
- Icons come from the Portico brand set: `scripts/install-brand-icons.sh "<Brand Assets>"`. The launch assets come from `scripts/make-boot-assets.py`.
