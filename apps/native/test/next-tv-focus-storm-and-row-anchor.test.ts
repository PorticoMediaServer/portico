// @fabric-react
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {compileFunction} from 'node:vm';
import {createRequire} from 'node:module';
import * as React from 'react';
import {frameSpec, heroSpec, homeRowsSpec} from '@portico/design';
import {defaultI18n} from '../../../packages/i18n/src';
import {createTheme, textLines} from '../src-next/kit/theme';
import {cardCaptionHeight} from '../src-next/kit/cards/caption-metrics';
import {createFocusRegistry} from '../src-next/kit/focus/registry';
import * as hostRefModule from '../src-next/kit/focus/useHostRef';
import * as registryModule from '../src-next/kit/focus/registry';
import * as layoutModel from '../src-next/kit/layout/model';
import {NativeTitleEpisodeDetails, TV_EPISODE_FOCUS_DEBOUNCE_MS} from '../src-next/screens/watch/title-episode';
import {createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {hooks, screenModule} from './helpers/screen-harness.mjs';

const descendants = (node: any): any[] => Array.isArray(node)
  ? node.flatMap(descendants)
  : node?.props ? [node, ...descendants(node.props.children)] : [];

const require = createRequire(import.meta.url);
async function babelModule(file: URL, modules: Record<string, any>) {
  const {code} = require('@babel/core').transformSync(await readFile(file, 'utf8'), {filename: file.pathname, configFile: false, babelrc: false,
    presets: [require.resolve('@react-native/babel-preset')], plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')]});
  const module = {exports: {}};
  compileFunction(code, ['require', 'exports', 'module'], {filename: file.pathname})((name: string) => name in modules ? {__esModule: true, ...modules[name]} : require(name), module.exports, module);
  return module.exports as any;
}

const flatStyle = (value: unknown): Record<string, any> => Array.isArray(value)
  ? Object.assign({}, ...value.map(flatStyle))
  : value && typeof value === 'object' ? value as Record<string, any> : {};

test('intra-row Left/Right D-pad moves notify 0 adjacent-row cards while preserving Up/Down vertical focus memory', () => {
  const registry = createFocusRegistry();
  const railHost = {requestTVFocus() {}};
  const railItem = {requestTVFocus() {}};
  registry.configure({id: 'rail', orientation: 'vertical', order: ['home'], edges: {right: 'row-1'}});
  registry.attachRegion('rail', railHost);
  registry.attach({regionId: 'rail', childId: 'home'}, railItem);

  const rowIds = ['row-0', 'row-1', 'row-2'] as const;
  const cardIds = Array.from({length: 8}, (_, index) => `card-${index}`);
  const notifications = new Map<string, number>();
  const releases: (() => void)[] = [];

  for (let rowIndex = 0; rowIndex < rowIds.length; rowIndex++) {
    const id = rowIds[rowIndex]!;
    const edges = {
      left: 'rail',
      ...(rowIndex > 0 ? {up: rowIds[rowIndex - 1]} : {}),
      ...(rowIndex < rowIds.length - 1 ? {down: rowIds[rowIndex + 1]} : {}),
    };
    registry.configure({id, orientation: 'horizontal', order: cardIds, entry: cardIds[0], edges});
    registry.attachRegion(id, {requestTVFocus() {}});
    for (const childId of cardIds) {
      registry.attach({regionId: id, childId}, {requestTVFocus() {}});
    }
  }

  for (let rowIndex = 0; rowIndex < rowIds.length; rowIndex++) {
    const id = rowIds[rowIndex]!;
    const edgeList = [
      'rail',
      ...(rowIndex > 0 ? [rowIds[rowIndex - 1]!] : []),
      ...(rowIndex < rowIds.length - 1 ? [rowIds[rowIndex + 1]!] : []),
    ];
    for (const childId of cardIds) {
      const key = `${id}/${childId}`;
      notifications.set(key, 0);
      releases.push(registry.subscribeTarget(id, edgeList, () => {
        notifications.set(key, (notifications.get(key) ?? 0) + 1);
      }, childId, true));
    }
  }

  // Initial focus in Row 1, Card 0.
  registry.didFocus({regionId: 'row-1', childId: 'card-0'});
  for (const key of notifications.keys()) notifications.set(key, 0);

  // Move Right across all 8 cards in Row 1 -> ZERO adjacent-row (Row 0, Row 2) or sibling cards notified!
  for (let index = 1; index < cardIds.length; index++) {
    registry.didFocus({regionId: 'row-1', childId: cardIds[index]!});
  }
  const totalHorizontalNotifications = [...notifications.values()].reduce((sum, count) => sum + count, 0);
  assert.equal(totalHorizontalNotifications, 0, 'intra-row horizontal moves must notify 0 cards across Row 0, Row 1, and Row 2');
  assert.equal(registry.remembered('row-1'), 'card-7');

  // Move Down into Row 2, Card 0 -> ONLY Row 2 Card 0 refreshes its nextFocusUp to Row 1 Card 7!
  registry.didFocus({regionId: 'row-2', childId: 'card-0'});
  const notifiedAfterDown = [...notifications.entries()].filter(([, count]) => count > 0);
  assert.deepEqual(notifiedAfterDown, [['row-2/card-0', 1]], 'vertical entry refreshes ONLY the newly focused card');
  assert.equal(registry.entryTarget('row-1'), registry.child({regionId: 'row-1', childId: 'card-7'}), 'Row 1 vertical focus memory stays exact');

  // Move Right in Row 2 to Card 1 -> ONLY Card 1 refreshes once (because Row 1 changed since Card 1 mounted).
  for (const key of notifications.keys()) notifications.set(key, 0);
  registry.didFocus({regionId: 'row-2', childId: 'card-1'});
  assert.deepEqual([...notifications.entries()].filter(([, count]) => count > 0), [['row-2/card-1', 1]]);

  // Move back Left in Row 2 to Card 0 -> Card 0 already saw Row 1's latest entry -> 0 notifications!
  for (const key of notifications.keys()) notifications.set(key, 0);
  registry.didFocus({regionId: 'row-2', childId: 'card-0'});
  assert.equal([...notifications.values()].reduce((sum, count) => sum + count, 0), 0, 'returning to an already-fresh card notifies 0 targets');

  // Structural attach of a non-entry card (card-8) in Row 1 notifies 0 adjacent-row cards!
  for (const key of notifications.keys()) notifications.set(key, 0);
  registry.attach({regionId: 'row-1', childId: 'card-8'}, {requestTVFocus() {}});
  const adjacentOnNonEntryAttach = [...notifications.entries()].filter(([key, count]) => !key.startsWith('row-1/') && count > 0);
  assert.deepEqual(adjacentOnNonEntryAttach, [], 'attaching a non-entry card does not wake adjacent rows');

  for (const release of releases) release();
});

test('FocusRegion on Kepler defers intra-row setDestinations while a memory row owns focus and pushes once on leave', async () => {
  const contexts: {current: unknown}[] = [];
  const controlledReact = {...React, default: React,
    createContext: (current: unknown) => {const context = {current}; contexts.push(context); return context;},
    useContext: (context: {current: unknown}) => context.current,
  };
  const mod = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react: controlledReact,
    'react-native': {Platform: {OS: 'kepler', isTV: true}, findNodeHandle: (host: {nativeTag: number}) => host.nativeTag, TVFocusGuideView: 'TVFocusGuideView', View: 'View'},
    '../theme': {useTheme: () => ({isTV: true})}, './registry': registryModule, './CoveredLayer': {useLayerCovered: () => false}, './useHostRef': hostRefModule,
  });
  const registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;
  const first = {nativeTag: 101, requestTVFocus() {}}, second = {nativeTag: 102, requestTVFocus() {}}, third = {nativeTag: 201, requestTVFocus() {}};
  registry.attach({regionId: 'row-1', childId: 'a'}, first);
  registry.attach({regionId: 'row-1', childId: 'b'}, second);
  registry.attach({regionId: 'row-2', childId: 'c'}, third);

  let outer: any, native: any;
  const sent: number[][] = [];
  const root = createFabricHookHost(() => {outer = mod.FocusRegion.render({id: 'row-1', order: ['a', 'b'], children: null}, null);});
  await root.mount();
  const host = createFabricHookHost(() => {native = outer.type.render(outer.props, null);});
  await host.mount();
  const guide = {nativeTag: 900, requestTVFocus() {}, setDestinations: (handles: number[]) => sent.push(handles)};
  try {
    native.props.ref(guide);
    await host.flush();
    assert.deepEqual(sent, [[101]], 'initial unfocused guide sends entry handle');

    // Focus enters row-1 and moves right a -> b: zero setDestinations spam while focused!
    registry.didFocus({regionId: 'row-1', childId: 'a'});
    await host.flush();
    registry.didFocus({regionId: 'row-1', childId: 'b'});
    await host.flush();
    assert.deepEqual(sent, [[101]], 'Kepler memory row skips setDestinations while owning focus');

    // Focus leaves row-1 for row-2 -> remembered leaf [102] is sent once!
    registry.didFocus({regionId: 'row-2', childId: 'c'});
    await host.flush();
    assert.deepEqual(sent, [[101], [102]], 'leaving row-1 pushes remembered leaf once');
  } finally {
    native.props.ref(null);
    await host.unmount();
    await root.unmount();
  }
});

test('assembly.tsx reconcileWindows fast-path triggers 0 redundant registrations on TV intra-row focus moves', async () => {
  const row = {
    id: 'recent', title: 'Recently Added', kind: 'recent' as const, artworkShape: 'poster' as const,
    entries: Array.from({length: 6}, (_, index) => ({
      id: `item-${index}`, libraryId: 'films', kind: 'movie' as const, title: `Movie ${index}`,
    })),
    start: 0, endpoint: '', privacySensitivity: '', policyState: '', priority: 0,
    required: false, hideable: true, reorderable: true, critical: false, cursorCapable: false,
    total: 6, limit: 20, hasMore: false, nextCursor: '',
  };
  const doc = {rows: [row], spotlight: [], serverId: 'srv', viewerFence: 'vf'};
  let registerWindowCalls = 0;
  let selectionIdentityCalls = 0;

  class StubSelectionController {
    getSnapshot() {return {context: {scope: 's'}, selection: {active: false, summary: {}}, menu: undefined, rating: undefined, deletion: undefined, editor: undefined, mixedEdit: undefined, picker: undefined, action: {}}; }
    subscribe() {return () => {};}
    registerWindow() {registerWindowCalls++; return {ok: true as const, unregister: () => {}};}
    registerSpotlight() {return {ok: true as const, unregister: () => {}};}
    key(identity: {id: string}) {return identity.id;}
    clear() {}
    setContext() {}
    dispose() {}
  }

  const {createNativeShellBindings} = await screenModule(new URL('../src-next/shell/assembly.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {OS: 'kepler', isTV: true}, View: 'View'},
    '../../../../packages/i18n/src': {defaultI18n},
    '../../../../packages/client-core/src/home-selection/index': {HomeSelectionController: StubSelectionController, homeSelectionContext: () => ({scope: 's'})},
    '../../../../packages/client-core/src/home-selection': {
      homeChannelSelection: () => null,
      homeCollectionSelection: () => null,
      homeEntryCapabilities: () => ({playable: false}),
      homeEntrySelection: (entry: {id: string}) => {selectionIdentityCalls++; return {id: entry.id};},
    },
    '../../../../packages/client-core/src/library-management': {LibraryManagementService: class {}},
    '../../../../packages/client-core/src/profile-management': {effectiveServerRole: () => 'member'},
    '../../../../packages/client-core/src/presentation/home-spotlight': {homeSpotlightModels: () => []},
    './tv-receiver': {useTVReceiver: () => null},
    '../kit/player/ReceiverApproval': {ReceiverApproval: 'ReceiverApproval'},
    '../kit/focus/CoveredLayer': {CoveredLayer: 'CoveredLayer'},
    '../kit/shell/Layer': {Layer: 'Layer'},
    './listening-playlist': {createNativeListeningPlaylist: () => ({dispose() {}})},
    './listening-queue-policy': {createNativeListeningQueuePolicy: () => ({dispose() {}})},
    './listening-song-detail': {createNativeListeningSongDetail: () => ({dispose() {}})},
    '../kit/home/HomeEmpty': {NativeHomeEmpty: 'NativeHomeEmpty'},
    '../platform/haptics': {selectionHaptic: async () => {}},
    '../platform/ArtworkPipeline': {beginArtworkScreen() {}},
    '../platform/home-action-diagnostics': {homeActionDiagnostics: {action() {}, error() {}, libraryMenu() {}}},
    '../screens/native-screen-services': {nativeScreenServices: () => ({reportError() {}, notice() {}, requestId: async () => 'req'}), NativeScreenFeedbackHost: 'Host'},
    '../kit/shell': {OwnerTag: 'OwnerTag'},
    './HomeSelectionBars': {HomeSelectionBars: 'Bars'},
    './HomeSelectionOverlays': {HomeSelectionOverlays: 'Overlays'},
    './account': {nativeAccountMenu: () => ({actions: []}), nativeAccountOpenTransition: () => undefined, nativeMenuRouteAvailable: () => false},
    './owner-activity': {createNativeOwnerActivity: () => ({dispose() {}})},
    './library-scan': {libraryScanReadiness: () => ({ok: false, code: 'no'})},
    '../pages/touch/downloads/DownloadSheet': {NativeDownloadSheet: 'Sheet'},
    '../screens/downloads/request': {askNativeSelectionDownload() {}},
    '../platform/offline-downloads': {offlineDownloads: {getSnapshot: () => ({supported: false})}},
    './selection-display': {selectedItemsLabel: () => ''},
    './selection-scope': {nativeHomeSelectionScope: () => ({serverId: 'srv', authority: 'local', accountId: 'acc', profileId: 'prof'})},
    './routes': {homeSeeAllRoute: () => ({}), nativeEntryRoute: () => ({}), nativeEntryRouteSupported: () => true, nativeRailDestination: () => 'home'},
    './route-registry': {nativeShellRoutes: {bind: () => ({render: () => null, renderRetained: () => [], renderOverlays: () => [], renderWatch: () => null, prepare() {}, back: () => false, scrollToTop() {}, dispose() {}}), subscribe: () => () => {}}},
    './model': {sameAuthority: () => true, nativeServerHost: () => 'localhost'},
    './music-discover-navigation': {createNativeMusicDiscoverNavigation: () => ({open() {}, render: () => null, dispose() {}})},
    '../screens/home/model': {homePlayTarget: () => undefined},
    './home-windows': await import('../src-next/shell/home-windows.ts'),
    '../screens/read/platform': {isReadingLibraryKind: () => false},
    '../screens/read/reading-books-open': {openNativeReadingBookEntry: async () => false},
    '../screens/home/entry-lifetime': {nativeDispatchedPlayLifetime: () => ({lifetime: {}, dispose() {}}), nativeHomeEntryLifetime: () => ({lifetime: {}, dispose() {}}), reportDispatchedPlayFailure() {}},
    '../screens/destinations/music/mixes': {createNativeMusicMixes: () => ({subscribe: () => () => {}, getSnapshot: () => ({phase: 'idle', rows: []}), dispose() {}})},
    '../kit/navigation/back': {registerBack: () => () => {}},
    './freshness': {viewerQueriesFor: () => ({})},
  });

  const bindings = createNativeShellBindings({
    home: {subscribe: () => () => {}, getSnapshot: () => ({document: doc, phase: 'ready'})},
    session: () => ({viewer: {authority: 'local', accountId: 'acc', profileId: 'prof'}}),
    authority: () => ({serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: '1', viewerFence: 'vf'}),
    current: () => true,
    navigation: {subscribe: () => () => {}, getSnapshot: () => ({route: {kind: 'shell', destination: {kind: 'home'}}, destination: {kind: 'home'}, revision: 1, authority: {}})},
    api: {baseUrl: 'http://localhost', onOutboxDropped: () => () => {}, getOutbox: () => undefined},
    events: {},
    playback: {selectionPlayback: () => ({}), getSnapshot: () => ({dock: {}})},
    account: {},
    libraries: () => [],
    serverName: 'Test',
  } as any);

  const physicalIds = row.entries.map(entry => entry.id);
  const visibleIds = ['item-0', 'item-1', 'item-2', 'item-3'];
  try {
    bindings.setHomeWindow(row as any, 0, 0, 3, true, physicalIds, ['item-0'], visibleIds);
    assert.ok(registerWindowCalls > 0, 'initial window registers visible items');
    const afterInitialRegisters = registerWindowCalls;
    const afterInitialSelections = selectionIdentityCalls;

    // Simulate intra-row D-pad Right moves (item-0 -> item-1 -> item-2 -> item-3):
    // retainedIds changes, but planned ID set is unchanged -> 0 re-registrations and 0 scans!
    for (const retained of ['item-1', 'item-2', 'item-3']) {
      bindings.setHomeWindow(row as any, 0, 0, 3, true, physicalIds, [retained], visibleIds);
    }
    assert.equal(registerWindowCalls, afterInitialRegisters, '0 redundant registerWindow calls on horizontal moves');
    assert.equal(selectionIdentityCalls, afterInitialSelections, '0 redundant row scans/selection-identity rebuilds on horizontal moves');
  } finally {
    bindings.dispose();
  }
});

test('Home & Discover ignore horizontal Left/Right moves for vertical anchorRow/anchorShelf, re-anchor on contentHeight expansion, and Discover uses 680px default viewport', async () => {
  const frames: FrameRequestCallback[] = [];
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = callback => {frames.push(callback); return frames.length;};
  const flushFrames = () => {while (frames.length) frames.shift()!(0);};
  try {
    // 1. TV Home (useTVHome)
    const homeHooks = hooks();
    const homeRegistry = createFocusRegistry();
    const homeAnchors: number[][] = [];
    const {useTVHome} = await screenModule(new URL('../src-next/pages/shared/home/useTVHome.ts', import.meta.url), {
      react: {...homeHooks.react, useLayoutEffect: homeHooks.react.useEffect},
      'react-native': {AppState: {currentState: 'active', addEventListener: () => ({remove() {}})}},
      'react-native-reanimated': {runOnJS: (fn: unknown) => fn, useAnimatedScrollHandler: (fn: unknown) => fn, useSharedValue: (v: unknown) => ({value: v})},
      '@portico/design': {frameSpec},
      '../../../../../../packages/i18n/src': {defaultI18n},
      '../../../../../../packages/client-core/src/presentation/home-spotlight': {
        homeRowPresentation: (row: any) => ({title: {fallback: row.title}, subtitle: undefined, cards: row.entries.map((entry: any) => ({entry}))}),
        homeSpotlightModels: () => [],
      },
      '../../../../../../packages/client-core/src/presentation/server-text': {serverTextLabel: (_l: unknown, text: any) => text?.fallback ?? ''},
      '../../../kit/focus': {useFocusRegistry: () => homeRegistry},
      '../../../kit/focus/initial-entry': {createInitialRegionEntry: () => ({request: () => 'done', finish() {}, stop() {}})},
      '../../../kit/home': {homeRowMetrics: () => ({itemWidth: 214, itemHeight: 433, captionHeight: 112, estimate: 490, gap: 44}), tvFocusHeroCandidate: (entry: any) => ({id: entry.id, title: entry.title, entry})},
      '../../../kit/layout/FocusAnchor': {
        useFocusAnchor: () => ({
          scrollRef: {}, scrollStyle: {}, offset: {value: 0}, repeating: false, onScroll: () => {}, stop: () => {},
          anchor: (...args: number[]) => homeAnchors.push(args),
          move: () => {},
        }),
      },
      '../../../kit/layout': {tvFocusHeroSpec: {home: {height: 376}, discover: {height: 272}, rowsTopBleed: 24, rowsBottomClear: 240}},
      '../../../kit/states': {skeletonTiming: {delayMs: 300, slowMs: 1200}},
      '../../../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
      '../../../kit/useMotion': {useMotion: () => ({lite: false})},
      '../../../shell/home-read-log': {noteHomeRead() {}},
      '../../../shell/boot-timing': {logBootMilestone() {}},
      '../../../shell/model': {sameAuthority: () => true},
      '../../../shell/home-paging': {NativeHomePaging: class {subscribe() {return () => {};} getSnapshot() {return 0;} activate() {return () => {};} present(r: any) {return r;} state() {return undefined;}}},
      '../../../shell/tv-focus': await import('../src-next/shell/tv-focus.ts'),
      '../../../screens/destinations/useTVPageBack': {useTVPageBack() {}},
      '../../../screens/home/home-start': {homeMixesFocusRow: 'mixes', homeSpotlightFocusActions: () => ({offers: {}, order: []}), homeStartModel: () => ({actionless: false}), resolveTVHomeStart: () => ({kind: 'ready'})},
      '../../../screens/home/home-window': await import('../src-next/screens/home/home-window.ts'),
      '../../../screens/home/live-expiry': {liveRereadPlan: () => undefined},
      '../../../screens/home/model': {authorizedHome: (d: any) => d, homePlayTarget: () => undefined, homeRowHasContent: () => true, pageAtVisibleEnd: () => false, platformRows: (d: any) => d.rows},
      '../../../screens/home/tv-presentation': {tvHomeRows: (_b: any, incoming: any) => incoming},
      '../../../screens/home/useTvHomeRecovery': {useTvHomeRecovery: () => ({visible: false})},
    });

    const authority = {serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: '1', viewerFence: 'vf'};
    const row0 = {id: 'row-0', title: 'Row 0', kind: 'recent', artworkShape: 'poster', entries: [{id: 'e1', title: 'One'}, {id: 'e2', title: 'Two'}, {id: 'e3', title: 'Three'}]};
    const row1 = {id: 'row-1', title: 'Row 1', kind: 'recent', artworkShape: 'poster', entries: [{id: 'e4', title: 'Four'}, {id: 'e5', title: 'Five'}]};
    const runtime: any = {
      home: {subscribe: () => () => {}, getSnapshot: () => ({document: {rows: [row0, row1], spotlight: []}, phase: 'ready'}), demand() {}, load: async () => {}},
      getSnapshot: () => ({authority, libraries: [], selectionActive: false, librariesUnavailable: false}),
      subscribe: () => () => {},
      text: defaultI18n,
      artwork: () => undefined,
      reportError() {},
      actions: {customize() {}, seeAll() {}},
      setHomeWindow() {},
    };
    const home = homeHooks.render(() => useTVHome({runtime, authority, active: true}));
    const m0 = home.rowModel(0), m1 = home.rowModel(1);
    m0.onLayout({nativeEvent: {layout: {y: 0, height: 490}}} as any);
    m1.onLayout({nativeEvent: {layout: {y: 534, height: 490}}} as any);

    // Focus Row 1 Card 0 -> anchors ONCE.
    m1.onCardFocus({entry: row1.entries[0]!} as any);
    flushFrames();
    assert.equal(homeAnchors.length, 1, 'initial vertical row focus anchors once');

    // Horizontal Right to Row 1 Card 1 -> 0 additional vertical anchors!
    m1.onCardFocus({entry: row1.entries[1]!} as any);
    flushFrames();
    assert.equal(homeAnchors.length, 1, 'horizontal move within the same Home row must NOT re-invoke vertical anchorRow');

    // Content height expands (progressive rows / deferred rows mounting) -> cleanly re-anchors with updated extent!
    home.scroll.onContentHeight(2400);
    assert.equal(homeAnchors.length, 2, 'contentHeight expansion re-anchors the focused Home row');
    assert.equal(homeAnchors[1]![3], 2400, 're-anchor uses the new expanded contentHeight');

    // 2. TV Library Discover (useTVLibrary)
    const libHooks = hooks();
    const libRegistry = createFocusRegistry();
    const discoverAnchors: number[][] = [];
    const {useTVLibrary} = await screenModule(new URL('../src-next/pages/shared/library/useLibrary.ts', import.meta.url), {
      react: {...libHooks.react, useLayoutEffect: libHooks.react.useEffect},
      'react-native': {},
      '@portico/design': {heroSpec},
      '../../../../../../packages/i18n/src': {defaultI18n},
      '../../../../../../packages/client-core/src/presentation/card-shape': await import('../../../packages/client-core/src/presentation/card-shape.ts'),
      '../../../../../../packages/client-core/src/presentation/kit-model': {},
      '../../../../../../packages/client-core/src/presentation/library-tabs': await import('../../../packages/client-core/src/presentation/library-tabs.ts'),
      '../../../../../../packages/client-core/src/presentation/server-text': await import('../../../packages/client-core/src/presentation/server-text.ts'),
      '../../../../../../packages/client-core/src/library-summary': await import('../../../packages/client-core/src/library-summary.ts'),
      '../../../screens/share/share-actions': {shareLinkActions: () => []},
      '../../../screens/library/model': {nativeLibraryCanSave: () => false, nativeLibraryEntryKey: (entry: any) => entry.id},
      '../../../screens/library/applied-filters': {libraryAppliedFilters: () => []},
      '../../../screens/library/jump': {libraryAlphabetRail: () => false},
      '../../../screens/destinations/focus': await import('../src-next/screens/destinations/focus.ts'),
      '../../../screens/destinations/useTVPageBack': {useTVPageBack() {}},
      '../../../kit/focus/useDestinationEntryFocus': {useDestinationEntryFocus() {}},
      '../../../kit/focus': {useFocusRegistry: () => libRegistry},
      '../../../kit/home/tv-focus-candidate': await import('../src-next/kit/home/tv-focus-candidate.ts'),
      '../../../kit/layout': {
        tvFocusHeroSpec: {home: {height: 376}, discover: {height: 272}, rowsTopBleed: 24, rowsBottomClear: 240},
        useFocusAnchor: () => ({
          scrollRef: {}, scrollStyle: {}, offset: {value: 0}, repeating: false, onScroll: () => {}, stop: () => {},
          anchor: (...args: number[]) => discoverAnchors.push(args),
          move: () => {},
        }),
      },
      '../../../kit/states/usePullRefresh': {usePullRefresh: () => ({})},
      './useFirstScanning': {useFirstScanning: () => false},
    });

    const showA = {id: 's1', libraryId: 'tv-1', kind: 'show', title: 'Andor'};
    const showB = {id: 's2', libraryId: 'tv-1', kind: 'show', title: 'Severance'};
    const libState: any = {
      library: {id: 'tv-1', name: 'TV Shows', kind: 'tv'},
      tab: {id: 'discover', label: 'library.tab.discover', shows: 'rows'},
      phase: 'ready', predicates: [], queryRevision: 0,
      discover: {appended: [{id: 'popular', heading: {fallback: 'Popular'}, shape: 'poster', entries: [showA, showB]}]},
      memory: {firstVisibleIndex: 0, offset: 0},
    };
    const libView = libHooks.render(() => useTVLibrary({
      activation: {subscribe: () => () => {}, getSnapshot: () => ({visible: true, intent: 'enter', revision: 1})},
      destination: {subscribe: () => () => {}, getSnapshot: () => libState, load: async () => {}, nextDiscover: async () => {}, retry() {}, createFilters: () => ({dispose() {}})},
      directory: {subscribe: () => () => {}, getSnapshot: () => ({phase: 'ready', libraries: []}), load: async () => {}},
      runtime: {getSnapshot: () => ({authority}), text: defaultI18n, reportError() {}, onDestination() {}, ambient: () => undefined, libraryMenu: () => ({}), appearanceShowBackdrops: true},
      libraries: [{id: 'tv-1', name: 'TV Shows', kind: 'tv'}],
      actions: {}, labels: {}, owner: false, onSeeAll() {},
    } as any));
    libView.shelves[0]!.onLayout({nativeEvent: {layout: {y: 400, height: 393}}} as any);
    libView.shelves[0]!.onCardFocus(showA as any);
    flushFrames();
    assert.equal(discoverAnchors.length, 1);
    assert.equal(discoverAnchors[0]![2], 680, 'Discover initializes viewportHeight to 680px (not Home 704px)');

    // Horizontal Right to showB in same shelf -> 0 additional vertical anchor calls!
    libView.shelves[0]!.onCardFocus(showB as any);
    flushFrames();
    assert.equal(discoverAnchors.length, 1, 'horizontal move within the same Discover shelf must NOT re-invoke vertical anchorShelf');

    // Content height expands -> cleanly re-anchors!
    libView.discoverHero!.scroll!.onContentHeight!(2100);
    assert.equal(discoverAnchors.length, 2, 'Discover contentHeight expansion re-anchors focused shelf');
    assert.equal(discoverAnchors[1]![3], 2100);

    // Empty Collections tab uses collections copy instead of generic empty-library copy.
    const emptyCollectionsState: any = {
      library: {id: 'movies-1', name: 'Movies', kind: 'movie'},
      tab: {id: 'collections', label: 'library.tab.collections', shows: 'titles'},
      phase: 'ready', predicates: [], queryRevision: 0,
      unfilteredTotal: {total: 0},
      discover: {appended: []},
      memory: {firstVisibleIndex: 0, offset: 0},
    };
    const emptyHooks = hooks();
    const emptyView = emptyHooks.render(() => useTVLibrary({
      activation: {subscribe: () => () => {}, getSnapshot: () => ({visible: true, intent: 'enter', revision: 1})},
      destination: {subscribe: () => () => {}, getSnapshot: () => emptyCollectionsState, load: async () => {}, nextDiscover: async () => {}, retry() {}, createFilters: () => ({dispose() {}})},
      directory: {subscribe: () => () => {}, getSnapshot: () => ({phase: 'ready', libraries: []}), load: async () => {}},
      runtime: {getSnapshot: () => ({authority}), text: defaultI18n, reportError() {}, onDestination() {}, ambient: () => undefined, libraryMenu: () => ({}), appearanceShowBackdrops: true},
      libraries: [{id: 'movies-1', name: 'Movies', kind: 'movie'}],
      actions: {}, labels: {}, owner: false, onSeeAll() {},
    } as any));
    assert.equal(emptyView.emptyState?.title, defaultI18n.t('web.saved.empty.collections'));
    assert.equal(emptyView.emptyState?.body, defaultI18n.t('web.saved.empty.collectionsBody'));
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test('BrowseFrame disables native TV ScrollView scrollEnabled, sets pinnedBottom >= viewport (zero bottom clamp), and FocusAnchor self-corrects OS focus-scroll drift', async () => {
  const h = hooks();
  const theme = createTheme({isTV: true, width: 1920});
  const registry = createFocusRegistry();
  const {BrowseFrame} = await screenModule(new URL('../src-next/kit/frames/BrowseFrame.tsx', import.meta.url), {
    react: {...h.react, useLayoutEffect: h.react.useEffect},
    'react-native': {
      Platform: {OS: 'android', isTV: true},
      RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', TVFocusGuideView: 'TVFocusGuideView',
      Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080}),
    },
    'react-native-reanimated': {default: {ScrollView: 'AnimatedScrollView', View: 'AnimatedView'}},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})},
    '@portico/design': {frameSpec},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../focus': {FocusRegion: 'FocusRegion', StartFocusScope: ({children}: any) => children, TVLoadingFocusHold: 'TVLoadingFocusHold', useOptionalFocusRegistry: () => registry, useRegionOpen: () => false, TV_MINI_PLAYER_REGION: 'tv.mini-player'},
    '../browse': {FiltersDock: 'FiltersDock', FiltersOver: 'FiltersOver', FiltersPane: 'FiltersPane', LibraryExpandedHeader: 'LibraryExpandedHeader',
      LibraryHeader: 'LibraryHeader', LibraryMediumHeader: 'LibraryMediumHeader', StickyBrowseHeader: 'StickyBrowseHeader', libraryFiltersTabletPane: {}},
    '../controls': {Button: 'Button', Tabs: 'Tabs'},
    '../overlays': {BottomSheet: 'BottomSheet', SidePanel: 'SidePanel'},
    '../states/SkeletonBlock': {SkeletonBlock: 'SkeletonBlock'},
    '../theme': {useTheme: () => theme, textLines},
    './metrics': {FrameRhythm: {Provider: ({children}: any) => children}, useFrameMetrics: () => ({form: 'tv', width: 1920, gutter: 200, rightGutter: 96, headerGap: 28, titleTop: 64, rowSection: 44, rowHeadingGap: 22, bottomClear: 56})},
    './loading': {useFrameLoading: () => ({showSkeleton: false, arrivalStyle: {}})},
    './PageHeader': {PageHeader: 'PageHeader'},
    './PageStateFrame': {PageStateFrame: 'PageStateFrame'},
    '../layout/Hero': {HeroWordsTop: {Provider: ({children}: any) => children}},
    '../layout/TVFocusHero': {tvFocusHeroSpec: {home: {height: 376}, discover: {height: 272}, rowsTopBleed: 24, rowsBottomClear: 240}},
    '../layout/page-inset': {pageInsetElement: (_inset: number, node: unknown) => node, usePageInset: () => 0},
  });

  // Home pinned stage
  const renderPage = (props: any) => {
    const outer = h.render(() => BrowseFrame(props));
    const unwrapped = outer.type(outer.props);
    const pageNode = Array.isArray(unwrapped) ? unwrapped[0] : unwrapped;
    return h.render(() => pageNode.type(pageNode.props));
  };
  const homeTree = renderPage({
    testID: 'home-frame', hero: null, pinnedHero: React.createElement('TVFocusHero'),
    scroll: {testID: 'native-home', onScroll: () => {}}, children: React.createElement('Row'),
  });
  const homeScroller = descendants(homeTree).find(node => node.type === 'AnimatedScrollView');
  assert.equal(homeScroller.props.scrollEnabled, false, 'BrowseFrame disables native scrollEnabled on TV so OS focus-scroll never fights FocusAnchor');
  const homePaddingBottom = flatStyle(homeScroller.props.contentContainerStyle).paddingBottom;
  assert.ok(homePaddingBottom >= 704, `Home pinnedBottom (${homePaddingBottom}) must be >= 704px so even 104px Customize footer never clamps`);

  // Discover pinned stage (with header)
  const discoverHooks = hooks();
  const {BrowseFrame: DiscoverBrowseFrame} = await screenModule(new URL('../src-next/kit/frames/BrowseFrame.tsx', import.meta.url), {
    react: {...discoverHooks.react, useLayoutEffect: discoverHooks.react.useEffect},
    'react-native': {
      Platform: {OS: 'android', isTV: true},
      RefreshControl: 'RefreshControl', ScrollView: 'ScrollView', TVFocusGuideView: 'TVFocusGuideView',
      Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080}),
    },
    'react-native-reanimated': {default: {ScrollView: 'AnimatedScrollView', View: 'AnimatedView'}},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})},
    '@portico/design': {frameSpec},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../focus': {FocusRegion: 'FocusRegion', StartFocusScope: ({children}: any) => children, TVLoadingFocusHold: 'TVLoadingFocusHold', useOptionalFocusRegistry: () => registry, useRegionOpen: () => false, TV_MINI_PLAYER_REGION: 'tv.mini-player'},
    '../browse': {FiltersDock: 'FiltersDock', FiltersOver: 'FiltersOver', FiltersPane: 'FiltersPane', LibraryExpandedHeader: 'LibraryExpandedHeader',
      LibraryHeader: 'LibraryHeader', LibraryMediumHeader: 'LibraryMediumHeader', StickyBrowseHeader: 'StickyBrowseHeader', libraryFiltersTabletPane: {}},
    '../controls': {Button: 'Button', Tabs: 'Tabs'},
    '../overlays': {BottomSheet: 'BottomSheet', SidePanel: 'SidePanel'},
    '../states/SkeletonBlock': {SkeletonBlock: 'SkeletonBlock'},
    '../theme': {useTheme: () => theme, textLines},
    './metrics': {FrameRhythm: {Provider: ({children}: any) => children}, useFrameMetrics: () => ({form: 'tv', width: 1920, gutter: 200, rightGutter: 96, headerGap: 28, titleTop: 64, rowSection: 44, rowHeadingGap: 22, bottomClear: 56})},
    './loading': {useFrameLoading: () => ({showSkeleton: false, arrivalStyle: {}})},
    './PageHeader': {PageHeader: 'PageHeader'},
    './PageStateFrame': {PageStateFrame: 'PageStateFrame'},
    '../layout/Hero': {HeroWordsTop: {Provider: ({children}: any) => children}},
    '../layout/TVFocusHero': {tvFocusHeroSpec: {home: {height: 376}, discover: {height: 272}, rowsTopBleed: 24, rowsBottomClear: 240}},
    '../layout/page-inset': {pageInsetElement: (_inset: number, node: unknown) => node, usePageInset: () => 0},
  });
  const dOuter = discoverHooks.render(() => DiscoverBrowseFrame({
    testID: 'discover-frame', header: {title: 'Films', library: true}, pinnedHero: React.createElement('TVFocusHero'),
    scroll: {testID: 'tv-library-discover-scroll', onScroll: () => {}}, children: React.createElement('Row'),
  }));
  const dUnwrapped = dOuter.type(dOuter.props);
  const dPageNode = Array.isArray(dUnwrapped) ? dUnwrapped[0] : dUnwrapped;
  const discoverTree = discoverHooks.render(() => dPageNode.type(dPageNode.props));
  const discoverScroller = descendants(discoverTree).find(node => node.type === 'AnimatedScrollView');
  assert.equal(discoverScroller.props.scrollEnabled, false);
  assert.ok(flatStyle(discoverScroller.props.contentContainerStyle).paddingBottom >= 680, 'Discover pinnedBottom must be >= 680px so trailing short shelves never clamp');

  // FocusAnchor drift self-correction on TV vertical start-aligned rail
  const scrolledTo: number[] = [];
  const reactions: Array<{read: () => any; cb: (next: any) => void; prevKey: string}> = [];
  const timingCallbacks: Array<() => void> = [];
  const runReactions = () => {
    for (const r of reactions) {
      const next = r.read();
      const key = JSON.stringify(next);
      if (key !== r.prevKey) {
        r.prevKey = key;
        r.cb(next);
      }
    }
  };
  const animatedStub = {
    default: {ScrollView: 'ScrollView'},
    useAnimatedRef: () => React.useRef({nativeTag: 1}),
    useSharedValue: (initial: any) => React.useRef({value: initial}).current,
    useAnimatedStyle: (fn: () => unknown) => fn(),
    useAnimatedScrollHandler: (fn: any) => fn,
    useAnimatedReaction: (read: any, cb: any) => {
      const entry = React.useRef({read, cb, prevKey: ''});
      entry.current.read = read;
      entry.current.cb = cb;
      React.useEffect(() => {reactions.push(entry.current); return () => {const idx = reactions.indexOf(entry.current); if (idx >= 0) reactions.splice(idx, 1);};}, []);
    },
    cancelAnimation() {},
    withTiming: (to: number, _config: unknown, cb?: () => void) => {if (cb) timingCallbacks.push(cb); return to;},
    scrollTo: (_ref: unknown, _x: number, y: number) => {scrolledTo.push(y);},
  };
  const anchorMod = await babelModule(new URL('../src-next/kit/layout/FocusAnchor.ts', import.meta.url), {
    react: {...React, default: React},
    '../../platform/tv-keys': {useTVKeyEvent() {}},
    'react-native-reanimated': animatedStub,
    '../theme': {useTheme: () => ({isTV: true})},
    '../useMotion': {useMotion: () => ({reduce: false, transforms: true, timing: () => ({duration: 320})})},
    './model': layoutModel,
  });
  let anchorHandle: any;
  const driver = createFabricHookHost(() => {anchorHandle = anchorMod.useFocusAnchor(false, true, 'start');});
  await driver.mount();
  try {
    anchorHandle.anchor(460 + 24, 300, 704, 2400, 24, 96);
    runReactions();
    assert.equal(scrolledTo.at(-1), 460);
    // Complete timing animation so animating.value becomes false.
    while (timingCallbacks.length) timingCallbacks.shift()!();
    scrolledTo.length = 0;

    // Simulate unexpected native OS focus-scroll shifting offset from 460 -> 580!
    anchorHandle.onScroll({contentOffset: {x: 0, y: 580}});
    runReactions();
    assert.deepEqual(scrolledTo, [460], 'FocusAnchor immediately reconciles native OS focus-scroll drift back to 460');

    // Re-observing the same drifted offset (e.g. if native clamped) must not loop infinitely.
    runReactions();
    assert.deepEqual(scrolledTo, [460], 'anti-loop guard prevents repeated scrollTo spam for identical drifted offset');
  } finally {
    await driver.unmount();
  }

  // Reanimated 4 callable useAnimatedRef returns null before mount: skip scrollTo until attached.
  let attachedNode: {nativeTag: number} | null = null;
  const callableScrolled: number[] = [];
  const callableStub = {
    ...animatedStub,
    useAnimatedRef: () => React.useMemo(() => Object.assign(() => attachedNode, {current: null}), []),
    scrollTo: (_ref: unknown, _x: number, y: number) => {callableScrolled.push(y);},
  };
  const callableAnchorMod = await babelModule(new URL('../src-next/kit/layout/FocusAnchor.ts', import.meta.url), {
    react: {...React, default: React},
    '../../platform/tv-keys': {useTVKeyEvent() {}},
    'react-native-reanimated': callableStub,
    '../theme': {useTheme: () => ({isTV: true})},
    '../useMotion': {useMotion: () => ({reduce: false, transforms: true, timing: () => ({duration: 320})})},
    './model': layoutModel,
  });
  let callableHandle: any;
  const callableDriver = createFabricHookHost(() => {callableHandle = callableAnchorMod.useFocusAnchor(false, true, 'start');});
  await callableDriver.mount();
  try {
    callableHandle.move(0, true);
    runReactions();
    assert.deepEqual(callableScrolled, [], 'unattached animatedRef skips scrollTo instead of warning');
    attachedNode = {nativeTag: 42};
    callableHandle.move(240, true);
    runReactions();
    assert.equal(callableScrolled.at(-1), 240, 'attached animatedRef dispatches scrollTo normally');
  } finally {
    await callableDriver.unmount();
  }
});

test('deterministic TV row geometry (Row single-line heading, metrics estimate, HomePendingRow, LibraryShelf fontScale, MusicMixesRow FrameRhythm)', async () => {
  const tvTheme = createTheme({isTV: true, width: 1920, fontScale: 1.3});

  // 1. metrics.ts: zero +18px phone padding on TV, Collection estimate === 300 (not 360)
  const {homeRowMetrics} = await screenModule(new URL('../src-next/kit/home/metrics.ts', import.meta.url), {
    react: {default: React},
    '@portico/design': {homeRowsSpec},
    '../cards': {wideDetailHeight: () => 0},
    '../cards/caption-metrics': {cardCaptionHeight, cardTitleLine: () => 20},
    './HomeRows': {booksCardSize: () => ({width: 500, height: 196})},
  });
  const wide = homeRowMetrics(tvTheme, {id: 'continue', artworkShape: 'landscape'}, {ranked: false, cardScale: 1});
  const headingLineHeight = tvTheme.type.rowHeading.lineHeight ?? Math.ceil((tvTheme.type.rowHeading.fontSize ?? 0) * 1.4);
  assert.equal(
    wide.estimate,
    headingLineHeight + tvTheme.spec.shelf.headingMargin.tv + wide.itemHeight,
    'TV shelf estimate omits the +18px phone padding that framed TV rows cancel',
  );
  const collection = homeRowMetrics(tvTheme, {id: 'col', artworkShape: 'poster', collection: {} as any}, {ranked: false, cardScale: 1});
  assert.equal(collection.estimate, 300, 'TV Collection row estimate matches banner height 300 (not 360)');

  // 2. HomePendingRow: no redundant +30px marginBottom on TV
  const pendingHooks = hooks();
  const {HomePendingRow} = await screenModule(new URL('../src-next/kit/home/HomeRows.tsx', import.meta.url), {
    react: pendingHooks.react,
    'react-native': {Text: 'Text', View: 'View'},
    '@portico/design': {homeRowsSpec},
    '../../../../../packages/client-core/src/server-clock': {serverNow: () => 0},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/home-spotlight': {homeCollectionCaption: () => [], homeRowPresentation: (r: any) => ({title: {fallback: r.title}})},
    '../../../../../packages/client-core/src/presentation/home-continuation': {homeContinuationCard: (_id: string, c: any) => c, homeContinuationSource: (e: any) => e},
    '../../../../../packages/client-core/src/home-selection': {homeEntryCapabilities: () => ({})},
    '../../../../../packages/client-core/src/presentation/server-text': {serverTextLabel: (_l: any, t: any) => t.fallback},
    '../../../../../packages/client-core/src/presentation/kit-model': {programmeFactParts: () => [], programmeTimeRange: () => undefined},
    '../../../../../packages/client-core/src/presentation/continue-books': {continueBookFacts: () => ({})},
    '../../platform/ArtworkPipeline': {ArtworkPlacementContext: {Provider: ({children}: any) => children}},
    '../artwork': {ArtworkArrivalContext: {Provider: ({children}: any) => children}, generatedPoster: () => undefined},
    '../cards': {CollectionBanner: 'C', LiveCard: 'L', PosterCard: 'P', RankedCard: 'R', ReadResumeCard: 'RR', ResumeCard: 'RS', SquareCard: 'S', WideCard: 'W'},
    '../cards/caption-metrics': {cardCaptionHeight, cardTitleLine: () => 20},
    '../layout': {Row: 'Row'},
    '../layout/cinematic': {formatHumanIsoDatesInText: (s: string) => s, formatShelfHeading: (s: string) => s},
    '../layout/types': {itemSelection: () => undefined},
    '../states': {LoadingPaint: 'LoadingPaint', SkeletonBlock: 'SkeletonBlock'},
    '../theme': {useTheme: () => tvTheme, textLines},
    '../../platform/home-action-diagnostics': {homeActionDiagnostics: {action() {}}},
    '../../../../../packages/client-core/src/presentation/home-card': {homeCardText: () => ({caption: []}), homePlayTarget: () => undefined},
  });
  const pendingTree = pendingHooks.render(() => HomePendingRow({
    row: {id: 'deferred-1', title: 'Recently Added Movies', artworkShape: 'poster'} as any,
    labels: {t: defaultI18n.t, has: defaultI18n.has},
    viewportWidth: 1920,
  }));
  assert.equal(flatStyle(pendingTree.props.style).marginBottom, undefined, 'HomePendingRow omits redundant +30px marginBottom on TV');

  // 3. LibraryShelf: zero double fontScale and zero async onCaptionLayout on TV
  const shelfHooks = hooks();
  const capturedRows: any[] = [];
  const observedCaptionReporters: unknown[] = [];
  const {LibraryShelf} = await screenModule(new URL('../src-next/kit/browse/LibraryShelf.tsx', import.meta.url), {
    react: shelfHooks.react,
    'react-native': {View: 'View'},
    '../layout': {Row: (props: any) => {capturedRows.push(props); return null;}},
    '../cards/caption-metrics': {cardCaptionHeight},
    '../theme': {useTheme: () => tvTheme, textLines},
  });
  const shelfEl = shelfHooks.render(() => LibraryShelf({
    title: 'Popular', items: [{id: 'a'}], shape: 'wide', getKey: (i: any) => i.id, onVisibleRange() {},
    renderItem: (_item: unknown, _ctx: unknown, _width: unknown, onCaptionLayout: unknown) => {observedCaptionReporters.push(onCaptionLayout); return null;},
  }));
  shelfEl.type(shelfEl.props);
  assert.equal(capturedRows.length, 1);
  const expectedCaption = cardCaptionHeight(tvTheme, 2);
  const expectedWidth = tvTheme.spec.card.width.wide.tv;
  assert.equal(capturedRows[0].itemHeight, expectedWidth / tvTheme.spec.card.aspect.wide + expectedCaption, 'itemHeight uses single fontScale-adjusted cardCaptionHeight');
  assert.equal(capturedRows[0].captionHeight, 0, 'Row receives captionHeight=0 so fontScale is never multiplied a second time');
  capturedRows[0].renderItem({id: 'a'}, {});
  assert.deepEqual(observedCaptionReporters, [undefined], 'TV LibraryShelf omits onCaptionLayout to prevent async post-mount height shifts');

  // 4. Row.tsx: TV heading locks to fixed single-line height
  const rowHooks = hooks();
  const animatedRowStub = {
    default: {ScrollView: 'ScrollView'},
    runOnJS: (fn: unknown) => fn,
    useAnimatedScrollHandler: (fn: unknown) => fn,
    useSharedValue: (v: unknown) => ({value: v}),
  };
  const {Row} = await screenModule(new URL('../src-next/kit/layout/Row.tsx', import.meta.url), {
    react: {...rowHooks.react, useLayoutEffect: rowHooks.react.useEffect},
    'react-native': {Pressable: 'Pressable', Text: 'Text', View: 'View'},
    'react-native-reanimated': animatedRowStub,
    '../../../../../packages/i18n/src': {defaultI18n},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => tvTheme, textLines},
    '../focus': {FocusItem: 'FocusItem', FocusProvider: ({children}: any) => children, FocusRegion: 'FocusRegion', focusTestID: () => 'id', useCovered: () => false, useOptionalFocusRegistry: () => null},
    './row-state': await import('../src-next/kit/layout/row-state.ts'),
    '../focus/page-boundary': {useRowPageBoundary() {}},
    '../focus/replacement-refocus': {useReplacementRefocus: () => undefined},
    './FocusAnchor': {useFocusAnchor: () => ({scrollRef: {}, scrollStyle: undefined, offset: {value: 0}, onScroll: () => {}, move: () => {}, anchor: () => {}, stop: () => {}, repeating: false})},
    '@portico/design': {frameSpec, tvFocusRoom: () => ({top: 24, bottom: 24, side: 24})},
    '../frames/metrics': {FrameRhythm: React.createContext(true)},
    './model': layoutModel,
    './MotionItem': {MotionItem: 'MotionItem'},
    './cinematic': {formatShelfHeading: (s: string) => s},
    './types': {itemSelection: () => undefined},
    './TVRow': {TVRow: ({children}: any) => children},
  });
  const rowOuter = Row({
    title: 'A Very Long Recently Added Science Fiction And Fantasy Row Heading',
    subtitle: 'Updated just now with a long subtitle',
    items: [{id: '1'}], getKey: (x: any) => x.id, renderItem: () => null,
    itemWidth: 400, itemHeight: 225, selection: {active: false, isSelected: () => false, onToggle() {}, onEnter() {}},
  });
  const rowContent = Array.isArray(rowOuter.props.children) ? rowOuter.props.children[0] : rowOuter.props.children;
  const rowTree = rowHooks.render(() => rowContent.type(rowContent.props));
  const headingRow = descendants(rowTree).find(node => node.type === 'View' && flatStyle(node.props.style).flexDirection === 'row');
  assert.equal(flatStyle(headingRow.props.style).flexWrap, 'nowrap', 'TV Row heading never wraps to 2 lines');
  assert.equal(flatStyle(headingRow.props.style).height, headingLineHeight, 'TV Row heading locks to fixed single-line height');
  const headingText = descendants(headingRow).find(node => node.type === 'Text' && node.props.accessibilityRole === 'header');
  assert.equal(headingText.props.numberOfLines, 1);

  // 5. MusicMixesRow inside FrameRhythm on TV: zero double marginTop, standard 22px heading gap, negative marginVertical canceling focus padding
  const mixHooks = hooks();
  const FrameRhythmContext = React.createContext(true);
  const {MusicMixesRow} = await screenModule(new URL('../src-next/kit/music/MusicMixesRow.tsx', import.meta.url), {
    react: {...mixHooks.react, useLayoutEffect: () => {}, useContext: () => true},
    'react-native': {ScrollView: 'ScrollView', StyleSheet: {absoluteFill: {}}, Text: 'Text', View: 'View'},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', RadialGradient: 'RadialGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': {frameSpec},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/music-mixes-controller': {mixSaveOnServer: false},
    '../artwork': {Artwork: 'Artwork'},
    '../controls': {Focusable: 'Focusable'},
    '../theme': {useTheme: () => tvTheme, textLines},
    '../browse/presentation': {browseType: () => ({})},
    '../focus': {FocusRegion: ({children}: any) => children},
    '../frames/metrics': {FrameRhythm: FrameRhythmContext},
    '../overlays': {MenuRow: 'MenuRow', SidePanel: 'SidePanel'},
    '../layout/TVRow': {TVRow: ({children}: any) => children},
    '../layout/model': layoutModel,
  });
  const mixesPort: any = {
    subscribe: () => () => {},
    getSnapshot: () => ({phase: 'ready', rows: [{id: 'm1', name: 'Chill', tint: '#225588', artists: [], more: false, covers: []}]}),
    subscribeRevision: () => () => {},
    getRevision: () => 1,
    captureCaller: () => ({lifetime: {isCurrent: () => true}, dispose() {}}),
    load: async () => {},
    play: async () => {},
    save: async () => {},
  };
  const mixTree = mixHooks.render(() => MusicMixesRow({port: mixesPort, artwork: () => undefined, reportError() {}}));
  assert.equal(flatStyle(mixTree.props.style).marginTop, undefined, 'framed MusicMixesRow has no double 44+44px top margin');
  const mixScroller = descendants(mixTree).find(node => node.type === 'ScrollView');
  assert.equal(flatStyle(mixScroller.props.style).marginVertical, -16, 'framed TV MusicMixesRow cancels its 16px focus padding so card baseline matches Row');
  const mixHeading = descendants(mixTree).find(node => node.type === 'View' && flatStyle(node.props.style).marginBottom === frameSpec.rhythm.rowHeadingGap.tv);
  assert.ok(mixHeading, 'framed TV MusicMixesRow uses standard FrameRhythm rowHeadingGap (22px)');
  assert.equal(flatStyle(mixHeading.props.style).height, headingLineHeight, 'TV MusicMixesRow heading locks to single-line height');
});

test('NativeTitleEpisodeDetails debounces rapid TV focus moves (~150ms) and aborts superseded in-flight requests', async () => {
  const requested: Array<{itemId: string; signal?: AbortSignal}> = [];
  const resolvers = new Map<string, () => void>();
  const api: any = {
    async request(path: string, _method?: string, _body?: unknown, signal?: AbortSignal) {
      const match = /\/items\/([^/?]+)/.exec(path);
      const itemId = match?.[1] ?? path;
      requested.push({itemId, signal});
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {reject(Object.assign(new Error('Aborted'), {name: 'AbortError'})); return;}
        const onAbort = () => reject(Object.assign(new Error('Aborted'), {name: 'AbortError'}));
        signal?.addEventListener('abort', onAbort, {once: true});
        resolvers.set(itemId, () => {
          signal?.removeEventListener('abort', onAbort);
          resolve({
            id: itemId, kind: 'episode', title: `Episode ${itemId}`, libraryId: 'tv-lib',
            state: {watched: false, progressSeconds: 0}, credits: [],
          });
        });
      });
    },
  };
  const episode = (id: string): any => ({id, kind: 'episode', title: `Episode ${id}`, libraryId: 'tv-lib'});
  const details = new NativeTitleEpisodeDetails({
    api,
    scope: {serverId: 'srv-debounce', viewerId: 'v1'},
    requestId: async () => 'req-1',
    current: () => true,
    play: async () => {},
    debounceMs: 40,
  });
  assert.equal(TV_EPISODE_FOCUS_DEBOUNCE_MS, 150);

  let publishes = 0;
  details.subscribe(() => publishes++);

  try {
    // Rapidly focus ep-1 -> ep-2 -> ep-3 within the debounce window: 0 fetches, 0 publishes!
    details.open(episode('ep-1'));
    details.open(episode('ep-2'));
    details.open(episode('ep-3'));
    assert.equal(requested.length, 0, 'rapid focus moves fire 0 immediate HTTP requests');
    assert.equal(publishes, 0, 'rapid focus moves fire 0 intermediate state publishes');

    // Wait past debounce window: ONLY ep-3 fetches!
    await new Promise(resolve => setTimeout(resolve, 65));
    assert.deepEqual(requested.map(r => r.itemId), ['ep-3'], 'only the settled episode fetches after debounce');
    const ep3Signal = requested[0]!.signal;
    assert.equal(ep3Signal?.aborted, false);

    // Move focus to ep-4 while ep-3 is still in-flight -> ep-3 is immediately aborted!
    details.open(episode('ep-4'));
    assert.equal(ep3Signal?.aborted, true, 'moving focus aborts the superseded in-flight episode request');
    assert.equal(requested.length, 1, 'ep-4 waits for its debounce window');

    await new Promise(resolve => setTimeout(resolve, 65));
    assert.deepEqual(requested.map(r => r.itemId), ['ep-3', 'ep-4']);
    resolvers.get('ep-4')?.();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(details.getSnapshot().phase, 'ready');
    assert.equal(details.getSnapshot().entry?.id, 'ep-4');

    // Opening ep-5 then closing before debounce never fires a fetch!
    details.open(episode('ep-5'));
    details.close();
    await new Promise(resolve => setTimeout(resolve, 65));
    assert.deepEqual(requested.map(r => r.itemId), ['ep-3', 'ep-4'], 'close() cancels pending debounced fetch');
    assert.equal(details.getSnapshot().phase, 'idle');
  } finally {
    details.dispose();
  }
});
