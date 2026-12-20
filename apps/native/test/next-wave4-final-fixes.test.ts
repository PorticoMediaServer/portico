// @fabric-react
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {createTheme} from '../src-next/kit/theme';
import * as registryModule from '../src-next/kit/focus/registry.ts';
import * as hostRefModule from '../src-next/kit/focus/useHostRef.ts';
import {NativeTitleMemory} from '../src-next/screens/watch/title-memory.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import {sameAuthority} from '../src-next/shell/model.ts';
import {NativeHomePaging} from '../src-next/shell/home-paging.ts';
import {tvFocusIds, tvHomeRegionMap} from '../src-next/shell/tv-focus.ts';
import * as homeStart from '../src-next/screens/home/home-start.ts';
import * as homeWindow from '../src-next/screens/home/home-window.ts';
import * as liveExpiry from '../src-next/screens/home/live-expiry.ts';
import * as homeModel from '../src-next/screens/home/model.ts';
import {tvHomeRows} from '../src-next/screens/home/tv-presentation.ts';
import {homeRowPresentation, homeSpotlightModels} from '../../../packages/client-core/src/presentation/home-spotlight';
import {serverTextLabel} from '../../../packages/client-core/src/presentation/server-text';
import {defaultI18n} from '../../../packages/i18n/src';
import {playbackFence, sameFence} from '../../../packages/player-core/src/index.ts';

type Host = {nativeTag: number; requestTVFocus(): void};
const descendants = (node: any): any[] => Array.isArray(node) ? node.flatMap(descendants) : node?.props ? [node, ...descendants(node.props.children)] : [];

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

test('Wave 4 Final iOS P0 & P2: TitleScreenView and useTitle clamp negative iOS bounce offsets before remember() and sticky tab bar has opaque ink background', () => {
  const titleScreenSource = fs.readFileSync(
    new URL('../src-next/kit/player/TitleScreenView.tsx', import.meta.url),
    'utf8',
  );
  // Clamping guard before passing offset to controller.remember()
  assert.match(titleScreenSource, /const offset = Number\.isFinite\(y\) \? Math\.max\(0, y\) : 0;/);
  assert.match(titleScreenSource, /controller\.remember\(\{itemId: null, offset\}\)/);
  // Sticky tab bar opaque background on non-TV so cast text cannot bleed underneath
  assert.match(titleScreenSource, /testID="watch-title-tabs-bar"/);
  assert.match(titleScreenSource, /backgroundColor: theme\.isTV \? 'transparent' : theme\.colors\.ink/);

  const useTitleSource = fs.readFileSync(
    new URL('../src-next/pages/shared/title/useTitle.ts', import.meta.url),
    'utf8',
  );
  assert.match(useTitleSource, /Number\.isFinite\(y\) \? Math\.max\(0, y\) : 0/);

  // NativeTitleMemory itself accepts clamped 0 from rubber-band overscroll without throwing invalid_title_anchor
  const memory = new NativeTitleMemory(false);
  const clampOffset = (y: number) => (Number.isFinite(y) ? Math.max(0, y) : 0);
  assert.doesNotThrow(() => memory.remember({itemId: null, offset: clampOffset(-42.5)}));
  assert.doesNotThrow(() => memory.remember({itemId: null, offset: clampOffset(NaN)}));
  assert.equal(memory.getSnapshot().anchor.offset, 0);
  assert.throws(() => memory.remember({itemId: null, offset: -1}), /invalid_title_anchor/);
});

test('Wave 4 Final Vega P0-B: Kepler watch-transport Pause button has live neighbor nextFocusLeft/Right/Up handles (no self-edges)', async () => {
  const {mod, contexts} = await loadFocusRegion('kepler');
  const registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  contexts[1]!.current = 'watch-transport';

  registry.configure({id: 'watch-controls', entryRegion: 'watch-transport', entryPolicy: 'entry', enabled: true});
  registry.configure({
    id: 'watch-seek-region',
    parent: 'watch-controls',
    entry: 'watch-seek',
    order: ['watch-seek'],
    edges: {down: 'watch-transport'},
    stops: {left: true, right: true, up: true},
    enabled: true,
  });
  registry.configure({
    id: 'watch-transport',
    parent: 'watch-controls',
    orientation: 'horizontal',
    order: ['watch-skip-back', 'watch-toggle', 'watch-skip-forward'],
    entry: 'watch-toggle',
    entryPolicy: 'entry',
    edges: {up: 'watch-seek-region'},
    stops: {down: true, left: true, right: true},
    enabled: true,
  });

  const seekHost: Host = {nativeTag: 301, requestTVFocus() {}};
  const backHost: Host = {nativeTag: 302, requestTVFocus() {}};
  const toggleHost: Host = {nativeTag: 303, requestTVFocus() {}};
  const fwdHost: Host = {nativeTag: 304, requestTVFocus() {}};

  registry.attach({regionId: 'watch-seek-region', childId: 'watch-seek'}, seekHost);
  registry.attach({regionId: 'watch-transport', childId: 'watch-skip-back'}, backHost);
  registry.attach({regionId: 'watch-transport', childId: 'watch-skip-forward'}, fwdHost);

  let bound: any;
  const driver = createFabricHookHost(() => {
    bound = mod.useFocusTarget({focusId: 'watch-toggle', testID: 'watch-toggle'});
  });
  await driver.mount();
  try {
    bound.ref(toggleHost);
    await driver.flush();
    assert.equal(bound.nextFocusLeft, 302, 'Pause button Left edge points to live Skip Back button');
    assert.equal(bound.nextFocusRight, 304, 'Pause button Right edge points to live Skip Forward button');
    assert.equal(bound.nextFocusUp, 301, 'Pause button Up edge points to live Scrubber');
    assert.notEqual(bound.nextFocusDown, 303, 'Kepler must never wire self-edge on Pause button');
  } finally {
    await driver.unmount();
  }
});

test('Wave 4 Final Android TV P1-2: background /v1/home refreshes never reorder occupied Home rows/cards or re-anchor while focus is in TVRail', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: true, width: 1920});
  const registry = registryModule.createFocusRegistry();
  const anchors: number[][] = [];
  const tvVertical = {
    scrollRef: {},
    offset: {value: 0},
    scrollStyle: {},
    repeating: false,
    stop() {},
    move() {},
    anchor(...args: number[]) { anchors.push(args); },
  };
  const {useTVHome} = await screenModule(new URL('../src-next/pages/shared/home/useTVHome.ts', import.meta.url), {
    react,
    'react-native': {AppState: {currentState: 'active', addEventListener: () => ({remove() {}})}},
    'react-native-reanimated': {
      runOnJS: (fn: unknown) => fn,
      useAnimatedScrollHandler: (fn: unknown) => fn,
      useSharedValue: (initial: unknown) => react.useRef({value: initial}).current,
    },
    '../../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../../packages/client-core/src/presentation/home-spotlight': {homeRowPresentation, homeSpotlightModels, homeTitleFactParts: () => []},
    '../../../../../../packages/client-core/src/presentation/server-text': {serverTextLabel},
    '../../../kit/focus': {useFocusRegistry: () => registry},
    '../../../kit/focus/initial-entry': {createInitialRegionEntry: () => ({finish() {}, stop() {}, request: () => 'finished'})},
    '../../../kit/home': {
      homeRowMetrics: () => ({itemWidth: 210, itemHeight: 315, captionHeight: 54, estimate: 420, gap: 40}),
      tvFocusHeroCandidate: (entry: any, _text: any, target?: any) => ({id: entry.id, title: entry.title, entry, facts: [], overview: entry.overview, target}),
    },
    '../../../kit/layout/FocusAnchor': {useFocusAnchor: () => tvVertical},
    '../../../kit/layout': {tvFocusHeroSpec: {home: {height: 376}, rowsTopBleed: 24}},
    '../../../kit/states': {skeletonTiming: {delayMs: 300, slowMs: 3000}},
    '../../../kit/theme': {useTheme: () => theme},
    '../../../kit/useMotion': {useLiteEffects: () => false, useMotion: () => ({lite: false, transforms: true, reduce: false, timing: () => ({})})},
    '../../../shell/home-read-log': {noteHomeRead() {}},
    '../../../shell/boot-timing': {logBootMilestone() {}},
    '../../../shell/model': {sameAuthority},
    '../../../shell/home-paging': {NativeHomePaging},
    '../../../shell/tv-focus': {tvFocusIds, tvHomeRegionMap},
    '../../../screens/destinations/useTVPageBack': {useTVPageBack() {}},
    '../../../screens/home/home-start': homeStart,
    '../../../screens/home/home-window': homeWindow,
    '../../../screens/home/live-expiry': liveExpiry,
    '../../../screens/home/model': homeModel,
    '../../../screens/home/tv-presentation': {tvHomeRows},
    '../../../screens/home/useTvHomeRecovery': {useTvHomeRecovery: () => ({visible: false})},
  });

  const authority = {serverId: 's', accountId: 'a', profileId: 'p', epoch: 'e', viewerFence: 'v'};
  const ids = tvFocusIds(authority);
  const mkEntry = (id: string, title: string) => ({id, kind: 'movie', libraryId: 'movies', title});
  const doc1 = {
    serverId: 's', viewerFence: 'v', spotlight: [],
    rows: [
      {id: 'recently_added', kind: 'recent', artworkShape: 'poster', title: 'Recently Added', entries: [mkEntry('a', 'Morning Tide'), mkEntry('b', 'Crab Club'), mkEntry('c', 'Phantom')], nextCursor: ''},
      {id: 'popular', kind: 'popular', artworkShape: 'poster', title: 'Popular on This Server', entries: [mkEntry('p1', 'H264'), mkEntry('p2', 'Abbott'), mkEntry('p3', 'Hubie')], nextCursor: ''},
      {id: 'recently_released', kind: 'recent', artworkShape: 'poster', title: 'Recently Released', entries: [mkEntry('r1', 'Release 1')], nextCursor: ''},
    ],
  };

  let homeSnapshot: any = {document: doc1, phase: 'ready'};
  const homeListeners = new Set<() => void>();
  const publishDoc = async (nextDoc: any) => {
    await act(async () => {
      homeSnapshot = {document: nextDoc, phase: 'ready'};
      for (const listener of homeListeners) listener();
    });
  };
  const runtime: any = {
    home: {
      subscribe: (listener: () => void) => { homeListeners.add(listener); return () => { homeListeners.delete(listener); }; },
      getSnapshot: () => homeSnapshot,
      load() {}, demand() {}, more() {}, revalidate: async () => {}, retry: async () => {},
    },
    subscribe: () => () => {},
    getSnapshot: () => ({authority, libraries: [], librariesUnavailable: false, selectionActive: false}),
    text: defaultI18n, setHomeWindow() {}, reportError() {},
    actions: {play() {}, myList: async () => {}, customize() {}, seeAll() {}, navigate() {}, more() {}},
  };

  const r0 = ids.row('recently_added');
  const r1 = ids.row('popular');
  registry.configure({id: r0, order: ['a', 'b', 'c']});
  registry.configure({id: r1, order: ['p1', 'p2', 'p3']});
  registry.configure({id: ids.rail, order: ['home', 'saved']});
  registry.attach({regionId: r0, childId: 'a'}, {requestTVFocus() {}});
  registry.attach({regionId: r1, childId: 'p1'}, {requestTVFocus() {}});
  registry.attach({regionId: ids.rail, childId: 'home'}, {requestTVFocus() {}});
  registry.didFocus({regionId: r1, childId: 'p1'});

  let latest: any;
  const origRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb => { cb(0); return 1; }) as typeof requestAnimationFrame;
  const host = createFabricHookHost(() => { latest = useTVHome({runtime, authority, active: true}); });
  try {
    await act(() => host.mount());
    await act(() => {
      latest.rowModel(1).onLayout({nativeEvent: {layout: {y: 460, height: 420}}} as any);
      latest.rowModel(1).onItemFocus('p1');
    });
    const beforeRefreshRowModels = latest.rowModels;

    // 1. Background /v1/home freshness poll with identical JSON content must preserve rowModels identity (zero churn).
    await publishDoc(JSON.parse(JSON.stringify(doc1)));
    assert.equal(latest.rowModels, beforeRefreshRowModels, 'identical background /v1/home refresh must not churn rowModels');

    // 2. Background /v1/home refresh that reorders rows AND shuffles BOTH Popular AND Recently Added must keep order stable while browsing.
    const reordered = {
      serverId: 's', viewerFence: 'v', spotlight: [],
      rows: [
        {id: 'popular', kind: 'popular', artworkShape: 'poster', title: 'Popular on This Server', entries: [mkEntry('p3', 'Hubie'), mkEntry('p1', 'H264'), mkEntry('p2', 'Abbott')], nextCursor: ''},
        {id: 'recently_added', kind: 'recent', artworkShape: 'poster', title: 'Recently Added', entries: [mkEntry('c', 'Phantom'), mkEntry('b', 'Crab Club'), mkEntry('a', 'Morning Tide')], nextCursor: ''},
        {id: 'recently_released', kind: 'recent', artworkShape: 'poster', title: 'Recently Released', entries: [mkEntry('r1', 'Release 1')], nextCursor: ''},
      ],
    };
    await publishDoc(reordered);
    assert.deepEqual(latest.rows.map((r: any) => r.id), ['recently_added', 'popular', 'recently_released'], 'row order must not jump on background refresh');
    assert.deepEqual(latest.rows[0].entries.map((e: any) => e.id), ['a', 'b', 'c'], 'Recently Added card order must stay stable while user is browsing Home');
    assert.deepEqual(latest.rows[1].entries.map((e: any) => e.id), ['p1', 'p2', 'p3'], 'Popular card order must stay stable while user is browsing Home');

    // 3. Moving focus to TVRail and receiving layout/contentHeight updates must NOT re-anchor Home vertically or reorder rows.
    await act(() => { registry.didFocus({regionId: ids.rail, childId: 'home'}); });
    const anchorsBeforeRailLayout = anchors.length;
    latest.scroll.onContentHeight(3000);
    latest.rowModel(1).onLayout({nativeEvent: {layout: {y: 462, height: 420}}} as any);
    assert.equal(anchors.length, anchorsBeforeRailLayout, 'layout updates while focus is in TVRail must never re-anchor Home');
    await publishDoc(reordered);
    assert.deepEqual(latest.rows.map((r: any) => r.id), ['recently_added', 'popular', 'recently_released'], 'rail visit over visible Home keeps row order stable');
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    await host.unmount();
  }
});

test('Wave 4 Final Android TV P1-2: FocusRegion does not target an empty TVFocusGuideView when lower shelf has declared order with unattached cards', async () => {
  const {mod, contexts} = await loadFocusRegion('android');
  const registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  contexts[1]!.current = 'popular';

  registry.configure({id: 'popular', orientation: 'horizontal', order: ['p1'], edges: {left: 'rail', down: 'recently_released'}});
  registry.configure({id: 'recently_released', orientation: 'horizontal', order: ['r1', 'r2'], edges: {left: 'rail', up: 'popular'}});
  registry.attachRegion('rail', {nativeTag: 100, requestTVFocus() {}} as Host);
  // Recently Released guide host mounted BEFORE its cards attach!
  registry.attachRegion('recently_released', {nativeTag: 200, requestTVFocus() {}} as Host);

  const popularCard: Host = {nativeTag: 101, requestTVFocus() {}};
  const releasedCard: Host = {nativeTag: 201, requestTVFocus() {}};
  let bound: any;
  const driver = createFabricHookHost(() => {
    bound = mod.useFocusTarget({focusId: 'p1'});
  });
  await driver.mount();
  try {
    bound.ref(popularCard);
    await driver.flush();
    // Must self-clamp (101) instead of aiming at the empty TVFocusGuideView (200) which would fail requestFocus and leak to TVRail!
    assert.equal(bound.nextFocusDown, 101, 'must self-clamp rather than targeting an empty lower shelf TVFocusGuideView');

    // Once Recently Released card 0 attaches, nextFocusDown immediately targets the real card handle (201).
    await act(() => { registry.attach({regionId: 'recently_released', childId: 'r1'}, releasedCard); });
    assert.equal(bound.nextFocusDown, 201, 'nextFocusDown must target Recently Released card handle as soon as it attaches');
  } finally {
    await driver.unmount();
  }
});

test('Wave 4 Final Android TV P1-3: enabling parent watch-controls immediately refreshes watch-toggle nextFocusUp to watch-seek on frame 0', async () => {
  const {mod, contexts} = await loadFocusRegion('android');
  const registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  contexts[1]!.current = 'watch-transport';

  // Start hidden (controlsEnabled = false).
  registry.configure({id: 'watch-controls', entryRegion: 'watch-transport', enabled: false});
  registry.configure({id: 'watch-seek-region', parent: 'watch-controls', entry: 'watch-seek', order: ['watch-seek'], edges: {down: 'watch-transport'}, enabled: false});
  registry.configure({id: 'watch-transport', parent: 'watch-controls', orientation: 'horizontal', order: ['watch-toggle'], entry: 'watch-toggle', edges: {up: 'watch-seek-region'}, enabled: false});

  const seekHost: Host = {nativeTag: 401, requestTVFocus() {}};
  const toggleHost: Host = {nativeTag: 402, requestTVFocus() {}};
  registry.attach({regionId: 'watch-seek-region', childId: 'watch-seek'}, seekHost);

  let bound: any;
  const driver = createFabricHookHost(() => {
    bound = mod.useFocusTarget({focusId: 'watch-toggle'});
  });
  await driver.mount();
  try {
    bound.ref(toggleHost);
    await driver.flush();

    // Simulate React commit order when controls reveal: children configure enabled=true BEFORE parent watch-controls!
    await act(() => {
      registry.configure({id: 'watch-seek-region', parent: 'watch-controls', entry: 'watch-seek', order: ['watch-seek'], edges: {down: 'watch-transport'}, enabled: true});
      registry.configure({id: 'watch-transport', parent: 'watch-controls', orientation: 'horizontal', order: ['watch-toggle'], entry: 'watch-toggle', edges: {up: 'watch-seek-region'}, enabled: true});
      // Now parent watch-controls enables last — must emit descendants so watch-toggle resolves nextFocusUp = 401 immediately!
      registry.configure({id: 'watch-controls', entryRegion: 'watch-transport', enabled: true});
    });

    assert.equal(bound.nextFocusUp, 401, 'watch-toggle nextFocusUp must resolve to watch-seek (401) immediately with 0s delay when watch-controls enables');
  } finally {
    await driver.unmount();
  }
});

test('Wave 4 Final Android TV P1-3: OK on TV watch-seek while playing (no scrub preview) toggles pause cleanly and keeps watch-seek focusableWhenDisabled', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const shared = (value: unknown) => ({value});
  const {NativeWatchTimeline} = await screenModule(new URL('../src-next/kit/player/WatchTimeline.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {OS: 'android', isTV: true}, Text: 'Text', View: 'View'},
    'react-native-gesture-handler': {
      Gesture: {Pan: () => ({enabled() { return this; }, minDistance() { return this; }, onBegin() { return this; }, onUpdate() { return this; }, onEnd() { return this; }, onFinalize() { return this; }})},
      GestureDetector: 'GestureDetector',
    },
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      runOnJS: (fn: unknown) => fn,
      useAnimatedStyle: () => ({}),
      useSharedValue: shared,
      withTiming: (value: unknown) => value,
    },
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/player-core/src': {sameFence: (a: any, b: any) => a === b},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: (s: number) => `${Math.floor(s)}`},
    '../controls': {Focusable: 'Focusable'},
    '../navigation/back': {registerBack: () => () => {}},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({transforms: true, reduce: false, timing: () => ({})})},
    '../../platform/tv-keys': {useTVKeyEvent() {}},
    '../../platform/tv-seek-repeat': {createTVSeekRepeat: () => ({step() {}, stop() {}, release() {}, reset() {}})},
    '../../platform/siri-remote': {touchScrub: () => undefined, useSiriRemoteTouch() {}},
    './TrickplayStrip': {NativeScrubPreview: 'NativeScrubPreview', NativeTrickplayStrip: 'NativeTrickplayStrip', scrubCardCentre: () => 0},
  });

  const fence = playbackFence({
    kind: 'queue',
    playback: {scope: {serverId: 's1', accountId: 'a1', profileId: 'p1', controllerId: 'c1', controllerEpoch: 'e1', commandLaneId: 'l1', authority: 'local'}, run: 1},
    sessionId: 's1', itemId: 'm1', sourceId: 'src1', entryId: 'e1', generation: 1,
  });
  const controls = new NativeWatchControls(true);
  const calls: string[] = [];
  const source: any = {
    fence, retired: false,
    dock: {local: {fence, expanded: true}},
    capabilities: {play: true, pause: true, seek: false}, // Transient seek=false during buffering/reload!
    playback: {phase: 'buffering', intent: 'playing', positionSeconds: 45, duration: 3600},
  };
  const playback: any = {
    getSnapshot: () => source,
    seek: async (_f: unknown, pos: number) => { calls.push(`seek:${pos}`); },
    toggle: async () => { calls.push('toggle'); },
  };
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = NativeWatchTimeline({
      source, controls, playback, compact: false, enabled: true, tv: true, focused: true,
      reportError: assert.fail, skipBackSeconds: 10, skipForwardSeconds: 30,
    });
  });
  await host.mount();
  try {
    const focusable = descendants(tree).find(node => node.type === 'Focusable' && node.props.focusId === 'watch-seek');
    assert.ok(focusable, 'watch-seek Focusable must render');
    assert.equal(focusable.props.focusableWhenDisabled, true, 'watch-seek must stay focusableWhenDisabled during transient seek=false');
    // Pressing OK while playing without an active scrub preview toggles pause instead of calling seek(45).
    focusable.props.onPress();
    assert.deepEqual(calls, ['toggle'], 'OK on focused scrubber without scrub preview must toggle play/pause cleanly');
  } finally {
    await host.unmount();
    controls.dispose();
  }
});

test('Wave 4 Final Android TV P1-3: closing Quality panel confirms focus restoration on next rAF when synchronous focus dropped onto watch-surface', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const registry = registryModule.createFocusRegistry();
  const focusCalls: string[] = [];
  let dropSyncFocus = true;
  const qualityHost = {
    requestTVFocus() {
      focusCalls.push('watch-option-quality');
      if (!dropSyncFocus) registry.didFocus({regionId: 'watch-transport', childId: 'watch-option-quality'});
    },
  };
  const surfaceHost = {requestTVFocus() { focusCalls.push('watch-picture'); }};
  registry.configure({id: 'watch-transport', order: ['watch-toggle', 'watch-option-quality'], enabled: true});
  registry.configure({id: 'watch-surface', order: ['watch-picture'], enabled: false});
  registry.attach({regionId: 'watch-transport', childId: 'watch-option-quality'}, qualityHost);
  registry.attach({regionId: 'watch-surface', childId: 'watch-picture'}, surfaceHost);

  const pendingFrames: FrameRequestCallback[] = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { pendingFrames.push(cb); return pendingFrames.length; }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

  const idleLiveGuide = {busy: false};
  const idleLiveActions = {busy: false};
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
    '../../../platform/tv-keys': {useTVKeyEvent() {}},
    '../../../platform/tv-play-pause': {admitTVPlayPause: () => true, tvPlayPauseTogglesPlayback: () => false},
    '../../../platform/tv-play-pause-owner': {useTVPlayPauseOwner: () => () => true},
    '../../../screens/watch/controls': {NativeWatchControls},
    '../../../screens/watch/landing-store': {createLandingStore: () => ({subscribe: () => () => {}, get: () => undefined, set() {}})},
    '../../../screens/watch/live-guide': {emptyLiveGuide: () => idleLiveGuide, noLiveGuideSubscription: () => () => {}},
    '../../../screens/watch/live-actions': {emptyLiveActions: () => idleLiveActions, noLiveActionsSubscription: () => () => {}},
    '../../../screens/watch/useSkipPromptMotion': {useSkipPromptMotion: () => ({positionStyle: {}})},
  });

  const fence = playbackFence({
    kind: 'queue',
    playback: {scope: {serverId: 's1', accountId: 'a1', profileId: 'p1', controllerId: 'c1', controllerEpoch: 'e1', commandLaneId: 'l1', authority: 'local'}, run: 1},
    sessionId: 's1', itemId: 'm1', sourceId: 'src1', entryId: 'e1', generation: 1,
  });
  const controls = new NativeWatchControls(true);
  const source: any = {
    fence, retired: false, subject: {item: {kind: 'movie', title: 'Timecode'}},
    dock: {local: {fence, expanded: true}}, queue: {},
    capabilities: {play: true, pause: true, seek: true, subtitleTrack: true, audioTrack: true},
    playback: {phase: 'ready', intent: 'playing', positionSeconds: 10, duration: 180},
  };
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  controls.reveal(fence);

  const host = createFabricHookHost(() => {
    useWatchChrome({
      source, controls, playback: {getSnapshot: () => source} as any, text: {locale: 'en-US', t: defaultI18n.t} as any,
      quality: '720p', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30,
      onMinimize() {}, onPanel() {}, reportError: assert.fail,
    });
  });
  try {
    await act(() => host.mount());
    registry.didFocus({regionId: 'watch-transport', childId: 'watch-option-quality'});
    await act(() => { controls.open('quality', fence, registry.capture()); });
    await act(() => { controls.closePanel(fence); });
    const rev = controls.getSnapshot().panelExitRevision!;

    // Simulate Android dropping synchronous focus during panelExited and leaving focus on watch-surface!
    focusCalls.length = 0;
    pendingFrames.length = 0;
    registry.didFocus({regionId: 'watch-surface', childId: 'watch-picture'});
    await act(() => { controls.panelExited(fence, rev); });
    assert.equal(focusCalls.includes('watch-option-quality'), true, 'synchronous return focus was requested');

    // Now simulate next animation frame where TVFocusGuideView is unblocked — rAF retry reclaims focus cleanly!
    dropSyncFocus = false;
    const beforeRaf = focusCalls.length;
    await act(() => {
      for (const cb of pendingFrames.splice(0)) cb(16);
    });
    assert.ok(focusCalls.length > beforeRaf, 'rAF confirmation retry re-requested focus when focus stayed on watch-surface');
    assert.equal(registry.capture()?.regionId, 'watch-transport', 'focus landed back on watch-transport, not watch-picture');
    assert.equal(registry.capture()?.childId, 'watch-option-quality');
  } finally {
    await host.unmount();
    controls.dispose();
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
  }
});
