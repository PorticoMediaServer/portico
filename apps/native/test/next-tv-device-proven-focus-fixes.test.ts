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
import * as hostRefModule from '../src-next/kit/focus/useHostRef.ts';
import * as cardModel from '../src-next/kit/cards/model.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import * as landingStoreModule from '../src-next/screens/watch/landing-store.ts';
import * as tvPlayPause from '../src-next/platform/tv-play-pause.ts';
import {createFabricHookHost} from './helpers/fabric-hooks.mjs';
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
    panelBound.ref({nativeTag: 100, requestTVFocus() {}});
    await panelDriver.flush();
    const afterAttach = panelTargetRenders;
    for (let i = 1; i <= 36; i++) {
      registry.attach({regionId: 'watch-panel', childId: `row-${i}`}, {nativeTag: 100 + i, requestTVFocus() {}});
    }
    await panelDriver.flush();
    assert.equal(panelTargetRenders, afterAttach, 'sibling mounts in a held panel cause zero target re-renders');
  } finally {
    await panelDriver.unmount();
  }

  // Horizontal Home shelf: mounting a far card does not re-render middle cards whose edges are unchanged.
  registry.configure({id: 'row-below', orientation: 'horizontal', order: ['b0']});
  registry.attach({regionId: 'row-below', childId: 'b0'}, {nativeTag: 500, requestTVFocus() {}});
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
    middleBound.ref({nativeTag: 201, requestTVFocus() {}});
    await rowDriver.flush();
    assert.equal(middleBound.nextFocusDown, 500);
    const settled = middleRenders;
    registry.attach({regionId: 'row-top', childId: 'c3'}, {nativeTag: 203, requestTVFocus() {}});
    registry.attach({regionId: 'row-top', childId: 'c2'}, {nativeTag: 202, requestTVFocus() {}});
    await rowDriver.flush();
    assert.equal(middleRenders, settled, 'attaching sibling cards in the same shelf does not re-render unaffected cards');

    // Changing the resolved nextFocusDown handle DOES re-render immediately.
    registry.attach({regionId: 'row-below', childId: 'b0'}, null);
    registry.attach({regionId: 'row-below', childId: 'b0'}, {nativeTag: 501, requestTVFocus() {}});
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
