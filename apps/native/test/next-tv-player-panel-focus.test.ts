// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {loadWatchChrome} from './helpers/load-watch-chrome.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {stubsFrom} from './helpers/stubs-from.mjs';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {tvFocusEngine} from './helpers/tv-focus-engine.mjs';
import {liveOverlayPaint} from './helpers/screen-harness.mjs';
import * as useHostRefModule from '../src-next/kit/focus/useHostRef.ts';
import * as cellNav from '../src-next/kit/focus/cell-navigation.ts';
import * as controlModel from '../src-next/kit/controls/control-model.ts';
import {createTheme} from '../src-next/kit/theme';
import {focusSpec} from '@portico/design';
import * as playerCore from '../../../packages/player-core/src/index.ts';
import {parseOptions} from '../../../packages/client-core/src/playback-v1/types.ts';
import {channelSeconds} from '../../../packages/client-core/src/playback/linear-protocol.ts';
import {channelTint, playbackIdentity} from '../../../packages/client-core/src/presentation/kit-model/index.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import {subtitleReason} from '../../../packages/client-core/src/subtitles.ts';
import * as registryModule from '../src-next/kit/focus/registry.ts';
import {NativeWatchControls, type NativeWatchPanel} from '../src-next/screens/watch/controls.ts';
import * as landingStoreModule from '../src-next/screens/watch/landing-store.ts';
import {nativeWatchTracks} from '../src-next/screens/watch/track-identity.ts';
import {nativeWatchPanelRows} from '../src-next/screens/watch/panel-model.ts';
import {nativeWatchSubtitleTiming} from '../src-next/screens/watch/subtitle-timing.ts';
import * as tvPlayPause from '../src-next/platform/tv-play-pause.ts';

globalThis.requestAnimationFrame ??= (run: FrameRequestCallback) => {run(0); return 0;};
globalThis.cancelAnimationFrame ??= () => {};

const fence = playerCore.playbackFence({
  kind: 'queue',
  playback: {scope: {serverId: 'server', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane', authority: 'local'}, run: 1},
  sessionId: 'session', itemId: 'item', sourceId: 'v1', entryId: 'entry', generation: 1,
});
const options = parseOptions({
  itemId: 'item',
  versions: [{
    id: 'v1',
    audio: [{id: 'en-atmos', default: true}, {id: 'fr-aac'}],
    subtitles: [{id: 'en-cc'}, {id: 'es-srt'}],
  }],
  qualities: [{mode: 'original'}, {mode: 'automatic'}, {mode: 'fixed', id: '1080p'}],
  chapters: [{title: 'Prologue', startMs: 0}, {title: 'Chapter Two', startMs: 60_000}],
});
const names = {
  audio: (track: {id: string}) => ({primary: track.id}),
  subtitle: (track: {id: string}) => ({primary: track.id}),
  quality: (choice: {mode: string; id?: string}) => ({primary: choice.id ?? choice.mode}),
  audioFooter: () => [],
  qualityFooter: () => [],
};
const descendants = (node: any): any[] => {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!React.isValidElement(node)) return [];
  const props = (node as any).props;
  const content = node.type === 'TVPlayerPage'
    ? [props.picture, props.tools, props.scrubber, props.transport, props.prompts, props.card, props.leading, props.trailing, props.timeAction, props.identity?.accessory]
    : typeof props.children === 'function' ? props.children({focused: false}) : props.children;
  return [node, ...descendants(content)];
};

test('TV hides all player overlay chrome when any player panel or overlay is open and restores focus to the opener on close', async () => {
  const focusRegistry = registryModule.createFocusRegistry();
  const focusedTargets: string[] = [];
  const releaseTransport = focusRegistry.mountRegion('watch-transport', {});
  focusRegistry.configure({id: 'watch-transport', orientation: 'horizontal', entry: 'watch-toggle'});
  focusRegistry.attach({regionId: 'watch-transport', childId: 'watch-option-quality'}, {
    requestTVFocus: () => {
      focusedTargets.push('watch-option-quality');
      focusRegistry.didFocus({regionId: 'watch-transport', childId: 'watch-option-quality'});
    },
  });
  const gesture = () => {const value: Record<string, unknown> = {}; for (const key of ['enabled', 'runOnJS', 'activeOffsetY', 'failOffsetX', 'onEnd']) value[key] = () => value; return value;};
  const {NativeWatchChrome} = await loadWatchChrome({
    '../../platform/tv-keys': {useTVKeyEvent() {}},
    '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
    react: {...React, default: React},
    'react-native': {View: 'View', Text: 'Text', AccessibilityInfo: {announceForAccessibility() {}}, useTVEventHandler() {}},
    'react-native-reanimated': {Easing: {linear: (value: number) => value}, default: {View: 'Animated'}, cancelAnimation() {}, useAnimatedStyle: (value: () => unknown) => value(), useSharedValue: (value: unknown) => React.useRef({value}).current, withTiming: (value: unknown) => value},
    'react-native-gesture-handler': {Gesture: {Pan: gesture}, GestureDetector: 'GestureDetector'},
    '../../../../../packages/client-core/src/playback/linear-protocol': {channelSeconds},
    './useSkipPromptMotion': {useSkipPromptMotion: () => ({value: undefined, interactive: false, bodyStyle: {}, positionStyle: {}})},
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
    '../../kit/useMotion': {useMotion: () => ({duration: () => 0, timing: () => ({duration: 0})}), useReducedMotion: () => true},
    './controls': {NativeWatchControls},
    './landing-store': landingStoreModule,
    '../../kit/player/WatchTimeline': {NativeWatchTimeline: 'Timeline'},
    '../../kit/useScreenReader': {useScreenReader: () => false},
    '../../platform/tv-play-pause': tvPlayPause,
  });
  const controls = new NativeWatchControls(true);
  const source: any = {
    fence, retired: false, subject: {item: {kind: 'movie', title: 'Dune'}},
    dock: {local: {fence, expanded: true}}, queue: {},
    capabilities: {play: true, pause: true, seek: true, subtitleTrack: true, audioTrack: true},
    playback: {intent: 'playing', positionSeconds: 75, duration: 3600},
  };
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  controls.reveal(fence);
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = NativeWatchChrome({
      source, controls, playback: {getSnapshot: () => source}, text: {locale: 'en-US', t: defaultI18n.t},
      quality: 'Original', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30,
      onMinimize() {}, onPanel() {}, reportError: assert.fail,
    });
  });
  await host.mount();
  try {
    // Initially visible with full TV chrome.
    assert.equal(descendants(tree).find(node => node.type === 'TVPlayerPage').props.chromeVisible, true);
    focusRegistry.didFocus({regionId: 'watch-transport', childId: 'watch-option-quality'});
    const allPanels: NativeWatchPanel[] = ['options', 'subtitles', 'audio', 'quality', 'speed', 'sleep', 'style', 'chapters', 'up-next', 'playback-info', 'episodes'];
    for (const panel of allPanels) {
      await act(() => {controls.open(panel, fence, focusRegistry.capture());});
      assert.equal(controls.getSnapshot().visible, false, `${panel} hides chrome immediately on open`);
      assert.equal(tree, null, `${panel} unmounts all TV player chrome (no squished timeline, title, or transport)`);
      await act(() => {controls.closePanel(fence);});
      const returning = controls.getSnapshot();
      assert.equal(returning.panelReturning, true);
      const returningPage = descendants(tree).find(node => node.type === 'TVPlayerPage');
      assert.equal(returningPage.props.chromeVisible, false, `${panel} keeps chrome hidden while panel slides out`);
      assert.equal(returningPage.props.focus.controls.enabled, false);
      assert.equal(returningPage.props.focus.transport.enabled, false);
      await act(() => {controls.panelExited(fence, returning.panelExitRevision!);});
      const restoredPage = descendants(tree).find(node => node.type === 'TVPlayerPage');
      assert.equal(restoredPage.props.chromeVisible, true, `${panel} restores chrome once exit finishes`);
      assert.equal(restoredPage.props.focus.controls.enabled, true);
      assert.equal(restoredPage.props.focus.transport.enabled, true);
      assert.equal(focusedTargets.at(-1), 'watch-option-quality', `${panel} returns focus to opener`);
    }
    // Watch Together people sheet also hides TV player chrome and disables bar focus regions.
    const pill = descendants(tree).find(node => node.type === 'GroupPill');
    assert.ok(pill);
    await act(() => {pill.props.onSheetChange(true);});
    assert.equal(descendants(tree).find(node => node.type === 'TVPlayerPage').props.chromeVisible, false, 'Watch Together sheet hides TV chrome');
    assert.equal(descendants(tree).find(node => node.type === 'TVPlayerPage').props.focus.controls.enabled, false);
    await act(() => {pill.props.onSheetChange(false);});
    assert.equal(descendants(tree).find(node => node.type === 'TVPlayerPage').props.chromeVisible, true);
  } finally {
    await host.unmount();
    focusRegistry.attach({regionId: 'watch-transport', childId: 'watch-option-quality'}, null);
    releaseTransport();
    controls.dispose();
  }
});

test('TV WatchPanels enters the active section target directly on landing with no premature focusRegion hop or focus stealing', async () => {
  let panelInteractive = false;
  const overlayCalls: {regionId: string | undefined; initialFocusRef: unknown}[] = [];
  const registry = registryModule.createFocusRegistry();
  const focusRegionCalls: string[] = [];
  const trackedRegistry = {...registry, focusRegion: (id: string) => {focusRegionCalls.push(id); return registry.focusRegion(id);}};
  const overlayLayer = {id: 'watch-panel-layer'};
  const OverlayLayer = React.createContext<object | undefined>(undefined);
  const {WatchPanelsPage} = await screenModule(new URL('../src-next/pages/shared/player/WatchPanelsPage.tsx', import.meta.url), stubsFrom('screens/watch', 'pages/shared/player', {
    '../../kit/states': {Quiet: ({children}: any) => children},
    react: {...React, default: React},
    'react-native': {ActivityIndicator: 'Loading', ScrollView: 'Scroll', Text: 'Text', View: 'View'},
    '../../../../../packages/player-core/src': {sameFence: playerCore.sameFence},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String},
    '../../../../../packages/client-core/src/playback-v1/v1-queue-player': {queueVideoKind: () => true},
    '../../../../../packages/client-core/src/subtitles': {subtitleReason},
    '../../kit/overlays': {Dialog: 'Dialog'},
    '../../kit/overlays/TVPanelMotion': {useTVPanelInteractive: () => panelInteractive},
    '../../kit/overlays/OverlayHost': {
      OverlayLayer,
      useOverlayLifecycle(_open: boolean, _modal: boolean, _dismiss: unknown, initialFocusRef?: unknown, _ret?: unknown, _delay?: number, regionId?: string) {
        overlayCalls.push({regionId, initialFocusRef});
        return overlayLayer;
      },
    },
    '../../kit/overlays/surface': {PanelBackground: 'PanelBackground'},
    '../../shell/model': {sameAuthority: () => true},
    '../../kit/artwork': {Artwork: 'Artwork'},
    '../../kit/controls': {Button: 'Button', Focusable: 'Focusable'},
    '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => trackedRegistry},
    '../../kit/Icon': {Icon: 'Icon'},
    '../../kit/theme': {textLines: (count: number) => ({numberOfLines: count, ellipsizeMode: 'tail'}), nativeType: () => ({}), useTheme: () => ({isTV: true, colors: {}, type: {bodyStrong: {}, caption: {}}})},
    './track-identity': {nativeWatchTracks},
    './panel-model': {nativeWatchPanelRows},
    './subtitle-timing': {nativeWatchSubtitleTiming},
    '../../kit/shell/visual': {shellType: () => ({})},
  }));
  const NativeWatchPanels = (props: any) => {const tree: any = WatchPanelsPage(props); return typeof tree?.type === 'function' ? tree.type(tree.props) : tree;};
  const route = {revision: 1};
  const authority = {serverId: 'server', accountId: 'account', profileId: 'profile', epoch: 'epoch', viewerFence: 'v'};
  let source: any = {
    fence, retired: false, dock: {local: {fence, expanded: true}}, options,
    playback: {positionSeconds: 75}, supportedRates: [0.5, 1, 1.5], effectiveRate: 1,
    capabilities: {queueSelection: true},
    queue: {
      view: {
        queue: {id: 'q1', revision: 'r1', currentEntryId: 'e0'},
        items: [{entryId: 'e0', kind: 'episode', title: 'Now'}, {entryId: 'e1', kind: 'episode', title: 'Next Ep'}],
        window: {queueId: 'q1', revision: 'r1', entries: [{entryId: 'e0', available: true, position: 0}, {entryId: 'e1', available: true, position: 1}]},
      },
    },
    session: {id: 'session', itemId: 'item', versionId: 'v1', queue: {entryId: 'entry'}, presentation: {generation: 1, audioTrackId: 'fr-aac', subtitle: {trackId: 'es-srt'}, quality: {mode: 'original'}}},
  };
  let panel: NativeWatchPanel = 'quality';
  const style = {fields: [{key: 'playback.subtitleSize', label: 'Size', current: 'large', values: [{value: 'medium', label: 'Medium'}, {value: 'large', label: 'Large'}]}], apply: async () => {}};
  // Choices start in 'loading' — source.options already supplies rows on frame 0 so watch-choice-original mounts immediately.
  const loadingSnapshot = Object.freeze({phase: 'loading' as const});
  const optionsStore = {subscribe: () => () => {}, getSnapshot: () => loadingSnapshot, load: async () => {}, clear() {}};
  const playback = {getSnapshot: () => source, change: async () => {}, chooseQuality: async () => {}, setRate() {}, selectQueuedEntry: async () => {}};
  let tree: any;
  const host = createFabricHookHost(() => {
    const context: any = {
      source, fence, panelCurrent: () => true, state: {fence, panel, panelOffset: 0},
      layout: {mode: 'full-window'}, renderer: {width: 1920, height: 1080, scale: 1},
      runtime: {text: {locale: 'en-US'}, getSnapshot: () => ({serverName: 'Portico', authority}), navigation: {getSnapshot: () => route, subscribe: () => () => {}}, subscribe: () => () => {}, artwork: () => undefined},
      closePanel() {}, backPanel() {}, openPanel(next: NativeWatchPanel) {panel = next;}, rememberPanel() {},
    };
    tree = NativeWatchPanels({
      context, options: optionsStore, playback, names, style,
      copy: {sessionLead: 'Lead', sessionDefaults: 'Defaults', audioContinues: 'Continues'},
      playbackInfo: () => React.createElement('Info', {}),
      episodes: () => React.createElement('Episodes', {}),
      reportError: assert.fail, renderError: assert.fail,
    });
  });
  await host.mount();
  try {
    // 1. Opening Quality while sliding in (panelInteractive = false):
    assert.deepEqual(focusRegionCalls, [], 'no premature focusRegion call on TV open');
    assert.equal(overlayCalls.at(-1)?.regionId, undefined, 'TV WatchPanels does not let useOverlayLifecycle focusRegion at t=0ms');
    const regionBeforeLand = descendants(tree).find(node => node.type === 'FocusRegion');
    assert.equal(regionBeforeLand.props.entry, 'watch-choice-original');
    assert.equal(regionBeforeLand.props.entryPolicy, 'entry');
    assert.equal(regionBeforeLand.props.enabled, false, 'region stays disabled until slide lands');
    assert.equal(descendants(tree).some(node => node.type === 'Loading'), false, 'source.options renders quality rows on frame 0 without spinner jump');
    assert.deepEqual(descendants(tree).filter(node => node.props.preferredFocus === true).map(node => node.props.focusId), [], 'no row claims preferredFocus before slide lands');

    // 2. Slide lands (panelInteractive = true): ONLY Original gets preferredFocus and ref.
    panelInteractive = true;
    await act(() => host.rerender());
    const regionLanded = descendants(tree).find(node => node.type === 'FocusRegion');
    assert.equal(regionLanded.props.enabled, true);
    assert.equal(regionLanded.props.entry, 'watch-choice-original');
    assert.deepEqual(descendants(tree).filter(node => node.props.preferredFocus === true).map(node => node.props.focusId), ['watch-choice-original']);
    assert.equal(descendants(tree).find(node => node.props.focusId === 'watch-option-subtitles').props.preferredFocus, false);

    // 3. Selecting another quality while staying in the panel must NOT steal preferredFocus onto the new row.
    source = {...source, session: {...source.session, presentation: {...source.session.presentation, quality: {mode: 'fixed', id: '1080p'}}}};
    await act(() => host.rerender());
    assert.deepEqual(descendants(tree).filter(node => node.props.preferredFocus === true).map(node => node.props.focusId), ['watch-choice-original']);

    // 4. Check direct initial target for every other TV player section.
    for (const [nextPanel, expectedEntry] of [
      ['audio', 'watch-choice-fr-aac'],
      ['subtitles', 'watch-choice-es-srt'],
      ['chapters', 'watch-choice-1:60000'],
      ['up-next', 'watch-up-next-entry-e1'],
      ['style', 'watch-style-playback.subtitleSize-large'],
      ['options', 'watch-option-subtitles'],
      ['playback-info', 'watch-info-picture'],
    ] as const) {
      panel = nextPanel;
      await act(() => host.rerender());
      const region = descendants(tree).find(node => node.type === 'FocusRegion');
      assert.equal(region.props.entry, expectedEntry, `${nextPanel} sets FocusRegion entry directly to ${expectedEntry}`);
      assert.equal(region.props.entryPolicy, 'entry', `${nextPanel} uses entryPolicy=entry`);
      if (nextPanel !== 'playback-info') {
        assert.deepEqual(descendants(tree).filter(node => node.props.preferredFocus === true).map(node => node.props.focusId), [expectedEntry], `${nextPanel} gives preferredFocus solely to ${expectedEntry}`);
      }
    }
  } finally {
    await host.unmount();
  }
});

test('TVPanelSlide gates descendant paint interactivity and keeps autoFocus so tvOS unblocks and Android TV never traps on wrapper', async () => {
  const animations: ((done: boolean) => void)[] = [];
  const motion = {reduce: false, timing: () => ({duration: 0})};
  let transitionContext: any, transitionValue: any;
  const reactWithContext = {
    ...React, default: React,
    createContext: (initial: any) => {const ctx = React.createContext(initial); transitionContext = ctx; return ctx;},
    useContext: (ctx: any) => ctx === transitionContext ? transitionValue : React.useContext(ctx),
  };
  const {TVPanelTransition, TVPanelSlide} = await screenModule(new URL('../src-next/kit/overlays/TVPanelMotion.tsx', import.meta.url), {
    react: reactWithContext,
    'react-native': {StyleSheet: {absoluteFill: {}}, TVFocusGuideView: 'TVFocusGuideView'},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useSharedValue: (value: number) => React.useRef({value}).current,
      useAnimatedStyle: (run: () => unknown) => run(),
      cancelAnimation() {},
      withTiming: (value: number, _config: unknown, done?: (complete: boolean) => void) => {if (done) animations.push(done); return value;},
      runOnJS: (run: (...args: any[]) => void) => run,
    },
    '../useMotion': {useMotion: () => motion},
    './native-dismissal': {useNativeModalPresence: () => ({mounted: true, visible: true, onDismiss() {}})},
    './OverlayPaintContext': {
      OverlayPaintProvider: 'OverlayPaintProvider',
      useOverlayPaintMode: () => ({visible: true, interactive: true, root: true}),
      useOverlayPaintReturnCurrent: () => undefined,
    },
  });
  let transitionTree: any, slideTree: any;
  const host = createFabricHookHost(() => {
    transitionTree = TVPanelTransition({open: true, onExited() {}, children: null});
    transitionValue = transitionTree.props.value;
    slideTree = TVPanelSlide({width: 680, children: React.createElement('Child', {})});
  });
  await host.mount();
  try {
    const guideBefore = slideTree.props.children;
    assert.equal(guideBefore.type, 'TVFocusGuideView');
    assert.equal(guideBefore.props.autoFocus, true, 'TVPanelSlide keeps autoFocus so tvOS lifts isTVSelectable when interactive turns true (BUG-063)');
    assert.equal(guideBefore.props.focusable, false, 'TVFocusGuideView stays non-focusable while sliding in');
    assert.equal(guideBefore.props.children.type, 'OverlayPaintProvider');
    assert.equal(guideBefore.props.children.props.mode.interactive, false, 'panel descendants are inert while sliding in');
    await act(async () => {animations.at(-1)!(true); await host.flush();});
    const guideAfter = slideTree.props.children;
    assert.equal(guideAfter.props.autoFocus, true, 'TVPanelSlide keeps autoFocus after landing');
    assert.equal(guideAfter.props.focusable, true, 'TVFocusGuideView becomes focusable once slide lands');
    assert.equal(guideAfter.props.children.props.mode.interactive, true, 'panel descendants become interactive once slide lands');
  } finally {
    await host.unmount();
  }
});

test('BUG-063: TVPanelSlide + held entryPolicy=entry FocusRegion without destinations allows full D-pad Up/Down/Select after landing on both tvOS and Android TV', async () => {
  for (const platform of ['tvos', 'android'] as const) {
    const engine = await tvFocusEngine({platform, width: 1920, height: 1080});
    const R = engine.React;
    const react = {...R, default: R};
    const e = R.createElement;
    const theme = createTheme({isTV: true, width: 1920});
    const motion = {reduce: false, transforms: true, timing: () => ({duration: 0})};
    const paintMod = await screenModule(new URL('../src-next/kit/overlays/OverlayPaintContext.tsx', import.meta.url), {react});
    const coveredMod = await screenModule(new URL('../src-next/kit/focus/CoveredLayer.tsx', import.meta.url), {
      react, 'react-native': engine.native, 'react-native-reanimated': engine.animated, '../theme': {useTheme: () => theme},
    });
    const focusRegionMod = await screenModule(new URL('../src-next/kit/focus/FocusRegion.tsx', import.meta.url), {
      react, 'react-native': engine.native, 'react-native-reanimated': engine.animated,
      '../theme': {useTheme: () => theme}, './registry': registryModule, './cell-navigation': cellNav,
      './CoveredLayer': coveredMod, './useHostRef': useHostRefModule,
    });
    const focus = {...registryModule, ...focusRegionMod, ...coveredMod};
    const {Focusable} = await screenModule(new URL('../src-next/kit/controls/Focusable.tsx', import.meta.url), {
      react, 'react-native': engine.native, 'react-native-reanimated': engine.animated,
      '@portico/design': {focusSpec, fieldSpec: {focusGlow: true}},
      '../theme': {useTheme: () => theme}, '../useMotion': {useMotion: () => motion},
      './control-model': controlModel, './useFocusedMenu': {useFocusedMenu() {}},
      '../overlays/OverlayHost': {useInTopLayer: () => true},
      '../overlays/OverlayPaintContext': paintMod, '../focus': focus,
      '../dev-observation': {useNativeObservation: (_facts: unknown, ref: unknown) => ({ref, recordFocus() {}, recordDeclaredStyle() {}})},
    });
    const slideAnimations: Array<(done: boolean) => void> = [];
    const animatedWithTiming = {
      ...engine.animated,
      withTiming: (value: number, _config: unknown, done?: (complete: boolean) => void) => {if (done) slideAnimations.push(done); return value;},
      runOnJS: (run: (...args: any[]) => void) => run,
    };
    const {TVPanelTransition, TVPanelSlide, useTVPanelInteractive} = await screenModule(new URL('../src-next/kit/overlays/TVPanelMotion.tsx', import.meta.url), {
      react, 'react-native': engine.native, 'react-native-reanimated': animatedWithTiming,
      '../useMotion': {useMotion: () => motion},
      './native-dismissal': {useNativeModalPresence: () => ({mounted: true, visible: true, onDismiss() {}})},
      './OverlayPaintContext': paintMod,
    });
    const registry = registryModule.createFocusRegistry();
    const pressed: string[] = [];
    function Drawer() {
      const interactive = useTVPanelInteractive();
      return e(focus.FocusRegion, {
        id: 'watch-panel', hold: true, orientation: 'vertical', entry: 'row-1', entryPolicy: 'entry', enabled: interactive,
        style: {width: 640, height: 600},
      },
      e(Focusable, {focusId: 'row-1', testID: 'row-1', preferredFocus: interactive, onPress: () => pressed.push('row-1'), style: {width: 600, height: 60}}, 'Audio 1'),
      e(Focusable, {focusId: 'row-2', testID: 'row-2', onPress: () => pressed.push('row-2'), style: {width: 600, height: 60}}, 'Audio 2'),
      e(Focusable, {focusId: 'row-3', testID: 'row-3', onPress: () => pressed.push('row-3'), style: {width: 600, height: 60}}, 'Quality'));
    }
    try {
      await engine.render(e(focus.FocusProvider, {registry},
        e(paintMod.OverlayPaintProvider, {mode: liveOverlayPaint.useOverlayPaintMode()},
          e(TVPanelTransition, {open: true, onExited() {}},
            e(TVPanelSlide, {width: 640, style: {position: 'absolute', right: 0, top: 0, bottom: 0, width: 640}},
              e(Drawer, {}))))));
      assert.equal(engine.focused, undefined, `${platform}: panel stays inert while sliding in`);
      assert.ok(slideAnimations.length > 0, `${platform}: slide animation started`);
      slideAnimations.at(-1)!(true);
      await engine.settle();
      assert.equal(engine.focused, 'row-1', `${platform}: focus lands directly on entry row after slide lands`);
      await engine.press('down');
      assert.equal(engine.focused, 'row-2', `${platform}: D-pad Down moves to second row (no focus trap)`);
      await engine.press('down');
      assert.equal(engine.focused, 'row-3', `${platform}: D-pad Down moves to third row`);
      await engine.press('select');
      assert.deepEqual(pressed, ['row-3'], `${platform}: Select activates focused row`);
      await engine.press('up');
      assert.equal(engine.focused, 'row-2', `${platform}: D-pad Up moves back up`);
    } finally {
      await engine.unmount();
    }
  }
});

test('TVMiniGuide sets FocusBoundary entry directly to the watching channel with entryPolicy=entry and overlay layer', async () => {
  const layerToken = {id: 'mini-guide-layer'};
  const {NativeMiniGuide} = await screenModule(new URL('../src-next/kit/live/TVMiniGuide.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Modal: 'Modal', StyleSheet: {absoluteFill: {}}, Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useSharedValue: (value: number) => React.useRef({value}).current,
      useAnimatedStyle: (run: () => unknown) => run(),
      cancelAnimation() {}, withTiming: (value: number) => value, runOnJS: (run: unknown) => run,
    },
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../shell/model': {shellLayout: () => ({left: 0, top: 0, width: 1920, height: 1080, scale: 1})},
    '../../kit/overlays/surface': {FocusBoundary: 'FocusBoundary'},
    '../../kit/overlays/OverlayHost': {useOverlayLifecycle: () => layerToken},
    '../../kit/live/MiniGuide': {MiniGuideAll: 'MiniGuideAll', MiniGuideHead: 'MiniGuideHead', MiniGuideRow: 'MiniGuideRow'},
    '../../platform/native-blur': {BlurView: 'BlurView', glassRecipe: () => ({nativeBlur: false})},
    '../../kit/theme': {useTheme: () => ({isTV: true, colors: {ink: '#000', text: '#fff', textSecondary: '#ccc', textTertiary: '#999'}, type: {body: {}, tvMiniGuideNote: {}}})},
    '../../kit/useMotion': {useMotion: () => ({reduce: true, timing: () => ({duration: 0})})},
    '../../kit/overlays/TVPanelMotion': {
      useTVPanelPresence: (value: unknown) => ({value, open: value !== undefined, exited() {}}),
      useTVPresentationCompletion: () => ({begin: () => 1, current: () => true, cancel() {}}),
    },
    '../../kit/overlays/native-dismissal': {useNativeModalPresence: () => ({mounted: true, visible: true, onDismiss() {}, onShow() {}, key: 1})},
  });
  const rows = [
    {channel: {kind: 'live', sourceId: 's', id: 'ch1', name: 'One', number: '1', tuneAvailable: true}, watching: false},
    {channel: {kind: 'live', sourceId: 's', id: 'ch2', name: 'Two', number: '2', tuneAvailable: true}, watching: true},
    {channel: {kind: 'live', sourceId: 's', id: 'ch3', name: 'Three', number: '3', tuneAvailable: true}, watching: false},
  ];
  let tree: any;
  const host = createFabricHookHost(() => {
    const outer = NativeMiniGuide({open: true, rows: rows as any, now: 1000, timezone: 'UTC', onSelect() {}, onClose() {}, onFullGuide() {}});
    tree = outer ? (outer.type as any)(outer.props) : null;
  });
  await host.mount();
  try {
    const boundary = descendants(tree).find(node => node.type === 'FocusBoundary');
    assert.equal(boundary.props.entry, 'tv-mini-guide-live/s/ch2');
    assert.equal(boundary.props.entryPolicy, 'entry');
    assert.equal(boundary.props.layer, layerToken);
    const guideRows = descendants(tree).filter(node => node.type === 'MiniGuideRow');
    assert.deepEqual(guideRows.map(row => row.props.preferredFocus), [false, true, false]);
  } finally {
    await host.unmount();
  }
});

test('Wave 4 Android P2: nativeWatchTracks matches plain numeric Media3 audio track IDs and TV chrome forwards onControlsLayout', async () => {
  const numericOptions = parseOptions({
    itemId: 'item',
    versions: [{id: 'v1', audio: [{id: '0', default: true}, {id: '1'}], subtitles: []}],
    qualities: [{mode: 'original'}],
  });
  const baseSource: any = {
    fence, retired: false, dock: {local: {fence, expanded: true}}, options: numericOptions,
    session: {id: 'session', itemId: 'item', versionId: 'v1', queue: {entryId: 'entry'}, presentation: {generation: 1, audioTrackId: '1', quality: {mode: 'original'}}},
    audioTrackSelection: {state: 'applied', command: {binding: {sessionId: 'session', generation: 1}, streamIndex: 1}},
  };
  assert.equal(nativeWatchTracks(baseSource).audio?.id, '1', 'plain numeric audio track ID matches applied streamIndex');
  const prefixedOptions = parseOptions({
    itemId: 'item',
    versions: [{id: 'v1', audio: [{id: 'a0', default: true}, {id: 'a1'}], subtitles: []}],
    qualities: [{mode: 'original'}],
  });
  assert.equal(nativeWatchTracks({...baseSource, options: prefixedOptions, session: {...baseSource.session, presentation: {...baseSource.session.presentation, audioTrackId: 'a1'}}}).audio?.id, 'a1', 'a-prefixed audio track ID still matches applied streamIndex');
  const gesture = () => {const value: Record<string, unknown> = {}; for (const key of ['enabled', 'runOnJS', 'activeOffsetY', 'failOffsetX', 'onEnd']) value[key] = () => value; return value;};
  const {NativeWatchChrome} = await loadWatchChrome({
    '../../platform/tv-keys': {useTVKeyEvent() {}},
    '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
    react: {...React, default: React},
    'react-native': {View: 'View', Text: 'Text', AccessibilityInfo: {announceForAccessibility() {}}, useTVEventHandler() {}},
    'react-native-reanimated': {Easing: {linear: (value: number) => value}, default: {View: 'Animated'}, cancelAnimation() {}, useAnimatedStyle: (value: () => unknown) => value(), useSharedValue: (value: unknown) => React.useRef({value}).current, withTiming: (value: unknown) => value},
    'react-native-gesture-handler': {Gesture: {Pan: gesture}, GestureDetector: 'GestureDetector'},
    '../../../../../packages/client-core/src/playback/linear-protocol': {channelSeconds},
    './useSkipPromptMotion': {useSkipPromptMotion: () => ({value: undefined, interactive: false, bodyStyle: {}, positionStyle: {}})},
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
    '../../kit/focus': {FocusRegion: 'FocusRegion', useFocusRegistry: () => registryModule.createFocusRegistry()},
    '../../kit/Icon': {Icon: 'Icon'},
    '../../kit/theme': {nativeType: () => ({}), useTheme: () => ({isTV: true, colors: {}, space: {controlGap: 12}, type: {body: {}, bodyStrong: {}, caption: {}}})},
    '../../kit/useMotion': {useMotion: () => ({duration: () => 0, timing: () => ({duration: 0})}), useReducedMotion: () => true},
    './controls': {NativeWatchControls},
    './landing-store': landingStoreModule,
    '../../kit/player/WatchTimeline': {NativeWatchTimeline: 'Timeline'},
    '../../kit/useScreenReader': {useScreenReader: () => false},
    '../../platform/tv-play-pause': tvPlayPause,
  });
  const controls = new NativeWatchControls(true);
  const onPictureControlsLayout = () => {};
  const chromeSource: any = {
    fence, retired: false, subject: {item: {kind: 'movie', title: 'Dune'}},
    dock: {local: {fence, expanded: true}}, queue: {},
    capabilities: {play: true, pause: true, seek: true, subtitleTrack: true, audioTrack: true},
    playback: {intent: 'playing', positionSeconds: 75, duration: 3600},
  };
  controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
  controls.reveal(fence);
  let chromeTree: any;
  const host = createFabricHookHost(() => {
    chromeTree = NativeWatchChrome({
      source: chromeSource, controls, playback: {getSnapshot: () => chromeSource}, text: {locale: 'en-US', t: defaultI18n.t},
      quality: 'Original', width: 1920, height: 1080, compact: false, skipBackSeconds: 10, skipForwardSeconds: 30,
      onMinimize() {}, onPanel() {}, onPictureControlsLayout, reportError: assert.fail,
    });
  });
  await host.mount();
  try {
    const tvPage = descendants(chromeTree).find(node => node.type === 'TVPlayerPage');
    assert.equal(tvPage.props.onControlsLayout, onPictureControlsLayout, 'TVPlayerPage forwards onControlsLayout so TV subtitles clear the transport bar');
  } finally {
    await host.unmount();
    controls.dispose();
  }
});
