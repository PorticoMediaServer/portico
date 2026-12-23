// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {fabricHost} from './helpers/fabric-host.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {createTheme} from '../src-next/kit/theme.ts';
import {createFocusRegistry} from '../src-next/kit/focus/registry.ts';
import * as layerStack from '../src-next/kit/focus/layer-stack.ts';
import * as pageModal from '../src-next/kit/focus/tv-page-modal.ts';
import * as focusModel from '../src-next/shell/tv-focus.ts';
import * as shellModel from '../src-next/shell/model.ts';
import * as homeStart from '../src-next/screens/home/home-start.ts';
import * as layoutModel from '../src-next/kit/layout/model.ts';
import * as layoutTypes from '../src-next/kit/layout/types.ts';
import * as cardModel from '../src-next/kit/cards/model.ts';
import * as controlModel from '../src-next/kit/controls/control-model.ts';
import * as artworkModel from '../src-next/kit/artwork/model.ts';
import {createWindowedCollection} from '../../../packages/client-core/src/collections/windowed.ts';
import {defaultI18n} from '../../../packages/i18n/src';
import {fieldSpec, focusSpec, tvFocusRoom} from '@portico/design';
import * as tvProfileReturn from '../src-next/shell/tv-profile-return.ts';

const nodes = (value: any): any[] => Array.isArray(value) ? value.flatMap(nodes)
  : value && typeof value === 'object' && 'props' in value ? [value, ...nodes(value.children ?? value.props.children)] : [];

const flatten = (style: unknown): Record<string, any> =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style && typeof style === 'object' ? style as Record<string, any> : {};

test('TVShell skips full-shell re-renders on card-to-card D-pad moves while delivering exact returnTo on rail entry', async () => {
  const react = {...React, default: React};
  const registry = createFocusRegistry();
  const authority = {epoch: 'epoch-1', viewerFence: 'viewer-1', serverId: 'srv-1', accountId: 'acct-1', profileId: 'prof-1'};
  const ids = focusModel.tvFocusIds(authority);
  const theme = createTheme({isTV: true, width: 1920});
  let routeRail: any;
  const runtime: any = {
    home: {getSnapshot: () => ({document: undefined})},
    navigation: {subscribe: () => () => {}, getSnapshot: () => ({route: {kind: 'shell', destination: {kind: 'home'}}, revision: 1, authority}), presentationStack: () => []},
    getSnapshot: () => snapshot,
    onDestination() {}, scrollToTop() {}, reportError() {},
    renderRoutes: (options?: {rail?: unknown}) => {routeRail = options?.rail; return null;},
    renderSelection: () => null, renderDestination: () => null,
  };
  const snapshot: any = {
    authority, destination: {kind: 'home'}, contentVisible: true, selectionActive: false,
    homeObscured: false, homeVisible: true, mediaExpanded: false,
    libraries: [], hasLiveTV: false, profile: {id: 'prof-1', name: 'Viewer'}, unreadNotifications: false,
    account: {accountLine: '', actions: [], profiles: []},
  };
  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
    react, 'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
  });
  const {TVShell} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
    react,
    'react-native': {View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (v: number) => React.useRef({value: v}).current, withTiming: (v: unknown) => v},
    '../kit/theme': {useTheme: () => theme},
    '../kit/useMotion': {useMotion: () => ({transforms: false, timing: () => ({duration: 0})})},
    '../kit/navigation/back': back,
    '../platform/menu-key': {registerTVMenuFallback: () => () => {}},
    '../platform/tv-menu': {useTVMenuCapture() {}},
    '../kit/focus': {...layerStack, ...pageModal, CoveredLayer: 'CoveredLayer', CoveredSignal: ({children}: any) => children, useFocusRegistry: () => registry, requestNativeFocus: () => false},
    './tv-focus': focusModel,
    './HomeScreen': {HomeScreen: 'HomeScreen'},
    '../screens/home/home-start': homeStart,
    './model': shellModel,
    './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
    './TVRail': {TVRail: 'TVRail'},
    './TVProfileMenu': {TVProfileMenu: 'TVProfileMenu'}, './tv-profile-return': tvProfileReturn,
    './NativePlaybackLayer': {NativePlaybackLayer: 'NativePlaybackLayer'},
    './UnreachableLine': {ShellUnreachableLine: () => null},
  });

  const rowRegion = ids.row('recent');
  registry.configure({id: rowRegion, entry: 'c1', order: ['c1', 'c2', 'c3']});
  for (const id of ['c1', 'c2', 'c3']) registry.attach({regionId: rowRegion, childId: id}, {requestTVFocus() {}});
  registry.configure({id: ids.rail, entry: 'home', order: ['home']});
  registry.attach({regionId: ids.rail, childId: 'home'}, {requestTVFocus() {}});

  let renders = 0;
  const host = createFabricHookHost(() => {renders++; return TVShell({runtime, snapshot});});
  try {
    await act(async () => {await host.mount();});
    await act(() => {registry.didFocus({regionId: rowRegion, childId: 'c1'});});
    const afterFirstCard = renders;
    await act(() => {registry.didFocus({regionId: rowRegion, childId: 'c2'});});
    await act(() => {registry.didFocus({regionId: rowRegion, childId: 'c3'});});
    assert.equal(renders, afterFirstCard, 'card-to-card D-pad moves do not re-render TVShell');

    await act(() => {registry.didFocus({regionId: ids.rail, childId: 'home'});});
    assert.ok(renders > afterFirstCard, 'entering TVRail re-renders TVShell with fresh returnTo');
    const rail = nodes(routeRail).find(node => node.type === 'TVRail');
    assert.equal(rail.props.returnTo?.regionId, rowRegion);
    assert.equal(rail.props.returnTo?.childId, 'c3');
  } finally {await host.unmount();}
});

test('HomeCard only subscribes to runtime.playback for continue rows', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: false, width: 390});
  let playbackSubscriptions = 0;
  const playback = {
    subscribe: () => {playbackSubscriptions++; return () => {};},
    getSnapshot: () => ({}),
  };
  const {HomeCard} = await screenModule(new URL('../src-next/kit/home/HomeRows.tsx', import.meta.url), {
    react,
    'react-native': {Text: 'Text', View: 'View'},
    '../../platform/home-action-diagnostics': {homeActionDiagnostics: {action() {}}},
    '../states': {LoadingPaint: 'LoadingPaint', SkeletonBlock: 'SkeletonBlock'},
    '../layout/types': {itemSelection: () => undefined},
    '../layout': {Row: 'Row'},
    '../cards/caption-metrics': {cardTitleLine: () => 20},
    '../../../../../packages/client-core/src/presentation/kit-model': {},
    '../../../../../packages/client-core/src/presentation/server-text': {serverTextLabel: () => 'Row'},
    '../../../../../packages/client-core/src/presentation/home-spotlight': {homeCollectionCaption: () => [], homeRowPresentation: () => ({title: {fallback: 'Row'}, cards: []})},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/continue-books': {continueBookFacts: () => ({reading: false, progress: .4})},
    '../../../../../packages/client-core/src/presentation/home-continuation': {homeContinuationCard: (_id: string, text: unknown) => text, homeContinuationSource: (entry: unknown) => entry},
    '../../../../../packages/client-core/src/presentation/home-card': {
      homeCardText: (entry: any) => ({title: entry.title, caption: [], detail: []}),
      homePlayTarget: (_row: unknown, entry: any) => entry,
    },
    '../../../../../packages/client-core/src/home-selection': {homeEntryCapabilities: () => ({playable: true, details: true})},
    '../theme': {useTheme: () => theme},
    '../artwork': {ArtworkArrivalContext: React.createContext(0), generatedPoster: () => undefined},
    '../../platform/ArtworkPipeline': {ArtworkPlacementContext: React.createContext(null)},
    '../cards': {ReadResumeCard: 'ReadResumeCard', ResumeCard: 'ResumeCard', PosterCard: 'PosterCard', RankedCard: 'RankedCard', WideCard: 'WideCard', SquareCard: 'SquareCard', LiveCard: 'LiveCard', CollectionBanner: 'CollectionBanner'},
  });

  const runtime: any = {
    playback, text: defaultI18n, artwork: () => undefined,
    selection: () => ({active: false, isSelected: () => false, onToggle() {}, onEnter() {}}),
    actions: {navigate() {}, play() {}, more() {}},
  };
  const entry: any = {id: 'm1', libraryId: 'movies', kind: 'movie', title: 'Dune'};
  const context: any = {id: 'm1', index: 0, onFocus() {}, onBlur() {}};

  const recHost = createFabricHookHost(() => HomeCard({runtime, row: {id: 'rec', kind: 'recommendations', entries: [entry]} as any, entry, context, width: 150, rowIndex: 1, visible: true, preferred: false, current: () => true}));
  await act(() => recHost.mount());
  assert.equal(playbackSubscriptions, 0, 'non-continue HomeCard does not subscribe to playback ticks');
  await act(() => recHost.unmount());

  const contHost = createFabricHookHost(() => HomeCard({runtime, row: {id: 'continue', kind: 'continue', artworkShape: 'landscape', entries: [entry]} as any, entry, context, width: 260, rowIndex: 0, visible: true, preferred: false, current: () => true}));
  await act(() => contHost.mount());
  assert.equal(playbackSubscriptions, 1, 'continue HomeCard subscribes to playback for PiP status');
  await act(() => contHost.unmount());
});

test('NativeLiveActionPanels skips playback subscription when closed and ignores 250ms ticks while open', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: true, width: 1920});
  const playbackListeners = new Set<() => void>();
  const actionListeners = new Set<() => void>();
  let playbackSubscriptions = 0, playbackSnapshot: any = {positionSeconds: 1};
  let sheetCurrent = true;
  let actionState: any = {sheet: undefined, busy: false, error: undefined};
  const {NativeLiveActionPanels} = await screenModule(new URL('../src-next/kit/player/LiveActionPanels.tsx', import.meta.url), {
    react,
    'react-native': {Text: 'Text'},
    '../../../../../packages/client-core/src/server-clock': {serverNow: () => 1000},
    '../../../../../packages/client-core/src/guide/legacy-source': {legacyChannel: (c: any) => c, legacyProgramme: (p: any) => p},
    '../overlays': {Dialog: 'Dialog', Menu: 'Menu'},
    '../states': {StateView: 'StateView'},
    '../theme': {useTheme: () => theme},
    '../live/ProgrammeDetails': {ProgrammeDetails: 'ProgrammeDetails'},
    '../live/SeriesRuleSheet': {NativeSeriesRuleSheet: 'NativeSeriesRuleSheet'},
  });

  const actions: any = {
    subscribe: (l: () => void) => {actionListeners.add(l); return () => actionListeners.delete(l);},
    getSnapshot: () => actionState,
    close() {}, series() {}, favorite() {}, details() {}, dismissError() {}, seriesCreated() {},
  };
  const context: any = {
    playback: {
      subscribe: (l: () => void) => {playbackSubscriptions++; playbackListeners.add(l); return () => playbackListeners.delete(l);},
      getSnapshot: () => playbackSnapshot,
    },
  };
  const runtime: any = {text: defaultI18n, reportError() {}};

  let renders = 0;
  const host = createFabricHookHost(() => {renders++; return NativeLiveActionPanels({actions, context, runtime});});
  try {
    await act(() => host.mount());
    assert.equal(playbackSubscriptions, 0, 'closed live action panels do not subscribe to playback');

    actionState = {
      busy: false, error: undefined,
      sheet: {id: 's1', kind: 'details', lifetime: {isCurrent: () => sheetCurrent}, offer: {channel: {name: 'News', kind: 'live'}, programme: {title: 'Evening News'}}},
    };
    await act(() => {for (const l of actionListeners) l();});
    assert.equal(playbackSubscriptions, 1, 'open live action panel subscribes to playback');
    const afterOpen = renders;

    // Simulate 10 playback progress ticks (every 250ms) while sheet stays valid
    for (let tick = 0; tick < 10; tick++) {
      playbackSnapshot = {positionSeconds: tick + 2};
      await act(() => {for (const l of playbackListeners) l();});
    }
    assert.equal(renders, afterOpen, '250ms playback progress ticks do not re-render open live action panel');

    // Invalidate lifetime -> panel re-renders and dismisses
    sheetCurrent = false;
    playbackSnapshot = {positionSeconds: 99};
    await act(() => {for (const l of playbackListeners) l();});
    assert.equal(renders, afterOpen + 1, 'lifetime invalidation immediately re-renders panel');
  } finally {await host.unmount();}
});

test('TVRow does zero re-renders on touch and only transitions 0<->1 on TV', async () => {
  const react = {...React, default: React};
  let isTV = false;
  const {TVRow} = await screenModule(new URL('../src-next/kit/layout/TVRow.tsx', import.meta.url), {
    react,
    '../theme': {useTheme: () => ({isTV})},
    '../focus': {FocusScrollRowScope: 'FocusScrollRowScope'},
  });

  let renders = 0, touchTree: any;
  const touchHost = createFabricHookHost(() => {renders++; touchTree = TVRow({children: React.createElement('ScrollView')}); return touchTree;});
  await act(() => touchHost.mount());
  const touchInitial = renders;
  await act(() => {touchTree.props.count(1); touchTree.props.count(1); touchTree.props.count(-1); touchTree.props.count(-1);});
  assert.equal(renders, touchInitial, 'touch TVRow never re-renders when cards mount/unmount');
  await act(() => touchHost.unmount());

  isTV = true; renders = 0;
  let tvTree: any;
  const tvHost = createFabricHookHost(() => {renders++; tvTree = TVRow({children: React.createElement('ScrollView')}); return tvTree;});
  await act(() => tvHost.mount());
  assert.equal(tvTree.props.children.props.scrollEnabled, false);
  const tvInitial = renders;
  await act(() => {tvTree.props.count(1);});
  assert.equal(renders, tvInitial + 1, '0 -> 1 transitions scrollEnabled to true');
  assert.equal(tvTree.props.children.props.scrollEnabled, true);
  await act(() => {tvTree.props.count(1); tvTree.props.count(1); tvTree.props.count(-1);});
  assert.equal(renders, tvInitial + 1, '1 -> 2 -> 3 -> 2 does not re-render TVRow');
  await act(() => {tvTree.props.count(-1); tvTree.props.count(-1);});
  assert.equal(renders, tvInitial + 2, '1 -> 0 transitions scrollEnabled back to false');
  assert.equal(tvTree.props.children.props.scrollEnabled, false);
  await act(() => tvHost.unmount());
});

test('WindowedRow caches cell elements across focus moves so unaffected cards do not re-render', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: true, width: 1920});
  const {WindowedRow} = await screenModule(new URL('../src-next/kit/layout/WindowedRow.tsx', import.meta.url), {
    react,
    'react-native': {View: 'View'},
    'react-native-reanimated': {
      default: {ScrollView: 'AnimatedScrollView'},
      runOnJS: <T,>(fn: T) => fn,
      useAnimatedScrollHandler: () => () => {},
      useSharedValue: <T,>(v: T) => React.useRef({value: v}).current,
    },
    '@portico/design': {tvFocusRoom},
    '../theme': {useTheme: () => theme},
    './FocusAnchor': {useFocusAnchor: () => ({scrollRef: {current: null}, scrollStyle: undefined, offset: {value: 0}, anchor() {}, stop() {}})},
    './model': layoutModel,
    './types': layoutTypes,
    './TVRow': {TVRow: ({children}: any) => children},
  });

  const items = Array.from({length: 12}, (_, i) => ({id: `item-${i}`}));
  const collection = createWindowedCollection<{id: string}>({
    pageSize: 12,
    maxResidentPages: 4,
    keyOf: item => item.id,
    fetchPage: async () => ({items, total: items.length}),
  });
  await collection.ensureRange(0, 11);

  const renderCounts = new Map<string, number>();
  const renderItem = (item: {id: string}, ctx: any) => {
    renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1);
    return React.createElement('Card', {key: item.id, id: item.id, onFocus: ctx.onFocus, onBlur: ctx.onBlur});
  };
  const getKey = (item: {id: string}) => item.id;
  const renderPlaceholder = (index: number) => React.createElement('Placeholder', {index});

  let tree: any;
  const host = createFabricHookHost(() => {
    tree = WindowedRow({collection, getKey, renderItem, renderPlaceholder, itemWidth: 200, itemHeight: 300});
    return tree;
  });
  try {
    await act(() => host.mount());
    const scrollView = nodes(tree).find(n => n.type === 'AnimatedScrollView');
    await act(() => scrollView.props.onLayout({nativeEvent: {layout: {width: 1000}}}));
    const snapshotCounts = new Map(renderCounts);
    const cards = nodes(tree).filter(n => n.type === 'Card');
    assert.ok(cards.length >= 4);
    await act(() => cards[1]!.props.onFocus());
    await act(() => cards[2]!.props.onFocus());
    assert.deepEqual(renderCounts, snapshotCounts, 'moving focus across WindowedRow cells reuses cached elements');
  } finally {await host.unmount();}
});

test('ArtFrame and Focusable skip no-op mount animations, lazy-mount rings, and respect lite glow/shadow policy', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: true, width: 1920});
  let glow = false, shadows = false, lite = false;
  let timingCalls = 0, animatedStyleCalls = 0, sharedValueCalls = 0;
  const reanimated = {
    default: {View: 'AnimatedView', createAnimatedComponent: (C: any) => C},
    useSharedValue: <T,>(v: T) => {sharedValueCalls++; return React.useRef({value: v}).current;},
    useAnimatedStyle: (fn: () => unknown) => {animatedStyleCalls++; return fn();},
    withTiming: <T,>(v: T) => {timingCalls++; return v;},
  };

  const Pressable = React.forwardRef(({children, style, ...props}: Record<string, unknown>, ref: unknown) =>
    React.createElement(
      'Pressable',
      {...props, ref, style: typeof style === 'function' ? (style as (state: {pressed: boolean}) => unknown)({pressed: false}) : style},
      (typeof children === 'function' ? (children as (state: {pressed: boolean}) => React.ReactNode)({pressed: false}) : children) as React.ReactNode,
    ),
  );
  const {ArtFrame, CardFrame, Scrim} = await screenModule(new URL('../src-next/kit/cards/primitives.tsx', import.meta.url), {
    react,
    'react-native': {Pressable, StyleSheet: {absoluteFill: {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, flatten}, Text: 'Text', View: 'View'},
    'react-native-reanimated': reanimated,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../browse/useTouchHold': {useTouchHold: () => ({phase: 'idle', handlers: {}, consumePress: () => false, end() {}, cancel() {}})},
    '../../platform/haptics': {touchMenuHaptic: async () => {}},
    '../../platform/menu-key': {registerFocusedMenu: () => () => {}},
    '../Icon': {Icon: 'Icon'},
    '../selection/index': {SelectionHoldFeedback: 'SelectionHoldFeedback'},
    '../theme': {nativeType: () => ({}), useTheme: () => theme},
    '../useMotion': {useMotion: () => ({lite, transforms: true, effects: {glow, shadows}, timing: () => ({duration: 120})})},
    '../focus': {useCovered: () => false, useFocusTarget: () => ({waiting: false, onFocus() {}, onBlur() {}}), useFocusWaiting: () => false, useLayerCovered: () => false},
    '../controls/touch-focus': {focusFromTouch: () => false, noteTouch() {}},
    '../live/GuideProgrammeTitle': {GuideProgrammeTitle: 'GuideProgrammeTitle'},
    '../layout/cinematic': {formatHumanIsoDatesInText: (s: string) => s},
    '../overlays/OverlayHost': {useInTopLayer: () => true},
    './model': cardModel,
  });

  // 1. Resting TV ArtFrame mounts zero ring layers and allocates zero Reanimated hooks
  const artHost = await fabricHost();
  try {
    await artHost.render(React.createElement(ArtFrame, {height: 225, focused: false, holding: false}, null));
    assert.equal(timingCalls, 0, 'resting ArtFrame fires zero no-op withTiming animations on mount');
    assert.equal(animatedStyleCalls, 0, 'resting TV ArtFrame registers zero useAnimatedStyle mappers');
    assert.equal(sharedValueCalls, 0, 'resting TV ArtFrame allocates zero useSharedValue mutables');
    const initialRings = nodes(artHost.root).filter(n => n.type === 'AnimatedView');
    assert.equal(initialRings.length, 0, 'resting TV ArtFrame mounts zero AnimatedView ring/hover layers');

    // 2. Focus + hold with glow:false, shadows:false lazily mounts focus & selection rings WITHOUT boxShadow
    await artHost.render(React.createElement(ArtFrame, {height: 225, focused: true, holding: true}, null));
    const focusedRings = nodes(artHost.root).filter(n => n.type === 'AnimatedView');
    assert.equal(focusedRings.length, 2, 'focus + hold lazily mounts focus and selection AnimatedView rings');
    assert.ok(focusedRings.every(n => flatten(n.props.style).boxShadow === undefined), 'lite glow:false omits TV focus boxShadow glow');
    assert.ok(focusedRings.every(n => flatten(n.props.style).shadowRadius === undefined), 'lite shadows:false omits holding drop shadow');

    // 3. Full tier (glow: true, shadows: true) restores boxShadow & holding shadow
    glow = true; shadows = true;
    await artHost.render(React.createElement(ArtFrame, {height: 225, focused: true, holding: true}, null));
    const fullRings = nodes(artHost.root).filter(n => n.type === 'AnimatedView');
    assert.ok(fullRings.some(n => Array.isArray(flatten(n.props.style).boxShadow)), 'full tier paints TV focus boxShadow glow');
    assert.ok(fullRings.some(n => flatten(n.props.style).shadowRadius === 20), 'full tier paints holding drop shadow');
  } finally {await artHost.unmount();}

  // 3b. Lite tier CardFrame + ArtFrame allocate zero Reanimated shared values/mappers even when focused
  lite = true; glow = false; shadows = false; animatedStyleCalls = 0; sharedValueCalls = 0;
  const liteCardHost = await fabricHost();
  try {
    await liteCardHost.render(React.createElement(
      CardFrame as React.ComponentType<any>,
      {title: 'Sample', onNavigate() {}, children: (s: any) => React.createElement(ArtFrame, {height: 225, focused: s.focused, holding: s.holding}, null)},
    ));
    assert.equal(animatedStyleCalls, 0, 'lite CardFrame + ArtFrame register zero useAnimatedStyle mappers on mount');
    assert.equal(sharedValueCalls, 0, 'lite CardFrame + ArtFrame allocate zero useSharedValue mutables on mount');
    const cardPressable = nodes(liteCardHost.root).find(n => n.type === 'Pressable')!;
    cardPressable.props.onFocus({});
    await liteCardHost.settle();
    assert.equal(animatedStyleCalls, 0, 'lite CardFrame + ArtFrame register zero useAnimatedStyle mappers even when focused');
    assert.equal(sharedValueCalls, 0, 'lite CardFrame + ArtFrame allocate zero useSharedValue mutables even when focused');
    assert.equal(nodes(liteCardHost.root).filter(n => n.type === 'AnimatedView').length, 0, 'lite CardFrame + ArtFrame mount zero AnimatedView layers');
  } finally {await liteCardHost.unmount();}
  lite = false;

  // 4. Scrim uses native View experimental_backgroundImage instead of react-native-svg
  let scrimTree: any;
  const scrimHost = createFabricHookHost(() => {scrimTree = Scrim({start: 0.45, opacity: 0.9}); return scrimTree;});
  try {
    await act(() => scrimHost.mount());
    assert.equal(scrimTree.type, 'View');
    assert.match(flatten(scrimTree.props.style).experimental_backgroundImage, /^linear-gradient\(to bottom,/);
  } finally {await scrimHost.unmount();}

  // 5. Focusable skips mount animations, lazy-mounts rings, and respects lite glow flag
  timingCalls = 0; glow = false; animatedStyleCalls = 0;
  const {Focusable, LiteFocusable} = await screenModule(new URL('../src-next/kit/controls/Focusable.tsx', import.meta.url), {
    react,
    'react-native': {Pressable, StyleSheet: {create: (s: any) => s, flatten}, View: 'View'},
    'react-native-reanimated': reanimated,
    '@portico/design': {fieldSpec, focusSpec},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({lite, transforms: true, effects: {glow}, timing: () => ({duration: 120})})},
    './control-model': controlModel,
    './useFocusedMenu': {useFocusedMenu() {}},
    '../overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({interactive: true})},
    '../overlays/OverlayHost': {useInTopLayer: () => true},
    '../focus': {useCovered: () => false, useFocusTarget: () => ({waiting: false, onFocus() {}, onBlur() {}}), useLayerCovered: () => false},
    '../dev-observation': {useNativeObservation: () => ({ref: undefined, recordFocus() {}, recordDeclaredStyle() {}})},
    './touch-focus': {focusFromTouch: () => false, noteTouch() {}},
  });

  const focusHost = await fabricHost();
  try {
    await focusHost.render(React.createElement(Focusable, {focusKind: 'button'}, 'Play'));
    assert.equal(timingCalls, 0, 'unfocused Focusable fires zero no-op withTiming animations on mount');
    assert.equal(nodes(focusHost.root).filter(n => n.type === 'AnimatedView').length, 0, 'unfocused Focusable mounts zero ring AnimatedViews');

    const pressable = nodes(focusHost.root).find(n => n.type === 'Pressable')!;
    pressable.props.onFocus({});
    await focusHost.settle();
    const focusRings = nodes(focusHost.root).filter(n => n.type === 'AnimatedView');
    assert.equal(focusRings.length, 2, 'focused TV Focusable lazily mounts its rings');
    assert.ok(focusRings.every(n => flatten(n.props.style).boxShadow === undefined), 'lite tier omits Focusable TV boxShadow glow');
  } finally {await focusHost.unmount();}

  // 5b. Lite-tier Focusable (Vega Kepler) allocates zero Reanimated shared values, mappers, or AnimatedViews even when focused
  lite = true; glow = false; timingCalls = 0; animatedStyleCalls = 0; sharedValueCalls = 0;
  const liteFocusHost = await fabricHost();
  try {
    await liteFocusHost.render(React.createElement(LiteFocusable, {focusKind: 'button'}, 'Play'));
    assert.equal(animatedStyleCalls, 0, 'lite Focusable registers zero useAnimatedStyle mappers on mount');
    assert.equal(sharedValueCalls, 0, 'lite Focusable allocates zero useSharedValue mutables on mount');
    const pressable = nodes(liteFocusHost.root).find(n => n.type === 'Pressable')!;
    pressable.props.onFocus({});
    await liteFocusHost.settle();
    assert.equal(animatedStyleCalls, 0, 'lite Focusable registers zero useAnimatedStyle mappers even when focused');
    assert.equal(sharedValueCalls, 0, 'lite Focusable allocates zero useSharedValue mutables even when focused');
    assert.equal(nodes(liteFocusHost.root).filter(n => n.type === 'AnimatedView').length, 0, 'lite Focusable mounts zero AnimatedView layers');
  } finally {await liteFocusHost.unmount();}
  lite = false;
});

test('Artwork keeps Picture source referentially stable across re-renders and BookSpine uses native linear-gradient', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: false, width: 390});
  const capturedSources: unknown[] = [];
  const {Artwork, BookSpine} = await screenModule(new URL('../src-next/kit/artwork/Artwork.tsx', import.meta.url), {
    react,
    'react-native': {
      Animated: {Value: class {constructor(public v: number) {} stopAnimation() {} setValue(v: number) {this.v = v;}}, View: 'AnimatedView', timing: () => ({start: (cb?: any) => cb?.({finished: true})})},
      Image: 'Image',
      PixelRatio: {get: () => 2},
      StyleSheet: {absoluteFillObject: {position: 'absolute', inset: 0}, create: (s: any) => s},
      View: 'View',
    },
    '../../platform/ArtworkPipeline': {
      sizedUri: (uri: string) => uri,
      useArtworkPlacement: () => null,
      useArtworkSlot: () => ({cached: true, recovering: false, active: true, attempt: 0, gaveUp: false, loaded() {}, failed() {}}),
    },
    '../../platform/artwork-arrival': {artworkArrivalScreen: () => ({register: () => ({ready: (fn: () => void) => fn(), move() {}, retire() {}})})},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useLiteEffects: () => false, useReducedMotion: () => false},
    '../../../../../packages/client-core/src/artwork/index': {artworkDescriptor: () => undefined},
    './model': artworkModel,
    './Picture': {Picture: (props: any) => {capturedSources.push(props.source); return React.createElement('Picture', props);}},
  });

  const source = {uri: 'https://example.test/art/1', cacheKey: 'art-1', headers: {Authorization: 'Bearer x'}};
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = Artwork({source, width: 150, height: 225});
    const scheduled = nodes(tree).find(n => typeof n.type === 'function');
    const scheduledTree = scheduled.type(scheduled.props);
    const pic = nodes(scheduledTree).find(n => typeof n.type === 'function');
    if (pic) pic.type(pic.props);
    return scheduledTree;
  });
  try {
    await act(() => host.mount());
    await act(() => host.rerender());
    assert.equal(capturedSources.length, 2);
    assert.equal(capturedSources[0], capturedSources[1], 'Picture source keeps exact object identity across re-renders');
  } finally {await host.unmount();}

  let spineTree: any;
  const spineHost = createFabricHookHost(() => {spineTree = BookSpine(); return spineTree;});
  try {
    await act(() => spineHost.mount());
    assert.equal(spineTree.type, 'View');
    assert.match(flatten(spineTree.props.style).experimental_backgroundImage, /^linear-gradient\(to right,/);
  } finally {await spineHost.unmount();}
});

test('TV LibraryPage keeps per-shelf renderItem stable across hero updates without hooks on LibraryPage', async () => {
  const minimalReact = {
    useCallback: <T,>(fn: T) => fn,
    default: {Fragment: 'Fragment', createElement: (type: unknown, props: object, ...children: unknown[]) => ({type, props: {...props, children}})},
  };
  const focusCalls: string[] = [];
  const rememberCalls: string[] = [];
  const entryA = {id: 'show-1', libraryId: 'tv-lib', kind: 'show', title: 'Andor'};
  const entryB = {id: 'show-2', libraryId: 'tv-lib', kind: 'show', title: 'Severance'};
  let currentPreview: any = entryA;
  let focusHandler = (item: any) => focusCalls.push(`v1:${item.id}`);
  let rememberHandler = (rowId: string, focusId: string) => rememberCalls.push(`r1:${rowId}:${focusId}`);
  const state = {library: {id: 'tv-lib', name: 'TV Shows', kind: 'tv'}, tab: {id: 'discover', shows: 'rows'}, phase: 'ready', discover: {}};
  const makeView = () => ({
    state, t: (k: string) => k, active: {visible: true}, tabs: {items: [], value: 'discover', onValueChange: () => {}},
    rememberShelf: rememberHandler,
    shelves: [{id: 'popular', title: 'Popular', entries: [entryA, entryB], shape: 'poster', focus: {id: 'row-0', edges: {}},
      onVisibleRange: () => {}, onLayout: () => {}, onCardFocus: focusHandler}],
    discoverHero: {preview: {id: currentPreview.id, title: currentPreview.title, entry: currentPreview}, repeating: false, setRepeating: () => {},
      scroll: {}, setRowsTop: () => {}, setViewportHeight: () => {}, showBackdrops: true},
  });
  const {LibraryPage} = await screenModule(new URL('../src-next/pages/tv/library/LibraryPage.tsx', import.meta.url), {
    '../saved/SavedDirectoryPage': {SavedTVDirectory: 'SavedTVDirectory'},
    react: minimalReact, 'react-native': {View: 'View'}, '@portico/design': {heroSpec: {tvHome: {canvasWidth: 1920, artwork: 900}}},
    '../../../kit/frames': {BrowseFrame: 'BrowseFrame'}, '../../../kit/frames/BrowseGrid': {BrowseGrid: 'BrowseGrid'},
    '../../../kit/browse': {BrowseToolbar: 'Toolbar', FilteredEmpty: 'FilteredEmpty'},
    '../../../kit/browse/LibraryCard': {LibraryCard: 'LibraryCard'}, '../../../kit/browse/LibraryShelf': {LibraryShelf: 'LibraryShelf'},
    '../../../kit/browse/LibraryFilterFields': {useLibraryFrameFilters: () => ({open: false})},
    '../../../kit/layout': {AlphabetRail: 'Alphabet', TVFocusHero: 'TVFocusHero', TVFocusHeroBackdrop: 'TVFocusHeroBackdrop',
      tvFocusHeroSpec: {backdropHeight: 900}, useTVFocusHero: ({focusedEntry}: any) => focusedEntry},
    '../../../kit/home': {HomeHeroArt: 'HomeHeroArt', HomeHeroFacts: 'HomeHeroFacts', HomeHeroReason: 'HomeHeroReason', HomeRemoteHint: 'HomeRemoteHint'},
    '../../../kit/states': {StateView: 'StateView'}, '../../../kit/artwork': {Artwork: 'Artwork'}, '../../../kit/overlays': {Banner: 'Banner'},
    '../../../kit/focus': {FocusItem: 'FocusItem'}, '../../../kit/music/MusicMixesRow': {MusicMixesRow: 'MusicMixesRow'},
    '../../../screens/home/model': {homeCardText: () => ({title: '', caption: [], detail: []})},
    '../../shared/library/useLibrary': {useTVLibrary: makeView, useTVLibraryGrid: () => ({}), nativeLibraryEntryKey: (e: any) => e.id},
  });

  const runtime = {text: {}, artwork: (p: string) => ({uri: p}), ambient: (p: string) => ({uri: p}), onArtworkError: () => {}};
  const props = {runtime, destination: {}, actions: {}};
  const frame1 = LibraryPage(props);
  const shelf1 = nodes(frame1).find(n => n.type === 'LibraryShelf');
  assert.ok(shelf1);

  currentPreview = entryB;
  focusHandler = (item: any) => focusCalls.push(`v2:${item.id}`);
  rememberHandler = (rowId: string, focusId: string) => rememberCalls.push(`r2:${rowId}:${focusId}`);
  const frame2 = LibraryPage(props);
  const shelf2 = nodes(frame2).find(n => n.type === 'LibraryShelf');
  assert.equal(shelf1.props.renderItem, shelf2.props.renderItem, 'shelf renderItem keeps identity across hero preview re-renders');

  const card = shelf2.props.renderItem(entryB, {id: 'c2', focusId: 'f2', onFocus() {}, onBlur() {}}, 180);
  card.props.onFocus();
  assert.deepEqual(focusCalls, ['v2:show-2'], 'cached renderItem forwards latest onCardFocus handler');
  assert.deepEqual(rememberCalls, ['r2:row-0:f2'], 'cached renderItem forwards latest rememberShelf handler');
});
