// @fabric-react
import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import * as playerCore from '../../../packages/player-core/src/index.ts';
import {channelSeconds} from '../../../packages/client-core/src/playback/linear-protocol.ts';
import {channelTint, playbackIdentity} from '../../../packages/client-core/src/presentation/kit-model/index.ts';
import {createTheme} from '../src-next/kit/theme';
import * as registryModule from '../src-next/kit/focus/registry.ts';
import * as cellNav from '../src-next/kit/focus/cell-navigation.ts';
import * as hostRefModule from '../src-next/kit/focus/useHostRef.ts';
import * as cardModel from '../src-next/kit/cards/model.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import * as landingStoreModule from '../src-next/screens/watch/landing-store.ts';
import * as tvPlayPause from '../src-next/platform/tv-play-pause.ts';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {loadWatchChrome} from './helpers/load-watch-chrome.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import * as tvProfileReturn from '../src-next/shell/tv-profile-return.ts';

const descendants = (node: any): any[] =>
  Array.isArray(node) ? node.flatMap(descendants) : node?.props ? [node, ...descendants(node.props.children)] : [];

test('lite CardFrame sets collapsable=false so Fabric never flattens and re-parents focused cards', async () => {
  const theme = createTheme({isTV: true, width: 1920});
  const native = {
    Pressable: 'Pressable',
    StyleSheet: {absoluteFill: {position: 'absolute'}, flatten: (value: any) => value},
    Text: 'Text',
    View: 'View',
  };
  const animated = {
    default: {View: 'AnimatedView'},
    useAnimatedStyle: (fn: () => any) => fn(),
    useSharedValue: (value: any) => React.useRef({value}).current,
    withTiming: (value: any) => value,
  };
  const mod = await screenModule(new URL('../src-next/kit/cards/primitives.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': native,
    'react-native-reanimated': animated,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../browse/useTouchHold': {useTouchHold: () => ({phase: 'idle', handlers: {onTouchStart() {}, onTouchMove() {}, onTouchEnd() {}, onTouchCancel() {}}, consumePress: () => false, end() {}, cancel() {}})},
    '../../platform/haptics': {touchMenuHaptic: async () => {}},
    '../../platform/menu-key': {registerFocusedMenu: () => () => {}},
    '../Icon': {Icon: 'Icon'},
    '../selection/index': {SelectionHoldFeedback: 'SelectionHoldFeedback'},
    '../theme': {nativeType: () => ({}), useTheme: () => theme},
    '../useMotion': {useMotion: () => ({lite: true, transforms: true, reduce: false, timing: () => ({})})},
    '../focus': {usePageRail: () => undefined,
      useCovered: () => false,
      useLayerCovered: () => false,
      useFocusWaiting: () => false,
      useFocusTarget: () => ({ref() {}, testID: 'card-1', waiting: false, onFocus() {}, onBlur() {}}),
    },
    '../controls/touch-focus': {focusFromTouch: () => false, noteTouch() {}},
    '../live/GuideProgrammeTitle': {GuideProgrammeTitle: 'GuideProgrammeTitle'},
    '../layout/cinematic': {formatHumanIsoDatesInText: (value: string) => value},
    '../overlays/OverlayHost': {useInTopLayer: () => true},
    './model': cardModel,
  });

  let tree: any;
  const driver = createFabricHookHost(() => {
    tree = mod.CardFrame({
      title: 'Test Movie',
      width: 240,
      onNavigate() {},
      children: () => React.createElement('View', {testID: 'card-content'}),
    });
  });
  await driver.mount();
  try {
    assert.equal(tree.type, 'View', 'lite CardFrame renders a plain View instead of AnimatedCardScale');
    assert.equal(tree.props.collapsable, false, 'lite CardFrame sets collapsable=false to prevent Fabric view flattening');
    const pressable = descendants(tree).find(node => node.type === 'Pressable');
    assert.ok(pressable, 'CardFrame wraps its focusable Pressable');
    pressable.props.onFocus();
    await driver.flush();
    assert.equal(tree.type, 'View');
    assert.equal(tree.props.collapsable, false, 'focused lite CardFrame keeps collapsable=false when scale transform is added');
  } finally {
    await driver.unmount();
  }
});

test('useWatchChrome ignores unrelated focus registry structure emits and updates immediately on focus moves', async () => {
  const focusRegistry = registryModule.createFocusRegistry();
  const gesture = () => {
    const value: Record<string, unknown> = {};
    for (const key of ['enabled', 'runOnJS', 'activeOffsetY', 'failOffsetX', 'onEnd']) value[key] = () => value;
    return value;
  };
  const chromeModules = {
    '../../platform/tv-keys': {useTVKeyEvent: () => {}},
    '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
    react: {...React, default: React},
    'react-native': {View: 'View', Text: 'Text', AccessibilityInfo: {announceForAccessibility() {}}, useTVEventHandler: () => {}},
    'react-native-reanimated': {Easing: {linear: (value: number) => value}, default: {View: 'Animated'}, cancelAnimation() {}, useAnimatedStyle: (value: () => unknown) => value(), useSharedValue: (value: unknown) => React.useRef({value}).current, withTiming: (value: unknown) => value},
    'react-native-gesture-handler': {Gesture: {Pan: gesture}, GestureDetector: 'GestureDetector'},
    '../../../../../packages/client-core/src/playback/linear-protocol': {channelSeconds},
    './useSkipPromptMotion': {useSkipPromptMotion: (value: unknown) => ({value, interactive: !!value, bodyStyle: {}, positionStyle: {}})},
    '../../pages/touch/player/PlayerPage': {PlayerPage: 'PlayerPage'},
    '../../pages/touch/player/SidewaysPlayerPage': {SidewaysPlayerPage: 'SidewaysPlayerPage'},
    '../../pages/tv/player/PlayerPage': {TVPlayerPage: 'TVPlayerPage'},
    '../../kit/player/TVControlLabel': {TVControlLabel: 'TVControlLabel'},
    '../../pages/tv/player/GroupPillPage': {TVGroupPill: 'GroupPill'},
    './live-guide': {noLiveGuideSubscription: () => () => {}, emptyLiveGuide: (() => {const snapshot = {}; return () => snapshot;})()},
    './live-actions': {noLiveActionsSubscription: () => () => {}, emptyLiveActions: (() => {const snapshot = {}; return () => snapshot;})()},
    '../../../../../packages/client-core/src/guide/now-next': {nowNext: () => ({})},
    '../../../../../packages/client-core/src/playback-messages': {playbackUserMessage: String},
    '../../kit/live/TVMiniGuide': {NativeMiniGuide: 'MiniGuide'},
    '../../kit/player/PlayerLiveActions': {PlayerLiveActions: 'LiveActions'},
    '../../kit/player/PlayerUpNext': {PlayerUpNext: 'UpNextCard'},
    '../../kit/player/StillWatchingCard': {NativeStillWatchingCard: 'StillWatchingCard'},
    '../../kit/artwork': {Artwork: 'Artwork'},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'Gradient', Path: 'Path', Rect: 'Rect', Stop: 'Stop', Text: 'SvgText'},
    '../../../../../packages/player-core/src': playerCore,
    '../../../../../packages/client-core/src/presentation/kit-model': {playbackIdentity, channelTint},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String, durationText: (seconds: number) => `${Math.round(seconds / 60)} min`},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../kit/controls': {Button: 'Button', Focusable: 'Focusable'},
    '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => focusRegistry},
    '../../kit/Icon': {Icon: 'Icon'},
    '../../kit/theme': {nativeType: () => ({}), useTheme: () => ({isTV: true, colors: {}, space: {controlGap: 12}, type: {body: {}, bodyStrong: {}, caption: {}}})},
    '../../kit/useMotion': {useMotion: () => ({duration: () => 180, timing: () => ({duration: 0})}), useReducedMotion: () => true},
    './controls': {NativeWatchControls},
    './landing-store': landingStoreModule,
    '../../kit/player/WatchTimeline': {NativeWatchTimeline: 'Timeline'},
    '../../kit/useScreenReader': {useScreenReader: () => false},
    '../../platform/tv-play-pause': tvPlayPause,
  };
  const {NativeWatchChrome} = await loadWatchChrome(chromeModules);
  const fence = playerCore.playbackFence({
    kind: 'queue',
    playback: {scope: {serverId: 'server', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane', authority: 'local'}, run: 1},
    sessionId: 'session', itemId: 'item', sourceId: 'version', entryId: 'entry', generation: 1,
  });
  const controls = new NativeWatchControls(true);
  const source = {fence, retired: false, dock: {local: {expanded: true}}, queue: {}, capabilities: {play: true, pause: true, seek: true}, playback: {intent: 'playing', positionSeconds: 17, duration: 100}};
  const playback = {getSnapshot: () => source, toggle: async () => {}};
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  controls.key(fence);

  let renders = 0;
  let lastTree: any;
  const host = createFabricHookHost(() => {
    renders++;
    lastTree = NativeWatchChrome({
      source, controls, playback, text: {t: defaultI18n.t}, quality: 'Original',
      width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30,
      onMinimize() {}, onPanel() {}, reportError(error: unknown) {throw error;},
    });
  });
  await host.mount();
  try {
    focusRegistry.configure({id: 'watch-transport', order: ['watch-toggle']});
    focusRegistry.attach({regionId: 'watch-transport', childId: 'watch-toggle'}, {requestTVFocus() {}});
    focusRegistry.didFocus({regionId: 'watch-transport', childId: 'watch-toggle'});
    await host.flush();
    const settledRenders = renders;

    // Mounting 37 choice rows into watch-panel emits 37+ structure notifications; chrome must not re-render.
    focusRegistry.configure({id: 'watch-panel', hold: true, orientation: 'vertical'});
    for (let i = 0; i < 37; i++) {
      focusRegistry.attach({regionId: 'watch-panel', childId: `watch-choice-${i}`}, {requestTVFocus() {}});
    }
    await host.flush();
    assert.equal(renders, settledRenders, 'mounting 37 panel rows causes zero useWatchChrome re-renders');

    // Genuine focus change to watch-seek updates chrome immediately.
    focusRegistry.configure({id: 'watch-seek-region', order: ['watch-seek']});
    focusRegistry.attach({regionId: 'watch-seek-region', childId: 'watch-seek'}, {requestTVFocus() {}});
    focusRegistry.didFocus({regionId: 'watch-seek-region', childId: 'watch-seek'});
    await host.flush();
    assert.ok(renders > settledRenders, 'real focus change to seek bar re-renders chrome');
    assert.ok(lastTree);
  } finally {
    await host.unmount();
    controls.dispose();
  }
});

test('useFocusTarget skips re-renders when sibling attachments do not change its resolved edge handles', async () => {
  const contexts: {current: unknown}[] = [];
  const controlledReact = {
    ...React, default: React,
    createContext: (current: unknown) => {const context = {current}; contexts.push(context); return context;},
    useContext: (context: {current: unknown}) => context.current,
  };
  const mod = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react: controlledReact,
    'react-native': {Platform: {OS: 'android', isTV: true}, findNodeHandle: (host: {nativeTag: number}) => host.nativeTag, TVFocusGuideView: 'TVFocusGuideView', View: 'View'},
    '../theme': {useTheme: () => ({isTV: true})},
    './registry': registryModule,
    './CoveredLayer': {useLayerCovered: () => false},
    './useHostRef': hostRefModule,
  });

  const registry = registryModule.createFocusRegistry();
  contexts[0]!.current = registry;

  // Held panel: mounting 36 additional sibling rows must cause 0 re-renders on an already-mounted row.
  const host = (nativeTag: number) => ({nativeTag, requestTVFocus() {}}) as unknown as Parameters<typeof registry.attach>[1];
  registry.configure({id: 'watch-panel', hold: true, orientation: 'vertical'});
  contexts[1]!.current = 'watch-panel';
  let panelTargetRenders = 0;
  let panelBound: any;
  const panelDriver = createFabricHookHost(() => {
    panelTargetRenders++;
    panelBound = mod.useFocusTarget({focusId: 'row-0'});
  });
  await panelDriver.mount();
  try {
    panelBound.ref(host(100));
    await panelDriver.flush();
    const afterAttach = panelTargetRenders;
    for (let i = 1; i <= 36; i++) {
      registry.attach({regionId: 'watch-panel', childId: `row-${i}`}, host(100 + i));
    }
    await panelDriver.flush();
    assert.equal(panelTargetRenders, afterAttach, 'sibling mounts in a held panel cause zero target re-renders');
  } finally {
    await panelDriver.unmount();
  }

  // Horizontal Home shelf: mounting a far card does not re-render middle cards whose edges are unchanged.
  registry.configure({id: 'row-below', orientation: 'horizontal', order: ['b0']});
  registry.attach({regionId: 'row-below', childId: 'b0'}, host(500));
  registry.configure({id: 'row-top', orientation: 'horizontal', order: ['c0', 'c1', 'c2', 'c3'], edges: {down: 'row-below'}});
  contexts[1]!.current = 'row-top';
  let middleRenders = 0;
  let middleBound: any;
  const rowDriver = createFabricHookHost(() => {
    middleRenders++;
    middleBound = mod.useFocusTarget({focusId: 'c1'});
  });
  await rowDriver.mount();
  try {
    middleBound.ref(host(201));
    await rowDriver.flush();
    assert.equal(middleBound.nextFocusDown, 500);
    const settled = middleRenders;
    registry.attach({regionId: 'row-top', childId: 'c3'}, host(203));
    registry.attach({regionId: 'row-top', childId: 'c2'}, host(202));
    await rowDriver.flush();
    assert.equal(middleRenders, settled, 'attaching sibling cards in the same shelf does not re-render unaffected cards');

    // Changing the resolved nextFocusDown handle DOES re-render immediately.
    registry.attach({regionId: 'row-below', childId: 'b0'}, null);
    registry.attach({regionId: 'row-below', childId: 'b0'}, host(501));
    await rowDriver.flush();
    assert.equal(middleBound.nextFocusDown, 501, 'changing the resolved neighbor entry handle still updates immediately');
    assert.ok(middleRenders > settled);
  } finally {
    await rowDriver.unmount();
  }
});

test('tvRouteLayerCovered keeps native-shell-routes uncovered on pushed routes and covers it over Search when player/listening opens', async () => {
  const {tvRouteLayerCovered, tvRouteLayerResting} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {OS: 'android', isTV: true}, View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (v: number) => ({value: v}), withTiming: (v: number) => v},
    '@portico/design': {layout: {gutter: {tv: 200}}},
    '../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    '../kit/useMotion': {useMotion: () => ({transforms: true, timing: () => ({duration: 0})})},
    '../kit/navigation/back': {registerBack: () => () => {}},
    '../platform/menu-key': {registerTVMenuFallback: () => () => {}},
    '../platform/tv-menu': {useTVMenuCapture: () => {}},
    '../kit/focus': {...registryModule, CoveredLayer: 'CoveredLayer', CoveredSignal: 'CoveredSignal', createTVLayerStack: () => ({dispose() {}}), provideTVPage: () => () => {}, requestNativeFocus: () => false, tvLayerSpecs: () => [], tvPageModal: () => false, tvRouteLayerKeys: () => [], useFocusRegistry: () => registryModule.createFocusRegistry()},
    './tv-focus': {tvFocusIds: () => ({}), sameDestination: () => false, tvRouteKeepsRail: () => false},
    './HomeScreen': {HomeScreen: 'HomeScreen'},
    '../screens/home/home-start': {canYieldTVHomeMenu: () => true, homeStartModel: () => ({}), resolveTVHomeStart: () => ({kind: 'none'})},
    './model': {authorityKey: () => 'k', canOpenLibrary: () => true, mediumRailMetrics: {width: 80}, sameAuthority: () => true, shellLayout: () => ({left: 0, top: 0, width: 1920, height: 1080, scale: 1})},
    './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
    './TVRail': {TVRail: 'TVRail'},
    './TVProfileMenu': {TVProfileMenu: 'TVProfileMenu'}, './tv-profile-return': tvProfileReturn,
    './NativePlaybackLayer': {NativePlaybackLayer: 'NativePlaybackLayer'},
    './UnreachableLine': {ShellUnreachableLine: 'ShellUnreachableLine'},
    './tv-backdrop': {createTVBackdropStore: () => ({subscribe: () => () => {}, hasLayer: () => false}), TVBackdropStageContext: React.createContext(null), TVRouteBackdropTransparentContext: React.createContext(false)},
    './TVBackdropStage': {KeplerRailScrim: 'KeplerRailScrim', TVBackdropStage: 'TVBackdropStage'},
  });
  // Any pushed route (e.g. album, show details, title) keeps native-shell-routes uncovered.
  assert.equal(tvRouteLayerCovered('route:occ-album', false), false);
  assert.equal(tvRouteLayerCovered('route:occ-album', true), false);
  // Active top-level page: covered on Home/Libraries, uncovered when Search lives in the route layer.
  assert.equal(tvRouteLayerCovered('page', false), true);
  assert.equal(tvRouteLayerCovered('page', true), false);
  // Player or Listening screen on top covers native-shell-routes even when Search is the underlying page.
  assert.equal(tvRouteLayerCovered('player', false), true);
  assert.equal(tvRouteLayerCovered('player', true), true);
  assert.equal(tvRouteLayerCovered('listening', false), true);
  assert.equal(tvRouteLayerCovered('listening', true), true);
  assert.equal(tvRouteLayerCovered(undefined, false), true);
  assert.equal(tvRouteLayerCovered(undefined, true), true);
  // It only waits for a page under a page of the shell; Search is a page of its own in it.
  for (const [top, search, os, resting] of [['page', false, 'android', true], ['page', true, 'android', false], ['route:occ-album', false, 'android', false],
    ['player', false, 'android', false], ['page', false, 'ios', false], ['page', false, 'kepler', false]] as const)
    assert.equal(tvRouteLayerResting(top, search, os), resting, `${top} ${os}`);
});

test('TV TitleFrame omits passive Tabs, starts focus on Play, wires Down from actions to Episodes first, and guards against pre-settle Cast focus pull', async () => {
  const design = await import('../../../packages/design/src/index.ts');
  const {defaultI18n} = await import('../../../packages/i18n/src/index.ts');
  const flat = (style: unknown): Record<string, unknown> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flat))
    : style && typeof style === 'object' ? style as Record<string, unknown> : {};
  const collect = (node: unknown): any[] => {
    if (!node) return [];
    if (Array.isArray(node)) return node.flatMap(collect);
    if (typeof node !== 'object' || !('type' in node)) return [];
    const el = node as {type: unknown; props?: {children?: unknown}};
    return [el, ...collect(el.props?.children)];
  };
  let form: 'tv' | 'phone' = 'tv';
  let startScopeId: string | undefined;
  let lastFolded: boolean | undefined;
  let primaryFocusCalls = 0;
  const scrollCalls: Array<{y: number; animated: boolean}> = [];
  const TitleSectionEdgesContext = React.createContext<Readonly<{up?: string; down?: string}> | undefined>(undefined);
  const {TitleFrame, TitleSection} = await screenModule(new URL('../src-next/kit/frames/TitleFrame.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      ScrollView: 'ScrollView',
      StyleSheet: {absoluteFill: {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, flatten: flat},
      TVFocusGuideView: 'TVFocusGuideView',
      Text: 'Text',
      View: 'View',
      useWindowDimensions: () => ({width: form === 'tv' ? 1920 : 390, height: form === 'tv' ? 1080 : 844}),
    },
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (v: unknown) => React.useRef({value: v}).current,
      withTiming: (v: unknown) => v,
    },
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': design,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../layout/PreviewText': {PreviewText: 'PreviewText'},
    '../controls/Button': {Button: 'Button'},
    '../controls/ActionRow': {ActionRow: 'ActionRow'},
    '../controls/Tabs': {Tabs: 'Tabs'},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../controls/Chip': {Chip: 'Chip'},
    '../artwork/Circles': {PersonCircle: 'PersonCircle'},
    '../Icon': {Icon: 'Icon'},
    '../layout/Lockup': {Lockup: 'Lockup'},
    '../layout/HeroTitleLogo': {HeroTitleLogo: 'HeroTitleLogo'},
    '../layout/Hero': {HeroFactsCentred: React.createContext(false)},
    '../layout/TopBar': {BarSurface: 'BarSurface', RoundBarButton: 'RoundBarButton', roundBarSize: 38},
    '../shell/visual': {alpha: (c: string, o: number) => `${c}@${o}`},
    '../states/SkeletonBlock': {SkeletonBlock: 'SkeletonBlock'},
    '../controls/control-model': {buttonGeometry: () => ({height: 44})},
    '../theme': {useTheme: () => createTheme({isTV: form === 'tv', width: form === 'tv' ? 1920 : 390}), textLines: (n: number) => ({numberOfLines: n})},
    '../focus': {usePageRail: () => undefined,
      FocusRegion: 'FocusRegion',
      FocusWithin: 'FocusWithin',
      StartFocusScope: ({id, children}: any) => {
        startScopeId = id;
        return children;
      },
      TVLoadingFocusHold: 'TVLoadingFocusHold',
    },
    '../useMotion': {useMotion: () => ({reduce: false, lite: true, transforms: true, timing: () => ({duration: 180})})},
    './metrics': {
      FrameReveal: React.createContext(() => {}),
      useFrameMetrics: () => ({form, width: form === 'tv' ? 1920 : 390, gutter: form === 'tv' ? 200 : 16, rightGutter: form === 'tv' ? 96 : 16, headerGap: 28, titleTop: 64, headingGap: 22, sectionGap: 44, bottomClear: 56, cardRadius: 14}),
    },
    './loading': {useFrameLoading: () => ({showSkeleton: false, arrivalStyle: {}})},
    './PageStateFrame': {PageStateFrame: 'PageStateFrame'},
    './title-parts': {QuoteBlock: 'QuoteBlock', TitleSectionEdgesContext, seasonColumn: {width: 330, gap: 70}},
  });

  const makeProps = (scope: string) => ({
    testID: 'watch-title-screen',
    focusScope: scope,
    title: 'Abbott Elementary',
    back: {label: 'Back', onPress() {}},
    primary: {icon: 'i-play', label: 'Play S1 E1', testID: 'watch-title-play', onPress() {}},
    tabs: {
      value: 'episodes',
      onValueChange() {},
      items: [{value: 'episodes', label: 'Episodes'}, {value: 'related', label: 'More like this'}, {value: 'details', label: 'Details'}],
    },
    seasons: {
      tab: 'episodes',
      column: React.createElement('SeasonList', {}),
      episodes: React.createElement('EpisodeShelf', {}),
    },
    onFoldedChange: (folded: boolean) => { lastFolded = folded; },
    children: [
      React.createElement(TitleSection, {key: 'details', tab: 'details'}, React.createElement('DetailsBlock', {})),
    ],
  });

  let currentScope = 'show-abbott-1';
  let tree: any;
  const host = createFabricHookHost(() => {
    const outer = TitleFrame(makeProps(currentScope));
    startScopeId = outer.props.id;
    const inner = outer.props.children;
    tree = inner.type(inner.props);
  });
  await host.mount();
  try {
    const allTV = collect(tree);
    assert.equal(startScopeId, 'watch-title-play', 'TV Show Details starts focus on Play');
    assert.equal(allTV.some(n => n.type === 'Tabs'), false, 'TV TitleFrame omits the passive Tabs strip from both hero and folded header');
    const actionsRegion = allTV.find(n => n.type === 'FocusRegion' && n.props.id === 'title.actions.watch-title-screen.show-abbott-1');
    assert.ok(actionsRegion, 'hero actions FocusRegion is mounted');
    assert.equal(actionsRegion.props.entry, 'watch-title-play');
    assert.equal(
      actionsRegion.props.edges?.down,
      'title.section.watch-title-screen.show-abbott-1.0',
      'pressing Down from hero actions targets section 0 (Seasons/Episodes) explicitly rather than skipping to Cast & Crew',
    );
    assert.equal(lastFolded, false, 'Show Details opens unfolded at head');

    // Attach primaryNode ref (ActionRow primaryRef) so pre-settle stray focus can reclaim Play.
    const actionRowNode = allTV.find(n => n.type === 'ActionRow');
    assert.ok(actionRowNode?.props?.primaryRef, 'ActionRow receives primaryRef callback');
    await act(() => { actionRowNode.props.primaryRef({requestTVFocus: () => { primaryFocusCalls++; }}); });

    const focusWithins = collect(tree).filter(n => n.type === 'FocusWithin');
    assert.equal(focusWithins.length, 3, 'head + Episodes section + Details section FocusWithin wrappers');
    const [headWithin, episodesWithin, detailsWithin] = focusWithins;

    // Stray pre-settle focus arriving in Details (index 1) before head has focused must NOT fold the hero and must reclaim Play.
    await act(() => { detailsWithin.props.onChange(true, null); });
    assert.equal(lastFolded, false, 'stray pre-settle focus in Details does not pull/fold the page down to Cast & Crew');
    assert.ok(primaryFocusCalls >= 1, 'stray pre-settle focus in Details reclaims Play');

    // Once head focuses and user navigates into Episodes (index 0), folding works normally, and changing focusScope resets to head.
    await act(() => { headWithin.props.onChange(true, null); });
    await act(() => { episodesWithin.props.onChange(true, null); });
    assert.equal(lastFolded, true, 'entering Episodes after head focused folds the hero');

    currentScope = 'show-percy-2';
    await act(() => host.rerender());
    assert.equal(lastFolded, false, 'revisiting / switching show scope resets cleanly to head (unfolded)');

    // Non-TV form (phone) still renders interactive Tabs intact.
    form = 'phone';
    await act(() => host.rerender());
    const allPhone = collect(tree);
    assert.equal(allPhone.some(n => n.type === 'Tabs'), true, 'non-TV TitleFrame keeps Tabs intact');
    assert.equal(scrollCalls.length >= 0, true);
  } finally {
    await host.unmount();
  }
});

test('useFocusTarget caches resolveTargetEdgeState across render and useSyncExternalStore snapshot for the same registry revision', async () => {
  const contexts: Array<{current: unknown}> = [];
  const reactWithContext = {
    ...React, default: React,
    createContext: (initial: unknown) => {
      const box = {current: initial};
      contexts.push(box);
      return box as unknown as React.Context<unknown>;
    },
    useContext: (ctx: {current: unknown}) => ctx.current,
  };
  const native = {
    Platform: {OS: 'kepler', isTV: true},
    findNodeHandle: (host: {nativeTag?: number} | null) => host?.nativeTag ?? null,
    TVFocusGuideView: 'TVFocusGuideView',
    View: 'View',
  };
  const mod = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
    react: reactWithContext,
    'react-native': native,
    '../theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    './registry': registryModule,
    './cell-navigation': cellNav,
    './CoveredLayer': {useLayerCovered: () => false},
    './useHostRef': hostRefModule,
  });
  const baseRegistry = registryModule.createFocusRegistry();
  let destinationsCalls = 0;
  const trackedRegistry = {
    ...baseRegistry,
    destinations: (address: Parameters<typeof baseRegistry.destinations>[0]) => {
      destinationsCalls++;
      return baseRegistry.destinations(address);
    },
  };
  contexts[0]!.current = trackedRegistry;
  baseRegistry.configure({id: 'row-cache', orientation: 'horizontal', order: ['a', 'b']});
  contexts[1]!.current = 'row-cache';
  const hostNode = {nativeTag: 700, requestTVFocus() {}} as unknown as Parameters<typeof baseRegistry.attach>[1];
  let bound: any;
  const driver = createFabricHookHost(() => {
    bound = mod.useFocusTarget({focusId: 'a'});
  });
  await driver.mount();
  try {
    bound.ref(hostNode);
    await driver.flush();
    destinationsCalls = 0;
    // Re-rendering without any registry revision change hits the memoized edge cache (0 extra resolveTargetEdgeState calls).
    await act(() => driver.rerender());
    assert.equal(destinationsCalls, 0, 'useFocusTarget reuses cached edge state when registry revision and inputs are unchanged');
  } finally {
    await driver.unmount();
  }
});

test('TV TitleFrame reserves bottom scroll breathing room and reveals bottom Cast & Crew cards (circle + name + role) inside the viewport', async () => {
  const design = await import('../../../packages/design/src/index.ts');
  const {defaultI18n} = await import('../../../packages/i18n/src/index.ts');
  const flat = (style: unknown): Record<string, unknown> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flat))
    : style && typeof style === 'object' ? style as Record<string, unknown> : {};
  const collect = (node: unknown): any[] => {
    if (!node) return [];
    if (Array.isArray(node)) return node.flatMap(collect);
    if (typeof node !== 'object' || !('type' in node)) return [];
    const el = node as {type: unknown; props?: {children?: unknown}};
    return [el, ...collect(el.props?.children)];
  };
  const frames: FrameRequestCallback[] = [];
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = cb => {frames.push(cb); return frames.length;};
  const flushFrames = () => {while (frames.length) frames.shift()!(0);};
  const scrollCalls: Array<{y: number; animated: boolean}> = [];
  const TitleSectionEdgesContext = React.createContext<Readonly<{up?: string; down?: string}> | undefined>(undefined);
  const frameMetrics = {form: 'tv' as const, width: 1920, gutter: 200, rightGutter: 96, headerGap: 28, titleTop: 64, headingGap: 22, sectionGap: 44, bottomClear: 56, cardRadius: 14};
  const tvTheme = createTheme({isTV: true, width: 1920});
  const {TitleFrame, TitleSection} = await screenModule(new URL('../src-next/kit/frames/TitleFrame.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      ScrollView: 'ScrollView',
      StyleSheet: {absoluteFill: {position: 'absolute', top: 0, right: 0, bottom: 0, left: 0}, flatten: flat},
      TVFocusGuideView: 'TVFocusGuideView',
      Text: 'Text',
      View: 'View',
      useWindowDimensions: () => ({width: 1920, height: 1080}),
    },
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (v: unknown) => React.useRef({value: v}).current,
      withTiming: (v: unknown) => v,
    },
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})},
    'react-native-svg': {default: 'Svg', Defs: 'Defs', LinearGradient: 'LinearGradient', Rect: 'Rect', Stop: 'Stop'},
    '@portico/design': design,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../layout/PreviewText': {PreviewText: 'PreviewText'},
    '../controls/Button': {Button: 'Button'},
    '../controls/ActionRow': {ActionRow: 'ActionRow'},
    '../controls/Tabs': {Tabs: 'Tabs'},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../controls/Chip': {Chip: 'Chip'},
    '../artwork/Circles': {PersonCircle: 'PersonCircle'},
    '../Icon': {Icon: 'Icon'},
    '../layout/Lockup': {Lockup: 'Lockup'},
    '../layout/HeroTitleLogo': {HeroTitleLogo: 'HeroTitleLogo'},
    '../layout/Hero': {HeroFactsCentred: React.createContext(false)},
    '../layout/TopBar': {BarSurface: 'BarSurface', RoundBarButton: 'RoundBarButton', roundBarSize: 38},
    '../shell/visual': {alpha: (c: string, o: number) => `${c}@${o}`},
    '../states/SkeletonBlock': {SkeletonBlock: 'SkeletonBlock'},
    '../controls/control-model': {buttonGeometry: () => ({height: 44})},
    '../theme': {useTheme: () => tvTheme, textLines: (n: number) => ({numberOfLines: n})},
    '../focus': {usePageRail: () => undefined, FocusRegion: 'FocusRegion', FocusWithin: 'FocusWithin', StartFocusScope: ({children}: any) => children, TVLoadingFocusHold: 'TVLoadingFocusHold'},
    '../useMotion': {useMotion: () => ({reduce: false, lite: true, transforms: true, timing: () => ({duration: 180})})},
    './metrics': {FrameReveal: React.createContext(() => {}), useFrameMetrics: () => frameMetrics},
    './loading': {useFrameLoading: () => ({showSkeleton: false, arrivalStyle: {}})},
    './PageStateFrame': {PageStateFrame: 'PageStateFrame'},
    './title-parts': {QuoteBlock: 'QuoteBlock', TitleSectionEdgesContext, seasonColumn: {width: 330, gap: 70}},
  });

  let tree: any;
  const host = createFabricHookHost(() => {
    const outer = TitleFrame({
      testID: 'watch-title-screen',
      focusScope: 'show-cast-scroll',
      title: 'Severance',
      back: {label: 'Back', onPress() {}},
      primary: {icon: 'i-play', label: 'Play S1 E1', testID: 'watch-title-play', onPress() {}},
      seasons: {tab: 'episodes', column: React.createElement('SeasonList'), episodes: React.createElement('EpisodeShelf')},
      children: [React.createElement(TitleSection, {key: 'details', tab: 'details'}, React.createElement('DetailsBlock'))],
    });
    const inner = outer.props.children;
    tree = inner.type(inner.props);
  });
  await host.mount();
  try {
    const all = collect(tree);
    const scroller = all.find(n => n.type === 'ScrollView');
    assert.ok(scroller, 'TV TitleFrame mounts its vertical ScrollView');
    const padBottom = flat(scroller.props.contentContainerStyle).paddingBottom as number;
    const bandHeight = design.frameSpec.hero.title.tvFoldedSectionTop;
    assert.ok(padBottom >= 1080 - bandHeight + frameMetrics.bottomClear, `TV ScrollView paddingBottom (${padBottom}) reserves bottom breathing room past folded viewport`);

    // Attach ScrollView ref and pageView ref so align() and reveal(host) execute end-to-end.
    scroller.props.ref.current = {scrollTo: (opts: {y: number; animated: boolean}) => scrollCalls.push(opts)};
    const pageNode = all.find(n => n.type === 'View' && n.props.collapsable === false && n.props.ref);
    assert.ok(pageNode, 'pageView container ref exists');
    pageNode.props.ref.current = {node: 'page'};

    // Simulate layout geometry: Details section starts at y = 1000 (content 400 + section 600),
    // and its bottom Cast & Crew card sits at y = 1980, height = 260 (avatar + 2-line name + 2-line role).
    const animatedContent = all.find(n => n.type === 'AnimatedView' && typeof n.props.onLayout === 'function' && flat(n.props.style).marginTop !== undefined);
    animatedContent.props.onLayout({nativeEvent: {layout: {y: 400}}});
    const sectionViews = all.filter(n => n.type === 'View' && typeof n.props.onLayout === 'function' && flat(n.props.style).gap === frameMetrics.sectionGap && flat(n.props.style).alignSelf === undefined);
    assert.equal(sectionViews.length, 2);
    sectionViews[0].props.onLayout({nativeEvent: {layout: {y: 0}}});
    sectionViews[1].props.onLayout({nativeEvent: {layout: {y: 600}}});

    const [headWithin, episodesWithin, detailsWithin] = all.filter(n => n.type === 'FocusWithin');
    await act(() => {headWithin.props.onChange(true, null);});
    await act(() => {episodesWithin.props.onChange(true, null);});

    // Enter Details directly onto a bottom Cast & Crew CircleCard (y=1980, h=260).
    scrollCalls.length = 0;
    const castCardHost = {
      measureLayout: (_rel: unknown, cb: (x: number, y: number, w: number, h: number) => void) => cb(200, 1980, 200, 260),
    };
    await act(() => {detailsWithin.props.onChange(true, castCardHost);});
    flushFrames();

    assert.ok(scrollCalls.length >= 2, 'entering Details aligns section then reveals bottom Cast & Crew card');
    const alignedY = 400 + 600 - bandHeight;
    assert.equal(scrollCalls[0]!.y, alignedY, 'initial align positions Details top under folded band');
    const finalY = scrollCalls.at(-1)!.y;
    const expectedBottomClear = Math.max(tvTheme.space.xl, frameMetrics.bottomClear) + tvTheme.space.sm;
    assert.ok(finalY > alignedY, 'reveal scrolls further down past section top when Cast & Crew sits below the fold');
    assert.ok(finalY + 1080 >= 1980 + 260 + expectedBottomClear, 'entire Cast & Crew card (circle + name + role + bottom margin) sits cleanly inside viewport');
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    await host.unmount();
  }
});

test('TV Home Back opens left rail before exiting on Android TV / Vega OS and preserves Apple tvOS Menu yield', async () => {
  const focusModel = await import('../src-next/shell/tv-focus.ts');
  const shellModel = await import('../src-next/shell/model.ts');
  const homeStartMod = await import('../src-next/screens/home/home-start.ts');
  const layerStack = await import('../src-next/kit/focus/layer-stack.ts');
  const pageModal = await import('../src-next/kit/focus/tv-page-modal.ts');
  const {createTVPageBack} = await import('../src-next/screens/destinations/tv-page-back.ts');
  const authority = {serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: 'ep', viewerFence: 'vf'};
  const ids = focusModel.tvFocusIds(authority);
  const rowId = ids.row('recent');
  const card0 = {regionId: rowId, childId: 'c0'};
  const card4 = {regionId: rowId, childId: 'c4'};
  const railHome = {regionId: ids.rail, childId: 'home'};

  async function runScenario(os: 'android' | 'kepler' | 'ios') {
    const registry = registryModule.createFocusRegistry();
    const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
      react: {...React, default: React},
      'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
    });
    const menuCaptures: boolean[] = [];
    const {TVShell} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
      react: {...React, default: React},
      'react-native': {Platform: {OS: os, isTV: true}, View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
      'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (v: number) => React.useRef({value: v}).current, withTiming: (v: number) => v},
      '@portico/design': {layout: {gutter: {tv: 200}}},
      '../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
      '../kit/useMotion': {useMotion: () => ({transforms: false, timing: () => ({duration: 0})})},
      '../kit/navigation/back': back,
      '../platform/menu-key': {registerTVMenuFallback: () => () => {}},
      '../platform/tv-menu': {useTVMenuCapture: (capture: boolean) => {menuCaptures.push(capture);}},
      '../kit/focus': {...registryModule, ...layerStack, ...pageModal, CoveredLayer: 'CoveredLayer', CoveredSignal: ({children}: any) => children, useFocusRegistry: () => registry, requestNativeFocus: () => false},
      './tv-focus': focusModel,
      './HomeScreen': {HomeScreen: 'HomeScreen'},
      '../screens/home/home-start': homeStartMod,
      './model': shellModel,
      './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
      './TVRail': {TVRail: 'TVRail'},
      './TVProfileMenu': {TVProfileMenu: () => null}, './tv-profile-return': tvProfileReturn,
      './NativePlaybackLayer': {NativePlaybackLayer: () => null},
      './UnreachableLine': {ShellUnreachableLine: () => null},
      './tv-backdrop': {createTVBackdropStore: () => ({subscribe: () => () => {}, hasLayer: () => false}), TVBackdropStageContext: React.createContext(null), TVRouteBackdropTransparentContext: React.createContext(false)},
      './TVBackdropStage': {KeplerRailScrim: 'KeplerRailScrim', TVBackdropStage: 'TVBackdropStage'},
    });
    const {useTVPageBack} = await screenModule(new URL('../src-next/screens/destinations/useTVPageBack.ts', import.meta.url), {
      react: {...React, default: React},
      '../../kit/focus': {useFocusRegistry: () => registry},
      './tv-page-back': {createTVPageBack},
      '../../kit/navigation/back': back,
    });

    registry.configure({id: ids.rail, orientation: 'vertical', entry: 'home', order: ['home', 'settings']});
    registry.attach(railHome, {requestTVFocus() {registry.didFocus(railHome);}});
    registry.configure({id: rowId, orientation: 'horizontal', entry: 'c0', order: ['c0', 'c1', 'c2', 'c3', 'c4'], edges: {left: ids.rail}});
    registry.attach(card0, {requestTVFocus() {registry.didFocus(card0);}});
    registry.attach(card4, {requestTVFocus() {registry.didFocus(card4);}});
    const settingsCard = {regionId: 'settings.pages', childId: 'profile'};
    registry.configure({id: settingsCard.regionId, orientation: 'vertical', entry: 'profile', order: ['profile']});
    registry.attach(settingsCard, {requestTVFocus() {registry.didFocus(settingsCard);}});

    let destination: any = {kind: 'home'};
    const doc = {
      rows: [{id: 'recent', title: 'Recently Added', kind: 'recent', artworkShape: 'poster', entries: [{id: 'c0', libraryId: 'm', kind: 'movie', title: 'C0'}], start: 0, endpoint: '', privacySensitivity: '', policyState: '', priority: 0, required: false, hideable: true, reorderable: true, critical: false, cursorCapable: false, total: 5, limit: 20, hasMore: false, nextCursor: ''}],
      spotlight: [],
      layout: {revision: 1, rowOrder: ['recent'], hiddenRowIds: []},
    };
    const snapshot = () => ({
      authority, destination, libraries: [], hasLiveTV: false, profile: {id: 'prof', name: 'Owner'},
      account: {actions: []}, selectionActive: false, contentVisible: true,
      homeVisible: destination.kind === 'home', homeObscured: false, mediaExpanded: false,
    });
    const runtime: any = {
      home: {subscribe: () => () => {}, getSnapshot: () => ({document: doc, phase: 'ready'})},
      navigation: {subscribe: () => () => {}, getSnapshot: () => ({route: {kind: 'shell', destination}, revision: 1, authority}), presentationStack: () => [{occurrence: '1', route: {kind: 'shell', destination}}]},
      getSnapshot: snapshot,
      onDestination(next: any) {destination = next;},
      scrollToTop() {},
      registerScrollToTop: () => () => {},
      renderRoutes: (opts: any) => opts?.rail ?? null,
      renderSelection: () => null,
      renderDestination: () => null,
    };

    const shellHost = createFabricHookHost(() => TVShell({runtime, snapshot: snapshot()}));
    const pageBackHost = createFabricHookHost(() => useTVPageBack(runtime, {kind: 'home'}, true, {
      backEnabled: !focusModel.tvHomeBackOpensRail(os),
      registerTop: true,
      current: () => destination.kind === 'home',
      start: () => registry.entryAddress(card0.regionId),
      atTop: () => true,
      scrollTop() {},
    }));
    await act(async () => {await shellHost.mount(); await pageBackHost.mount();});
    try {
      if (os === 'android' || os === 'kepler') {
        // 1. Back from partway through a Home shelf (Card 4) opens left rail instead of exiting.
        await act(() => {registry.didFocus(card4);});
        assert.equal(back.dispatchBack(), true, `${os}: Back from Home Card 4 opens left rail`);
        assert.equal(registry.capture()?.regionId, ids.rail, `${os}: focus moves into left rail`);

        // 2. Second Back while already in the left rail on Home yields cleanly to exit app.
        assert.equal(back.dispatchBack(), false, `${os}: second Back in left rail on Home yields to exit`);

        // 3. Back from Home Row 0 Card 0 also opens left rail first.
        await act(() => {registry.didFocus(card0);});
        assert.equal(back.dispatchBack(), true, `${os}: Back from Home Card 0 opens left rail`);
        assert.equal(registry.capture()?.regionId, ids.rail);
        assert.equal(back.dispatchBack(), false, `${os}: second Back in rail exits cleanly`);

        // 4. Back while in left rail on Settings still closes rail back to Settings (does not exit).
        destination = {kind: 'settings'};
        await act(async () => {await shellHost.rerender();});
        await act(() => {registry.didFocus(settingsCard); registry.didFocus(railHome);});
        assert.equal(back.dispatchBack(), true, `${os}: Back from rail on Settings closes rail back to page`);
        assert.equal(registry.capture()?.regionId, settingsCard.regionId);
      } else {
        // Apple tvOS: row 0 keeps its remembered entry address so Menu never gets trapped trying
        // to focus an offscreen card 0 under the side menu; Menu on row 0 yields cleanly to tvOS.
        await act(() => {registry.didFocus(card4);});
        assert.equal(menuCaptures.at(-1), false, 'tvOS releases Menu capture on row 0 remembered start so Menu yields straight to Apple TV home screen');
        assert.equal(back.dispatchBack(), false, 'tvOS Menu at Home start yields cleanly');
      }
    } finally {
      await pageBackHost.unmount();
      await shellHost.unmount();
    }
  }

  await runScenario('android');
  await runScenario('kepler');
  await runScenario('ios');
});

test('TVShell never exits on fast double Back after returning to Home before commit or during settle, and opens the rail once settled', async () => {
  const focusModel = await import('../src-next/shell/tv-focus.ts');
  const shellModel = await import('../src-next/shell/model.ts');
  const homeStartMod = await import('../src-next/screens/home/home-start.ts');
  const layerStack = await import('../src-next/kit/focus/layer-stack.ts');
  const pageModal = await import('../src-next/kit/focus/tv-page-modal.ts');
  const authority = {serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: 'ep', viewerFence: 'vf'};
  const ids = focusModel.tvFocusIds(authority);
  const rowId = ids.row('recent');
  const card0 = {regionId: rowId, childId: 'c0'};
  const railHome = {regionId: ids.rail, childId: 'home'};
  const routePlay = {regionId: 'route.title.actions', childId: 'play'};

  for (const os of ['android', 'kepler'] as const) {
    const registry = registryModule.createFocusRegistry();
    const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
      react: {...React, default: React},
      'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
    });
    let latestRailProps: any;
    const {TVShell} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
      react: {...React, default: React},
      'react-native': {Platform: {OS: os, isTV: true}, View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
      'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (v: number) => React.useRef({value: v}).current, withTiming: (v: number) => v},
      '@portico/design': {layout: {gutter: {tv: 200}}},
      '../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
      '../kit/useMotion': {useMotion: () => ({transforms: false, timing: () => ({duration: 0})})},
      '../kit/navigation/back': back,
      '../platform/menu-key': {registerTVMenuFallback: () => () => {}},
      '../platform/tv-menu': {useTVMenuCapture: () => {}},
      '../kit/focus': {...registryModule, ...layerStack, ...pageModal, CoveredLayer: 'CoveredLayer', CoveredSignal: ({children}: any) => children, useFocusRegistry: () => registry, requestNativeFocus: () => false},
      './tv-focus': focusModel,
      './HomeScreen': {HomeScreen: 'HomeScreen'},
      '../screens/home/home-start': homeStartMod,
      './model': shellModel,
      './chrome': {nativeScreenChromeHidden: () => false, subscribeNativeScreenChrome: () => () => {}},
      './TVRail': {TVRail: 'TVRail'},
      './TVProfileMenu': {TVProfileMenu: () => null}, './tv-profile-return': tvProfileReturn,
      './NativePlaybackLayer': {NativePlaybackLayer: () => null},
      './UnreachableLine': {ShellUnreachableLine: () => null},
      './tv-backdrop': {createTVBackdropStore: () => ({subscribe: () => () => {}, hasLayer: () => false}), TVBackdropStageContext: React.createContext(null), TVRouteBackdropTransparentContext: React.createContext(false)},
      './TVBackdropStage': {KeplerRailScrim: 'KeplerRailScrim', TVBackdropStage: 'TVBackdropStage'},
    });

    registry.configure({id: ids.rail, orientation: 'vertical', entry: 'home', order: ['home', 'settings'], enabled: true});
    registry.attach(railHome, {
      requestTVFocus() {
        if (registry.config(ids.rail)?.enabled === false) return;
        registry.didFocus(railHome);
      },
    });
    registry.configure({id: rowId, orientation: 'horizontal', entry: 'c0', order: ['c0'], edges: {left: ids.rail}, enabled: true});
    registry.attach(card0, {
      requestTVFocus() {
        if (registry.config(rowId)?.enabled === false) return;
        registry.didFocus(card0);
      },
    });
    registry.configure({id: routePlay.regionId, orientation: 'horizontal', entry: 'play', order: ['play'], enabled: true});
    registry.attach(routePlay, {requestTVFocus() {registry.didFocus(routePlay);}});

    let navStack: Array<{occurrence: string; route: any}> = [{occurrence: '1', route: {kind: 'shell', destination: {kind: 'home'}}}];
    let revision = 1;
    let mediaExpanded = false;
    const navListeners = new Set<() => void>();
    const notifyNav = () => {revision++; for (const l of [...navListeners]) l();};
    const doc = {
      rows: [{id: 'recent', title: 'Recently Added', kind: 'recent', artworkShape: 'poster', entries: [{id: 'c0', libraryId: 'm', kind: 'movie', title: 'C0'}], start: 0, endpoint: '', privacySensitivity: '', policyState: '', priority: 0, required: false, hideable: true, reorderable: true, critical: false, cursorCapable: false, total: 1, limit: 20, hasMore: false, nextCursor: ''}],
      spotlight: [],
      layout: {revision: 1, rowOrder: ['recent'], hiddenRowIds: []},
    };
    const snapshot = () => ({
      authority,
      destination: {kind: 'home' as const},
      libraries: [],
      hasLiveTV: false,
      profile: {id: 'prof', name: 'Owner'},
      account: {actions: []},
      selectionActive: false,
      contentVisible: navStack.at(-1)!.route.kind === 'shell',
      homeVisible: navStack.at(-1)!.route.kind === 'shell',
      homeObscured: false,
      mediaExpanded,
    });
    const runtime: any = {
      home: {subscribe: () => () => {}, getSnapshot: () => ({document: doc, phase: 'ready'})},
      navigation: {
        subscribe: (listener: () => void) => {navListeners.add(listener); return () => navListeners.delete(listener);},
        getSnapshot: () => ({route: navStack.at(-1)!.route, revision, authority}),
        presentationStack: () => navStack,
      },
      getSnapshot: snapshot,
      onDestination() {},
      scrollToTop() {},
      registerScrollToTop: () => () => {},
      renderRoutes: (opts: any) => {
        const railNode = descendants(opts?.rail).find(node => node.type === 'TVRail');
        latestRailProps = railNode?.props;
        registry.configure({
          id: ids.rail,
          orientation: 'vertical',
          entry: 'home',
          order: ['home', 'settings'],
          enabled: !!railNode && railNode.props.enabled !== false,
        });
        return opts?.rail ?? null;
      },
      renderSelection: () => null,
      renderDestination: () => null,
    };

    const shellHost = createFabricHookHost(() => TVShell({runtime, snapshot: snapshot()}));
    await act(async () => {await shellHost.mount();});
    try {
      // 1. Fast double Back after returning from a pushed Title route BEFORE TVShell commits.
      await act(() => {registry.didFocus(card0);});
      navStack = [...navStack, {occurrence: '2', route: {kind: 'title', id: 'm1'}}];
      await act(async () => {notifyNav(); await shellHost.rerender();});
      await act(() => {registry.didFocus(routePlay);});
      // Route pops synchronously in navigation, BEFORE TVShell re-renders (topLayerRef is still route:2).
      navStack = navStack.slice(0, -1);
      revision++;
      assert.equal(back.dispatchBack(), true, `${os}: Back before TVShell commit is handled and does not exit`);
      assert.notEqual(registry.capture()?.regionId, ids.rail, `${os}: rail wait defers until layer transition settles`);

      // TVShell commits the route pop while Home row is still disabled (simulating settle wait / railGuarded=true).
      registry.configure({id: rowId, orientation: 'horizontal', entry: 'c0', order: ['c0'], edges: {left: ids.rail}, enabled: false});
      await act(async () => {notifyNav(); await shellHost.rerender();});
      assert.equal(latestRailProps.enabled, false, `${os}: rail stays guarded during Home restore settle`);
      // Another Back during settle must still be handled (never fall through to OS exit).
      assert.equal(back.dispatchBack(), true, `${os}: Back during railGuarded settle does not exit`);

      // Once Home row re-enables and layer settles, rail automatically focuses and expands.
      await act(async () => {
        registry.configure({id: rowId, orientation: 'horizontal', entry: 'c0', order: ['c0'], edges: {left: ids.rail}, enabled: true});
      });
      await act(async () => {await shellHost.flush();});
      await act(async () => {await shellHost.flush();});
      assert.equal(latestRailProps.expanded, true, `${os}: deferred Back opens rail once settle clears`);
      assert.equal(registry.capture()?.regionId, ids.rail, `${os}: focus lands in rail once settle clears`);
      // Second Back now from inside the rail yields cleanly to exit.
      assert.equal(back.dispatchBack(), false, `${os}: Back from inside rail yields cleanly to OS exit`);

      // 2. Pending rail open is cancelled if Watch opens before settle finishes.
      await act(() => {registry.didFocus(card0); latestRailProps.onExpandedChange(false);});
      mediaExpanded = true;
      await act(async () => {await shellHost.rerender();});
      // Watch closes synchronously, fast Back fires before TVShell commits.
      mediaExpanded = false;
      assert.equal(back.dispatchBack(), true, `${os}: Back right after Watch close before commit is handled`);
      // User re-opens Watch before settle completes -> pending rail open must be cancelled.
      mediaExpanded = true;
      await act(async () => {await shellHost.rerender();});
      mediaExpanded = false;
      await act(async () => {await shellHost.rerender(); await shellHost.flush();});
      assert.equal(latestRailProps.expanded, false, `${os}: cancelled pending rail open does not fire after Watch re-opened and closed`);

      // 3. Android TV first-control recovery focus arrival during settle does NOT cancel a pending rail open.
      const card1 = {regionId: rowId, childId: 'c1'};
      registry.configure({id: rowId, orientation: 'horizontal', entry: 'c0', order: ['c0', 'c1'], edges: {left: ids.rail}, enabled: true});
      registry.attach(card1, {
        requestTVFocus() {
          if (registry.config(rowId)?.enabled === false) return;
          registry.didFocus(card1);
        },
      });
      await act(() => {registry.didFocus(card1);});
      navStack = [...navStack, {occurrence: '3', route: {kind: 'title', id: 'm2'}}];
      await act(async () => {notifyNav(); await shellHost.rerender();});
      await act(() => {registry.didFocus(routePlay);});
      // Route pops synchronously; fast Back arms deferred rail open while Home row is still disabled.
      navStack = navStack.slice(0, -1);
      revision++;
      assert.equal(back.dispatchBack(), true, `${os}: Back before commit arms deferred rail open`);
      registry.configure({id: rowId, orientation: 'horizontal', entry: 'c0', order: ['c0', 'c1'], edges: {left: ids.rail}, enabled: false});
      await act(async () => {notifyNav(); await shellHost.rerender();});
      // Simulate Android TV's own first-control recovery landing on card0 while layers is still settling toward owed card1.
      await act(() => {registry.didFocus(card0);});
      // Once Home row re-enables and layers restores owed card1, the deferred rail open STILL fires!
      await act(async () => {
        registry.configure({id: rowId, orientation: 'horizontal', entry: 'c0', order: ['c0', 'c1'], edges: {left: ids.rail}, enabled: true});
      });
      await act(async () => {await shellHost.flush();});
      assert.equal(latestRailProps.expanded, true, `${os}: Android TV first-control recovery during settle does not cancel deferred rail open`);
      assert.equal(registry.capture()?.regionId, ids.rail, `${os}: focus lands in rail after owed restore completes`);

      // 3b. Moving focus in Home content while not settling (e.g. pre-commit) cancels the pending rail open.
      await act(() => {registry.didFocus(card0); latestRailProps.onExpandedChange(false);});
      navStack = [...navStack, {occurrence: '4', route: {kind: 'title', id: 'm3'}}];
      await act(async () => {notifyNav(); await shellHost.rerender();});
      await act(() => {registry.didFocus(routePlay);});
      navStack = navStack.slice(0, -1);
      revision++;
      assert.equal(back.dispatchBack(), true, `${os}: Back before commit arms deferred rail open`);
      // User moves focus directly onto card1 before TVShell commits the route pop.
      await act(() => {registry.didFocus(card1);});
      await act(async () => {notifyNav(); await shellHost.rerender(); await shellHost.flush();});
      assert.equal(latestRailProps.expanded, false, `${os}: pre-commit Home focus move cancels deferred rail open`);
      assert.notEqual(registry.capture()?.regionId, ids.rail, `${os}: focus does not jump to rail after pre-commit move`);

      // 4. Render-vs-effect gap: if TVShell rendered railGuarded=false before TVRail's effect re-enabled
      // the rail region in the registry, Back must arm and open the rail once enabled (never exit!).
      await act(() => {registry.didFocus(card0);});
      registry.configure({id: ids.rail, orientation: 'vertical', entry: 'home', order: ['home', 'settings'], enabled: false});
      assert.equal(back.dispatchBack(), true, `${os}: Back in render-vs-effect gap while rail region is still disabled must not exit`);
      assert.equal(latestRailProps.expanded, false, `${os}: rail stays collapsed until TVRail effect enables it`);
      await act(() => {
        registry.configure({id: ids.rail, orientation: 'vertical', entry: 'home', order: ['home', 'settings'], enabled: true});
      });
      await act(async () => {await shellHost.flush();});
      assert.equal(latestRailProps.expanded, true, `${os}: deferred Back opens rail as soon as TVRail enables the rail region`);
      assert.equal(registry.capture()?.regionId, ids.rail, `${os}: focus moves into rail once enabled`);

      // 5. Unguarded Home Back yields (returns false) instead of swallowing Back forever ONLY when
      // the rail region IS configured & enabled yet focusRegion(rail) still returns false.
      await act(() => {registry.didFocus(card0); latestRailProps.onExpandedChange(false);});
      registry.attach(railHome, null);
      assert.equal(back.dispatchBack(), false, `${os}: unguarded Home Back yields when enabled rail region refuses focus`);
      assert.equal(latestRailProps.expanded, false, `${os}: failed unguarded focusRegion does not expand rail`);
      // Re-attaching the rail later must not spuriously open a stale deferred rail open.
      registry.attach(railHome, {
        requestTVFocus() {
          if (registry.config(ids.rail)?.enabled === false) return;
          registry.didFocus(railHome);
        },
      });
      await act(async () => {await shellHost.rerender(); await shellHost.flush();});
      assert.equal(latestRailProps.expanded, false, `${os}: failed unguarded focusRegion does not arm openRailAfterSettle`);
    } finally {
      await shellHost.unmount();
    }
  }
});

test('LiteFocusable forwards preferredFocus cleanly without emitting disallowed hasTVPreferredFocus', async () => {
  const {focusSpec} = await import('../../../packages/design/src/index.ts');
  const controlModel = await import('../src-next/kit/controls/control-model.ts');
  const {LiteFocusable} = await screenModule(new URL('../src-next/kit/controls/Focusable.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {
      Platform: {OS: 'kepler', isTV: true},
      Pressable: 'Pressable',
      StyleSheet: {create: (s: any) => s, flatten: (s: any) => s},
      View: 'View',
    },
    'react-native-reanimated': {
      default: {createAnimatedComponent: (c: any) => c, View: 'AnimatedView'},
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (v: unknown) => React.useRef({value: v}).current,
      withTiming: (v: unknown) => v,
    },
    '@portico/design': {fieldSpec: {focusGlow: true}, focusSpec},
    '../theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    '../useMotion': {useMotion: () => ({lite: true, transforms: true, reduce: false, timing: () => ({duration: 0})})},
    './control-model': controlModel,
    './useFocusedMenu': {useFocusedMenu() {}},
    '../overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({visible: true, interactive: true, root: true})},
    '../overlays/OverlayHost': {useInTopLayer: () => true},
    '../focus': {usePageRail: () => undefined,
      useCovered: () => false,
      useLayerCovered: () => false,
      useFocusTarget: ({preferred, preferredBlocked}: {preferred?: boolean; preferredBlocked?: boolean}) => ({
        ref() {}, testID: 'play-btn', waiting: false, preferred: !!preferred && !preferredBlocked, onFocus() {}, onBlur() {},
      }),
    },
    '../dev-observation': {useNativeObservation: (_f: unknown, ref: unknown) => ({ref, recordFocus() {}, recordDeclaredStyle() {}})},
    './touch-focus': {focusFromTouch: () => false, noteTouch() {}},
  });

  let tree: any;
  const host = createFabricHookHost(() => {
    const adapterEl = LiteFocusable.render({focusId: 'play', preferredFocus: true, children: 'Play'}, null);
    tree = adapterEl.type.render(adapterEl.props, null);
  });
  await host.mount();
  try {
    assert.equal(tree.type, 'Pressable');
    assert.equal(tree.props.preferredFocus, true, 'LiteFocusable passes preferredFocus=true to Pressable');
    assert.equal(tree.props.hasTVPreferredFocus, undefined, 'LiteFocusable never emits hasTVPreferredFocus');
  } finally {
    await host.unmount();
  }
});
