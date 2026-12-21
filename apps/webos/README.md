# Portico for LG webOS TVs

Portico's app for LG televisions running webOS 6 (Chromium 79) and later. The TV-web core
(`../tv-web`) draws the shared TV screens. This folder adds only what is LG's: the platform
adapter, the `.ipk` package and tests that run the production build as a set would. For why the
core is built this way, see [ADR 0002](../../docs/decisions/0002-tv-browser-core.md).

| Path | Role |
| --- | --- |
| `src/platform.ts` | The adapter the core runs with (`apps/tv-web/src/platform/adapter.ts` has the contract). |
| `src/webos-host.ts` | What the set says about itself: `PalmSystem.deviceInfo`, LG's configuration service (model, panel, HDR10, Dolby Vision, memory) through `PalmServiceBridge` or LG's `webOSTV.js` when the page carries it, and leaving through `platformBack()`. |
| `src/magic-remote.ts` | The Magic Remote's pointer mode and 5-way mode, kept from fighting each other. |
| `src/lifecycle.ts` | Relaunch (`webOSRelaunch`), visibility, and a heap watch that stands in for a low-memory signal. |
| `appinfo.json` | The app's webOS manifest. |
| `icons/` | The launcher icons (80×80 and 130×130) and the 1920×1080 splash screen. |
| `scripts/package-ipk.mjs` | Builds and checks the `.ipk` package without LG's tools. |
| `test/unit/` | Node tests: the adapter, device facts, the Magic Remote, lifecycle, and the package. |
| `test/e2e/` | Playwright: the production build at 1920×1080 with webOS's runtime stood in, against a real seeded Portico server. |

## The adapter

| Member | What it does on LG |
| --- | --- |
| `platformId`, `deviceKindName`, `deviceNoun` | `webos`, "LG TV" when the set has no name of its own, `device.noun.lgTV` in copy. |
| `keymap` | The standard keys with LG's over them: Back 461, Play 415, Pause 19, Stop 413, Fast-forward 417, Rewind 412, and the colour keys 403 to 406. LG documents no Next or Previous code, so none is mapped. |
| `pointer: true`, `start()` | The core moves focus to whatever the pointer is over. `start()` installs `magic-remote.ts` before the core's input starts, so its rules run first (see below). |
| `exitApp()` | `webOS.platformBack()`, then `PalmSystem.platformBack()`, then `window.close()`. On webOS 6 and later, `platformBack()` shows the system's exit prompt. `disableBackHistoryAPI` hands Back to the app, so Back on Home's rail is what leaves. |
| `getDeviceInfo()` | Model, webOS version, panel size (UD is 3840×2160 and 8K is 7680×4320), HDR10 (HLG alongside it) and Dolby Vision, memory, and the Chromium version from the user agent. Each answer is optional: a silent or refusing service leaves the fact out, never a guess. The sound output is not read yet, so no passthrough is reported (see Known gaps). |
| `capabilityProfile(info)` | `webosDeclaredProfile` from `packages/client-core`, with the set's model and version. The core narrows it to HLS through media source extensions and asks `canPlayType` and `MediaSource.isTypeSupported` for codecs. It answers the display's HDR from the set's own HDR10 and Dolby Vision facts, because Chromium 79 to 94 cannot answer `(dynamic-range: high)`. |
| `playback` | Titles through hls.js and live channels through the Fire TV reader (the core's defaults). |
| `storage` | `localStorage` (kept per app across restarts and updates, and removed with the app), with the core's memory fallback when the set refuses it. |
| `subscribeLifecycle` | `visibilitychange` gives background and active. `webOSRelaunch` (the app opened again while running, `handlesRelaunch`) calls `PalmSystem.activate()` to bring it to the front, then gives active. |
| `subscribeMemoryWarning` | webOS gives apps no documented low-memory event. Chromium's `performance.memory` is read every 15 s while the app is visible. A warning fires when the heap passes 85 % of its limit, and again only after it has fallen below 70 %. |

### The Magic Remote

The Magic Remote is a pointer (pointer mode) and a five-way remote (5-way mode) in one. An arrow
switches to 5-way mode and hides the cursor. Moving the remote shows the cursor again. The set
reports this with `cursorStateChange`, and with key codes 1536 and 1537 on the oldest sets.
`magic-remote.ts` keeps the two modes from fighting:

- **Focus follows the pointer's movement, never the page's.** Moving focus scrolls rows. Chromium
  then reports whatever now lies under the resting cursor, so hover moves focus only while the
  cursor is shown and only at a new position. A hover never shows the cursor: only webOS saying
  so, or a move to a new position, does. The first position seen is a starting point, not a move.
- **OK presses once.** In pointer mode, OK is a click on the control under the cursor. The Enter
  key event sent with it is dropped, except in a text field. A dropped press whose release never
  arrives (the app lost focus) is forgotten, so it can't hold back a later release.
- **The pointer reaches the controls.** Focus guides (`TVFocusGuideView`) are regions focus moves
  through, not something to point at. A small style sheet lets the pointer through open guides to
  what they hold. Everything in a closed guide (a page covered by another) stays out of the
  pointer's reach, and a view's own `pointerEvents` always wins.

The document's `data-webos-pointer` attribute is `on` while the cursor is shown.

## Building

```sh
cd apps/tv-web && npm ci            # the core's dependencies
cd ../webos && npm install          # this app's tools (TypeScript, Playwright)
npm run build                       # the core with this adapter, into dist/
```

`npm run build` runs `node ../tv-web/scripts/build-platform.mjs .`, which is the same as
`node apps/tv-web/scripts/build-platform.mjs apps/webos` from the repository root. `dist/` holds
`index.html` and one classic deferred script (about 9.9 MB, with its source map beside it), so the
set can open it from `file://`.

## Packaging the `.ipk`

```sh
npm run package                     # build/tv.getportico.webos_<version>_all.ipk, and build/app/
npm run check:ipk build/tv.getportico.webos_0.1.0_all.ipk
```

`scripts/package-ipk.mjs` checks `appinfo.json` against LG's rules: the identifier's form, an
`x.y.z` version without leading zeros, and icons of the right sizes. It then takes `dist/` (source
maps left out), `appinfo.json` and `icons/`, and writes:

- `build/app/`, the app folder as LG's `ares-package` expects it (`ares-package build/app` makes
  the same app with LG's tools);
- `build/<id>_<version>_all.ipk`, the installable package (hidden files such as `.DS_Store` are
  left out):
  - an `ar` archive of `debian-binary`, `control.tar.gz` and `data.tar.gz`;
  - the app under `usr/palm/applications/<id>/` and its `packageinfo.json` under
    `usr/palm/packages/<id>/`;
  - root-owned files with fixed modes.

  It checks the package it wrote before it finishes. Set `SOURCE_DATE_EPOCH` (whole seconds, 0
  included) for a byte-identical rebuild; a malformed value is refused.

`--check` reads any `.ipk` and names every problem: member order, member sizes that run past the
end, paths outside the app's folders, source maps, a manifest that breaks LG's rules, icons of
the wrong size, or a control file, `appinfo.json` and `packageinfo.json` that disagree. Keep
`version` in `appinfo.json` and `package.json` the same (the unit tests check this).

## Installing on a set (Developer Mode)

1. On the TV, sign in with an LG developer account, install **Developer Mode** from the LG Content
   Store, turn on **Dev Mode Status** and restart the TV. The Developer Mode app shows the set's
   address and a passphrase. Its session runs out after a while; extend it in the app.
2. Install LG's webOS TV CLI (`npm install -g @webos-tools/cli`), then register the set and fetch
   its key:

   ```sh
   ares-setup-device                   # add the TV: its address, port 9922, user "prisoner"
   ares-novacom --device tv --getkey   # enter the passphrase the Developer Mode app shows
   ```

3. Install, start and inspect:

   ```sh
   ares-install --device tv build/tv.getportico.webos_0.1.0_all.ipk
   ares-launch  --device tv tv.getportico.webos
   ares-inspect --device tv --app tv.getportico.webos --open   # Chrome DevTools on the set
   ares-install --device tv --remove tv.getportico.webos
   ```

## Tests

```sh
npm test                            # unit tests (Node 22+)
npm run typecheck                   # tsc over the sources, the packaging types and the tests
npm run test:browser                # Playwright end-to-end (needs Go and ffmpeg, or the variables below)
```

The browser tests serve `dist/` (built first when absent) and a real Portico server on a seeded
data folder from one local address, using the TV-web core's own test server helpers. They stand
in webOS's runtime: `PalmSystem` with an OLED55C1PUB on webOS 6.3.0, a `PalmServiceBridge` that
answers the configuration service, and webOS 6's user agent. The tests use the remote's keys,
including Back 461, plus the Magic Remote's pointer. They fail on any page error, console error or
failed request.

They walk sign-in, Home and the rail, a row's end, the Magic Remote, a show's details, seasons,
episodes and cast & crew, and a film's details. They then play the film, show and hide its
controls, and press Back from playback to details, to Home, to the rail, and out of the app
through `platformBack()`. They also check the uploaded capability document and relaunch.

| Variable | Default |
| --- | --- |
| `PORTICO_SERVER_BIN`, `PORTICO_SEED_BIN` | Built from `server/` with Go when unset. |
| `WEBOS_SCRATCH` | `test/.scratch`: the server's data folder and built tools. |
| `WEBOS_SCREENSHOTS` | Where screenshots go: `/tmp/webos-screenshots`. |

## Checklist for a real set

Everything above has run in desktop Chromium with webOS's runtime stood in. Check these on
hardware, starting with the oldest set supported (webOS 6, Chromium 79):

- [ ] **Install.** `ares-install` accepts the package from `npm run package`. The launcher shows
      the icon, and the splash screen appears while the app loads.
- [ ] **Chromium 79.** Every screen draws and scrolls correctly. Flex `gap` and `aspectRatio` are
      missing before Chromium 84 and 88 (see the core's known gaps).
- [ ] **Back.** Back (461) unwinds playback, then details, then Home, then the rail. On the rail
      it brings up the system's exit prompt, and choosing to stay keeps the app running.
- [ ] **Magic Remote, pointer mode.** Moving the cursor focuses what it is over. OK presses it
      once, never twice. The rail and the first card of each row can both be reached by pointing.
- [ ] **Magic Remote, 5-way mode.** An arrow hides the cursor and moves focus from where it was.
      Shaking the remote shows the cursor without moving focus.
- [ ] **Wheel.** The wheel scrolls rows and pages, and pressing it acts as OK.
- [ ] **Media keys.** Play, Pause, Stop, Fast-forward and Rewind act on playback. The colour keys
      do what the screen says they do.
- [ ] **HDR10 and Dolby Vision.** The capability document the set uploads matches the panel:
      `dynamicRanges`, the display size, and the codecs `canPlayType` and media source extensions
      admit. HDR10 and Dolby Vision titles play with the TV's HDR badge.
- [ ] **Sound.** Titles with Dolby Digital and Dolby Digital Plus play with sound (decoded by the
      set until passthrough is reported; see Known gaps).
- [ ] **Relaunch.** Opening Portico from the launcher while it runs brings it to the front.
- [ ] **Records.** Sign-in survives a restart of the app and of the TV, and is gone after the app
      is removed.
- [ ] **Memory.** An hour of browsing and playback keeps the heap below the warning line, or the
      app recovers after a warning.

## Known gaps

These are seams in the TV-web core or the shared TV shell, outside this folder, so they are listed
here rather than changed:

- **Sign-in names the device "vega".** `apps/tv-web/src/overrides/` replaces
  `native-next/platform/device-platform.ts`, but not `native-next/platform/installation.ts`. That
  file therefore resolves to Fire TV's override (`apps/vega/src/overrides/`), which sends Vega's
  platform word and device name with sign-in and device codes. A core override of
  `installation.ts` that reads `platformId` and `deviceKindName` from the active adapter would fix
  it for every family. The capability document already names `webos` correctly.
- **Focus guides take the pointer.** The core's `TVFocusGuideView` (`src/focus/guide.tsx`)
  defaults to `pointer-events: auto`. The shared shell's full-screen route layer then catches
  every hover and click. `magic-remote.ts` works around this with a style sheet; a core default
  of `box-none` would make that unnecessary.
- **Pointing at a row's first cards.** When a card takes focus, its row scrolls it to the row's
  start. On Home, that start sits under the closed rail's transparent 392-pixel column, which
  still takes the pointer, so clicks on the first visible card reach the rail. Moving focus also
  moves content under a still cursor. A pointer mode in the shared shell (no anchoring scroll for
  hover focus, and a closed rail that lets the pointer through) would settle both. Until then,
  pointing works best on details pages and lists.
- **Start-up screen.** The shell's start-up layer takes the pointer until it is gone.
- **Player settings.** The adapter chooses the stream reader but cannot tune hls.js or map its
  errors. The core's `hls-js-source.ts` sorts errors into network and unsupported media. Any
  webOS-specific hls.js settings would need a hook in the adapter contract.
- **Sound passthrough.** `webosDeclaredProfile` lists Dolby Digital and Dolby Digital Plus
  passthrough, but the core keeps only the formats `getDeviceInfo()` reports in
  `audio.passthrough`. This adapter does not yet read the set's sound output (TV speakers, HDMI
  ARC or optical), so the uploaded document claims no passthrough.
- **Launch parameters.** `webOSRelaunch` brings the app forward but ignores its launch parameters
  (deep links from the launcher or search).
- **Continuous integration.** `ci/plan.py` and `ci/run.py` do not yet build or test this folder.

## Icons

`icons/icon.png` and `icons/largeIcon.png` are Portico's app icon
(`web/public/icon-maskable-512.png`) at LG's sizes. `icons/splash.png` is Portico's white
wordmark (`website/public/brand/portico-wordmark-white.svg`) on the TV banner's background.
`appinfo.json` names it as `splashBackground`, because webOS ignores `bgImage` after webOS 2.
