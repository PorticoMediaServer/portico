# Portico for Xbox

Portico's app for Xbox One and Xbox Series consoles. It is the shared TV browser core
(`../tv-web`, [ADR 0002](../../docs/decisions/0002-tv-browser-core.md)) built with one platform
adapter, and it runs inside a small WebView2 host: a Universal Windows app whose only view is
Microsoft Edge's Chromium engine. Every screen, focus rule and playback path is the core's; this
folder adds the controller, the console's facts, the host and the packaging.

| Path | Role |
| --- | --- |
| `src/platform.ts` | The platform adapter (`defineTvWebPlatform`): keymap, device facts, the declared capability table, leaving the app, memory warnings. |
| `src/gamepad.ts` | The controller through the W3C Gamepad API: button meanings, the left stick, choosing the active controller, and text fields that keep their keys. |
| `src/host.ts` | The page's side of the host bridge: the console facts the host injects and the messages the two exchange. |
| `packaging/web/` | The web app manifest and its icons, copied next to the build. |
| `packaging/stage-web.mjs` | Copies the build (without source maps) and `packaging/web` into the host's `web` folder and links the manifest. |
| `packaging/uwp/` | The WebView2 host: package manifest, XAML pages, code, tile and splash images. No project file (see Packaging). |
| `test/unit/` | Node tests: the controller reader, the adapter, and checks that the packaging files are well formed and agree with the server. |
| `test/e2e/` | Playwright: the staged build at the host's address, 1920×1080, driven by a virtual controller against a real seeded Portico server. |

## Building and testing

The app has no dependencies of its own; the build, the type check and the browser tests use
`apps/tv-web`'s install.

```sh
cd apps/tv-web && npm ci
cd ../xbox
npm run build          # apps/xbox/dist, from src/platform.ts (same as build-platform.mjs apps/xbox)
npm run stage          # dist + packaging/web into packaging/uwp/web, ready for the host
npm test               # unit tests
npm run typecheck
npm run test:browser   # Playwright; builds, stages and starts a seeded server if needed
```

`npm run test:browser` builds `portico-server` and `portico-seed` from `../../server` unless
`PORTICO_SERVER_BIN` and `PORTICO_SEED_BIN` name built ones; `XBOX_SCRATCH` sets where the server's
data goes, and `XBOX_SCREENSHOTS` where screenshots go (default `/tmp/xbox-screenshots`). The run
walks sign-in by controller, Home's rows by D-pad and stick, the rail, a show's seasons and cast, a
film's details and playback with the transport buttons, then B back to Home and out of the app. It
fails on any page error, console error or failed request.

## The controller

The Gamepad API's standard mapping, read every animation frame while a controller is connected:

| Control | Key | What it does |
| --- | --- | --- |
| D-pad | arrows | Moves focus. Held, it repeats after the core's first delay. |
| Left stick | arrows | Same as the D-pad, on its stronger axis (below). |
| A | `select` | OK. Held, long OK (a title's other actions). |
| B | `back` | The core's Back ladder: player controls, then the screen, then Home's rail, then leave. |
| X, View | `options` | The screen's menu (the same key as a remote's options button). |
| Y | `info` | Reserved for information; the core does not act on it yet. |
| Menu | `playPause` | Play and pause in the player. |
| LB, RB | `previous`, `next` | Previous and next chapter or queue item in the player. |
| LT, RT | `rewind`, `fastForward` | Skip back and forward in the player. Analogue: pressed past the core's threshold. |
| Right stick | | Not used. |

**The stick.** Inside a radial dead zone of 0.25 it is at rest. It presses a direction once its
stronger axis passes 0.6 and lets go only when that axis falls back under 0.35, so a diagonal or a
wobbly thumb does not flicker between directions, and a flick moves focus one step. Held, it repeats
like the D-pad.

**Several controllers.** The controller in use keeps control while it holds anything. When it is
let go, the first connected controller with something pressed takes over, the frame after the
first one's keys are released. A stick counts as pressed only past the point where it would press
a direction, so a worn stick resting slightly off centre never keeps its controller in charge.
Disconnecting a controller lets go of everything it held.

**Leaving the page.** When the page loses focus (the Guide or another system overlay opens) or is
hidden, everything held is let go, so nothing stays pressed or repeats behind the overlay. Buttons
still held on return are ignored until every controller is idle.

**Text fields.** The controller's keys pass through the core's text field gate
(`../tv-web/src/input/fields.ts`), as every key source does. While a field is being typed into,
Left and Right move the caret, A submits the field, and B, Up and Down end typing (the field keeps
what was typed) instead of moving focus or leaving the screen. A key the field took keeps its
release, so a B held past the end of typing does not go on to leave the screen.

**Key events instead.** WebView2 can also deliver the controller as keyboard events (key codes
195-218, the engine's gamepad-as-keyboard mode). The adapter asks the engine for raw Gamepad API
input at start (`navigator.gamepadInputEmulation = 'gamepad'`, where it exists), and the keymap
reads the controller's key codes with the same meanings in case it does not. When a controller key
event arrives, the Gamepad API reader stops, so no press is acted on twice.

**Keyboard and remotes.** A keyboard's arrows, Enter, Escape and Backspace, and a media remote's
arrows, OK, Back and media keys, work through the core's standard keymap.

## The host bridge

The page and the host talk through WebView2's `chrome.webview` channel. Everything is optional:
the page runs without a host (in a browser, in the tests), and the host checks the sender's origin.

| Direction | Message | Meaning |
| --- | --- | --- |
| Host to page | `window.porticoXboxHost` | Frozen facts injected before the page's scripts: `model`, `osVersion`, `deviceName`, `memoryBytes`, `display {width, height, hdr10, hlg, dolbyVision}`. The page drops any it cannot use (wrong type, too long, control characters, out of range). |
| Page to host | `{"type":"portico.exit"}` | Back on Home's rail: close the app. |
| Host to page | `{"type":"portico.memory-warning"}` | The app's memory use reached the system's high level; the core frees what it can. |

The host does not report HDR modes today: it cannot yet tell which formats the console will switch
the television into for an app, and claiming one wrongly would send HDR to an SDR picture (washed
out). The engine's own media answers decide HDR until that is checked on a console.

## Server side

- **Origin.** The host serves the app at `http://xbox.portico.localhost`, and the server's CORS
  rules allow exactly that origin (`server/internal/api/cors.go`, `xboxAppOrigin`). It is plain
  http because most servers on a home network are plain http, and a page at an https address may
  not call them (mixed content); a `.localhost` name is still a secure context in Chromium, and no
  website's page can have it. No other Xbox origin is allowed: not https, not another port or
  name, not the legacy `ms-appx-web://` scheme.
- **Downloads.** `xbox` is listed as a television, so the server offers it no downloads, as for
  the other TV apps.
- **Capabilities.** `xboxDeclaredProfile()` in `packages/client-core` is the family's floor (the
  first Xbox One): 1080p H.264 and VP9, the sound Chromium plays, nothing passed through, since the
  console mixes sound to PCM for an app. 4K, HEVC, AV1, Dolby and HDR are left to the engine's
  media answers. The server's matrix for it is `server/internal/streaming/profiles/xbox.json`.

**Local network access.** Chromium (Chrome 142 and later, Edge 143 and later) asks permission
before a page reaches a private address or one on the device itself. WebView2 raises these as two
permission kinds, `LocalNetwork` (14) and `LoopbackNetwork` (15). The host grants both to its own
origin only (`PermissionRequested` in `MainPage.xaml.cs`), matching them by value as well as name
because older SDKs pass them on unnamed, and the browser tests grant the same. Without it, sign-in
to a server on the home network fails with a CORS error naming the `loopback` or `local` address
space.

## Packaging

The host is a Universal Windows app with WinUI 2 and the WebView2 control, which Xbox supports
for apps. Building it needs Windows and Visual Studio; nothing here builds an MSIX on Linux. The
repository keeps the source files and leaves the project file to Visual Studio's template, so it
matches the installed SDK.

1. In Visual Studio 2022, create a **Blank App (Universal Windows)** project named `PorticoXbox`,
   with a minimum version of Windows 10 1809 or later (WebView2 needs it).
2. Add the NuGet packages `Microsoft.UI.Xaml` (2.8 or later) and `Microsoft.Web.WebView2`.
3. Replace the template's `App.xaml`, `App.xaml.cs`, `MainPage.xaml`, `MainPage.xaml.cs`,
   `Package.appxmanifest` and `Assets` with the ones in `packaging/uwp`.
4. Run `npm run build && npm run stage`, then add `packaging/uwp/web` to the project with every
   file as **Content**, **Copy if newer** (for example
   `<Content Include="web\**\*" CopyToOutputDirectory="PreserveNewest" />`).
5. For a console in Developer Mode, choose the **Remote Machine** target with the console's address,
   or create an app package and install it from the console's Device Portal.
6. For the Store, associate the project with the app in Partner Center (this replaces the
   placeholder `Identity` and `PublisherDisplayName`), set the device families to include Xbox, and
   check Microsoft's current Store policies and Xbox requirements for apps before submitting.

A Windows build machine (for example GitHub's `windows-latest`) can produce the package without
signing it for the Store:

```sh
msbuild PorticoXbox.csproj /restore /p:Configuration=Release /p:Platform=x64 \
  /p:AppxBundle=Never /p:UapAppxPackageBuildMode=SideloadOnly /p:AppxPackageSigningEnabled=false
```

**Images.** The tile, store and splash images are made from Portico's existing app icon and its
wide Apple TV banner (`apps/native/ios`, `apps/native/tvos`), at the 200% scale Xbox uses. The web manifest's icons are the
same icon at 192 and 512 pixels.

**TV-safe area.** The host draws edge to edge (`UseCoreWindow`), so video fills the television,
and keeps the console's controller pointer off (`RequiresPointerMode`).
The shared TV screens keep their content inside the safe margins they keep on Android TV and Fire
TV, so no extra margin is added here.

## Known gaps

- **Not yet on a console.** Everything has been run in desktop Chromium with a virtual controller.
- **Y and search.** The core has no search key and does nothing with `info` yet, so Y does nothing.
- **Repeat.** Held D-pad and stick presses repeat on the core's timing; the platform key channel
  does not mark repeats, so a screen cannot tell a held press from a new one.
- **Continuous integration.** The repository's CI does not build or test this folder yet.

## Checking on a real Xbox

- WebView2 starts in the host, and its version is recent enough for the build's syntax.
- `gamepadInputEmulation` exists and switches to raw Gamepad API input; if not, every button
  still works through key codes 195-218, with nothing acted on twice.
- B is handled by the page everywhere (the host marks the system's Back as handled), and B on
  Home's rail closes the app. Confirm that closing the app this way meets the current Xbox
  requirements for apps; if it does not, the host can ignore `portico.exit`.
- The local network permission is named as the host expects and granted without a prompt; sign-in
  reaches a plain-http server on the home network and a remote server over https.
- The system keyboard opens for a text field. Check whether the page also sees the controller
  while that keyboard is up: if it does, A would submit the field as it types a letter, and the
  core's text field gate needs to know when the keyboard is showing.
- What the engine answers for HEVC, AV1, Dolby Digital and HDR10 on Xbox One, One S, One X,
  Series S and Series X, and whether the television switches to HDR for an HDR title.
- Memory: the app's limit (`memoryBytes`), memory warnings arriving, and long sessions of Home
  rows with artwork.
- Start-up time of the single script bundle (about 9 MB) on an Xbox One.
- Overscan: content stays inside the picture on televisions that crop its edges.
