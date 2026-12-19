// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {createTheme} from '../src-next/kit/theme.ts';
import {skeletonTiming} from '../src-next/kit/states/model.ts';
import * as loadingBoundaryModel from '../src-next/kit/states/loading-boundary-model.ts';
import * as previewDebounce from '../src-next/kit/layout/PreviewDebounce.ts';
import * as layoutModel from '../src-next/kit/layout/model.ts';
import * as layoutTypes from '../src-next/kit/layout/types.ts';
import * as windowedSlots from '../src-next/kit/focus/windowed-slots.ts';
import {createWindowedCollection} from '../../../packages/client-core/src/collections/windowed.ts';
import {defaultI18n} from '../../../packages/i18n/src';
import {generatedCoverTint, heroSpec} from '@portico/design';

const nodes = (value: any): any[] => Array.isArray(value) ? value.flatMap(nodes)
  : value && typeof value === 'object' && 'props' in value ? [value, ...nodes(value.props.children)] : [];

const reanimatedStub = {
  default: {View: 'AnimatedView', ScrollView: 'AnimatedScrollView'},
  cancelAnimation() {},
  runOnJS: <T,>(fn: T) => fn,
  useSharedValue: <T,>(initial: T) => React.useRef({value: initial}).current,
  useAnimatedStyle: (fn: () => unknown) => fn(),
  useAnimatedScrollHandler: () => () => {},
  withTiming: <T,>(to: T) => to,
};

test('useFrameLoading skips skeleton flash on fast loads, shows skeleton after 300ms, and keeps TV arrival opacity above zero', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const react = {...React, default: React};
  const timings: Array<{to: number; duration: number}> = [];
  let lastShared: {value: number} | undefined;
  const {useFrameLoading} = await screenModule(new URL('../src-next/kit/frames/loading.ts', import.meta.url), {
    react,
    'react-native-reanimated': {
      cancelAnimation() {},
      useSharedValue: (initial: number) => {
        const ref = React.useRef({value: initial}).current;
        lastShared = ref;
        return ref;
      },
      useAnimatedStyle: (fn: () => unknown) => fn(),
      withTiming: (to: number, config: {duration: number}) => {
        timings.push({to, duration: config.duration});
        return to;
      },
    },
    '../overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({visible: true, interactive: true, root: true})},
    '../states/loading-boundary-model': loadingBoundaryModel,
    '../states/model': {skeletonTiming},
    '../useMotion': {useMotion: () => ({reduce: false, timing: () => ({duration: 240})})},
  });

  // 1. Cached mount (loading = false): immediate opacity 1, no skeleton, no timing.
  let loading = false, latest: any;
  const cachedHost = createFabricHookHost(() => {latest = useFrameLoading(loading, true);});
  await act(() => cachedHost.mount());
  assert.equal(latest.showSkeleton, false);
  assert.deepEqual(latest.arrivalStyle, {opacity: 1});
  assert.equal(timings.length, 0);
  await act(() => cachedHost.unmount());

  // 2. Fast load (< 300ms): no skeleton flash, TV starts at non-zero floor (0.03), fades to 1 on arrival.
  loading = true;
  const fastHost = createFabricHookHost(() => {latest = useFrameLoading(loading, true);});
  await act(() => fastHost.mount());
  assert.equal(latest.showSkeleton, false);
  assert.equal(lastShared!.value, 0.03);
  t.mock.timers.tick(skeletonTiming.delayMs - 1);
  assert.equal(latest.showSkeleton, false);
  loading = false;
  await act(() => fastHost.rerender());
  assert.equal(latest.showSkeleton, false);
  assert.equal(timings.length, 1);
  assert.deepEqual(timings[0], {to: 1, duration: 180});
  await act(() => fastHost.unmount());

  // 3. Slow load (>= 300ms): skeleton reveals at 300ms and clears immediately when content arrives.
  timings.length = 0;
  loading = true;
  const slowHost = createFabricHookHost(() => {latest = useFrameLoading(loading, false);});
  await act(() => slowHost.mount());
  assert.equal(latest.showSkeleton, false);
  await act(() => {t.mock.timers.tick(skeletonTiming.delayMs);});
  assert.equal(latest.showSkeleton, true);
  loading = false;
  await act(() => slowHost.rerender());
  assert.equal(latest.showSkeleton, false);
  assert.equal(timings.length, 1);
  assert.equal(timings[0]!.to, 1);
  await act(() => slowHost.unmount());
});

test('FocusPreviewHero stages the initial focused entry immediately without a 250ms blank dwell', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const react = {...React, default: React};
  const staged: Array<string | undefined> = [];
  const {FocusPreviewHero} = await screenModule(new URL('../src-next/kit/layout/FocusPreviewHero.tsx', import.meta.url), {
    react,
    'react-native': {View: 'View'},
    'react-native-reanimated': reanimatedStub,
    '@portico/design': {heroSpec},
    '../theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    '../useMotion': {useMotion: () => ({reduce: false, timing: () => ({duration: 240})})},
    './Hero': {HeroSurface: (props: any) => {staged.push(props.entry?.id); return React.createElement('HeroSurface', props);}},
    './PreviewDebounce': previewDebounce,
  });

  const first = {id: 'movie-1', title: 'Dune'};
  const second = {id: 'movie-2', title: 'Arrival'};
  let current = first;
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = FocusPreviewHero({
      focusedEntry: current,
      renderArtwork: () => null,
      renderHint: () => null,
    });
  });
  await act(() => host.mount());
  const surface = () => nodes(tree).find(node => typeof node.type === 'function');
  assert.equal(surface()?.props.entry?.id, 'movie-1', 'initial focused entry stages on frame 1 without waiting 250ms');

  current = second;
  await act(() => host.rerender());
  assert.equal(surface()?.props.entry?.id, 'movie-1', 'subsequent focus changes keep the 250ms dwell debounce');
  await act(() => {t.mock.timers.tick(250);});
  assert.equal(surface()?.props.entry?.id, 'movie-2', 'subsequent focus entry stages after dwell expires');
  await act(() => host.unmount());
});

test('MediaArt passes explicit width and aspect-derived height directly to Artwork so image loads skip onLayout', async () => {
  const react = {...React, default: React};
  const sizedRequests: Array<{w: number; h: number}> = [];
  const {MediaArt} = await screenModule(new URL('../src-next/kit/artwork/Artwork.tsx', import.meta.url), {
    react,
    'react-native': {
      Animated: {View: 'AnimatedView', Value: class {constructor(public v: number) {} setValue(v: number) {this.v = v;}}, timing: () => ({start: (cb?: () => void) => cb?.(), stop() {}})},
      Image: 'Image',
      PixelRatio: {get: () => 2},
      StyleSheet: {absoluteFill: {position: 'absolute', inset: 0}, create: (styles: any) => styles},
      View: 'View',
    },
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '../../platform/ArtworkPipeline': {
      sizedUri: (uri: string, w: number, h: number) => {sizedRequests.push({w, h}); return `${uri}?w=${w}&h=${h}`;},
      useArtworkPlacement: () => ({row: 0, column: 0, group: 'test'}),
      useArtworkSlot: () => ({admitted: true, cached: false, complete() {}}),
    },
    '../../platform/artwork-arrival': {artworkArrivalScreen: () => ({claim: () => 0, register: () => () => {}})},
    '../theme': {useTheme: () => createTheme({isTV: false, width: 390})},
    '../useMotion': {useReducedMotion: () => false},
    '../../../../../packages/client-core/src/artwork/index': {artworkDescriptor: () => ({})},
    './model': await import('../src-next/kit/artwork/model.ts'),
    './Picture': {Picture: 'Picture'},
  });

  let tree: any;
  const host = createFabricHookHost(() => {
    tree = MediaArt({source: {uri: 'https://img.test/poster.jpg', cacheKey: 'p1'}, kind: 'poster', width: 200});
  });
  await act(() => host.mount());
  const art = nodes(tree).find(node => typeof node.type === 'function' && node.type.name === 'Artwork');
  assert.ok(art, 'MediaArt renders Artwork');
  assert.equal(art.props.width, 200);
  assert.equal(art.props.height, 300);

  let artTree: any;
  const artHost = createFabricHookHost(() => {artTree = art.type(art.props);});
  await act(() => artHost.mount());
  assert.equal(artTree.props.onLayout, undefined, 'known width and height skip onLayout measurement pass');
  const scheduled = nodes(artTree).find(node => typeof node.type === 'function' && node.type.name === 'ScheduledImage');
  assert.ok(scheduled, 'ScheduledImage mounts on frame 1 without waiting for onLayout');
  assert.equal(scheduled.props.boxWidth, 200);
  assert.equal(scheduled.props.boxHeight, 300);
  await act(() => artHost.unmount());
  await act(() => host.unmount());
});

test('MotionItem omits exiting animation when exit is false and bypasses Reanimated hooks on lite tier', async () => {
  const react = {...React, default: React};
  let lite = false;
  let sharedValues = 0, animatedStyles = 0;
  const {MotionItem} = await screenModule(new URL('../src-next/kit/layout/MotionItem.tsx', import.meta.url), {
    react,
    'react-native': {View: 'View'},
    'react-native-reanimated': {
      ...reanimatedStub,
      useSharedValue: <T,>(v: T) => {sharedValues++; return React.useRef({value: v}).current;},
      useAnimatedStyle: (fn: () => unknown) => {animatedStyles++; return fn();},
    },
    '../useMotion': {useMotion: () => ({lite, reduce: false, transforms: true, effects: {enterFades: true, transforms: true}, timing: () => ({duration: 200})})},
  });

  let withoutExit: any, withExit: any;
  const host = createFabricHookHost(() => {
    const a = MotionItem({enter: false, exit: false, children: 'card'});
    const b = MotionItem({enter: false, exit: true, children: 'card'});
    withoutExit = typeof a.type === 'function' ? a.type(a.props) : a;
    withExit = typeof b.type === 'function' ? b.type(b.props) : b;
  });
  await act(() => host.mount());
  assert.equal(withoutExit.props.exiting, undefined, 'exit={false} suppresses exiting worklet');
  assert.equal(typeof withExit.props.exiting, 'function', 'exit={true} preserves exiting worklet');
  await act(() => host.unmount());

  lite = true; sharedValues = 0; animatedStyles = 0;
  let liteNode: any;
  const liteHost = createFabricHookHost(() => {
    liteNode = MotionItem({enter: true, exit: true, children: 'card'});
  });
  await act(() => liteHost.mount());
  assert.equal(liteNode.type, 'View', 'lite tier renders a plain View without Animated.View');
  assert.equal(sharedValues, 0, 'lite tier allocates zero useSharedValue mutables');
  assert.equal(animatedStyles, 0, 'lite tier registers zero useAnimatedStyle mappers');
  await act(() => liteHost.unmount());
});

test('LibraryCard only subscribes to runtime.playback for album entries', async () => {
  const react = {...React, default: React};
  let playbackSubscriptions = 0;
  const playback = {
    subscribe: () => {playbackSubscriptions++; return () => {};},
    getSnapshot: () => ({entry: {album: {id: 'alb-1'}}}),
  };
  const {LibraryCard} = await screenModule(new URL('../src-next/kit/browse/LibraryCard.tsx', import.meta.url), {
    react,
    '@portico/design': {generatedCoverTint},
    '../artwork': {GeneratedArt: 'GeneratedArt'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/card-shape': {shapeFor: () => 'poster'},
    '../cards': {CircleCard: 'CircleCard', GenreTile: 'GenreTile', PlaylistMosaic: 'PlaylistMosaic', PosterCard: 'PosterCard', SquareCard: 'SquareCard', WideCard: 'WideCard'},
    '../cards/TVSparseCardFrame': {TVSparseCardFrame: 'TVSparseCardFrame', TVCardPaintFrame: 'TVCardPaintFrame', TVPendingCardPaint: 'TVPendingCardPaint'},
    '../theme': {useTheme: () => createTheme({isTV: false, width: 390})},
    '../../screens/home/model': {homeCardText: () => ({title: 'Test', caption: []})},
  });

  const baseProps = {
    runtime: {playback, artwork: () => undefined, text: defaultI18n},
    actions: {open() {}, more() {}},
    width: 160,
  };

  const movieHost = createFabricHookHost(() => {
    LibraryCard({
      ...baseProps,
      entry: {id: 'm1', kind: 'movie', libraryId: 'films', title: 'Dune'},
    });
  });
  await act(() => movieHost.mount());
  assert.equal(playbackSubscriptions, 0, 'movie cards must not subscribe to runtime.playback');
  await act(() => movieHost.unmount());

  const albumHost = createFabricHookHost(() => {
    LibraryCard({
      ...baseProps,
      entry: {id: 'alb-1', kind: 'album', libraryId: 'music', title: 'Discovery'},
    });
  });
  await act(() => albumHost.mount());
  assert.equal(playbackSubscriptions, 1, 'album cards subscribe to runtime.playback');
  await act(() => albumHost.unmount());
});

test('WindowedGrid caches cell elements across re-renders when inputs stay unchanged', async () => {
  const react = {...React, default: React};
  const {WindowedGrid} = await screenModule(new URL('../src-next/kit/layout/WindowedGrid.tsx', import.meta.url), {
    react,
    'react-native': {View: 'View'},
    'react-native-reanimated': reanimatedStub,
    '../theme': {useTheme: () => createTheme({isTV: false, width: 800})},
    './FocusAnchor': {useFocusAnchor: () => ({scrollRef: {current: null}, scrollStyle: undefined, onScroll() {}, onLayout() {}, onDrag() {}, anchor() {}, setOffset() {}, repeating: false})},
    './model': layoutModel,
    './types': layoutTypes,
    '../focus/windowed-slots': windowedSlots,
  });

  const items = Array.from({length: 6}, (_, index) => ({id: `item-${index}`}));
  const collection = createWindowedCollection({
    fetchPage: async () => ({items, total: items.length}),
    pageSize: 20,
    maxResidentPages: 4,
    keyOf: (item: {id: string}) => item.id,
  });
  collection.ensureRange(0, 6);
  await new Promise<void>(resolve => setImmediate(resolve));

  let renders = 0;
  const getKey = (item: {id: string}) => item.id;
  const renderItem = (item: {id: string}) => {renders++; return React.createElement('Card', {id: item.id});};
  const renderPlaceholder = (index: number) => React.createElement('Placeholder', {index});
  const props = {collection, getKey, renderItem, renderPlaceholder, itemWidth: 200, itemHeight: 300, initialViewportWidth: 800, initialViewportHeight: 600};

  const host = createFabricHookHost(() => {
    (typeof WindowedGrid === 'function' ? WindowedGrid(props) : WindowedGrid.render(props, null));
  });
  try {
    await act(() => host.mount());
    const initialRenders = renders;
    assert.ok(initialRenders > 0, 'initial mount renders visible cells');

    await act(() => host.rerender());
    assert.equal(renders, initialRenders, 'subsequent re-render reuses cached cell elements when inputs are unchanged');
  } finally {
    await act(() => host.unmount());
    collection.dispose();
  }
});

test('assembly caches selection(rowId) handles per active state and calls beginArtworkScreen on route change', async () => {
  const react = {...React, default: React};
  const artworkScreens: string[] = [];
  let active = false;
  let routeListener: (() => void) | undefined;
  let route: any = {kind: 'shell', destination: {kind: 'home'}};
  let destination: any = route.destination;
  const authority = {serverId: 's', viewerFence: 'v', revision: 1};
  const subscribe = () => () => {};
  const inactiveOverlay = () => ({dispose() {}});
  const {createNativeShellBindings} = await screenModule(new URL('../src-next/shell/assembly.tsx', import.meta.url), {
    react,
    'react-native': {Platform: {isTV: false}, BackHandler: {addEventListener: () => ({remove() {}})}},
    '../platform/ArtworkPipeline': {beginArtworkScreen: (id: string) => {artworkScreens.push(id);}},
    '../platform/offline-downloads': {},
    './selection-display': {},
    '../../../../packages/i18n/src': {defaultI18n: {t: (k: string) => k}},
    '../../../../packages/client-core/src/home-selection/index': {
      homeSelectionContext: (scope: unknown, value: any) => ({scope, revision: value.revision}),
      HomeSelectionController: class {
        subscribe = subscribe;
        getSnapshot() {return {context: {}, selection: {active}};}
        registerSpotlight() {return {ok: true, unregister() {}};}
        key(v: any) {return JSON.stringify(v);}
        clear() {}
        dispose() {}
      },
    },
    '../../../../packages/client-core/src/home-selection': {homeEntrySelection: () => undefined, homeEntryCapabilities: () => ({})},
    '../../../../packages/client-core/src/library-management': {},
    '../../../../packages/client-core/src/presentation/home-spotlight': {homeSpotlightModels: () => []},
    '../platform/haptics': {},
    '../platform/home-action-diagnostics': {homeActionDiagnostics: {action() {}, error() {}}},
    '../screens/native-screen-services': {nativeScreenServices: () => ({reportError() {}, requestId: async () => 'r'})},
    '../kit/shell': {OwnerTag: 'Owner'},
    './HomeSelectionBars': {},
    './HomeSelectionOverlays': {},
    './owner-activity': {createNativeOwnerActivity: () => undefined},
    './account': {nativeMenuRouteAvailable: () => false},
    './library-scan': {},
    '../pages/touch/downloads/DownloadSheet': {},
    './selection-scope': {nativeHomeSelectionScope: (v: any) => v},
    './routes': {},
    './route-registry': {nativeShellRoutes: {subscribe, bind: () => ({dispose() {}})}},
    './model': await import('../src-next/shell/model.ts'),
    './music-discover-navigation': {createNativeMusicDiscoverNavigation: inactiveOverlay},
    '../screens/home/model': {},
    './home-windows': {},
    '../screens/read/platform': {isReadingLibraryKind: () => false},
    '../screens/read/reading-books-open': {openNativeReadingBookEntry: async () => true},
    '../screens/home/entry-lifetime': {nativeDispatchedPlayLifetime: () => {}, nativeHomeEntryLifetime: () => {}, reportDispatchedPlayFailure: () => {}},
    '../screens/destinations/music/mixes': {createNativeMusicMixes: inactiveOverlay},
    './tv-receiver': {useTVReceiver: () => ({})},
    '../kit/player/ReceiverApproval': {},
    '../kit/home/HomeEmpty': {},
    './listening-playlist': {createNativeListeningPlaylist: inactiveOverlay},
    './listening-queue-policy': {createNativeListeningQueuePolicy: inactiveOverlay},
    './listening-song-detail': {createNativeListeningSongDetail: inactiveOverlay},
  });

  const bindings = createNativeShellBindings({
    current: () => true,
    authority: () => authority,
    subscribeAuthority: subscribe,
    home: {getSnapshot: () => ({document: {serverId: 's', viewerFence: 'v', revision: 1, rows: [], spotlight: []}}), subscribe},
    session: () => ({viewer: {...authority, authority: 'local'}}),
    navigation: {
      getSnapshot: () => ({authority, revision: 1, route, destination}),
      subscribe: (listener: () => void) => {routeListener = listener; return () => {};},
    },
    api: {baseUrl: 'https://portico.test', getOutbox: () => undefined, onOutboxDropped: () => () => {}},
    account: {account: {role: 'member'}},
    libraries: [],
    reportError() {},
    playback: {selectionPlayback: () => ({}), start: async () => {}},
  });

  try {
    const first = bindings.selection('continue');
    const second = bindings.selection('continue');
    assert.equal(first, second, 'selection(rowId) returns a stable handle while active state is unchanged');

    active = true;
    const third = bindings.selection('continue');
    assert.notEqual(third, first, 'selection(rowId) refreshes its handle when active toggles');
    assert.equal(third.active, true);

    assert.equal(artworkScreens.length, 0);
    destination = {kind: 'library', libraryId: 'films'};
    route = {kind: 'shell', destination};
    routeListener?.();
    assert.equal(artworkScreens.length, 1, 'route change triggers beginArtworkScreen to isolate arrival queues');
    routeListener?.();
    assert.equal(artworkScreens.length, 1, 'repeating same route does not spuriously reset artwork screen');
  } finally {
    bindings.dispose();
  }
});
