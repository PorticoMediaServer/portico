# Portico for Samsung Tizen TVs

Portico's app for Samsung televisions (Tizen 6.0 and later). It is the shared TV-browser core
(`../tv-web`, [ADR 0002](../../docs/decisions/0002-tv-browser-core.md)) built with this folder's
platform adapter, packaged as a Tizen web widget (`.wgt`). The screens, focus, remote handling and
stream readers are the core's; this folder holds only what is Samsung's.

| Path | Role |
| --- | --- |
| `src/platform.ts` | The platform adapter (`apps/tv-web/src/platform/adapter.ts`): Samsung's keys, closing through Tizen, the set's facts and capability document, and background/foreground with AVPlay suspended and restored. |
| `src/keys.ts` | Samsung's key codes (Back 10009, Exit 10182, the media keys, colours, Tools), their registration with `tizen.tvinputdevice`, Exit, and the on-screen keyboard's Done (65376) and Cancel (65385). |
| `src/device.ts` | The set's facts from `webapis.productinfo`, `webapis.avinfo` and `tizen.systeminfo` (model, Tizen version, panel size, HDR, memory), and the declared AVPlay capability table (`tizenDeclaredProfile`) held to them. |
| `src/avplay.ts` | The Tizen player: `webapis.avplay` in Samsung's states, with one command queue, coalesced seeks, track choice, trick play, subtitles, suspend and restore, drawn through an `<object type="application/avplayer">`. Falls back to the core's hls.js and `<video>` reader (`src/video-fallback.ts` on `src/video-player.ts`) on a page without AVPlay. |
| `src/tizen-api.ts` | Types for the parts of `tizen` and `webapis` the app uses, and safe accessors (every call is skipped outside a Samsung set). |
| `config.xml`, `icon.png` | The widget's configuration and launcher icon. |
| `debug/src/platform.ts` | The debugging build: the release adapter plus `globalThis.porticoPlayer`, for driving the player by hand on a set and for the browser tests. Release builds never include it. |
| `scripts/package-wgt.mjs`, `scripts/wgt.mjs` | Builds the unsigned `.wgt` from `dist/` (or `debug/dist/`), and validates a package (configuration, start page, referenced files, signatures, and that only a debugging package carries the debugging hook). |
| `test/unit/` | Node tests: the adapter, keymap and key registration, the AVPlay player against a fake AVPlay that keeps Samsung's states, `config.xml` and the package. |
| `test/e2e/` | Playwright: the packaged app at 1920×1080 with the set's `tizen` and `webapis` stood in for, driven by Samsung's key codes against a real seeded Portico server. |

## Building and packaging

```sh
(cd ../tv-web && npm ci)   # the core's dependencies (the build and the tests use them)
npm ci
npm run build              # the core with this adapter, into dist/
npm run package            # build/Portico.wgt (unsigned) and build/wgt/ (the same files, unpacked)

npm run build:debug        # the debugging build, into debug/dist/
npm run package:debug      # build/debug/Portico.wgt and build/debug/wgt/
```

`npm run package` takes `dist/` without its source maps, adds `config.xml` and `icon.png`, and puts
Samsung's product API script (`<script src="$WEBAPIS/webapis/webapis.js">`) first in the start page:
the set serves that script, and `webapis.productinfo`, `webapis.avinfo` and `webapis.avplay` exist
only once it has run. The package is checked before it is written; `node scripts/package-wgt.mjs
--check <file.wgt>` checks any package, signed or not (`--check <file.wgt> --debug` for a debugging
package).

The debugging build adds `globalThis.porticoPlayer` (below). A release package that carries it is
refused, as is a debugging package without it, so a debugging build cannot be shipped by mistake.

The widget's version in `config.xml` must match `package.json`. `PorticoTV1` is a development
package ID: Samsung Seller Office assigns the store's package ID, which replaces it in
`<tizen:application>` before a store build.

### Signing

A set installs only signed widgets. Signing needs Tizen Studio with the TV extensions and a
**Samsung certificate profile** (Tizen Studio, Tools, Certificate Manager, a new Samsung
certificate for the TV profile): an author certificate, and a distributor certificate that lists
the DUID of each set the package may be installed on for development. Then:

```sh
tizen security-profiles list                                  # the profile's name, e.g. portico
tizen package -t wgt -s portico -o build/signed -- build/wgt  # build/signed/Portico.wgt
node scripts/package-wgt.mjs --check build/signed/Portico.wgt # both signature files present
```

A widget signed with a Tizen (non-Samsung) certificate installs on the emulator but not on a set.
A store build is signed with the Seller Office distributor certificate instead.

### Installing on a set

1. On the set, open Apps, press `1 2 3 4 5` on the remote, turn **Developer mode** on, enter the
   development computer's address, and restart the set.
2. Connect and install (the set and the computer on the same network; `192.168.1.50` stands for
   the set's address):

   ```sh
   sdb connect 192.168.1.50
   sdb devices                                    # the set's name, used as <device> below
   tizen install -n Portico.wgt -t <device> -- build/signed
   tizen run -p PorticoTV1.Portico -t <device>
   ```

3. To inspect the page, start the app in debugging mode and forward the port it prints:

   ```sh
   sdb -s 192.168.1.50:26101 shell 0 debug PorticoTV1.Portico   # "... port: 37845"
   sdb -s 192.168.1.50:26101 forward tcp:9222 tcp:37845
   ```

   then open `http://127.0.0.1:9222` in Chrome (or use Tizen Studio's Run As, Tizen Web Application,
   with the debugger).

## Tests

```sh
npm test                  # unit tests (Node, under a second)
npm run typecheck         # tsc over the adapter, the scripts and the tests
npm run test:browser      # Playwright (needs Go and ffmpeg; see test/e2e/global-setup.ts)
```

`test:browser` runs the debugging package, building and packaging it when `build/debug/wgt/` is
missing (`npm run build:debug && npm run package:debug` after a change). It starts a seeded Portico server
(`PORTICO_SERVER_BIN` and `PORTICO_SEED_BIN` use built binaries instead of building them), serves
the package, and runs two suites:

- `tizen.spec.ts`: start (keys registered, the set's facts read), sign-in with the on-screen
  keyboard's Done key, Home, a row's end, the rail, a show's details with its cast and crew, a film
  playing through the core's `<video>` (and the Tizen player's `<video>` fallback playing its
  stream), then Back (10009) from the player out through Home and the rail until Tizen closes the
  app.
- `avplay.spec.ts`: the Tizen player on a page with AVPlay: the calls it makes, in order, to open,
  prepare, seek, play, switch audio and subtitle tracks, trick-play and show subtitles; the
  `<object>` it draws through; suspend and restore as the app is hidden and shown, including
  hidden, shown and hidden again at once; and Exit (10182) closing AVPlay, removing the `<object>`
  and closing the app.

Both fail on any page or console error, and refuse every request to another address. Screenshots
go to `TIZEN_SCREENSHOTS` (default `/tmp/tizen-screenshots`).

## AVPlay

Samsung's own player, `webapis.avplay`, plays what the set's decoders do (MKV, HEVC, AC-3 and
E-AC-3, HDR10 and HLG) without media source extensions, so titles can Direct Play
instead of being remuxed into HLS. `src/avplay.ts` drives it as Samsung documents:

- **States.** `open` (NONE to IDLE), the listener and the display area while IDLE, `prepareAsync`
  (to READY), then `play`, `pause`, `seekTo`, `setSpeed` and `setSelectTrack` in the states that
  accept them. Every command waits for the one before it, as AVPlay refuses calls while a prepare
  or a seek is under way; seeks asked for meanwhile are merged into the newest.
- **Display area.** AVPlay draws on the video plane beneath the page, seen through one
  `<object type="application/avplayer">` that the player puts behind everything else (it takes no
  pointer events) when it opens and removes when it closes. `setDisplayRect` is always in
  1920×1080 coordinates, whatever the page's size; the player maps the page's pixels onto them and
  moves the `<object>` to match.
- **Network media only.** `open` plays `http:` and `https:` addresses and refuses any other
  (`file:`, `data:`, an app's own scheme) before AVPlay is touched.
- **Background.** Hidden, the player calls `suspend()` at once (the page stops running soon after);
  shown again, `restore(url, position, false)` reopens at the kept place and resumes as it was.
  Hidden during a prepare or a seek, when AVPlay takes no other call, or when `suspend` is
  refused, the player closes the decoder instead and reopens it by hand when shown; firmware
  without `restore` is reopened, prepared and sought the same way. While the app is hidden nothing
  starts playing: a title opened then is prepared and kept suspended, `play` is remembered for the
  showing, and hiding again before a restore has run leaves it suspended. After a restore the
  player reads AVPlay's state back rather than assuming it.
- **Errors.** A failure that ends playback (`onerror`, a failed prepare, a prepare or a seek that
  never answers, a restore that cannot reopen) is reported once, settles every waiting call and
  the player must be closed; a refused command (a seek, a track) is reported and playback goes
  on.

**The core's Watch screen does not use AVPlay yet.** The adapter contract's `playback` chooses only
between the core's stream readers (hls.js and the Fire TV reader), both feeding `<video>`. Until
the core lets an adapter supply the player (below), titles on a set play through hls.js, and AVPlay
is reachable only through `createTizenPlayer`. For checking it on a set, the debugging package
(`npm run build:debug && npm run package:debug`, sideloaded like any `.wgt`) exposes, in the
inspector:

```js
const player = await porticoPlayer.create();   // AVPlay on a set, <video> elsewhere
player.subscribe(event => console.log(event));
await player.open(url, {startMs: 0});          // url: a playback session's media address
player.play();
player.tracks(); player.selectTrack('audio', 2); player.seekTo(600000);
porticoPlayer.device();                        // the facts the capability document is built from
```

## Tizen versions

| Tizen | Sets from | Chromium | |
| --- | --- | --- | --- |
| 5.5 | 2020 | 69 | Not supported: no `globalThis` (71), `Object.fromEntries` and `matchAll` (73), or `Promise.allSettled` (76), which the core uses without polyfills. |
| 6.0 | 2021 | 76 | Supported (`required_version`). Flex `gap` (84) and `aspect-ratio` (88) are missing, as on LG webOS 6: some layouts draw tighter. |
| 6.5 | 2022 | 85 | Supported; no `aspect-ratio`. |
| 7.0 | 2023 | 94 | Supported. |
| 8.0 | 2024 | 108 | Supported. |
| 9.0 | 2025 | 120 | Supported. |

## Checking on a set

Everything above has been run in desktop Chromium with the set's objects stood in for. On real
sets (at least one Tizen 6.x and one 8 or 9, one 4K HDR panel), check:

- [ ] **Keys.** Arrows, OK and Back (10009) move and unwind as in the browser tests; the media keys,
      colours, Channel Up/Down, Info and Tools reach the app after `registerKeyBatch`; Exit
      (10182) closes the app; the on-screen keyboard's Done and Cancel close it and keep the text.
      Long-pressing Back or Exit stays the set's.
- [ ] **Closing.** Back on Home's rail closes through `tizen.application.getCurrentApplication().exit()`.
      Samsung's certification asks for a confirmation before closing from Home (below).
- [ ] **Facts.** In the debugging package, `porticoPlayer.device()` gives the model, Tizen
      version, panel size, HDR and memory; the server's capability document for the set lists
      AVPlay's containers and codecs.
- [ ] **AVPlay Direct Play** through the debugging package's `porticoPlayer`: MKV with HEVC Main 10
      (HDR10 and HLG) and AC-3/E-AC-3 audio; MP4 with H.264 and AAC; seeking, track switching,
      trick play at 2 to 8×, SRT subtitles; `setDisplayRect` and the `<object>` in the right place
      on a 1280×720 page and on a 4K panel; `SET_MODE_4K` for 2160p streams.
- [ ] **Background edges.** Pressing Home while a title is still opening, during a seek, and twice
      quickly (Home, back, Home): nothing plays while hidden, and the title resumes once at the
      right place.
- [ ] **Background.** Pressing Home during AVPlay playback and coming back resumes at the same
      place (`suspend` and `restore`); the same with the core's `<video>` playback.
- [ ] **Pre-launch.** With `prelaunch.support`, the app starts hidden at power-on; the first
      showing (a `visibilitychange`) brings it to the sign-in or Home screen without a reload.
- [ ] **Memory and size.** Start-up time and memory with the 9 MB script on the set with the least memory.
- [ ] **Network.** The server's CORS rules accept the widget's `file://` origin for Tizen's user
      agent; `<access origin="*">` lets the app reach any server address.

## Gaps for the shared core

Found while building this app; each is in `apps/tv-web`, which this app does not change.

1. **An adapter cannot supply the player.** `TvWebPlatformAdapter.playback` picks one of the core's
   stream readers. AVPlay needs a seam where an adapter gives Watch its own player (open, play,
   pause, seek, tracks, speed, display area, events: `TizenPlayer` in `src/avplay.ts` is one
   shape for it), with the capability document then declaring AVPlay's direct-play containers.
   AVPlay draws on the video plane beneath the page, seen through the player's `<object>`, so
   Watch's background (and anything else above the `<object>`) must also be transparent while it
   plays.
2. **Engine floor.** The core builds for Chromium 79 with polyfills for 79. Tizen 5.5 (Chromium 69)
   needs a build target of 69 with `globalThis`, `Object.fromEntries`, `String.prototype.matchAll`
   and `Promise.allSettled` polyfilled; until then `config.xml` requires Tizen 6.0.
3. **Continuous integration.** `ci/plan.py` does not list `apps/tizen`, so its unit tests and type
   check do not run on pull requests yet.
4. **Browser-test helpers.** `apps/tv-web/test/e2e/remote.ts` imports `@playwright/test`, so a
   family's tests cannot import it (a run loads one copy of Playwright); `test/e2e/remote.ts`
   repeats the helpers. Helpers without that import could be shared.
5. **Closing from Home.** Samsung's certification asks for an in-app confirmation before Back
   closes the app from Home; the core closes at once.
6. **Hidden during playback.** Samsung's guidance treats hiding the app during playback like Back
   (leave the player); the core keeps the player open and this adapter suspends and restores it.
7. **Static server.** `apps/tv-web/test/e2e/static-server.mjs` serves `.xml` without a content type.
