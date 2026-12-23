import assert from 'node:assert/strict';
import test from 'node:test';
import {createRuntimeListeningRead, type NativeListeningReadHost} from '../src-next/platform/playback/runtime-listening.ts';
import {nativeRailDestination} from '../src-next/shell/routes.ts';
import * as layerStack from '../src-next/kit/focus/layer-stack.ts';
import * as pageModal from '../src-next/kit/focus/tv-page-modal.ts';
import * as model from '../src-next/shell/model.ts';
import {hooks, screenModule, stackSlotFixture} from './helpers/screen-harness.mjs';

const nodes = (node: any): any[] => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
const authority = {serverId: 'srv', accountId: 'acc', profileId: 'pro', epoch: 'ep', viewerFence: 'vf'};
const fence = {
  kind: 'queue' as const,
  sessionId: 'sess-1',
  itemId: 'book-1',
  sourceId: 'ver-1',
  generation: 1,
  entryId: 'entry-1',
  playback: {scope: {serverId: 'srv', viewerId: 'v1'}, id: 'sess-1', kind: 'queue' as const},
};

function streamingListeningHost(overrides?: Partial<{nativeListening: any; chosenRate: number; supportedRates: number[]}>) {
  let rate = overrides?.chosenRate ?? 1.25;
  const supported = overrides?.supportedRates ?? [0.75, 1, 1.25, 1.5, 2];
  let nativeListening = overrides?.nativeListening;
  const listeners = new Set<() => void>();
  const connection = {pin: {serverId: 'srv'}};
  const route = {phase: 'ready', revision: 1, origin: 'http://127.0.0.1:18320'};
  const session = {
    id: 'sess-1', kind: 'audio', role: 'local', state: 'playing', end: null,
    itemId: 'book-1', versionId: 'ver-1', presentation: {generation: 1},
    queue: {queueId: 'q-1', entryId: 'entry-1'},
  };
  const host = {
    api: {getRouteConnection: () => connection, getRouteSnapshot: () => route, subscribeRoute: () => () => {}},
    http: {},
    bound: authority,
    playback: {getSnapshot: () => ({nativeListening}), subscribe: () => () => {}},
    queue: {
      listening: {
        getSnapshot: () => ({phase: 'ready', preferences: null, context: {kind: 'audiobook_file', itemId: 'book-1', libraryId: 'lib-books'}}),
        subscribe: () => () => {},
      },
    },
    authority: () => authority,
    session: () => ({sessionFamilyId: 'fam-1', viewer: {authority: 'local', serverId: 'srv', accountId: 'acc', profileId: 'pro'}}),
    settings: () => ({audiobook: {skipBackMs: 15_000, skipForwardMs: 30_000, resumeRewindMs: 0}}),
    subscribe: (listener: () => void) => {listeners.add(listener); return () => {listeners.delete(listener);};},
    subscribeAuthority: () => () => {},
    subscribeSettings: () => () => {},
    currentAuthority: () => true,
    startEpoch: () => 1,
    matches: (expected: unknown) => JSON.stringify(expected) === JSON.stringify(fence),
    fence: () => fence,
    currentSession: () => session,
    offlineSource: () => undefined,
    chosenRate: () => rate,
    supportedRates: () => supported,
    selectionScope: (signal: AbortSignal) => ({signal, close() {}}),
    request: async () => ({chapters: [], totalCount: 0, status: 'available', nextCursor: null}),
  } as unknown as NativeListeningReadHost;
  return {
    host,
    setRate: (next: number) => {rate = next; for (const listener of listeners) listener();},
    setNative: (next: any) => {nativeListening = next; for (const listener of listeners) listener();},
  };
}

test('createRuntimeListeningRead supports ordinary streaming audiobooks without a native listening owner and retires if ownership changes', () => {
  const controller = new AbortController();
  const lifetime = {signal: controller.signal, isCurrent: () => true};
  const env = streamingListeningHost();
  const port = createRuntimeListeningRead(env.host, fence as never, lifetime);
  assert.ok(port, 'streaming audiobook opens listening read port when nativeListening is absent');
  const first = port.getSnapshot();
  assert.equal(first.phase, 'current');
  assert.equal(first.rate.selected, 1.25);
  assert.deepEqual(first.rate.supported, [0.75, 1, 1.25, 1.5, 2]);
  assert.deepEqual(first.preferences.audiobook, {skipBackMs: 15_000, skipForwardMs: 30_000, resumeRewindMs: 0});
  env.setRate(1.5);
  const updated = port.getSnapshot();
  assert.equal(updated.phase, 'current');
  assert.equal(updated.rate.selected, 1.5);
  // If a native owner later appears, the non-native port retires cleanly rather than borrowing mixed state.
  env.setNative({owner: 'native-1', terminal: false, rate: 1, binding: {sessionId: 'sess-1', generation: 1, itemId: 'book-1'}});
  assert.equal(port.current(), false);
  assert.equal(port.getSnapshot().phase, 'retired');
  port.dispose();
  // And when nativeListening IS present with an invalid/terminal binding, opening is still refused.
  const terminalEnv = streamingListeningHost({nativeListening: {owner: 'native-1', terminal: true, binding: {sessionId: 'sess-1', generation: 1, itemId: 'book-1'}}});
  assert.equal(createRuntimeListeningRead(terminalEnv.host, fence as never, lifetime), undefined);
});

test('useAudiobookRead retries opening a reader when listening context arrives asynchronously via subscribe', async () => {
  const h = hooks();
  const cleanups: (() => void)[] = [];
  let effectDeps: readonly unknown[] | undefined;
  const react = {
    ...h.react,
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      if (effectDeps && deps && effectDeps.length === deps.length && effectDeps.every((v, i) => Object.is(v, deps[i]))) return;
      effectDeps = deps;
      while (cleanups.length) cleanups.pop()!();
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
  };
  const listeners = new Set<() => void>();
  let ready = false, reads = 0, chapterReads = 0, disposed = 0;
  const fakeReader = {
    current: () => true,
    subscribe: () => () => {},
    getSnapshot: () => ({phase: 'current', rate: {selected: 1, supported: [1, 1.5]}, preferences: {phase: 'ready', values: null}, chapters: {phase: 'idle', pagination: {canPrevious: false}}}),
    readChapters: async () => {chapterReads++;},
    dispose: () => {disposed++;},
  };
  const {useAudiobookRead} = await screenModule(new URL('../src-next/screens/destinations/music/use-audiobook-read.ts', import.meta.url), {
    react: {...react, default: react},
  });
  const read = () => {reads++; return ready ? fakeReader : undefined;};
  const subscribe = (listener: () => void) => {listeners.add(listener); return () => {listeners.delete(listener);};};
  const first = h.render(() => useAudiobookRead(read, fence, () => {}, subscribe));
  assert.equal(first.reader, undefined);
  assert.equal(reads, 1);
  assert.equal(listeners.size, 1, 'waits on subscribe while reader is unavailable');
  ready = true;
  for (const listener of [...listeners]) listener();
  const second = h.render(() => useAudiobookRead(read, fence, () => {}, subscribe));
  assert.equal(second.reader, fakeReader);
  assert.equal(chapterReads, 1);
  assert.equal(listeners.size, 0, 'unsubscribes retry listener once reader opens');
  while (cleanups.length) cleanups.pop()!();
  assert.equal(disposed, 1);
});

test('nativeRailDestination highlights Saved for downloads and saved sub-routes', () => {
  const base = {authority, destination: {kind: 'home'} as const, revision: 1};
  assert.deepEqual(nativeRailDestination({...base, route: {kind: 'downloads'}}, []), {kind: 'saved'});
  assert.deepEqual(nativeRailDestination({...base, route: {kind: 'saved-destination', destination: {kind: 'playlist', id: 'p1'}}}, []), {kind: 'saved'});
  assert.deepEqual(nativeRailDestination({...base, route: {kind: 'saved-view', view: {view: 'watchlist'}}}, []), {kind: 'saved'});
});

test('TouchShell hides MediumRail on profiles/servers, hides it during expanded media, and highlights Dashboard/Notifications', async () => {
  const run = async (top: unknown, mediaExpanded = false) => {
    const h = hooks(), react = {...h.react, useLayoutEffect() {}};
    const snapshot = {authority, destination: {kind: 'home'}, libraries: [], profile: {}, account: {actions: []}, homeVisible: false,
      contentVisible: false, mediaExpanded, selectionActive: false, homeObscured: false};
    const stacks = {subscribe: () => () => {}, getSnapshot: () => ({active: 'home', stacks: [{tab: 'home', presentations: [{route: {kind: 'shell', destination: {kind: 'home'}}}, {route: top}]}]}),
      renderRoute: () => null, commitNativePop: () => true, selectTab() {}, reselectTab() {}};
    const runtime = {getSnapshot: () => snapshot, subscribe: () => () => {}, home: {getSnapshot: () => ({})}, stacks,
      renderWatch: () => null, renderRoutes: () => null, renderSelection: () => null};
    const registry = {subscribe: () => () => {}, getSnapshot: () => ({}), capture: () => undefined, hasRetainedFocus: () => false};
    const {NativeShell} = await screenModule(new URL('../src-next/shell/NativeShell.tsx', import.meta.url), {...stackSlotFixture, './tv-profile-return': await import('../src-next/shell/tv-profile-return.ts'),
      react: {...react, default: react}, 'react-native': {View: 'View', useWindowDimensions: () => ({width: 1180, height: 820})},
      'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (value: unknown) => ({value}), withTiming: (value: unknown) => value},
      'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0})},
      '../kit/overlays': {OverlaysProvider: 'OverlaysProvider'}, '../kit/dock/PlayerMorphBridge': {PlayerMorphProvider: 'PlayerMorphProvider', useInitialPlayerPagePaint: () => undefined},
      '../kit/dock/DockClearance': {DockClearanceProvider: 'DockClearanceProvider'},
      '../kit/dock/ListeningCoverBridge': {ListeningCoverProvider: 'ListeningCoverProvider', useListeningTabBarPaint: () => ({style: {}, measure() {}})},
      '../kit/overlays/SurfacePaintHost': {SurfacePaintHost: 'SurfacePaintHost'}, '../kit/shell': {AccountMenu: 'AccountMenu'}, '../kit/artwork': {StandardBackdrop: 'AccountMenu'},
      '../kit/theme': {useTheme: () => ({isTV: false, colors: {ink: '#071018'}, layers: {navigation: 3, sticky: 4, player: 8}})},
      '../kit/useMotion': {useMotion: () => ({transforms: false})}, '../platform/menu-key': {}, '../platform/tv-menu': {useTVMenuCapture() {}},
      '../kit/focus': {...layerStack, ...pageModal, CoveredLayer: 'CoveredLayer', CoveredSignal: ({children}: any) => children, useFocusRegistry: () => registry},
      './tv-focus': {tvFocusIds: () => ({rail: 'rail'}), sameDestination: (a: unknown, b: unknown) => a === b},
      './HomeScreen': {HomeScreen: 'HomeScreen'},
      '../screens/home/home-start': {homeStartModel: () => ({}), resolveTVHomeStart: () => undefined, canYieldTVHomeMenu: () => false},
      './model': model, './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
      './PhoneTabBar': {PhoneTabBar: 'PhoneTabBar'}, './PhoneHomeHeader': {PhoneHomeHeader: 'PhoneHomeHeader'}, './MediumRail': {MediumRail: 'MediumRail'},
      './TVRail': {TVRail: 'TVRail'}, './TVProfileMenu': {TVProfileMenu: 'TVProfileMenu'}, './UnreachableLine': {ShellUnreachableLine: () => null}, './NativePlaybackLayer': {NativePlaybackLayer: 'NativePlaybackLayer'},
    });
    const root = h.render(() => NativeShell({runtime}));
    const session = nodes(root).find(node => node.type?.name === 'TouchShell');
    const tree = h.render(() => session.type({runtime, snapshot}));
    return nodes(tree).find(node => node.type === 'MediumRail');
  };
  assert.equal(await run({kind: 'profiles'}), undefined, 'profiles hides the tablet rail');
  assert.equal(await run({kind: 'servers'}), undefined, 'servers hides the tablet rail');
  const dashboard = await run({kind: 'server-dashboard'});
  assert.equal(dashboard?.props.activeSection, 'server');
  assert.equal(dashboard?.props.hidden, false);
  const notifications = await run({kind: 'notifications'});
  assert.equal(notifications?.props.activeSection, 'notifications');
  const expanded = await run({kind: 'title', entry: {id: 'm1', kind: 'movie', title: 'Film'}}, true);
  assert.equal(expanded?.props.hidden, true, 'expanded media hides the tablet rail from pointer and VoiceOver');
});

test('BooksPage on tablet omits redundant Libraries menu button', async () => {
  const h = hooks();
  const modelValue = {name: 'Books', counts: [], tab: 'discover', tabs: [{id: 'discover', label: 'home.row.recentlyAdded'}],
    selectTab() {}, waiting: false, showSelection: false, readingActions: {}, startDownload() {}};
  const {BooksPage} = await screenModule(new URL('../src-next/pages/touch/reading/BooksPage.tsx', import.meta.url), {
    '../../../../../../packages/i18n/src': {defaultI18n: {t: (key: string) => key}},
    '../../../kit/reading/ReadingBooks': {NativeReadingBooks: 'Grid'}, './ReadingPeriodicalShelf': {ReadingPeriodicalShelf: 'PeriodicalShelf'},
    react: h.react, '../../../kit/frames': {BrowseFrame: 'BrowseFrame'},
    '../../../kit/reading/ReadingLibraryParts': {ReadingLibraryBody: 'Body', ReadingDiscovery: 'Discovery', ReadingFallbackGrid: 'Books',
      useReadingLibraryLayout: () => ({tablet: true, reportWidth() {}})},
    '../../../kit/overlays': {Menu: 'Menu'}, '../../../kit/reading/ReadingActions': {ReadingSelectionToolbar: 'Toolbar', ReadingItemMenu: 'ItemMenu'},
    '../../shared/reading/useBooksLibrary': {useBooksLibrary: () => modelValue},
  });
  const tree = h.render(() => BooksPage({libraryId: 'books', onBack() {}}));
  const frame = tree.props.children[0];
  assert.equal(frame.props.header.menu, undefined);
});
