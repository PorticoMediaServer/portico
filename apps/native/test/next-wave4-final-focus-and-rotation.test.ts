// @fabric-react
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {createTheme} from '../src-next/kit/theme';
import {usePreviewDebounce} from '../src-next/kit/layout/PreviewDebounce.ts';
import * as registryModule from '../src-next/kit/focus/registry.ts';
import * as hostRefModule from '../src-next/kit/focus/useHostRef.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import {defaultI18n} from '../../../packages/i18n/src';
import {playbackFence, sameFence} from '../../../packages/player-core/src/index.ts';

type Host = {nativeTag: number; requestTVFocus(): void; setDestinations?: (dests: number[]) => void};

async function loadFocusRegion(os: 'android' | 'ios' | 'kepler' = 'android') {
  const contexts: {current: unknown}[] = [];
  const controlledReact = {
    ...React,
    default: React,
    createContext: (current: unknown) => {
      const context = {current};
      contexts.push(context);
      return context;
    },
    useContext: (context: {current: unknown}) => context.current,
  };
  const mod = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react: controlledReact,
    'react-native': {
      Platform: {OS: os, isTV: true},
      findNodeHandle: (host: Host) => host.nativeTag,
      TVFocusGuideView: 'TVFocusGuideView',
      View: 'View',
    },
    '../theme': {useTheme: () => ({isTV: true})},
    './registry': registryModule,
    './CoveredLayer': {useLayerCovered: () => false},
    './useHostRef': hostRefModule,
  });
  return {mod, contexts};
}

// ── Bug 1 — Pixel 6a P0-1: Rotation Crash During Upright Watch Playback ────

test('Bug 1 (Pixel 6a P0-1): PorticoFullWindow resets PhoneUpright on invalidate and Watch rotation surfaces guard Fabric ViewFlattening', () => {
  const fullWindowKotlin = fs.readFileSync(
    new URL('../android/app/src/main/java/tv/getportico/portico/native/PorticoFullWindow.kt', import.meta.url),
    'utf8',
  );
  assert.match(fullWindowKotlin, /override fun invalidate\(\)[\s\S]*PhoneUpright\.playerOpen = false/);
  assert.match(fullWindowKotlin, /PhoneUpright\.apply\(activity\)/);

  const watchHostSource = fs.readFileSync(
    new URL('../src-next/kit/player/WatchHostView.tsx', import.meta.url),
    'utf8',
  );
  assert.match(watchHostSource, /testID="watch-host"\s+collapsable=\{false\}/);
  assert.match(watchHostSource, /testID="watch-panes"\s+collapsable=\{false\}/);
  assert.match(watchHostSource, /testID="watch-content-pane"\s+collapsable=\{false\}/);
  assert.match(watchHostSource, /testID="watch-controls-pane"\s+collapsable=\{false\}/);
  assert.match(watchHostSource, /testID="watch-status-band"\s+collapsable=\{false\}/);
  // Keep statusBandStyle Animated.View mounted across upright <-> full-window rotations.
  assert.match(watchHostSource, /const statusBandVisible = layout\.mode === 'watch'/);
  assert.match(watchHostSource, /\{!isTV && <Animated\.View collapsable=\{false\}[^]*statusBandStyle/);

  const watchChromeSource = fs.readFileSync(
    new URL('../src-next/kit/player/WatchChromeView.tsx', import.meta.url),
    'utf8',
  );
  for (const key of ['watch-chrome-phone-compact', 'watch-chrome-phone-sideways', 'watch-chrome-bar', 'watch-chrome-tabletop', 'watch-chrome-tv', 'watch-chrome-default']) {
    assert.ok(watchChromeSource.includes(`key="${key}"`), `WatchChromeView branch must carry distinct key="${key}" for clean Fabric subtree swaps`);
  }
  assert.match(watchChromeSource, /testID="watch-chrome" collapsable=\{false\}/);

  const chromeFrameSource = fs.readFileSync(
    new URL('../src-next/kit/frames/PlayerChromeFrame.tsx', import.meta.url),
    'utf8',
  );
  assert.match(chromeFrameSource, /const centre = <View collapsable=\{false\} pointerEvents=\{touch\}/);
  assert.match(chromeFrameSource, /const top = <View collapsable=\{false\} pointerEvents=\{touch\}/);
  assert.match(chromeFrameSource, /const bottom = hideBottom \? null : <View collapsable=\{false\}/);
  assert.match(chromeFrameSource, /const stage = <View collapsable=\{false\}/);
});

// ── Bug 2 — Android TV P1-1: Idle Home Focus/Scroll Stability & Hero Sync ──

test('Bug 2 (onn. P1-1): FocusAnchor clears driving on settle, TV Row drops MotionItem layout worklet, PreviewDebounce preserves same-id debounce, and CardFrame clears stale focus', async () => {
  const focusAnchorSource = fs.readFileSync(
    new URL('../src-next/kit/layout/FocusAnchor.ts', import.meta.url),
    'utf8',
  );
  assert.match(focusAnchorSource, /if \(finished !== false && driving\.value\) \{[\s\S]*animating\.value = false;[\s\S]*driving\.value = false;/);

  const rowSource = fs.readFileSync(
    new URL('../src-next/kit/layout/Row.tsx', import.meta.url),
    'utf8',
  );
  assert.match(rowSource, /const androidTV = theme\.isTV && Platform\?\.OS === 'android';\s*return <MotionItem key=\{focusId\} enter=\{!androidTV && !!seen\.current && !seen\.current\.has\(focusId\)\} exit=\{false\} staticLayout=\{androidTV\}/);
  const motionItemSource = fs.readFileSync(
    new URL('../src-next/kit/layout/MotionItem.tsx', import.meta.url),
    'utf8',
  );
  assert.match(motionItemSource, /if \(motion\.lite \|\| staticLayout\) return <View collapsable=\{false\} \{\.\.\.props\} style=\{style\} \/>;/);

  const cardPrimitivesSource = fs.readFileSync(
    new URL('../src-next/kit/cards/primitives.tsx', import.meta.url),
    'utf8',
  );
  assert.match(cardPrimitivesSource, /focused = nativeFocused && eligible && !layerCovered && \(!theme\.isTV \|\| topLayer\)/);

  // PreviewDebounce updates same-id rebuilt objects immediately without restarting the 250ms debounce timer.
  let currentEntry = {id: 'show:1', title: 'Morning Tide', revision: 1};
  let shown: {id: string; title: string; revision: number} | undefined;
  const host = createFabricHookHost(() => {
    shown = usePreviewDebounce(currentEntry, false, 250);
  });
  try {
    await act(() => host.mount());
    assert.equal(shown?.id, 'show:1');
    assert.equal(shown?.revision, 1);
    currentEntry = {id: 'show:1', title: 'Morning Tide', revision: 2};
    await act(() => host.rerender());
    assert.equal(shown?.revision, 2, 'same-id candidate update must apply immediately without stalling debounce');
  } finally {
    await host.unmount();
  }

  // FocusRegion skips redundant setDestinations calls while a memory region already owns focus on Android TV.
  const focusRegionSource = fs.readFileSync(
    new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url),
    'utf8',
  );
  assert.match(focusRegionSource, /\(os === 'kepler' \|\| os === 'android'\) && ownsFocus && entryPolicy !== 'entry'/);
});

// ── Bug 3 — Android TV P1-2: Down From Popular Escapes Into TVRail ─────────

test('Bug 3 (onn. P1-2): BrowseFrame traps vertical focus on Android TV rows viewport, useTVHome eagerly mounts/shows lower shelves, and FocusRegion clamps render-0 vertical edges', async () => {
  const browseFrameSource = fs.readFileSync(
    new URL('../src-next/kit/frames/BrowseFrame.tsx', import.meta.url),
    'utf8',
  );
  assert.match(browseFrameSource, /Platform\.OS === 'android'[\s\S]*<TVFocusGuideView testID=\{testID \? `\$\{testID\}-rows-viewport` : undefined\} trapFocusUp=\{!header\} trapFocusDown/);

  const useTVHomeSource = fs.readFileSync(
    new URL('../src-next/pages/shared/home/useTVHome.ts', import.meta.url),
    'utf8',
  );
  assert.match(useTVHomeSource, /focusedRowIndex >= 0 \? focusedRowIndex \+ 3 : -1/);
  assert.match(useTVHomeSource, /const nextBelowFocus = focusedRowIndex >= 0 \? index === focusedRowIndex \+ 1 : index === 1;/);

  // Behavioral test: on Android TV, Down from Popular on This Server self-clamps while Recently Released is hydrating,
  // then immediately resolves to Recently Released's real leaf handle once it attaches (never View.NO_ID / rail escape).
  const {mod, contexts} = await loadFocusRegion('android');
  const registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  contexts[1]!.current = 'row.popular';

  const popularCard: Host = {nativeTag: 2101, requestTVFocus() {}};
  const releasedGuide: Host = {nativeTag: 2200, requestTVFocus() {}};
  const releasedCard: Host = {nativeTag: 2201, requestTVFocus() {}};

  registry.configure({id: 'row.popular', orientation: 'horizontal', order: ['p1'], edges: {down: 'row.released', left: 'rail'}, enabled: true});
  registry.configure({id: 'row.released', orientation: 'horizontal', order: ['r1'], edges: {up: 'row.popular', left: 'rail'}, enabled: true});
  registry.attachRegion('row.released', releasedGuide);

  let binding: any;
  const host = createFabricHookHost(() => {
    binding = mod.useFocusTarget({focusId: 'p1'});
  });
  try {
    await act(() => host.mount());
    // Attach native host ref directly (simulating render-0 before registry.attach finishes or after attach).
    await act(() => { binding.ref(popularCard); });
    assert.equal(binding.nextFocusDown, 2101, 'Down must self-clamp to popularCard while Recently Released has no attached leaf');

    // Now Recently Released card attaches -> Down immediately points to releasedCard (2201)!
    await act(() => { registry.attach({regionId: 'row.released', childId: 'r1'}, releasedCard); });
    assert.equal(binding.nextFocusDown, 2201, 'Down must target Recently Released real leaf once attached');
  } finally {
    await host.unmount();
  }
});

// ── Bug 4 — Android TV P1-3: Player Control-Row Focus & Panels ─────────────

test('Bug 4 (onn. P1-3): Android TV watch-transport wires explicit sequential Left/Right handles across transport and trailing options', async () => {
  const {mod, contexts} = await loadFocusRegion('android');
  const registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  contexts[1]!.current = 'watch-transport';

  const order = ['watch-previous', 'watch-skip-back', 'watch-toggle', 'watch-skip-forward', 'watch-next', 'watch-option-subtitles', 'watch-option-audio', 'watch-option-quality'];
  registry.configure({id: 'watch-controls', entryRegion: 'watch-transport', enabled: true});
  registry.configure({id: 'watch-seek-region', parent: 'watch-controls', entry: 'watch-seek', order: ['watch-seek'], stops: {left: true, right: true}, edges: {down: 'watch-transport'}, enabled: true});
  registry.configure({id: 'watch-transport', parent: 'watch-controls', orientation: 'horizontal', order, explicitOrderEdges: true, entry: 'watch-toggle', stops: {down: true, left: true, right: true}, edges: {up: 'watch-seek-region'}, enabled: true});

  const tags: Record<string, number> = {
    'watch-seek': 3000,
    'watch-previous': 3001,
    'watch-skip-back': 3002,
    'watch-toggle': 3003,
    'watch-skip-forward': 3004,
    'watch-next': 3005,
    'watch-option-subtitles': 3006,
    'watch-option-audio': 3007,
    'watch-option-quality': 3008,
  };
  const makeHost = (tag: number) => ({nativeTag: tag, requestTVFocus() {}} as unknown as registryModule.FocusHost);
  registry.attach({regionId: 'watch-seek-region', childId: 'watch-seek'}, makeHost(tags['watch-seek']!));
  for (const id of order) {
    registry.attach({regionId: 'watch-transport', childId: id}, makeHost(tags[id]!));
  }

  let subBinding: any;
  const host = createFabricHookHost(() => {
    subBinding = mod.useFocusTarget({focusId: 'watch-option-subtitles'});
  });
  try {
    await act(() => host.mount());
    assert.equal(subBinding.nextFocusLeft, 3005, 'Left from Subtitles must go explicitly to Next, never spatial-jump to Previous');
    assert.equal(subBinding.nextFocusRight, 3007, 'Right from Subtitles must go explicitly to Audio');
    assert.equal(subBinding.nextFocusUp, 3000, 'Up from Subtitles must go explicitly to watch-seek');
  } finally {
    await host.unmount();
  }

  // Verify watch-seek self-clamps Left and Right on Android TV so Right never jumps to Forward 30s!
  contexts[1]!.current = 'watch-seek-region';
  let seekBinding: any;
  const seekHost = createFabricHookHost(() => {
    seekBinding = mod.useFocusTarget({focusId: 'watch-seek'});
  });
  try {
    await act(() => seekHost.mount());
    assert.equal(seekBinding.nextFocusLeft, 3000, 'Left on Android TV watch-seek must self-clamp');
    assert.equal(seekBinding.nextFocusRight, 3000, 'Right on Android TV watch-seek must self-clamp');
    assert.equal(seekBinding.nextFocusDown, 3003, 'Down from watch-seek targets watch-transport entry (watch-toggle)');
  } finally {
    await seekHost.unmount();
  }
});

test('Bug 4 (onn. P1-3): useWatchChrome resets auto-hide deadline on every control focus/key move, WatchTimeline reveals on scrub, and TVPanelTransition/OverlayHost stay responsive', async () => {
  const registry = registryModule.createFocusRegistry();
  const theme = createTheme({isTV: true, width: 1920});
  let keyListener: ((event: {key: string; phase: string; repeat?: boolean}) => void) | undefined;
  const {useWatchChrome} = await screenModule(new URL('../src-next/pages/shared/player/useWatchChrome.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {AccessibilityInfo: {announceForAccessibility() {}}, Platform: {OS: 'android', isTV: true}, View: 'View'},
    'react-native-gesture-handler': {Gesture: {Pan: () => ({enabled() { return this; }, activeOffsetY() { return this; }, onUpdate() { return this; }, onEnd() { return this; }, onFinalize() { return this; }})}},
    'react-native-reanimated': {
      cancelAnimation() {}, Easing: {}, runOnJS: (fn: unknown) => fn, useAnimatedStyle: () => ({}),
      useSharedValue: (v: unknown) => ({value: v}), withTiming: (v: unknown) => v,
    },
    '../../../../../../packages/player-core/src': {followedByScene: () => false, sameFence, UNDO_SECONDS: 6},
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../kit/focus': {useFocusRegistry: () => registry},
    '../../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
    '../../../kit/theme': {useTheme: () => theme},
    '../../../kit/useMotion': {useMotion: () => ({transforms: true, reduce: false, duration: () => 0, timing: () => ({})})},
    '../../../kit/useScreenReader': {useScreenReader: () => false},
    '../../../platform/tv-keys': {useTVKeyEvent: (cb: typeof keyListener) => { keyListener = cb; }},
    '../../../platform/tv-play-pause': {admitTVPlayPause: () => true, tvPlayPauseTogglesPlayback: () => false},
    '../../../platform/tv-play-pause-owner': {useTVPlayPauseOwner: () => () => true},
    '../../../screens/watch/controls': {NativeWatchControls},
    '../../../screens/watch/landing-store': {createLandingStore: () => ({subscribe: () => () => {}, get: () => undefined, set() {}})},
    '../../../screens/watch/live-guide': (() => { const empty = {busy: false}; return {emptyLiveGuide: () => empty, noLiveGuideSubscription: () => () => {}}; })(),
    '../../../screens/watch/live-actions': (() => { const empty = {busy: false}; return {emptyLiveActions: () => empty, noLiveActionsSubscription: () => () => {}}; })(),
    '../../../screens/watch/useSkipPromptMotion': {useSkipPromptMotion: () => ({positionStyle: {}})},
  });

  const fence = playbackFence({
    kind: 'queue',
    playback: {scope: {serverId: 's1', accountId: 'a1', profileId: 'p1', controllerId: 'c1', controllerEpoch: 'e1', commandLaneId: 'l1', authority: 'local'}, run: 1},
    sessionId: 's1', itemId: 'm1', sourceId: 'src1', entryId: 'e1', generation: 1,
  });
  const controls = new NativeWatchControls(true);
  let revealCount = 0;
  const origReveal = controls.reveal.bind(controls);
  controls.reveal = (...args: Parameters<typeof origReveal>) => {
    revealCount++;
    return origReveal(...args);
  };
  const source: any = {
    fence, retired: false, subject: {item: {kind: 'movie', title: 'Percy Jackson'}},
    dock: {local: {fence, expanded: true}}, queue: {},
    capabilities: {play: true, pause: true, seek: true, subtitleTrack: true, audioTrack: true},
    playback: {phase: 'ready', intent: 'playing', positionSeconds: 10, duration: 180},
  };
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  controls.reveal(fence);

  let chromeState: any;
  const host = createFabricHookHost(() => {
    chromeState = useWatchChrome({
      source, controls, playback: {getSnapshot: () => source} as any, text: {locale: 'en-US', t: defaultI18n.t} as any,
      quality: '1080p', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30,
      onMinimize() {}, onPanel() {}, reportError: assert.fail,
    });
  });
  try {
    await act(() => host.mount());
    revealCount = 0;
    // Direct FocusWithin callback resets idle timer.
    await act(() => { chromeState.onControlsFocus(true); });
    assert.equal(revealCount, 1, 'onControlsFocus(true) must reset chrome auto-hide timer');

    // Focusing another button in watch-transport resets idle timer.
    await act(() => { registry.didFocus({regionId: 'watch-transport', childId: 'watch-option-subtitles'}); });
    assert.ok(revealCount >= 2, 'focusing watch-option-subtitles must reset chrome auto-hide timer');

    // Pressing Right while controls are visible resets idle timer.
    const beforeKey = revealCount;
    await act(() => { keyListener?.({key: 'right', phase: 'press'}); });
    assert.ok(revealCount > beforeKey, 'directional key while controls are visible must reset auto-hide timer');
  } finally {
    await host.unmount();
    controls.dispose();
  }

  // TVPanelTransition does not reset landed on unrelated re-renders and includes a safety fallback timer;
  // OverlayHost allows immediate Back dismissal without gating on interactiveRef.
  const panelMotionSource = fs.readFileSync(
    new URL('../src-next/kit/overlays/TVPanelMotion.tsx', import.meta.url),
    'utf8',
  );
  assert.match(panelMotionSource, /const safetyTimer = setTimeout\(\(\) => finish\(open\), duration \+ 120\)/);
  assert.match(panelMotionSource, /\}, \[open, progress, completion\]\);/);

  const overlayHostSource = fs.readFileSync(
    new URL('../src-next/kit/overlays/OverlayHost.tsx', import.meta.url),
    'utf8',
  );
  assert.match(overlayHostSource, /const releaseBack = registerBack\(\(\) => \{\s*if \(!stack\.isTop\(registration\)\) return false;\s*dismissRef\.current\('back'\);\s*return true;\s*\}, \{scope: 'overlay', active: \(\) => stack\.isTop\(registration\)\}\);/);

  const timelineSource = fs.readFileSync(
    new URL('../src-next/kit/player/WatchTimeline.tsx', import.meta.url),
    'utf8',
  );
  assert.match(timelineSource, /const androidSeekHandle = tv && Platform\?\.OS === 'android'/);
  assert.match(timelineSource, /nextFocusLeft=\{androidSeekHandle \?\? undefined\} nextFocusRight=\{androidSeekHandle \?\? undefined\}/);
});

// ── Bug 5 — Compound Region Ownership in FocusRegistry ─────────────────────

test('Bug 5 (Vega P0-B): FocusRegistry.hasActiveDescendant recognizes focus inside child regions of compound watch-controls', () => {
  const registry = registryModule.createFocusRegistry();
  registry.configure({id: 'watch-controls', entryRegion: 'watch-transport', enabled: true});
  registry.configure({id: 'watch-transport', parent: 'watch-controls', orientation: 'horizontal', order: ['watch-toggle'], enabled: true});
  registry.configure({id: 'watch-seek-region', parent: 'watch-controls', order: ['watch-seek'], enabled: true});
  registry.attach({regionId: 'watch-transport', childId: 'watch-toggle'}, {requestTVFocus() {}});
  registry.attach({regionId: 'watch-seek-region', childId: 'watch-seek'}, {requestTVFocus() {}});

  assert.equal(registry.hasActiveDescendant('watch-controls'), false);
  registry.didFocus({regionId: 'watch-transport', childId: 'watch-toggle'});
  assert.equal(registry.hasActiveDescendant('watch-controls'), true, 'watch-controls must recognize descendant focus in watch-transport');
  registry.didFocus({regionId: 'watch-seek-region', childId: 'watch-seek'});
  assert.equal(registry.hasActiveDescendant('watch-controls'), true, 'watch-controls must recognize descendant focus in watch-seek-region');
});
