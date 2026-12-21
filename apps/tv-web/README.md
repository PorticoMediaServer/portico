# Portico for TV browsers (shared core)

The shared core of Portico's television apps that run in a browser engine: LG webOS, Samsung
Tizen and Xbox. It draws the shared native TV screens (`../native/src-next`) with
react-native-web, imported in place and never copied, so these sets look and behave like the Apple
TV, Android TV and Fire TV apps. This folder holds only what a browser needs to run those screens.
Each family's app (`apps/webos`, `apps/tizen`, `apps/xbox`) adds one platform adapter and its
packaging. Why it is built this way: [ADR 0002](../../docs/decisions/0002-tv-browser-core.md).

| Path | Role |
| --- | --- |
| `src/main.tsx`, `src/Root.tsx` | Entry: the effects tier, polyfills and fonts first, then the platform's start, the focus engine, input, and the shared `App` on the TV design canvas. |
| `src/platform/adapter.ts` | **The platform adapter contract** (below) and its checks. |
| `src/platform/default-adapter.ts` | The generic adapter: any browser, every family's keys, for development and the tests. |
| `src/platform/active.ts` | The adapter this build runs with (`@portico/tv-platform`, chosen by the build), its storage and device facts. |
| `src/focus/` | The spatial focus engine a browser lacks: `TVFocusGuideView` regions (destinations, `autoFocus` memory, traps, `focusable={false}`), `nextFocus*`, `hasTVPreferredFocus`, `requestTVFocus()`, and geometric search as tvOS does it (`geometry.ts`, pure and unit-tested). |
| `src/input/` | Keymaps (keyboard, LG, Samsung, Xbox), the remote (OK and long OK, Back ladder, options key, media keys), the W3C Gamepad reader, text fields that keep their keys, and the TV event listeners the screens use. |
| `src/shims/` | `react-native` as the shared screens see it (react-native-web plus the TV properties it drops), a lite Reanimated, and stand-ins for blur, masked views, screens, safe areas, gestures and web views. |
| `src/sdk/` | Browser stand-ins for the Vega SDK packages the Fire TV bridge uses, so `../vega/src/bridge` runs unchanged. |
| `src/media/` | hls.js as the title stream reader (`hls-js-source.ts`, same contract as the Fire TV reader), and the capability document built from the adapter, the browser's decoders and the set's own answers. |
| `src/overrides/` | Replacements for shared files that cannot be right in a browser: `native-next/<path under ../native/src-next>`, `vega/<path under ../vega/src>`. |
| `vite/config.ts` | The build: resolution (shims, overrides, Vega's overrides beneath them), Metro's `require` and `require.context`, one classic deferred script for `file://` (LG, Samsung), Chromium 79 syntax and core-js polyfills. |
| `scripts/build-platform.mjs` | Builds the core for one family's adapter into that family's `dist/`. |
| `scripts/licences.ts` | Generates `src/generated/licences.json`, the notices the app shows (`--check` in the tests). |
| `test/unit/` | Node tests: geometry, keymaps, remote, gamepad, adapter checks, capability document, lite animations, build resolution, licence notices. |
| `test/e2e/` | Playwright: the production build at 1920×1080, driven by remote keys only, against a real seeded Portico server. |

## The platform adapter

A family's app exports one adapter from `src/platform.ts`, declared with `defineTvWebPlatform`
(the core refuses to start with an incomplete one and says why: `adapterProblem`).

| Member | What the family supplies |
| --- | --- |
| `platformId` | `'webos'`, `'tizen'` or `'xbox'`: the platform word recorded for the device. |
| `deviceKindName`, `deviceNoun` | The device's product name ("LG TV") and its noun in copy (`device.noun.lgTV` in `packages/i18n`). |
| `keymap` | The remote's key codes (`webosKeymap`, `tizenKeymap`, `xboxKeymap`, merged with `standardKeymap`). |
| `gamepad?`, `pointer?` | A game controller through the Gamepad API (Xbox); a pointing remote whose pointer moves focus (LG's Magic Remote). |
| `playback` | The stream reader for titles and for live channels: `'hls.js'` (default for titles) or `'portico'` (the Fire TV reader, default for live). |
| `storage?` | A store other than `localStorage` (with a memory fallback that says it does not persist). |
| `start?()` | Before the first screen: register keys (Tizen's `tvinputdevice`), read device facts. A failure never stops the app. |
| `exitApp()` | Close the app: Back on Home's rail, or the app's own Exit. |
| `getDeviceInfo()` | Model, OS version, name, Chromium version, display size and HDR modes, output channels and passthrough, memory. All optional. |
| `capabilityProfile(info)` | The family's declared capability document (`webosDeclaredProfile`, `tizenDeclaredProfile` in `packages/client-core`). The core keeps its declared outputs, narrows its engine to HLS through media source extensions, and puts the browser's decoder answers in place of the declared codecs. |
| `subscribePlatformKeys?`, `subscribeSystemMedia?`, `subscribeLifecycle?`, `subscribeMemoryWarning?` | Keys outside key events, system media commands, foreground and background, and low-memory warnings, when the platform has better signals than the page's. |

Everything else is the core's: focus, Back, the remote's OK and long OK, the canvas, fonts,
crypto (Web Crypto, with a checked fallback), random identifiers, the event stream, sign-in and
every screen.

## Building a family's app

```sh
cd apps/tv-web && npm ci
node scripts/build-platform.mjs ../webos    # writes apps/webos/dist from apps/webos/src/platform.ts
```

The family's folder holds `src/platform.ts`, its packaging (an `.ipk`, a `.wgt`, an Xbox web app)
and anything only that platform needs. Nothing in this folder names a family's app, so the three
can be built at the same time without touching the same files.

Builds carry no source maps, so packages hold only what the set runs. `TV_WEB_SOURCEMAP=1` before
either build command writes them beside the bundle for debugging.

## Commands

```sh
npm run dev              # development server on 127.0.0.1:5180
npm run build            # production build into dist/
npm run preview          # serve dist/ on 127.0.0.1:5181
npm test                 # unit tests (Node)
npm run typecheck        # tsc over the core, the build and the tests
npm run lint:strings     # no hard-coded copy
npm run test:browser     # Playwright end-to-end (needs dist/, Go and ffmpeg; see test/e2e/global-setup.ts)
node --experimental-strip-types scripts/licences.ts   # regenerate the licence notices
```

Development switches in the address: `?debugfocus` exposes `porticoFocus.explain(direction)`
(where a key would go, and why); `?streamReader=portico` plays titles through the Fire TV reader.

## Known gaps

- **Oldest engines.** LG webOS 6 runs Chromium 79. Flex `gap` (84) and `aspectRatio` (88) are not
  polyfilled; layouts that rely on them draw tighter on those sets until the shared kit stops
  needing them there or the core adds a fallback.
- **Direct play.** Both stream readers play HLS only, so titles a set could open directly are
  remuxed into HLS by the server (no transcode: copy remux). A playback rate other than 1 pauses
  the Fire TV reader.
- **Bundle size.** One classic script of about 9 MB (2.5 MB compressed). Splitting it needs
  module scripts, which LG and Samsung refuse from `file://`.
- **Server.** An Xbox web app's origin is not yet one the server's CORS rules allow (LG's `null`
  and Samsung's `file://` are, for their engines' user agents), and the download rules do not yet
  list `xbox` as a television.
- **Pointer over layers.** A focus region takes the Magic Remote's clicks on its own empty area,
  as a React Native view does, so a click there does not reach what is drawn beneath it (an
  overlay panel's clear margin over the screen behind it). Letting regions pass those clicks
  through needs covered layers to refuse the pointer first: a covered layer only closes its region
  to the buttons, and react-native-web's `pointerEvents` reaches one level of children, so a view
  deeper in a covered layer could take a click.
- **Hardware.** Everything here has been run in desktop Chromium only. Key codes, HDR and
  passthrough answers, memory limits and media source behaviour need checking on each family's
  sets (see ADR 0002).
