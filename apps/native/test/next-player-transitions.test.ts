// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {PlaybackDock, playbackFence, sameFence, type DockPlayback, type QueuePlaybackFence, type QueueScope} from '../../../packages/player-core/src/index.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import {listeningNoticeKey} from '../../../packages/client-core/src/audio-effects.ts';
import * as dockModel from '../src-next/kit/dock/model.ts';
import {currentMorphFence} from '../src-next/kit/dock/morph-fence.ts';
import {playerPostureCrossFadeMs, resolvePlayerPresentation, playerControlsRevealDeadline} from '../src-next/platform/layout/player-presentation.ts';
import {captureListeningOpening, expandedListeningOccupant, localListeningOccupant} from '../src-next/shell/listening-presentation.ts';
import {authorityKey, sameAuthority} from '../src-next/shell/model.ts';
import {FakePlaybackServer} from '../../../packages/client-core/src/playback-v1/testing/fake-server.ts';
import {NativePlaybackRuntime} from '../src-next/platform/playback/runtime.ts';
import type {NativePlaybackTransport} from '../src-next/platform/playback/NativePlaybackCoordinator.ts';
import {nativeShellBackTransition, shellMediaExpanded, tvStartingFullScreen} from '../src-next/shell/playback.ts';
import * as watchSlotLayout from '../src-next/shell/watch-slot-layout.ts';
import {focusTestID} from '../src-next/kit/focus/registry.ts';
import {tvFocusIds} from '../src-next/shell/tv-focus.ts';
import * as signalPath from '../src-next/screens/destinations/music/signal-path-model.ts';
import {nativeEqualizer} from '../src-next/platform/playback/equalizer.ts';
import {useListeningSong} from '../src-next/shell/use-listening-song.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import {nativeWatchTVPresentation} from '../src-next/screens/watch/tv-presentation.ts';
import {showsOwnEnd} from '../src-next/screens/watch/post-play-gate.ts';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {dockHandoverFixture, listeningCoverFixture, screenModule} from './helpers/screen-harness.mjs';
import {stubsFrom} from './helpers/stubs-from.mjs';

const scope: QueueScope = {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane'};
const authority = {serverId: 'server', accountId: 'account', profileId: 'profile', epoch: 'epoch', viewerFence: 'viewer'};
const videoFence: QueuePlaybackFence = playbackFence({kind: 'queue', playback: {scope, run: 1}, sessionId: 'video-session', sourceId: 'video-source', itemId: 'movie-1', entryId: 'entry-1', generation: 1});
const songFence: QueuePlaybackFence = playbackFence({kind: 'queue', playback: {scope, run: 2}, sessionId: 'song-session', sourceId: 'song-source', itemId: 'song-1', entryId: 'entry-2', generation: 1});
const secondVideoFence: QueuePlaybackFence = playbackFence({kind: 'queue', playback: {scope, run: 3}, sessionId: 'video-session-2', sourceId: 'video-source-2', itemId: 'movie-2', entryId: 'entry-3', generation: 1});

function nodes(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  return React.isValidElement<any>(node) ? [node, ...['children', 'row', 'opener', 'art', 'words', 'controls', 'tools', 'line'].flatMap(key => nodes(node.props[key]))] : [];
}

function makeAnimatedRig() {
  type Anim = {to: any; config?: any; complete?: (finished: boolean) => void; apply?: () => void; sample?: (v: any) => void; owner?: any; cancelled?: boolean};
  const animations: Anim[] = [], ui: (() => void)[] = [], js: (() => void)[] = [], reactions: any[] = [];
  const useSharedValue = (initialValue: any) => {
    const ref = React.useRef<any>(null);
    if (!ref.current) {
      let value = initialValue, pending: Anim | undefined;
      const cell = {
        get value() {return value;},
        set value(next: any) {
          if (pending) pending.cancelled = true;
          pending = undefined;
          if (next && typeof next === 'object' && '__animation' in next) {
            pending = next; next.owner = cell; next.apply = () => {value = next.to;}; next.sample = (s: any) => {value = s;};
          } else value = next;
        },
        cancel() {if (pending) pending.cancelled = true; pending = undefined;},
      };
      ref.current = cell;
    }
    return ref.current;
  };
  const animate = (to: any, config: any, complete?: Anim['complete']) => {
    const anim: Anim = {to, config, complete};
    Object.defineProperty(anim, '__animation', {value: true});
    animations.push(anim);
    return anim;
  };
  const animated = {
    default: {View: 'AnimatedView'},
    useSharedValue,
    useAnimatedStyle: (read: () => any) => ({read}),
    withTiming: animate,
    withSpring: animate,
    withDelay: (_ms: number, inner: any) => inner,
    cancelAnimation: (cell: any) => {cell?.cancel?.();},
    runOnUI: (fn: (...args: any[]) => void) => (...args: any[]) => ui.push(() => fn(...args)),
    runOnJS: (fn: (...args: any[]) => void) => (...args: any[]) => js.push(() => fn(...args)),
    useAnimatedReaction: (read: () => any, callback: (next: any, previous: any) => void) => {
      const cell = React.useRef<any>({previous: null});
      cell.current.read = read; cell.current.callback = callback;
      React.useEffect(() => {
        const reaction = cell.current;
        reactions.push(reaction);
        return () => {const index = reactions.indexOf(reaction); if (index >= 0) reactions.splice(index, 1);};
      }, []);
    },
  };
  return {
    animated, animations, reactions,
    flushUI: () => {while (ui.length) ui.shift()!();},
    flushJS: () => {while (js.length) js.shift()!();},
    stepReactions: () => {
      for (const reaction of reactions) {
        const next = reaction.read();
        reaction.callback(next, reaction.previous);
        reaction.previous = next;
      }
    },
  };
}

async function layerHarness({initialWindow = {width: 393, height: 852}, platform = 'phone' as 'phone' | 'tablet' | 'web', os = 'ios', withWatch = true} = {}) {
  const anim = makeAnimatedRig();
  const publishedCoverProgress: {progress: number; goal: number; fence: any}[] = [];
  const publishedMorphFences: any[] = [];
  const watchCallbacks: ((x: number, y: number) => void)[] = [];
  let watchSlot: any = undefined;
  const watchListeners = new Set<() => void>();
  const watch = withWatch ? {
    getSnapshot: () => watchSlot,
    subscribe: (listener: () => void) => {watchListeners.add(listener); return () => {watchListeners.delete(listener);};},
  } : undefined;
  let dimensions = initialWindow;
  const pan = () => {
    const callbacks: any = {}, config: any = {};
    const result: any = {callbacks, config};
    for (const name of ['onBegin', 'onStart', 'onUpdate', 'onEnd', 'onFinalize']) result[name] = (fn: any) => {callbacks[name] = fn; return result;};
    for (const name of ['activeOffsetX', 'activeOffsetY', 'failOffsetX', 'failOffsetY', 'enabled', 'minDistance']) result[name] = (value: any) => {config[name] = value; return result;};
    return result;
  };
  const Gesture = {Pan: pan, Race: (...gestures: any[]) => ({gestures})};
  const motion = {reduce: false, transforms: true, duration: () => 180, timing: () => ({duration: 180}), spring: () => ({damping: 24, stiffness: 200, mass: 1})};
  const theme = {isTV: false, platform, layers: {player: 30}, colors: {text: '#fff', shadow: '#000', dim: '#000', ink: '#08121b'}, layout: {gutter: {tvRight: 96}}};
  const react = {...React, default: React};
  const native = {
    View: 'View', Text: 'Text', Image: 'Image', ActivityIndicator: 'ActivityIndicator',
    Platform: {OS: os, isTV: false},
    BackHandler: {addEventListener: () => ({remove() {}})},
    useWindowDimensions: () => dimensions,
  };
  const visual = {alpha: () => '#000', DockFacts: 'DockFacts', dockStyles: {fill: {position: 'absolute', inset: 0}}, dockType: () => ({})};
  const common = {
    './ListeningCoverBridge': listeningCoverFixture,
    './DockHandover': dockHandoverFixture,
    react, 'react-native': native, 'react-native-reanimated': anim.animated,
    'react-native-gesture-handler': {Gesture, GestureDetector: 'GestureDetector'},
    '../../../../../packages/player-core/src/index': {sameFence},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => motion},
    '../Icon': {Icon: 'Icon'}, './visual': visual, './model': dockModel,
    '../../platform/layout/player-presentation': {playerPostureCrossFadeMs},
  };
  const {usePlayerMorph, PlayerMorph} = await screenModule(new URL('../src-next/kit/dock/PlayerMorph.tsx', import.meta.url), {
    ...common, './morph-fence': {currentMorphFence},
  });
  const signalFacts = await screenModule(new URL('../src-next/screens/destinations/music/signal-facts.ts', import.meta.url), {
    react, 'react-native': native, '../../../platform/device-platform': {isTablet: platform !== 'phone'},
  });
  const {NativePlaybackLayer} = await screenModule(new URL('../src-next/shell/NativePlaybackLayer.tsx', import.meta.url), {
    '../platform/tv-keys': {useTVKeyEvent() {}},
    './StartTimedOut': {StartTimedOut: 'StartTimedOut'},
    '../kit/dock/StartingDock': {StartingDock: 'StartingDock'},
    './listening-presentation': {captureListeningOpening, expandedListeningOccupant, localListeningOccupant},
    '../kit/dock/InitialPicturePresentation': {InitialPicturePresentation: 'InitialPicturePresentation'},
    '../kit/dock/initial-picture-model': {initialPictureKey: () => 'initial-picture'},
    '../kit/dock/ListeningCoverBridge': {
      ...listeningCoverFixture,
      useListeningCoverPublication: (value: any) => {
        React.useLayoutEffect(() => {
          if (value) publishedCoverProgress.push({progress: value.controller.progress.value, goal: value.controller.presentationGoal.value, fence: value.fence});
        }, [value]);
      },
    },
    '../kit/dock/PlayerMorphBridge': {
      PlayerMorphProvider: 'PlayerMorphProvider',
      useInitialPlayerPagePaint: () => undefined,
      usePlayerMorphPublication: (_controller: any, fence: any) => {
        React.useLayoutEffect(() => {publishedMorphFences.push(fence);}, [fence]);
      },
    },
    ...common,
    '../../../../packages/player-core/src': {sameFence},
    '../kit/theme': {useTheme: () => theme},
    '../kit/focus': {focusTestID}, './tv-focus': {tvFocusIds},
    '../kit/dock/model': dockModel,
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 59, right: 0, bottom: 34, left: 0})},
    '../kit/player/ListeningSurface': {ListeningPagePreview: 'ListeningPagePreview', ListeningPageBackground: 'ListeningPageBackground'},
    '../pages/touch/player/AudioPlayerPage': {AudioPlayerPage: 'NowPlayingScreen'},
    '../pages/tv/player/ListeningRoute': {TVListeningRoute: 'TVListeningRoute'},
    '../kit/player/NowPlayingLyrics': {NowPlayingLyrics: 'NowPlayingLyrics'},
    '../kit/player/ListeningNotice': {NativeListeningNotice: 'ListeningNotice'},
    '../screens/destinations/music/signal-path-model': signalPath,
    '../screens/destinations/music/signal-facts': signalFacts,
    '../kit/player/PlayOnSheets': {NativePlayOnSheets: 'PlayOnSheets'},
    './use-listening-song': {useListeningSong},
    './TouchPlaybackPreparation': {TouchPlaybackPreparation: 'TouchPlaybackPreparation'},
    './TVPlaybackPreparation': {TVPlaybackPreparation: 'TVPlaybackPreparation'},
    '../platform/playback/equalizer': {nativeEqualizer},
    '../../../../packages/client-core/src/audio-effects': {listeningNoticeKey},
    '../kit/dock': {DockHost: 'DockHost', PlayerMorph, usePlayerMorph, bindNativeDock: () => async () => true},
    '../../../../packages/client-core/src/presentation/kit-model': {playbackIdentity: () => ({id: 'item', kind: 'video', title: 'Media', subtitle: []})},
    './model': {authorityKey, sameAuthority},
    './playback': {nativeShellBackTransition},
    './watch-slot-layout': watchSlotLayout,
    './TVStartFailure': {TVStartFailure: 'TVStartFailure'},
    './TouchStartFailure': {TouchStartFailure: 'TouchStartFailure'},
  });

  const dock = new PlaybackDock(scope);
  const Surface = () => null;
  let snapshot: any;
  const refresh = () => {
    const local = dock.getSnapshot().local;
    snapshot = {
      retired: false, authority, dock: dock.getSnapshot(), fence: local?.fence,
      subject: local ? {} : undefined, playback: {duration: 200, phase: local ? 'ready' : 'idle'},
      capabilities: {play: true, pause: true, stop: true, seek: true, previous: true, next: true, cast: false},
    };
  };
  refresh();
  const adapter = {dock, Surface, subscribe: () => () => {}, getSnapshot: () => snapshot, onTransition: async () => {}};
  const runtime = {text: {t: defaultI18n.t}, reportError: (e: unknown) => {throw e;}, artwork: () => undefined, ambient: () => undefined, watch};
  let tree: any, pictureTree: any, pictureProps: any;
  const hostRef = {measureInWindow: (cb: (x: number, y: number) => void) => {watchCallbacks.push(cb);}};
  const layerHost = createFabricHookHost(() => {
    tree = NativePlaybackLayer({adapter, runtime, authority});
    const persistent = nodes(tree).find(n => n.props.testID === 'native-persistent-playback');
    if (persistent) persistent.props.ref.current = hostRef;
  });
  const pictureHost = createFabricHookHost(() => {pictureTree = PlayerMorph(pictureProps);});
  await layerHost.mount();
  pictureProps = nodes(tree).find(n => n.type === PlayerMorph).props;
  await pictureHost.mount();
  const sync = async () => {
    anim.flushUI();
    await act(() => {});
    pictureProps = nodes(tree).find(n => n.type === PlayerMorph).props;
    await pictureHost.rerender();
    await act(() => {});
  };
  await sync();

  return {
    dock, anim, publishedCoverProgress, publishedMorphFences, watchCallbacks, Surface,
    get tree() {return tree;},
    get pictureTree() {return pictureTree;},
    pictureProps: () => nodes(tree).find(n => n.type === PlayerMorph).props,
    controller: () => nodes(tree).find(n => n.type === PlayerMorph).props.controller,
    surface: () => nodes(pictureTree).find(n => n.type === Surface),
    dockHostProps: () => nodes(tree).find(n => n.type === 'DockHost')?.props,
    async render() {refresh(); await layerHost.rerender(); await sync();},
    async resize(next: {width: number; height: number}) {dimensions = next; await layerHost.rerender(); await sync();},
    async publishWatchSlot(frameInWindow: {x: number; y: number; width: number; height: number}) {
      watchSlot = {authority, fence: snapshot.fence, layoutRevision: (watchSlot?.layoutRevision ?? 0) + 1, window: dimensions, frameInWindow};
      await act(() => {for (const listener of watchListeners) listener();});
      await sync();
    },
    async clearWatchSlot() {
      watchSlot = undefined;
      await act(() => {for (const listener of watchListeners) listener();});
      await sync();
    },
    async deliverHostOrigin(x = 0, y = 0) {
      await act(() => {while (watchCallbacks.length) watchCallbacks.shift()!(x, y);});
      await sync();
    },
    async close() {await pictureHost.unmount(); await layerHost.unmount();},
  };
}

test('tapping a song from idle snaps morph to docked (progress=1) BEFORE publishing listening cover — zero full-screen player flash', async () => {
  const r = await layerHarness();
  try {
    // App boots idle with nothing playing.
    assert.equal(r.dock.getSnapshot().local, null);
    const animCountBefore = r.anim.animations.length;

    // User taps a song (starts docked in mini bar, never expanded).
    const song: DockPlayback = {fence: songFence, kind: 'music', queue: null, positionSeconds: 0, playing: true, expanded: false};
    r.dock.start(song);
    await r.render();

    // ListeningCoverPublication must observe progress=1 and presentationGoal=1 synchronously
    // on its very first publication — never progress=0 (which flashed ListeningPageBackground full-screen).
    assert.equal(r.publishedCoverProgress.length, 1);
    assert.deepEqual(r.publishedCoverProgress[0], {progress: 1, goal: 1, fence: songFence});
    assert.equal(r.controller().progress.value, 1);
    assert.equal(r.controller().presentationGoal.value, 1);
    const progressAnims = r.anim.animations.slice(animCountBefore).filter(a => a.owner === r.controller().progress);
    assert.equal(progressAnims.length, 0, 'starting a docked song from idle must not animate progress 0→1');

    // Expanding that same song afterward still animates smoothly 1→0.
    r.dock.expand(songFence);
    await r.render();
    const expandAnims = r.anim.animations.slice(animCountBefore).filter(a => a.owner === r.controller().progress);
    assert.equal(expandAnims.length, 1);
    assert.equal(expandAnims[0]!.to, 0);
  } finally {await r.close();}
});

test('switching posture across sources (expanded video → docked song, and docked song → expanded video) snaps cleanly without stray morphs', async () => {
  const r = await layerHarness();
  try {
    // 1. Start an expanded video.
    r.dock.start({fence: videoFence, kind: 'video', queue: null, positionSeconds: 10, playing: true, expanded: true});
    await r.render();
    assert.equal(r.controller().progress.value, 0);
    assert.equal(r.controller().presentationGoal.value, 0);

    // 2. User taps a song while video was expanded: must snap straight to docked (1), never flash 0→1.
    const beforeSong = r.anim.animations.length;
    r.dock.start({fence: songFence, kind: 'music', queue: null, positionSeconds: 0, playing: true, expanded: false});
    await r.render();
    assert.equal(r.controller().progress.value, 1);
    assert.equal(r.controller().presentationGoal.value, 1);
    assert.deepEqual(r.publishedCoverProgress.at(-1), {progress: 1, goal: 1, fence: songFence});
    assert.equal(r.anim.animations.slice(beforeSong).filter(a => a.owner === r.controller().progress).length, 0);

    // 3. User taps a movie while song was docked: must snap straight to expanded (0), never spring 1→0.
    const beforeMovie = r.anim.animations.length;
    r.dock.start({fence: secondVideoFence, kind: 'video', queue: null, positionSeconds: 0, playing: true, expanded: true});
    await r.render();
    assert.equal(r.controller().progress.value, 0);
    assert.equal(r.controller().presentationGoal.value, 0);
    assert.equal(r.anim.animations.slice(beforeMovie).filter(a => a.owner === r.controller().progress).length, 0);
  } finally {await r.close();}
});

test('first-time video collapse keeps Surface visible and glides to estimated dock slot without a 200ms blackout or iOS settlement blink', async () => {
  const r = await layerHarness({initialWindow: {width: 393, height: 852}, platform: 'phone', os: 'ios'});
  try {
    // Start expanded video and deliver its watch slot measurement.
    r.dock.start({fence: videoFence, kind: 'video', queue: null, positionSeconds: 42, playing: true, expanded: true});
    await r.render();
    await r.publishWatchSlot({x: 0, y: 59, width: 393, height: 221.0625});
    await r.deliverHostOrigin(0, 0);

    // Before the first collapse, dockFrame already points to the estimated mini-bar art slot
    // (NOT fullFrame), so a first swipe-down moves the video continuously under the finger.
    const estimate = dockModel.dockVideoArtEstimate('phone', {width: 393, height: 852}, 34, undefined);
    assert.ok(estimate);
    assert.deepEqual(r.pictureProps().dockFrame, estimate);
    assert.notDeepEqual(r.pictureProps().dockFrame, r.pictureProps().fullFrame);

    // Collapse to mini-player BEFORE MediaBar has delivered onVideoSlot.
    const beforeCollapse = r.anim.animations.length;
    r.dock.collapse(videoFence);
    await r.render();

    // pictureFence and Surface must stay active (no 200ms display:none blackout).
    assert.ok(sameFence(r.pictureProps().fence, videoFence));
    assert.equal(r.surface().props.surfaceActive, true);
    assert.ok(r.surface().props.dockBounds, 'Surface keeps valid dockBounds during first collapse flight');
    assert.deepEqual(r.pictureProps().dockFrame, estimate);

    // Spring completes at progress=1: iOS normal motion must NOT blink surfaceFade 0→1.
    const progressAnim = r.anim.animations.slice(beforeCollapse).filter(a => a.owner === r.controller().progress).at(-1)!;
    assert.equal(progressAnim.to, 1);
    progressAnim.apply?.();
    r.controller().velocity.value = 0;
    r.anim.stepReactions();
    await act(() => {r.anim.flushJS();});
    const fadeAnims = r.anim.animations.slice(beforeCollapse).filter(a => a.owner !== r.controller().progress && a.to === 1 && !a.complete);
    assert.equal(fadeAnims.length, 0, 'normal-motion iOS collapse settlement must not blink surfaceFade to 0');

    // Now MediaBar delivers the exact measured dockSlot (e.g. 0.5px refined): adopts seamlessly with no blink.
    const measuredSlot = {x: 15, y: 749.5, width: 80, height: 45};
    r.dockHostProps().onVideoSlot(measuredSlot);
    await r.deliverHostOrigin(0, 0);
    assert.deepEqual(r.pictureProps().dockFrame, measuredSlot);
    const fadesAfterMeasure = r.anim.animations.slice(beforeCollapse).filter(a => a.owner !== r.controller().progress && a.to === 1 && !a.complete);
    assert.equal(fadesAfterMeasure.length, 0, 'refining docked slot measurement must not trigger a posture cross-fade blink');
  } finally {await r.close();}
});

test('expanding a docked video keeps Surface visible before expandedBounds arrives and invalidates stale orientation frames', async () => {
  const r = await layerHarness({initialWindow: {width: 852, height: 393}, platform: 'phone', os: 'ios'});
  try {
    // 1. Start expanded video in landscape and measure its landscape watch slot.
    r.dock.start({fence: videoFence, kind: 'video', queue: null, positionSeconds: 30, playing: true, expanded: true});
    await r.render();
    await r.publishWatchSlot({x: 0, y: 0, width: 852, height: 393});
    await r.deliverHostOrigin(0, 0);
    assert.deepEqual(r.pictureProps().fullFrame, {x: 0, y: 0, width: 852, height: 393});

    // 2. Collapse, rotate phone back to portrait (as nativePlayerOpen(false) does), and measure portrait dock slot.
    r.dock.collapse(videoFence);
    await r.clearWatchSlot();
    await r.resize({width: 393, height: 852});
    const portraitDock = {x: 15, y: 750, width: 80, height: 45};
    r.dockHostProps().onVideoSlot(portraitDock);
    await r.deliverHostOrigin(0, 0);
    assert.deepEqual(r.pictureProps().dockFrame, portraitDock);

    // 3. Tap mini-bar to expand in portrait BEFORE WatchHost has delivered expandedBounds.
    r.dock.expand(videoFence);
    await r.render();

    // fullFrame must use the portrait estimate (393x221 under safeTop=59), NEVER the stale 852x393 landscape rect.
    assert.deepEqual(r.pictureProps().fullFrame, {x: 0, y: 59, width: 393, height: 393 * 9 / 16});
    // Surface stays visible via dockBounds during the 1-2 frames while waiting for expandedBounds (no 0x0 display:none flash).
    assert.equal(r.surface().props.docked, true);
    assert.ok(r.surface().props.dockBounds);
    assert.equal(r.surface().props.surfaceActive, true);
    // Morph controller is published immediately on expand (not withheld until expandedReady), so WatchChrome/WatchHost
    // start from progress=1 instead of flashing opacity=1 on frame 1.
    assert.ok(sameFence(r.publishedMorphFences.at(-1), videoFence));

    // 4. WatchHost measures expanded portrait slot: Surface transitions cleanly to expandedBounds.
    await r.publishWatchSlot({x: 0, y: 59, width: 393, height: 393 * 9 / 16});
    await r.deliverHostOrigin(0, 0);
    assert.equal(r.surface().props.docked, false);
    assert.ok(r.surface().props.expandedBounds);
  } finally {await r.close();}
});

test('WatchHost panes and status band track morph progress so expand/collapse has no opaque pop-in or frozen panes', async () => {
  const progress = {value: 1};
  const window = {width: 393, height: 852};
  const {WatchHostPage} = await screenModule(new URL('../src-next/pages/shared/player/WatchHostPage.tsx', import.meta.url), stubsFrom('screens/watch', 'pages/shared/player', {
    '../../platform/layout/full-window': {nativePlayerOpen: () => {}},
    '../../kit/theme': {useTheme: () => ({colors: {ink: '#08121b'}})},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../kit/dock/PlayerMorphBridge': {
      useInitialPlayerPaint: () => undefined,
      usePublishedPlayerMorph: (f: any) => f && sameFence(f, videoFence) ? {progress} : undefined,
    },
    '../settings-live/group-port': {groupPort: () => undefined, subscribeGroupPort: () => () => {}},
    './post-play-gate': {showsOwnEnd},
    '../../kit/focus': {useOptionalFocusRegistry: () => undefined},
    '../../kit/useScreenReader': {useScreenReader: () => false},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 59, bottom: 34, left: 0, right: 0})},
    react: {...React, default: React},
    'react-native': {StatusBar: {pushStackEntry: () => ({}), popStackEntry() {}}, View: 'View', useWindowDimensions: () => window, Dimensions: {get: () => window}},
    '../../../../../packages/player-core/src': {sameFence},
    '../../shell/model': {sameAuthority},
    '../../platform/layout/player-presentation': {resolvePlayerPresentation, playerControlsRevealDeadline, playerPostureCrossFadeMs},
    '../../platform/platformPosture': {usePlatformPosture: () => ({status: 'unavailable', window: null, folds: []})},
    '../../pages/shared/player/WatchChromePage': {WatchChromePage: 'Chrome'},
    '../../shell/watch-picture': {NativeWatchPicture: 'Picture'},
    '../../kit/player/HandheldMiniGuide': {NativeHandheldMiniGuide: 'HandheldMiniGuide'},
    './live-guide': {noLiveGuideSubscription: () => () => {}, emptyLiveGuide: (() => {const s = {open: false, rows: []}; return () => s;})()},
    '../../kit/overlays/TVPanelMotion': {TVPanelTransition: 'Transition', TVPanelSlide: 'Slide', TVPanelScrim: 'Scrim', useTVPanelPresence: (v: unknown) => ({value: v, open: v !== undefined})},
    './tv-presentation': {nativeWatchTVPresentation},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useSharedValue: (value: any) => React.useRef({value}).current,
      useAnimatedStyle: (run: () => any) => ({read: run}),
      withTiming: (value: any) => value,
      cancelAnimation: () => {},
    },
    '../../kit/useMotion': {useMotion: () => ({reduce: false, timing: () => ({duration: 180})})},
  }));
  const controls = new NativeWatchControls(false);
  const source: any = {authority, fence: videoFence, retired: false, dock: {local: {fence: videoFence, expanded: true, kind: 'video'}}, playback: {intent: 'playing'}};
  const playback = {getSnapshot: () => source, subscribe: () => () => {}};
  const bindings = {chrome: () => ({quality: 'Original', onMinimize() {}}), panel: () => null, content: () => null};
  let tree: any;
  const host = createFabricHookHost(() => {
    const view: any = WatchHostPage({authority, current: () => authority, playback, outlet: {}, runtime: {text: {}}, controls, bindings, setPresentation() {}, isTV: false});
    tree = typeof view?.type === 'function' ? view.type(view.props) : view;
  });
  await host.mount();
  try {
    const panes = nodes(tree).find(n => n.props.testID === 'watch-panes');
    const panesStyle = panes.props.style.find((s: any) => typeof s?.read === 'function').read;
    const bandWrapper = nodes(tree).find(n => n.type === 'AnimatedView' && nodes(n.props.children).some(c => c.props.testID === 'watch-status-band'));
    const bandStyle = bandWrapper.props.style.find((s: any) => typeof s?.read === 'function').read;

    // At progress=1 (start of expand from mini-bar): opaque watch panes and status band start invisible.
    assert.equal(panesStyle().opacity, 0);
    assert.equal(panesStyle().transform[0].translateY, 16);
    assert.equal(bandStyle().opacity, 0);

    // Mid-transition (progress=0.5): companion panes are already clear so they never double-expose over the title page.
    progress.value = 0.5;
    assert.equal(panesStyle().opacity, 0);
    assert.equal(panesStyle().transform[0].translateY, 8);
    assert.equal(bandStyle().opacity, 0);

    // Near expanded (progress=0.1): smoothly fading in as the picture nears its full slot.
    progress.value = 0.1;
    assert.ok(Math.abs(panesStyle().opacity - 0.55) < 1e-6);
    assert.ok(Math.abs(panesStyle().transform[0].translateY - 1.6) < 1e-6);
    assert.ok(Math.abs(bandStyle().opacity - 0.55) < 1e-6);

    // Settled expanded (progress=0): fully opaque and at rest.
    progress.value = 0;
    assert.equal(panesStyle().opacity, 1);
    assert.equal(panesStyle().transform[0].translateY, 0);
    assert.equal(bandStyle().opacity, 1);
  } finally {await host.unmount(); controls.dispose();}
});

test('ListeningSurface animates opacity from pageAlpha without translating the measured cover slot', async () => {
  const progress = {value: 1};
  const pageAlpha = {value: 0};
  const {ListeningSurface} = await screenModule(new URL('../src-next/kit/player/ListeningSurface.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {ScrollView: 'ScrollView', StyleSheet: {absoluteFill: {}}, Text: 'Text', View: 'View'},
    'react-native-gesture-handler': {GestureDetector: 'GestureDetector'},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useSharedValue: (v: any) => React.useRef({value: v}).current},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../artwork': {Artwork: 'Artwork'},
    '../shell/Layer': {Layer: 'Layer'},
    '../theme': {useTheme: () => ({layers: {player: 30}, radii: {artwork: 10}, colors: {ink: '#08121b', textSecondary: '#aaa'}, type: {rowHelp: {}, caption: {}}})},
    '../dock/ListeningCoverBridge': {
      ...listeningCoverFixture,
      useListeningPageStyle: (_f: any, _h: number, _fallback: boolean, translate = true) => ({
        read: () => translate ? {opacity: pageAlpha.value, transform: [{translateY: 852 * progress.value}]} : {opacity: pageAlpha.value},
      }),
    },
    '../dock/PlayerMorphBridge': {usePublishedPlayerMorph: () => undefined},
    '../overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({visible: true, interactive: true})},
    '../../pages/shared/player/useNowPlayingQueue': {nowPlayingSource: () => undefined},
  });
  let tree: any;
  const host = createFabricHookHost(() => {tree = ListeningSurface({fence: songFence, testID: 'now-playing', children: React.createElement('View')});});
  await host.mount();
  try {
    const surface = nodes(tree).find(n => n.props.testID === 'now-playing');
    assert.equal(surface.type, 'AnimatedView');
    const style = surface.props.style.find((s: any) => typeof s?.read === 'function').read;
    assert.deepEqual(style(), {opacity: 0}, 'no transform on ListeningSurface so ListeningCover slot measurement stays untransformed');
    pageAlpha.value = 1; progress.value = 0;
    assert.deepEqual(style(), {opacity: 1});
  } finally {await host.unmount();}
});

function runtimeStartHarness(isTV: boolean) {
  const viewer = {authority: 'local' as const, serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', role: 'member' as const};
  const runtimeAuthority = {serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', epoch: '["fam_1",false]', viewerFence: 'vf_1', privacyFence: 'pf_1'};
  const backend = new FakePlaybackServer({viewer, deviceId: 'dev_1', reportEveryMs: 1000});
  let leases = 0, reqId = 0;
  let holdNextOptions: (() => void) | undefined;
  const transport: NativePlaybackTransport = {
    acquire: async () => ({lease: `lease_${++leases}`, instanceId: `inst_${leases}`}),
    command: async () => {},
    release: async () => {},
    subscribe: () => () => {},
  };
  const api: any = {
    baseUrl: 'https://server.invalid',
    requestRaw: async (path: string, method = 'GET', opts: {headers?: Record<string, string>; body?: any} = {}) => {
      if (path === '/v1/capabilities') return {status: 200, headers: {}, body: {features: {playback_v1_kinds: 'movie,episode,song,audiobook_file'}}};
      if (holdNextOptions && path.includes('/playback-options')) {
        const release = holdNextOptions;
        holdNextOptions = undefined;
        await new Promise<void>(resolve => {
          const prev = release;
          holdNextOptions = () => {prev(); resolve();};
        });
      }
      if (method === 'POST' && path === '/v1/queues') {
        const segments = opts.body?.segments;
        const items: string[] = Array.isArray(segments)
          ? segments.flatMap((seg: any) => seg?.source?.items?.ids ?? ['song_album_1'])
          : opts.body?.source?.items ?? ['movie_avatar'];
        const created = await backend.handle({
          method: 'POST',
          path: '/v1/queues',
          headers: opts.headers ?? {},
          body: {segments: [{source: {items: {ids: items}}}]},
        } as any);
        const q = (created.body as any)?.queue;
        const rawWin = (created.body as any)?.window;
        const win: any[] = Array.isArray(rawWin) ? rawWin : Array.isArray(rawWin?.entries) ? rawWin.entries : Array.isArray(rawWin?.items) ? rawWin.items : [];
        const entries = (win.length ? win : items.map((itemId, position) => ({entryId: `${q.id}_e${position}`, position, itemId}))).map((e: any, position: number) => {
          const itemId = e.itemId ?? items[position] ?? 'movie_avatar';
          const isSong = itemId.startsWith('song');
          return {
            entryId: e.entryId ?? e.id,
            position: e.position ?? position,
            itemId,
            kind: isSong ? 'song' : 'movie',
            title: isSong ? 'Midnight City' : 'Avatar',
            ...(isSong ? {artist: 'M83', album: 'Hurry Up'} : {}),
            available: true,
            durationMs: 180_000,
          };
        });
        const medium = entries[0]?.kind === 'song' ? 'audio' : 'video';
        return {
          status: 201,
          headers: {},
          body: {
            queue: {id: q.id, revision: String(q.revision ?? '1'), total: entries.length, medium, current: {entryId: entries[0]!.entryId, position: 0}, repeat: 'off', shuffle: false},
            window: entries,
          },
        };
      }
      const res = await backend.handle({method, path, body: opts.body, headers: opts.headers ?? {}} as any);
      if (path.includes('/playback-options') && res.body && typeof res.body === 'object' && typeof (res.body as any).itemId === 'string' && (res.body as any).itemId.startsWith('song')) {
        return {status: res.status, headers: res.headers ?? {}, body: {...(res.body as any), kind: 'song'}};
      }
      return {status: res.status, headers: res.headers ?? {}, body: res.body};
    },
    request: async (path: string, method = 'GET', body?: unknown) => {
      const res = await api.requestRaw(path, method, {body});
      if (res.status >= 400) throw Object.assign(new Error(res.body?.error?.message ?? 'http_error'), {status: res.status, code: res.body?.error?.code});
      return res.body;
    },
    mediaUrl: (p: string) => `https://server.invalid${p}`,
    getRouteConnection: () => undefined,
    getRouteSnapshot: () => ({phase: 'ready'}),
    getCertificateSessionEpoch: () => 0,
    recoverRoute: async () => {},
    subscribeRoute: () => () => {},
  };
  const runtime = new NativePlaybackRuntime({
    isTV,
    api,
    authority: () => runtimeAuthority,
    session: () => ({accessToken: 'a', installationId: 'dev_1', expiresAt: '2099-01-01T00:00:00Z', sessionFamilyId: 'fam_1', tokenGeneration: '1', authorizationHorizon: '2099-01-02T00:00:00Z', viewer}),
    subscribeAuthority: () => () => {},
    events: {on: () => () => {}, onResync: () => () => {}, subscribe: () => () => {}, prime: async () => {}} as any,
    settings: () => ({engine: 'native', videoRate: 1, audiobookRate: 1, skips: {intro: 'off', recap: 'off', credits: 'off'}, subtitles: {size: 'medium', background: 'translucent', color: 'white', position: 'bottom', font: 'default', keepStyling: true, useSystemCaptionStyle: false}, autoPictureInPicture: false}),
    subscribeSettings: () => () => {},
    requestId: () => `req_${++reqId}`,
    transport,
    engineFeatures: () => ({airPlayVideo: false, subtitleRendering: 'native'} as any),
    capabilitiesReady: async () => {},
    disposeCapabilities: () => {},
  });
  return {
    runtime,
    authority: runtimeAuthority,
    pauseNextOptions() {
      holdNextOptions = () => {};
      return () => {const r = holdNextOptions; holdNextOptions = undefined; r?.();};
    },
  };
}

test('TV video start opens full-screen immediately (even during starting) and never collapses to dock', async () => {
  const {runtime, authority: auth, pauseNextOptions} = runtimeStartHarness(true);
  const detach = runtime.attachSurface({});
  try {
    const releaseOptions = pauseNextOptions();
    const movie: any = {id: 'movie_avatar', libraryId: 'movies', kind: 'movie', title: 'Avatar', playback: {itemId: 'movie_avatar'}};
    const startPromise = runtime.start({entry: movie, target: movie.playback});

    // While negotiating with server, TV immediately claims full-screen starting state.
    const startingSnap = runtime.getSnapshot();
    assert.equal(startingSnap.starting?.display.title, 'Avatar');
    assert.equal(startingSnap.dock.local, null);
    assert.equal(tvStartingFullScreen(startingSnap, true), true);
    assert.equal(shellMediaExpanded(startingSnap, true), true);

    releaseOptions();
    await startPromise;

    const active = runtime.getSnapshot();
    assert.equal(active.starting, undefined);
    assert.equal(active.dock.local?.kind, 'video');
    assert.equal(active.dock.local?.expanded, true, 'TV video starts expanded full-screen');
    assert.equal(runtime.dock.occupant(), null, 'expanded TV video is never a dock occupant');
    assert.equal(shellMediaExpanded(active, true), true);

    // Direct collapse on TV video is refused; Back closes video instead of docking it.
    runtime.collapse(active.fence!);
    assert.equal(runtime.getSnapshot().dock.local?.expanded, true, 'TV video refuses collapse');
    const back = nativeShellBackTransition(runtime.dock, runtime.getSnapshot(), auth, true);
    assert.ok(back);
    await runtime.onTransition(back);
    assert.equal(runtime.getSnapshot().dock.local, null, 'backing out of TV video stops playback rather than docking');
    assert.equal(runtime.dock.occupant(), null);
  } finally {detach(); runtime.dispose();}
});

test('TV music/audio starts full-screen immediately and only enters the dock occupant after minimize; touch audio stays docked', async () => {
  // 1. TV: single song and untitled album/catalogue start both open full-screen immediately.
  const tv = runtimeStartHarness(true);
  const detachTV = tv.runtime.attachSurface({});
  try {
    const song: any = {id: 'song_1', libraryId: 'music', kind: 'song', title: 'Midnight City', playback: {itemId: 'song_1'}};
    await tv.runtime.start({entry: song, target: song.playback});
    const tvSong = tv.runtime.getSnapshot();
    assert.equal(tvSong.dock.local?.kind, 'music');
    assert.equal(tvSong.dock.local?.expanded, true, 'TV single song opens full-screen immediately');
    assert.equal(tv.runtime.dock.occupant(), null, 'TV audio is not in NowPlayingCard on start');

    // Backing out / minimizing TV audio collapses into the top-right audio mini-pill occupant.
    const minimize = nativeShellBackTransition(tv.runtime.dock, tvSong, tv.authority, true);
    assert.ok(minimize);
    await tv.runtime.onTransition(minimize);
    const minimized = tv.runtime.getSnapshot();
    assert.equal(minimized.dock.local?.kind, 'music');
    assert.equal(minimized.dock.local?.expanded, false);
    assert.equal(tv.runtime.dock.occupant()?.mode, 'music', 'TV mini-pill occupant appears only after minimizing audio');

    // Untitled album/radio catalogue start on TV also opens full-screen immediately with subject populated.
    const ac = new AbortController();
    await tv.runtime.cataloguePlayback().playSegments([{source: {items: {ids: ['song_album_1']}}}], {signal: ac.signal, isCurrent: () => true});
    const tvAlbum = tv.runtime.getSnapshot();
    assert.equal(tvAlbum.dock.local?.kind, 'music');
    assert.equal(tvAlbum.dock.local?.expanded, true, 'TV album/catalogue start opens full-screen immediately');
    assert.equal(tvAlbum.subject?.kind, 'music', 'TV catalogue start provides immediate subject for TVAudioPlayerPage');
    assert.equal(tv.runtime.dock.occupant(), null);
  } finally {detachTV(); tv.runtime.dispose();}

  // 2. Touch (iPhone/iPad): song and album starts still start docked with zero full-screen expansion.
  const touch = runtimeStartHarness(false);
  const detachTouch = touch.runtime.attachSurface({});
  const expandedOnTouch: boolean[] = [];
  const unsubTouch = touch.runtime.subscribe(() => {
    const local = touch.runtime.getSnapshot().dock.local;
    if (local) expandedOnTouch.push(local.expanded);
  });
  try {
    const song: any = {id: 'song_2', libraryId: 'music', kind: 'song', title: 'Midnight City', playback: {itemId: 'song_2'}};
    await touch.runtime.start({entry: song, target: song.playback});
    assert.equal(touch.runtime.getSnapshot().dock.local?.kind, 'music');
    assert.equal(touch.runtime.getSnapshot().dock.local?.expanded, false, 'touch song starts docked in MediaBar');
    assert.equal(expandedOnTouch.includes(true), false, 'touch song never flashes expanded=true');

    const ac = new AbortController();
    await touch.runtime.cataloguePlayback().playSegments([{source: {items: {ids: ['song_album_2']}}}], {signal: ac.signal, isCurrent: () => true});
    assert.equal(touch.runtime.getSnapshot().dock.local?.kind, 'music');
    assert.equal(touch.runtime.getSnapshot().dock.local?.expanded, false, 'touch album/catalogue starts docked');
    assert.equal(expandedOnTouch.includes(true), false, 'touch album never flashes expanded=true');
  } finally {unsubTouch(); detachTouch(); touch.runtime.dispose();}
});

test('TV NativePlaybackLayer: full-screen start (never top-right pill), video never shows NowPlayingCard, audio shows NowPlayingCard only after minimize', async () => {
  const anim = makeAnimatedRig(), commands: any[] = [];
  let remote: (event: {key: string; phase: string}) => void = () => {};
  const theme = {isTV: true, platform: 'tv' as const, layers: {player: 30}, colors: {text: '#fff', textSecondary: '#aaa', shadow: '#000', dim: '#000', ink: '#08121b', raisedBright: '#162430'}, layout: {gutter: {tvRight: 96}}, type: {title: {}, body: {}}};
  const motion = {reduce: false, transforms: true, duration: () => 180, timing: () => ({duration: 180}), spring: () => ({damping: 24, stiffness: 200, mass: 1})};
  const backHandlers: (() => boolean)[] = [];
  const react = {...React, default: React};
  const native = {
    View: 'View', Text: 'Text', Image: 'Image', ActivityIndicator: 'ActivityIndicator',
    Platform: {OS: 'ios', isTV: true},
    BackHandler: {addEventListener: () => ({remove() {}})},
    useWindowDimensions: () => ({width: 1920, height: 1080}),
  };
  const visual = {alpha: (c: string) => c, DockFacts: 'DockFacts', dockStyles: {fill: {position: 'absolute', inset: 0}, center: {}, art: {}, text: {}, tvQuiet: {width: 360}, phone: {}, tvButton: {}, phoneButton: {}}, dockType: () => ({})};
  const pan = () => {
    const callbacks: any = {}, config: any = {};
    const result: any = {callbacks, config};
    for (const name of ['onBegin', 'onStart', 'onUpdate', 'onEnd', 'onFinalize']) result[name] = (fn: any) => {callbacks[name] = fn; return result;};
    for (const name of ['activeOffsetX', 'activeOffsetY', 'failOffsetX', 'failOffsetY', 'enabled', 'minDistance']) result[name] = (value: any) => {config[name] = value; return result;};
    return result;
  };
  const common = {
    './ListeningCoverBridge': listeningCoverFixture,
    './DockHandover': dockHandoverFixture,
    react, 'react-native': native, 'react-native-reanimated': anim.animated,
    'react-native-gesture-handler': {Gesture: {Pan: pan, Race: (...gestures: any[]) => ({gestures})}, GestureDetector: 'GestureDetector'},
    '../../../../../packages/player-core/src/index': {sameFence},
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => motion},
    '../Icon': {Icon: 'Icon'},
    '../artwork': {Artwork: 'Artwork'},
    '../controls': {Focusable: 'Focusable'},
    '../../platform/native-blur': {BlurView: 'BlurView'},
    './visual': visual, './model': dockModel,
    '../../platform/layout/player-presentation': {playerPostureCrossFadeMs},
  };
  const {StartingDock} = await screenModule(new URL('../src-next/kit/dock/StartingDock.tsx', import.meta.url), common);
  const {DockHost} = await screenModule(new URL('../src-next/kit/dock/DockHost.tsx', import.meta.url), {
    ...common,
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, right: 0, bottom: 0, left: 0})},
    './MediaBar': {MediaBar: 'MediaBar'},
    './NowPlayingCard': {NowPlayingCard: 'NowPlayingCard'},
    './DockNotice': {DockNotice: 'DockNotice'},
    './useDockPresence': {useDockPresence: (wanted: any) => ({shown: wanted, style: {}, slotAdmission: null})},
    './DockClearance': {useDockClearanceReport() {}},
  });
  const {usePlayerMorph, PlayerMorph} = await screenModule(new URL('../src-next/kit/dock/PlayerMorph.tsx', import.meta.url), {
    ...common, './morph-fence': {currentMorphFence},
  });
  const {NativePlaybackLayer} = await screenModule(new URL('../src-next/shell/NativePlaybackLayer.tsx', import.meta.url), {
    ...common,
    '../platform/tv-keys': {useTVKeyEvent: (listener: typeof remote) => {remote = listener;}},
    '../platform/tv-play-pause': {tvPlayPauseTogglesPlayback: () => false, tvPlayPauseTogglesListening: () => true},
    '../platform/tv-play-pause-owner': {useTVPlayPauseOwner: () => () => true},
    './StartTimedOut': {StartTimedOut: 'StartTimedOut'},
    '../kit/dock/StartingDock': {StartingDock},
    './listening-presentation': {captureListeningOpening, expandedListeningOccupant, localListeningOccupant},
    '../kit/dock/InitialPicturePresentation': {InitialPicturePresentation: 'InitialPicturePresentation'},
    '../kit/dock/initial-picture-model': {initialPictureKey: () => 'init'},
    '../kit/dock/ListeningCoverBridge': listeningCoverFixture,
    '../kit/dock/PlayerMorphBridge': {usePlayerMorphPublication() {}},
    '../../../../packages/player-core/src': {sameFence},
    '../kit/theme': {useTheme: () => theme},
    '../kit/focus': {focusTestID}, './tv-focus': {tvFocusIds},
    '../kit/dock/model': dockModel,
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, right: 0, bottom: 0, left: 0})},
    '../kit/player/ListeningSurface': {ListeningPagePreview: 'ListeningPagePreview', ListeningPageBackground: 'ListeningPageBackground'},
    '../pages/touch/player/AudioPlayerPage': {AudioPlayerPage: 'AudioPlayerPage'},
    '../pages/tv/player/ListeningRoute': {TVListeningRoute: 'TVListeningRoute'},
    '../kit/player/NowPlayingLyrics': {NowPlayingLyrics: 'NowPlayingLyrics'},
    '../kit/player/ListeningNotice': {NativeListeningNotice: 'ListeningNotice'},
    '../screens/destinations/music/signal-path-model': signalPath,
    '../screens/destinations/music/signal-facts': {nativeMusicSignal: () => undefined},
    '../kit/player/PlayOnSheets': {NativePlayOnSheets: 'PlayOnSheets'},
    './use-listening-song': {useListeningSong: () => ({song: undefined, pending: false, favorite: false})},
    './TouchPlaybackPreparation': {TouchPlaybackPreparation: 'TouchPlaybackPreparation'},
    './TVPlaybackPreparation': {TVPlaybackPreparation: 'TVPlaybackPreparation'},
    '../platform/playback/equalizer': {nativeEqualizer},
    '../../../../packages/client-core/src/audio-effects': {listeningNoticeKey},
    '../kit/dock': {DockHost, PlayerMorph, usePlayerMorph, bindNativeDock: () => async (command: unknown) => {commands.push(command); return true;}},
    '../../../../packages/client-core/src/presentation/kit-model': {playbackIdentity: (_s: any) => ({id: 'item', kind: 'music', title: 'Track', subtitle: []})},
    './model': {authorityKey, sameAuthority},
    './playback': {nativeShellBackTransition, tvStartingFullScreen},
    './watch-slot-layout': watchSlotLayout,
    './TVStartFailure': {TVStartFailure: 'TVStartFailure'},
    './TouchStartFailure': {TouchStartFailure: 'TouchStartFailure'},
    '../kit/navigation/back': {registerBack: (fn: () => boolean) => {backHandlers.push(fn); return () => {const i = backHandlers.indexOf(fn); if (i >= 0) backHandlers.splice(i, 1);};}},
  });

  const dock = new PlaybackDock(scope);
  const listeners = new Set<() => void>();
  let starting: any = undefined;
  let snapshot: any;
  const rebuild = () => {
    const local = dock.getSnapshot().local;
    snapshot = {
      retired: false, authority, dock: dock.getSnapshot(), fence: local?.fence,
      subject: local ? {kind: local.kind === 'video' ? 'video' : 'music', item: {id: 'item', kind: local.kind === 'video' ? 'movie' : 'song', title: local.kind === 'video' ? 'Avatar' : 'Midnight City'}} : undefined,
      playback: {duration: 200, phase: local ? 'ready' : 'idle'},
      capabilities: {play: true, pause: true, stop: true, seek: true, previous: true, next: true, cast: false},
      starting,
    };
  };
  const notify = () => {rebuild(); for (const l of [...listeners]) l();};
  rebuild();
  const adapter: any = {
    dock, Surface: () => null,
    subscribe: (l: () => void) => {listeners.add(l); return () => {listeners.delete(l);};},
    getSnapshot: () => snapshot,
    onTransition: async () => {notify();},
  };
  const runtime: any = {text: {t: defaultI18n.t}, reportError: (e: unknown) => {throw e;}, artwork: () => undefined, ambient: () => undefined, getSnapshot: () => ({})};

  let tree: any, dockTree: any, startTree: any, dockProps: any;
  const layerHost = createFabricHookHost(() => {
    tree = NativePlaybackLayer({adapter, runtime, authority});
    const sd = nodes(tree).find(n => n.type === StartingDock);
    startTree = sd ? StartingDock(sd.props) : null;
  });
  const dockHost = createFabricHookHost(() => {
    dockTree = dockProps ? DockHost(dockProps) : null;
  });
  let dockMounted = false;
  const sync = async () => {
    await layerHost.rerender();
    const dh = nodes(tree).find(n => n.type === DockHost);
    dockProps = dh?.props;
    if (dockProps) {
      if (!dockMounted) {await dockHost.mount(); dockMounted = true;}
      else await dockHost.rerender();
    } else if (dockMounted) {
      await dockHost.unmount(); dockMounted = false; dockTree = null;
    }
  };
  await layerHost.mount();
  await sync();
  try {
    // 1. TV starts video "Avatar": full-screen StartingDock, NO DockHost / NowPlayingCard pill!
    let stopped = 0;
    starting = {key: 's-video', display: {title: 'Avatar'}, stop: () => {stopped++; starting = undefined; notify();}};
    await act(() => notify());
    await sync();
    assert.ok(startTree, 'TV starting video renders full-screen StartingDock');
    assert.deepEqual([startTree.props.style.top, startTree.props.style.right, startTree.props.style.bottom, startTree.props.style.left], [0, 0, 0, 0], 'TV starting video is full-screen, never a top-right mini-pill');
    assert.equal(nodes(tree).some(n => n.type === DockHost), false, 'DockHost is not mounted while TV video is starting');
    assert.equal(nodes(dockTree).some(n => n.type === 'NowPlayingCard'), false, 'NowPlayingCard never renders for starting video');
    // Back during TV starting cancels the start cleanly.
    assert.equal(backHandlers.at(-1)!(), true);
    assert.equal(stopped, 1);

    // 2. Video mounts expanded full-screen: no StartingDock and no NowPlayingCard.
    dock.start({fence: videoFence, kind: 'video', queue: null, positionSeconds: 0, playing: true, expanded: true});
    await act(() => notify());
    await sync();
    assert.equal(startTree, null);
    assert.equal(nodes(tree).some(n => n.type === DockHost), false, 'expanded TV video never mounts DockHost');
    remote({key: 'playPause', phase: 'press'}); assert.equal(commands.length, 0, 'the video player answers its own Play/Pause');
    assert.equal(nodes(dockTree).some(n => n.type === 'NowPlayingCard'), false);

    // Even if a collapsed video somehow existed on TV, DockHost still refuses NowPlayingCard for video.
    dock.collapse(videoFence);
    await act(() => notify());
    await sync();
    assert.equal(nodes(dockTree).some(n => n.type === 'NowPlayingCard'), false, 'NowPlayingCard never renders video even if collapsed');

    // 3. TV starts music: opens TVListeningRoute full-screen immediately with no NowPlayingCard.
    dock.start({fence: songFence, kind: 'music', queue: null, positionSeconds: 0, playing: true, expanded: true});
    await act(() => notify());
    await sync();
    const tvListening = nodes(tree).find(n => n.type === 'TVListeningRoute');
    assert.ok(tvListening?.props.value, 'TV music start opens full-screen TVListeningRoute immediately');
    assert.equal(nodes(tree).some(n => n.type === DockHost), false, 'DockHost/NowPlayingCard stays hidden while TV audio player is open');
    remote({key: 'playPause', phase: 'press'}); assert.deepEqual(commands.map(command => [command.type, command.fence]), [['pause', songFence]], 'the remote\'s Play/Pause works on Now Playing itself');

    // 4. User backs out / minimizes TV audio player: NowPlayingCard appears in the top-right exclusively for audio!
    await act(() => {tvListening.props.value.onClose();});
    await sync();
    const tvListeningAfter = nodes(tree).find(n => n.type === 'TVListeningRoute');
    assert.equal(tvListeningAfter?.props.value, undefined, 'TVListeningRoute closes after minimize');
    const card = nodes(dockTree).find(n => n.type === 'NowPlayingCard');
    assert.ok(card, 'NowPlayingCard appears only after minimizing TV audio');
    assert.equal(card.props.occupant.mode, 'music');
    remote({key: 'playPause', phase: 'press'}); assert.equal(commands.length, 2, 'and with Now Playing folded away');
  } finally {if (dockMounted) await dockHost.unmount(); await layerHost.unmount();}
});
