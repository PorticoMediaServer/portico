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
    '../focus': {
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
  const {tvRouteLayerCovered} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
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
    './TVProfileMenu': {TVProfileMenu: 'TVProfileMenu'},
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
    '../focus': {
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
