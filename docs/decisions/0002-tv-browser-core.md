# 0002: One react-native-web core for the TV browser platforms

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

LG webOS, Samsung Tizen and Xbox run television apps in a Chromium-based browser engine. Portico's
other television apps (Apple TV, Android TV, Fire TV on Vega OS) share one set of React Native TV
screens (`apps/native/src-next`), so a fix or a new screen reaches every set at once and the sets
look and behave alike.

Alternatives considered:

- **A separate web TV interface** (or the web app with a TV layout). It would diverge from the
  native TV screens on day one and double the work for every screen, focus rule and fix.
- **A port per family.** Three copies of the same adaptation, each drifting.
- **react-native-web over the shared screens, once, with a thin adapter per family.** The Fire TV
  app already proves the shape: it runs the shared screens on a different React Native through
  shims, a native-module bridge and file overrides (`apps/vega`).

What a browser lacks that the screens rely on: spatial focus (`TVFocusGuideView`, `nextFocus*`,
`hasTVPreferredFocus`), the remote's keys and the Back ladder, Reanimated and the other native view
libraries, the native modules behind `src-next/platform`, and a media player that takes the
server's HLS.

## Decision

1. **One shared core, `apps/tv-web`.** It resolves the shared screens in place (never copied),
   built by Vite with react-native-web, targeting Chromium 79 as one classic deferred script so it
   loads from `file://`. Files that cannot be right in a browser are replaced by path
   (`src/overrides`), beneath which Vega's own overrides still apply.
2. **The Fire TV bridge is reused, not rewritten.** `apps/vega/src/bridge` (the native modules the
   shared platform layer expects, its stream reader and player engine) runs over small browser
   stand-ins for the Vega SDK (`src/sdk`). hls.js (Portico's patched build, `third_party/hls.js`)
   is the default reader for titles, behind the same contract as the Fire TV reader, which stays
   the default for live channels.
3. **A DOM focus engine gives React Native's TV properties their tvOS meaning.** Regions, entry
   memory, traps, explicit edges and preferred focus are the kit's decisions; the engine only
   finds the nearest control by the same geometry, measures controls at rest, and lets a region
   with destinations or `autoFocus` catch a key that reaches its frame, as a `UIFocusGuide` does.
4. **Families differ only by a platform adapter** (`src/platform/adapter.ts`): identity, keymap,
   controller and pointer, stream reader choice, storage, start, exit, device facts, declared
   capability document, and optional platform signals. Each family's app lives in its own folder
   and builds the core with its adapter (`scripts/build-platform.mjs`), so the three can be built
   in parallel without shared edits.
5. **Seams in the shared screens are minimal and backward compatible.** React Native Web reports
   `Platform.OS === 'web'`; the shared TV code treats it as a geometric focus platform like tvOS
   where that matters (Home's Back opening the rail; a closed rail exposing only its entry), and
   the destination and device-noun types list the new platforms.

## Consequences

- **Positive:** LG, Samsung and Xbox get every TV screen, focus rule and playback fix the other
  sets get, from the same files; a family's app is an adapter and packaging.
- **Invariant:** the shared screens must keep building in the core. A shared file an override
  replaces must keep the exports the screens import; CI builds `apps/tv-web` whenever
  `apps/native/src-next` or `apps/vega/src` changes (`ci/plan.py`, `ci/run.py`).
- **Tradeoffs:** one large script (module splitting is refused from `file://`); HLS only, with the
  server remuxing what a set could open directly; Chromium 79 lacks flex `gap` and `aspectRatio`,
  which the shared kit uses.
- **Verification:** unit tests in `apps/tv-web/test/unit` (focus geometry, keymaps, remote,
  gamepad, adapter checks, capability document, build resolution, licence notices) run in CI; the
  Playwright suite in `apps/tv-web/test/e2e` drives the production build by remote keys against a
  real seeded server (sign-in, Home, rail, row ends, details with seasons, episodes and cast, the
  player and the Back ladder). Each family's hardware behaviour (key codes, HDR and passthrough
  answers, memory, media source limits) is checked on its sets when that family's app is built.
