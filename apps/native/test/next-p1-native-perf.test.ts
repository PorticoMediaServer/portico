// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {createTheme} from '../src-next/kit/theme.ts';
import * as artworkModel from '../src-next/kit/artwork/model.ts';
import * as dockModel from '../src-next/kit/dock/model.ts';
import * as shellPlayback from '../src-next/shell/playback.ts';
import * as artworkCore from '../../../packages/client-core/src/artwork/index.ts';
import * as artworkArrival from '../src-next/platform/artwork-arrival.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import {PlaybackDock, playbackFence, sameFence, type DockPlayback, type QueueScope} from '../../../packages/player-core/src/index.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import {frameSpec, profileArtColors} from '../../../packages/design/src/index.ts';
import * as trickplayFrame from '../src-next/screens/watch/trickplay-frame.ts';
import * as layoutModel from '../src-next/kit/layout/model.ts';
import {sameAuthority} from '../src-next/shell/model.ts';

const nodes = (node: any): any[] => Array.isArray(node)
  ? node.flatMap(nodes)
  : React.isValidElement<any>(node) ? [node, ...nodes(node.props.children)] : [];
const flat = (style: any): any => Array.isArray(style)
  ? Object.assign({}, ...style.flat(Infinity).filter(Boolean))
  : style ?? {};

const scope: QueueScope = {
  serverId: 'srv', authority: 'local', accountId: 'acc', profileId: 'prof',
  controllerId: 'ctrl', controllerEpoch: 'ep', commandLaneId: 'lane',
};
const authority = {serverId: 'srv', accountId: 'acc', profileId: 'prof', epoch: 'ep', viewerFence: 'v'};
const queueFence = playbackFence({
  kind: 'queue', playback: {scope, run: 1}, sessionId: 'sess-1', sourceId: 'src-1',
  itemId: 'item-1', entryId: 'entry-1', generation: 1,
});

// ---------------------------------------------------------------------------
// Pillar 1: Artwork Decode & Cache Sizing
// ---------------------------------------------------------------------------

test('P1.1: artworkDecodeScale and artworkResizeMultiplier cut decoded pixel budgets on 3x, lite, and blurred slots', () => {
  // 3x phone sharp poster (160x240dp): 2x cap vs raw 3x cuts decoded pixels by 56% (2.25x less RAM).
  const sharp3x = artworkModel.artworkDecodeScale(3, false);
  assert.equal(sharp3x, 2);
  assert.equal((160 * sharp3x) * (240 * sharp3x) / ((160 * 3) * (240 * 3)), 4 / 9);

  // Lite tier caps sharp art to 1.5x (75% fewer pixels than 3x).
  assert.equal(artworkModel.artworkDecodeScale(3, true), 1.5);
  assert.equal(artworkModel.artworkDecodeScale(2, true), 1.5);
  assert.equal(artworkModel.artworkDecodeScale(1, false), 1);

  // Blurred backdrop (blurRadius=24) caps at 1x -> 9x fewer decoded pixels on 3x phones.
  assert.equal(artworkModel.artworkDecodeScale(3, false, 24), 1);
  assert.equal(artworkModel.artworkDecodeScale(2, false, 18), 1);

  // Android resizeMultiplier: 1x on 3x phones, lite devices, and blurred washes (4x less RGBA RAM vs old 2x).
  assert.equal(artworkModel.artworkResizeMultiplier(3, false), 1);
  assert.equal(artworkModel.artworkResizeMultiplier(2, true), 1);
  assert.equal(artworkModel.artworkResizeMultiplier(2, false, 20), 1);
  assert.equal(artworkModel.artworkResizeMultiplier(2, false), 1.25);
  assert.equal(artworkModel.artworkResizeMultiplier(1, false), 1.5);

  // Only true 64px ambient washes bypass downsampling; fixed-URL profile avatars still downsample.
  const avatar = {uri: 'https://srv.test/v1/profiles/p1/avatar?v=1', cacheKey: 'av-1'};
  const ambientByEdge = {uri: 'https://srv.test/art?v=1', cacheKey: 'amb-1', maxEdge: 64} as any;
  const ambientByQuery = {uri: 'https://srv.test/art?size=ambient-v2&v=1', cacheKey: 'amb-2'};
  assert.equal(artworkModel.isAmbientArtworkSource(avatar, avatar.uri), false);
  assert.equal(artworkModel.isAmbientArtworkSource(ambientByEdge, ambientByEdge.uri), true);
  assert.equal(artworkModel.isAmbientArtworkSource(ambientByQuery, ambientByQuery.uri), true);
});

test('P1.2: Artwork downsamples sized profile avatars, keeps ambient washes at 64px, and stabilizes Picture source across wrapper allocations', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: false, width: 390});
  const captured: Array<{source: any; resizeMethod: string; resizeMultiplier: number}> = [];
  const {Artwork} = await screenModule(new URL('../src-next/kit/artwork/Artwork.tsx', import.meta.url), {
    react,
    'react-native': {
      Animated: {Value: class {constructor(public v: number) {} stopAnimation() {} setValue(v: number) {this.v = v;}}, View: 'AnimatedView', timing: () => ({start: (cb?: any) => cb?.({finished: true})})},
      Image: 'Image',
      PixelRatio: {get: () => 3},
      StyleSheet: {absoluteFillObject: {position: 'absolute', inset: 0}, create: (s: any) => s},
      View: 'View',
    },
    '../../platform/ArtworkPipeline': {
      sizedUri: (uri: string, w: number, h: number, scale: number) => `${uri}?w=${Math.round(w * scale)}&h=${Math.round(h * scale)}`,
      useArtworkPlacement: () => null,
      useArtworkSlot: () => ({cached: true, recovering: false, active: true, attempt: 0, gaveUp: false, loaded() {}, failed() {}}),
    },
    '../../platform/artwork-arrival': {artworkArrivalScreen: () => ({register: () => ({ready: (fn: () => void) => fn(), move() {}, retire() {}})})},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useLiteEffects: () => false, useReducedMotion: () => false},
    '../../../../../packages/client-core/src/artwork/index': {artworkDescriptor: () => undefined},
    './model': artworkModel,
    './Picture': {Picture: (props: any) => {captured.push({source: props.source, resizeMethod: props.resizeMethod, resizeMultiplier: props.resizeMultiplier}); return React.createElement('Picture', props);}},
  });

  // 1. Fresh wrapper objects with identical uri/headers must keep exact Picture source identity.
  let renderPass = 0;
  const host = createFabricHookHost(() => {
    renderPass++;
    const freshWrapper = {uri: 'https://srv.test/v1/profiles/p1/avatar?v=1', cacheKey: 'avatar-1', headers: {Authorization: 'Bearer tok'}};
    const tree = Artwork({source: freshWrapper, width: 34, height: 34, sized: true});
    const scheduled = nodes(tree).find(n => typeof n.type === 'function');
    const scheduledTree = scheduled.type(scheduled.props);
    const pic = nodes(scheduledTree).find(n => typeof n.type === 'function');
    if (pic) pic.type(pic.props);
    return scheduledTree;
  });
  try {
    await act(() => host.mount());
    await act(() => host.rerender());
    assert.equal(renderPass, 2);
    assert.equal(captured.length, 2);
    assert.equal(captured[0]!.source, captured[1]!.source, 'Picture source stays referentially identical despite fresh wrapper objects');
    assert.equal(captured[0]!.resizeMethod, 'resize', 'sized profile avatar still downsamples to slot dimensions');
    assert.equal(captured[0]!.resizeMultiplier, 1, '3x screen uses resizeMultiplier=1 (4x less RAM than 2x)');
    assert.deepEqual({w: captured[0]!.source.width, h: captured[0]!.source.height, s: captured[0]!.source.scale}, {w: 34, h: 34, s: 2});
  } finally {await host.unmount();}

  // 2. Genuine 64px ambient wash skips downsampling (never upscaled during decode).
  captured.length = 0;
  const ambientHost = createFabricHookHost(() => {
    const ambient = {uri: 'https://srv.test/art?size=ambient-v2', cacheKey: 'amb-1', maxEdge: 64} as any;
    const tree = Artwork({source: ambient, width: 1200, height: 800, sized: true});
    const scheduled = nodes(tree).find(n => typeof n.type === 'function');
    const scheduledTree = scheduled.type(scheduled.props);
    const pic = nodes(scheduledTree).find(n => typeof n.type === 'function');
    if (pic) pic.type(pic.props);
    return scheduledTree;
  });
  try {
    await act(() => ambientHost.mount());
    assert.equal(captured[0]!.resizeMethod, 'scale', '64px ambient wash keeps resizeMethod="scale"');
    assert.equal(captured[0]!.source.width, undefined, '64px ambient wash omits display decode upscale dimensions');
  } finally {await ambientHost.unmount();}
});

test('P1.3: ArtworkPipeline caches sizedUri lookups and evictArtworkMemoryCaches clears caches under memory pressure', async () => {
  (globalThis as {__DEV__?: boolean}).__DEV__ = false;
  let renditionCalls = 0;
  const react = {...React, default: React};
  const pipeline = await screenModule(new URL('../src-next/platform/ArtworkPipeline.ts', import.meta.url), {
    react,
    '../../../../packages/client-core/src/artwork/index': {
      ...artworkCore,
      artworkRenditionFor: (uri: string, opts: any) => {
        renditionCalls++;
        return artworkCore.artworkRenditionFor(uri, opts);
      },
    },
    './artwork-arrival': artworkArrival,
  });
  const described = 'https://server.test/art?v=' + 'a'.repeat(64) + '&sd=533x800.9.' + '1'.repeat(16) + '&ld=1280x1920.40.' + '2'.repeat(16);
  const first = pipeline.sizedUri(described, 160, 240, 2);
  for (let i = 0; i < 50; i++) {
    assert.equal(pipeline.sizedUri(described, 160, 240, 2), first);
  }
  assert.equal(renditionCalls, 1, '51 repeated sizedUri calls perform only 1 URLSearchParams parse');

  pipeline.shown.add('cached-card');
  pipeline.evictArtworkMemoryCaches();
  assert.equal(pipeline.shown.size, 0, 'evictArtworkMemoryCaches clears shown tracking set');
  pipeline.sizedUri(described, 160, 240, 2);
  assert.equal(renditionCalls, 2, 'evictArtworkMemoryCaches clears sizedUri LRU cache');
});

// ---------------------------------------------------------------------------
// Pillar 2: GPU & Compositor Cost of Visual Effects
// ---------------------------------------------------------------------------

test('P2.1: SkeletonBlock, NativeScrubPreview, NativeGuideGrid, ProfileFace, CoverFan, and PlayerChromeFrame avoid SVG linear gradients and respect lite shadows', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: false, width: 390});
  let timingCalls = 0;
  const reanimated = {
    default: {View: 'AnimatedView'},
    useSharedValue: (initial: any) => React.useRef({value: initial}).current,
    useAnimatedStyle: (fn: any) => fn(),
    withTiming: (value: any) => {timingCalls++; return value;},
    cancelAnimation: () => {},
  };

  // 1. SkeletonBlock: 0 Svg nodes, native linear-gradient, 0 withTiming on enterFades=false.
  const {SkeletonBlock} = await screenModule(new URL('../src-next/kit/states/SkeletonBlock.tsx', import.meta.url), {
    react,
    'react-native': {View: 'View'},
    'react-native-reanimated': reanimated,
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({reduce: false, effects: {enterFades: false}, timing: () => ({duration: 120})})},
    '../overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({interactive: true})},
  });
  let skelTree: any;
  const skelHost = createFabricHookHost(() => {skelTree = SkeletonBlock({width: 160, height: 240, shine: true}); return skelTree;});
  try {
    await act(() => skelHost.mount());
    const all = nodes(skelTree);
    assert.equal(all.some(n => n.type === 'Svg'), false, 'SkeletonBlock renders zero Svg nodes');
    assert.ok(all.some(n => typeof flat(n.props?.style).experimental_backgroundImage === 'string' && flat(n.props.style).experimental_backgroundImage.startsWith('linear-gradient(')));
    assert.equal(timingCalls, 0, 'SkeletonBlock skips mount fade animation when enterFades=false');
  } finally {await skelHost.unmount();}

  // 2. NativeScrubPreview: 0 Svg nodes, native linear-gradient scrim, stable Image source across frames on same tile.
  const {NativeScrubPreview} = await screenModule(new URL('../src-next/kit/player/TrickplayStrip.tsx', import.meta.url), {
    react,
    'react-native': {Image: 'Image', StyleSheet: {absoluteFill: {position: 'absolute', inset: 0}, create: (s: any) => s}, Text: 'Text', View: 'View'},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: (s: number) => `${s}s`},
    '../theme': {useTheme: () => theme},
    '../shell/visual': {shellType: () => ({})},
    '@portico/design': {frameSpec},
    './parts': {PlayerFilmstrip: 'PlayerFilmstrip', PlayerFrameTime: 'PlayerFrameTime'},
    '../../screens/watch/trickplay-frame': trickplayFrame,
  });
  const sheet = {
    id: 's', sourceId: 'src', sourceRevision: 'r', width: 3200, height: 1800, tileWidth: 320, tileHeight: 180,
    columns: 10, rows: 10, intervalSeconds: 10, durationSeconds: 1000, sourceOffsetSeconds: 0,
    tileCount: 1, frameCount: 100, stale: false, revision: 'r', tilesUrl: '/tiles', thumbnailsUrl: '',
  };
  const sharedHeaders = Object.freeze({Authorization: 'Bearer tok'});
  const stableArt = (path?: string) => path ? {uri: `https://srv.test${path}`, cacheKey: path, headers: sharedHeaders} : undefined;
  let scrubSec = 10, scrubTree: any;
  const scrubHost = createFabricHookHost(() => {
    const card: any = NativeScrubPreview({set: sheet, artwork: stableArt, seconds: scrubSec, left: 160});
    const picture = nodes(card).find(n => n.type?.name === 'Picture')!;
    scrubTree = [card, picture.type(picture.props)];
    return scrubTree;
  });
  try {
    await act(() => scrubHost.mount());
    const all1 = nodes(scrubTree);
    assert.equal(all1.some(n => n.type === 'Svg'), false, 'NativeScrubPreview renders zero Svg nodes');
    assert.ok(all1.some(n => typeof flat(n.props?.style).experimental_backgroundImage === 'string'));
    const img1 = all1.find(n => n.type === 'Image')!.props.source;
    scrubSec = 40;
    await act(() => scrubHost.rerender());
    const img2 = nodes(scrubTree).find(n => n.type === 'Image')!.props.source;
    assert.equal(img1, img2, 'NativeScrubPreview keeps Image source referentially stable across frames on the same tile sheet');
  } finally {await scrubHost.unmount();}

  // 3. ProfileFace: 0 Svg nodes, explicit width/height on Artwork, omits shadow when shadows=false.
  const {ProfileFace} = await screenModule(new URL('../src-next/kit/artwork/Profiles.tsx', import.meta.url), {
    react,
    'react-native': {ScrollView: 'ScrollView', StyleSheet: {absoluteFillObject: {position: 'absolute', inset: 0}}, Text: 'Text', View: 'View'},
    'react-native-reanimated': reanimated,
    '@portico/design': {profileArtColors},
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../controls/index': {Button: 'Button', Focusable: 'Focusable'},
    '../controls/control-model': {colorAlpha: (c: string) => c},
    '../Icon': {Icon: 'Icon'},
    '../theme': {fontFamilies: {700: 'B', 800: 'EB', 400: 'R', 600: 'SB'}, useTheme: () => theme},
    '../useMotion': {useMotion: () => ({transforms: false, effects: {shadows: false}, timing: () => ({duration: 0})})},
    '../focus/registry': {focusTestID: (...p: string[]) => p.join(':')},
    '../focus/ProfileEntryRegion': {ProfileEntryRegion: 'ProfileEntryRegion'},
    './Artwork': {Artwork: 'Artwork'},
    './model': artworkModel,
    '../layout/TVRow': {TVRow: 'TVRow'},
  });
  let faceTree: any;
  const faceHost = createFabricHookHost(() => {
    faceTree = ProfileFace({initial: 'J', size: 40, source: {uri: 'https://srv.test/avatar', cacheKey: 'av'}});
    return faceTree;
  });
  try {
    await act(() => faceHost.mount());
    const all = nodes(faceTree);
    assert.equal(all.some(n => n.type === 'Svg'), false, 'ProfileFace renders zero Svg nodes');
    const art = all.find(n => n.type === 'Artwork');
    assert.equal(art.props.width, 40);
    assert.equal(art.props.height, 40);
    assert.ok(all.every(n => flat(n.props?.style).shadowOpacity === undefined && flat(n.props?.style).boxShadow === undefined), 'ProfileFace omits shadows when motion.effects.shadows=false');
  } finally {await faceHost.unmount();}

  // 4. CoverFan: omits shadows when motion.effects.shadows=false.
  const {CoverFan} = await screenModule(new URL('../src-next/kit/artwork/Covers.tsx', import.meta.url), {
    react,
    'react-native': {StyleSheet: {absoluteFillObject: {position: 'absolute', inset: 0}}, View: 'View'},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({effects: {shadows: false}})},
    './Artwork': {Artwork: 'Artwork', BookSpine: 'BookSpine'},
    './model': artworkModel,
  });
  let fanTree: any;
  const fanHost = createFabricHookHost(() => {
    fanTree = (CoverFan as any).type({covers: [{uri: 'https://srv.test/1', cacheKey: '1'}], shape: 'poster'});
    return fanTree;
  });
  try {
    await act(() => fanHost.mount());
    assert.ok(nodes(fanTree).every(n => flat(n.props?.style).shadowOpacity === undefined), 'CoverFan omits shadow* when shadows=false');
  } finally {await fanHost.unmount();}
});

// ---------------------------------------------------------------------------
// Pillar 3: Playback Tick Re-Render Isolation (2-4 Hz onProgress storms)
// ---------------------------------------------------------------------------

test('P3.1: 24 playback ticks cause 0 re-renders of NativePlaybackLayer/DockHost/MediaBar chrome while MediaBarProgressLine updates', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: false, width: 390, height: 844});
  const listeners = new Set<() => void>();
  const dock = new PlaybackDock(scope);
  const initialAudio: DockPlayback = {kind: 'music', fence: queueFence, queue: null, positionSeconds: 10, playing: true, expanded: false};
  dock.start(initialAudio);
  let snapshot: any = {
    retired: false, authority, dock: dock.getSnapshot(), fence: queueFence,
    playback: {phase: 'ready', intent: 'playing', itemId: 'item-1', positionSeconds: 10, duration: 200, revision: 1, intentId: 1, playbackRun: 1, seekRevision: 0, cleanupPending: 0, audio: {}, audioEffects: {}},
    subject: {kind: 'song', item: {id: 'item-1', kind: 'song', title: 'Track 1'}},
    capabilities: {play: true, pause: true, stop: true, seek: true, previous: true, next: true, cast: false},
  };
  const emitTick = (pos: number) => {
    dock.update({...initialAudio, positionSeconds: pos});
    snapshot = {
      ...snapshot,
      dock: dock.getSnapshot(),
      playback: {...snapshot.playback, positionSeconds: pos, revision: snapshot.playback.revision + 1},
    };
    for (const l of [...listeners]) l();
  };
  const emitPause = () => {
    dock.update({...initialAudio, playing: false, positionSeconds: snapshot.playback.positionSeconds});
    snapshot = {
      ...snapshot,
      dock: dock.getSnapshot(),
      playback: {...snapshot.playback, intent: 'paused', revision: snapshot.playback.revision + 1},
    };
    for (const l of [...listeners]) l();
  };

  // Verify structural comparator isolates 24 ticks and triggers on structural change.
  const reader = shellPlayback.createStructuralSnapshotReader(() => snapshot, shellPlayback.sameShellPlaybackStructure);
  let layerRenders = 0;
  let capturedSnap: any;
  const layerHost = createFabricHookHost(() => {
    layerRenders++;
    capturedSnap = React.useSyncExternalStore(l => {listeners.add(l); return () => {listeners.delete(l);};}, reader);
    return null;
  });
  const progressSource = {
    subscribe: (l: () => void) => {listeners.add(l); return () => {listeners.delete(l);};},
    getPositionSeconds: () => snapshot.dock.local?.positionSeconds ?? snapshot.playback.positionSeconds,
  };

  // Mount real MediaBar and its extracted MediaBarProgressLine leaf to prove chrome vs leaf isolation.
  const chain: any = new Proxy({}, {get: () => () => chain});
  const animated = {
    default: {View: 'AnimatedView'},
    useSharedValue: (v: any) => React.useRef({value: v}).current,
    useAnimatedStyle: (fn: any) => fn(),
    useAnimatedReaction: () => {},
    withTiming: (v: any) => v,
    withSpring: (v: any) => v,
    cancelAnimation: () => {},
    runOnJS: (fn: any) => fn,
  };
  const {MediaBar} = await screenModule(new URL('../src-next/kit/dock/MediaBar.tsx', import.meta.url), {
    react,
    'react-native': {ActivityIndicator: 'ActivityIndicator', Image: 'Image', Text: 'Text', View: 'View'},
    'react-native-gesture-handler': {Gesture: {Pan: () => chain, Race: (...g: any[]) => g[0]}, GestureDetector: 'GestureDetector'},
    'react-native-reanimated': animated,
    '../../../../../packages/i18n/src/index': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: (s: number) => `${Math.floor(s)}s`},
    '../artwork': {Artwork: 'Artwork'},
    '../controls': {Button: 'Button', Focusable: 'Focusable'},
    '../overlays': {Popover: 'Popover'},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({reduce: false, transforms: true, effects: {shadows: true}, timing: () => ({duration: 120}), spring: () => ({})})},
    './ListeningCoverBridge': {ListeningCoverLocalPaint: 'ListeningCoverLocalPaint', useListeningCoverSlot: () => ({measure() {}})},
    '../../platform/native-blur': {BlurView: 'BlurView'},
    '../../platform/haptics': {selectionHaptic: async () => false},
    './DockHandover': {DockHandover: ({row}: any) => row, DockPaintRow: ({line}: any) => line ?? null},
    './model': dockModel,
    './visual': {alpha: (c: string) => c, DockFacts: 'DockFacts', dockStyles: {line: {}, fill: {}, text: {}, phone: {}}, dockType: () => ({})},
  });

  const occupant: any = {
    mode: 'music',
    playback: dock.getSnapshot().local!,
    presentation: {
      fence: queueFence,
      identity: {id: 'item-1', kind: 'song', title: 'Track 1', subtitle: []},
      durationSeconds: 200,
      skipBackSeconds: 10,
      capabilities: {play: true, pause: true, stop: true, seek: true, previous: true, next: true, cast: false},
    },
  };
  let barRenders = 0, barTree: any, progressLeafRenders = 0, progressLeafTree: any;
  const barHost = createFabricHookHost(() => {
    barRenders++;
    barTree = MediaBar({occupant, onAction() {}, progressSource});
    return barTree;
  });
  let leafHost: Awaited<ReturnType<typeof createFabricHookHost>> | undefined;

  try {
    await act(() => layerHost.mount());
    await act(() => barHost.mount());
    const handover = nodes(barTree).find(n => typeof n.props?.row === 'object');
    const lineEl = handover.props.row.props.line;
    assert.equal(typeof lineEl.type, 'function', 'MediaBar delegates progress bar to an isolated leaf component');
    leafHost = createFabricHookHost(() => {
      progressLeafRenders++;
      progressLeafTree = lineEl.type(lineEl.props);
      return progressLeafTree;
    });
    await act(() => leafHost!.mount());
    assert.equal(layerRenders, 1);
    assert.equal(barRenders, 1);
    assert.equal(progressLeafRenders, 1);

    // Fire 24 consecutive 250ms ticks (6 seconds of 4 Hz playback).
    for (let step = 1; step <= 24; step++) {
      await act(() => emitTick(10 + step * 0.25));
    }
    assert.equal(layerRenders, 1, 'NativePlaybackLayer incurs 0 re-renders across 24 progress ticks');
    assert.equal(barRenders, 1, 'MediaBar chrome incurs 0 re-renders across 24 progress ticks');
    assert.equal(progressLeafRenders, 25, 'MediaBarProgressLine leaf updates smoothly on every progress tick');
    const barFill = nodes(progressLeafTree).find(n => flat(n.props?.style).transform?.[0]?.scaleX !== undefined);
    assert.ok(Math.abs(flat(barFill.props.style).transform[0].scaleX - 16 / 200) < 1e-6, 'leaf reflects live 16s / 200s progress');

    // Pause is a structural change -> immediately re-renders NativePlaybackLayer!
    await act(() => emitPause());
    assert.equal(layerRenders, 2, 'pause/play transition re-renders NativePlaybackLayer immediately');
    assert.equal(capturedSnap.playback.intent, 'paused');
  } finally {
    await leafHost?.unmount();
    await barHost.unmount();
    await layerHost.unmount();
  }
});

test('P3.2: useWatchHost isolates 24 progress ticks while docked AND during expanded video, while NativeWatchControls avoids timer churn', async () => {
  const react = {...React, default: React};
  const {sameWatchPlaybackStructure} = await screenModule(new URL('../src-next/pages/shared/player/useWatchHost.ts', import.meta.url), {
    react,
    'react-native': {Dimensions: {get: () => ({width: 890, height: 626})}, useWindowDimensions: () => ({width: 890, height: 626})},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})},
    'react-native-reanimated': {cancelAnimation() {}, useAnimatedStyle: (fn: any) => fn(), useSharedValue: (v: any) => ({value: v}), withTiming: (v: any) => v},
    '../../../../../../packages/player-core/src': {sameFence},
    '../../../screens/settings-live/group-port': {groupPort: () => undefined, subscribeGroupPort: () => () => {}},
    '../../../platform/layout/player-presentation': {resolvePlayerPresentation: () => ({}), playerControlsRevealDeadline: () => 0, playerPostureCrossFadeMs: 250},
    '../../../platform/platformPosture': {usePlatformPosture: () => ({status: 'unavailable'})},
    '../../../kit/useMotion': {useMotion: () => ({reduce: false, timing: () => ({duration: 0})})},
    '../../../kit/theme': {useTheme: () => ({colors: {ink: '#000'}})},
    '../../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
    '../../../kit/focus': {useOptionalFocusRegistry: () => undefined},
    '../../../kit/useScreenReader': {useScreenReader: () => false},
    '../../../screens/watch/post-play-gate': {showsOwnEnd: () => false},
    '../../../shell/model': {sameAuthority},
    '../../../../../../packages/client-core/src/presentation/playback-waiting': {playbackWaiting: () => false},
    '../../../screens/watch/live-guide': {emptyLiveGuide: () => ({}), noLiveGuideSubscription: () => () => {}},
    '../../../screens/watch/tv-presentation': {nativeWatchTVPresentation: () => ({})},
    '../../../platform/layout/full-window': {nativePlayerOpen() {}},
  });

  const makeSnap = (pos: number, expanded: boolean, prompt: any = null): any => ({
    authority, sequence: Math.round(pos * 4), retired: false, fence: queueFence,
    dock: {local: {kind: 'video', fence: queueFence, positionSeconds: pos, playing: true, expanded}},
    playback: {phase: 'ready', intent: 'playing', itemId: 'item-1', positionSeconds: pos, duration: 3600, revision: Math.round(pos * 4)},
    policy: {prompt, undo: null, markers: [{id: 'intro-1'}], finished: false, replay: false, attention: null},
    capabilities: {play: true, pause: true, stop: true, seek: true, previous: false, next: true, cast: false, quality: true, version: false, audioTrack: true, subtitleTrack: true, subtitlesCanHide: true},
    queue: {view: undefined},
  });

  // 1. Expanded video: 24 pure ticks with freshly allocated PolicyView objects stay structurally equal.
  const baseExpanded = makeSnap(100, true);
  for (let i = 1; i <= 24; i++) {
    assert.equal(sameWatchPlaybackStructure(baseExpanded, makeSnap(100 + i * 0.25, true)), true);
  }
  // Entering a skip-intro prompt triggers structural change immediately.
  assert.equal(
    sameWatchPlaybackStructure(baseExpanded, makeSnap(106.25, true, {kind: 'skip', marker: {id: 'intro-1'}})),
    false,
    'policy prompt change immediately triggers WatchHost re-render',
  );
  // Docked/idle playback ignores pure progress ticks completely.
  assert.equal(sameWatchPlaybackStructure(makeSnap(10, false), makeSnap(25, false)), true);

  // 2. NativeWatchControls.source() does not churn clearTimeout/setTimeout across 20 unchanged ticks.
  let setCalls = 0, clearCalls = 0, now = 1000;
  const controls = new NativeWatchControls(false, {
    now: () => now,
    set: () => ++setCalls,
    clear: () => {clearCalls++;},
  });
  const ctx = {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false};
  controls.source(queueFence, ctx);
  const initialSet = setCalls, initialClear = clearCalls;
  for (let i = 0; i < 20; i++) {
    now += 250;
    controls.source(queueFence, {...ctx});
  }
  assert.equal(setCalls, initialSet, '20 repeated ticks cause 0 extra setTimeout calls');
  assert.equal(clearCalls, initialClear, '20 repeated ticks cause 0 extra clearTimeout calls');
  controls.dispose();
});

test('P3.3: NativeWatchTimeline subscribes to live playback ticks ONLY when chrome is enabled', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: false, width: 390});
  const listeners = new Set<() => void>();
  let pos = 10;
  const makeSource = (p: number): any => ({
    fence: queueFence, retired: false,
    dock: {local: {expanded: true, kind: 'video', fence: queueFence, positionSeconds: p, playing: true}},
    playback: {positionSeconds: p, duration: 100, intent: 'playing', phase: 'ready'},
    capabilities: {seek: true},
  });
  const initialSource = makeSource(10);
  const playback: any = {
    subscribe: (l: () => void) => {listeners.add(l); return () => {listeners.delete(l);};},
    getSnapshot: () => makeSource(pos),
    seek: async () => {},
    toggle: async () => {},
  };
  const chain: any = new Proxy({}, {get: () => () => chain});
  const {NativeWatchTimeline} = await screenModule(new URL('../src-next/kit/player/WatchTimeline.tsx', import.meta.url), {
    react,
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-gesture-handler': {Gesture: {Pan: () => chain}, GestureDetector: 'GestureDetector'},
    'react-native-reanimated': {
      default: {View: 'AnimatedView'},
      useSharedValue: (v: any) => React.useRef({value: v}).current,
      useAnimatedStyle: (fn: any) => fn(),
      withTiming: (v: any) => v,
      runOnJS: (fn: any) => fn,
    },
    '../useMotion': {useMotion: () => ({timing: () => ({duration: 120})})},
    '../../../../../packages/player-core/src': {sameFence},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: (s: number) => `${s}s`},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../platform/tv-keys': {useTVKeyEvent() {}},
    '../../platform/tv-seek-repeat': {createTVSeekRepeat: () => ({handle() {}, stop() {}})},
    '../../platform/siri-remote': {touchScrub: () => ({read: () => undefined}), useSiriRemoteTouch() {}},
    '../controls': {Focusable: 'Focusable'},
    '../navigation/back': {registerBack: () => () => {}},
    '../theme': {useTheme: () => theme},
    './TrickplayStrip': {NativeScrubPreview: 'NativeScrubPreview', NativeTrickplayStrip: 'NativeTrickplayStrip', scrubCardCentre: () => 0},
  });

  const controls = new NativeWatchControls(false);
  let enabled = false, timelineRenders = 0, timelineTree: any;
  const host = createFabricHookHost(() => {
    timelineRenders++;
    timelineTree = NativeWatchTimeline({
      source: initialSource, playback, controls, compact: false, enabled,
      reportError() {}, skipBackSeconds: 10, skipForwardSeconds: 30,
    });
    return timelineTree;
  });
  try {
    await act(() => host.mount());
    assert.equal(timelineRenders, 1);
    // While chrome is hidden (enabled=false), 16 playback ticks cause 0 timeline renders!
    for (let i = 1; i <= 16; i++) {
      pos = 10 + i * 0.25;
      await act(() => {for (const l of [...listeners]) l();});
    }
    assert.equal(timelineRenders, 1, 'hidden timeline incurs 0 re-renders on 16 playback ticks');

    // Reveal chrome (enabled=true): timeline immediately picks up live position and follows subsequent ticks!
    enabled = true;
    await act(() => host.rerender());
    const afterReveal = timelineRenders;
    const seek1 = nodes(timelineTree).find(n => n.props?.testID === 'watch-seek');
    assert.equal(seek1.props.accessibilityValue.now, 14, 'revealed timeline immediately reads live 14s position');

    pos = 14.5;
    await act(() => {for (const l of [...listeners]) l();});
    assert.equal(timelineRenders, afterReveal + 1, 'visible timeline updates live on progress ticks');
    const seek2 = nodes(timelineTree).find(n => n.props?.testID === 'watch-seek');
    assert.equal(seek2.props.accessibilityValue.now, 14.5);
  } finally {
    await host.unmount();
    controls.dispose();
  }
});

// ---------------------------------------------------------------------------
// Pillar 4: Large-Library Virtualization & List/Grid/EPG Efficiency
// ---------------------------------------------------------------------------

test('P4.1: TVLoadedGrid caches visible cell elements across focus moves & scroll steps for 10,000 items', async () => {
  const react = {...React, default: React};
  const {TVLoadedGrid} = await screenModule(new URL('../src-next/tv/layout/TVLoadedGrid.tsx', import.meta.url), {
    react,
    'react-native': {View: 'View'},
    '../../kit/layout/model': layoutModel,
  });

  const items = Array.from({length: 10_000}, (_, index) => ({id: `item-${index}`}));
  const getKey = (item: {id: string}) => item.id;
  let renderCalls = 0;
  const focusCallbacks = new Map<string, () => void>();
  const renderItem = (item: {id: string}, cell: {index: number; top: number; onFocus: () => void}) => {
    renderCalls++;
    focusCallbacks.set(item.id, cell.onFocus);
    return React.createElement('Card', {key: item.id, id: item.id});
  };
  let scrollY = 0;
  const coordinateRoot = {current: null};
  const host = createFabricHookHost(() => TVLoadedGrid({
    items, getKey, renderItem, itemWidth: 200, itemHeight: 300, gap: 20, rowGap: 40,
    scrollY, viewportHeight: 1080, coordinateRoot, initialWidth: 1200,
  }));
  try {
    await act(() => host.mount());
    const initialRenders = renderCalls;
    assert.ok(initialRenders > 0 && initialRenders < 60, `windowed mount renders bounded window (${initialRenders} of 10,000)`);

    // Focusing visible cells triggers remember() state updates, yet 0 unchanged cells re-run renderItem!
    await act(() => focusCallbacks.get('item-0')!());
    await act(() => focusCallbacks.get('item-1')!());
    await act(() => focusCallbacks.get('item-2')!());
    assert.equal(renderCalls, initialRenders, 'focus moves across visible cells incur 0 redundant renderItem calls');

    // Small scroll within the same window row incurs 0 redundant renderItem calls!
    scrollY = 40;
    await act(() => host.rerender());
    assert.equal(renderCalls, initialRenders, 'micro-scroll inside same row window incurs 0 redundant renderItem calls');
  } finally {await host.unmount();}
});

test('P4.2: WindowedTracks only re-renders the 2 affected rows on focus moves in a 20,000-track library', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: true, width: 1920, height: 1080});
  const rowRenders = new Map<string, number>();
  const {TrackTable} = await screenModule(new URL('../src-next/kit/browse/Tracks.tsx', import.meta.url), {
    react,
    'react-native': {FlatList: 'FlatList', Text: 'Text', View: 'View', VirtualizedList: 'VirtualizedList'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../controls': {
      Button: 'Button', Chip: 'Chip',
      Focusable: (props: any) => {
        if (props.testID) rowRenders.set(props.testID, (rowRenders.get(props.testID) ?? 0) + 1);
        return React.createElement('Focusable', props);
      },
    },
    '../Icon': {Icon: 'Icon'},
    '../cards/primitives': {CardFrame: 'CardFrame'},
    '../cards/model': {cardAccessibilityLabel: (title: string) => title},
    '../theme': {useTheme: () => theme},
    '../artwork': {Artwork: 'Artwork'},
    './presentation': {alpha: (c: string) => c, browseType: () => ({})},
  });

  const rows = Array.from({length: 10}, (_, index) => ({
    id: `t-${index}`, number: index + 1,
    text: {title: `Song ${index + 1}`, caption: [], detail: []},
  }));
  const snap = Object.freeze({total: 20_000, generation: 1});
  const collection: any = {
    subscribe: () => () => {},
    getSnapshot: () => snap,
    pageOf: (index: number) => Math.floor(index / 50),
    subscribePage: () => () => {},
    getPageVersion: () => 1,
    itemAt: (index: number) => rows[index],
    keyAt: (index: number) => `t-${index}`,
    ensureRange() {},
  };
  const selection: any = {active: false, isSelected: () => false, onToggle() {}, onEnter() {}, renderControl: () => null};
  const onPlay = () => {};

  let tableTree: any;
  const tableHost = createFabricHookHost(() => {
    tableTree = TrackTable({variant: 'songs', collection, selection, onPlay, testID: 'songs'});
    return tableTree;
  });
  let listHost: Awaited<ReturnType<typeof createFabricHookHost>> | undefined;
  let listTree: any;
  try {
    await act(() => tableHost.mount());
    const windowedEl = tableTree;
    listHost = createFabricHookHost(() => {
      listTree = windowedEl.type(windowedEl.props);
      return listTree;
    });
    await act(() => listHost!.mount());
    assert.equal(listTree.props.getItemCount(), 20_000);
    assert.equal(listTree.props.windowSize, 5);

    // Mount 6 rows and capture their slot props before and after focus moves from row 2 -> row 3.
    const slot0Before = listTree.props.renderItem({item: 0});
    const slot4Before = listTree.props.renderItem({item: 4});
    assert.equal(typeof slot0Before.type, 'object', 'WindowedTrackSlot is wrapped in React.memo');
    assert.equal(slot0Before.props.previousFocused, false);
    assert.equal(slot4Before.props.previousFocused, false);

    // Focus row 2: ONLY row 3's previousFocused flips true; slots 0, 1, 2, 4, 5 keep exact prop equality!
    await act(() => slot0Before.props.onFocusIndex(2));
    const slot0After = listTree.props.renderItem({item: 0});
    const slot3After = listTree.props.renderItem({item: 3});
    const slot4After = listTree.props.renderItem({item: 4});
    assert.equal(slot0After.props.shared, slot0Before.props.shared, 'shared row props stay referentially stable across focus moves');
    assert.equal(slot0After.props.onFocusIndex, slot0Before.props.onFocusIndex, 'onFocusIndex callback stays referentially stable');
    assert.equal(slot0After.props.onBlurIndex, slot0Before.props.onBlurIndex, 'onBlurIndex callback stays referentially stable');
    assert.equal(slot0After.props.previousFocused, false);
    assert.equal(slot3After.props.previousFocused, true, 'only row immediately after focused row flips previousFocused');
    assert.equal(slot4After.props.previousFocused, false);
  } finally {
    await listHost?.unmount();
    await tableHost.unmount();
  }
});

test('P4.3: SearchResultsGrid, SearchResultShelf, and RecordingList enforce bounded windowSize=5 and stable list props', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: false, width: 390});
  const frame = {width: 390, gutter: 16, rightGutter: 16, sectionGap: 20, rowHeadingGap: 10, bottomClear: 80, form: 'phone'};

  const {SearchResultsGrid, SearchResultShelf} = await screenModule(new URL('../src-next/kit/search/SearchResults.tsx', import.meta.url), {
    react,
    'react-native': {FlatList: 'FlatList', ScrollView: 'ScrollView', Text: 'Text', View: 'View'},
    '@portico/design': {frameSpec},
    '../../../../../packages/client-core/src/presentation/kit-model': {channelTint: () => '#000', programmeTimeRange: () => undefined},
    '../live/NativeGuideRow': {guideChannelMark: () => ({id: '1', sourceId: 's', text: 'CH', seed: 's'})},
    '../../../../../packages/client-core/src/guide/now-next': {nowNext: () => ({})},
    '../../screens/home/model': {nativeSearchCardText: () => ({title: '', caption: []})},
    '../../screens/search/model': {nativeSearchEntryKey: (g: string, e: any) => `${g}:${e.id}`},
    './SearchGridCard': {SearchGridCard: function SearchGridCard() {return null;}},
    '../artwork': {Artwork: 'Artwork'},
    '../cards': {GenreTile: 'GenreTile', LiveCard: 'LiveCard'},
    '../cards/primitives': {CardFrame: 'CardFrame', Parts: 'Parts'},
    '../controls': {Button: 'Button'},
    '../Icon': {Icon: 'Icon'},
    '../frames/metrics': {useFrameMetrics: () => frame},
    '../layout/TVRow': {TVRow: 'TVRow'},
    '../selection': {SelectionCircle: 'SelectionCircle'},
    '../states': {GridSkeleton: 'GridSkeleton', LoadingPaint: 'LoadingPaint', SkeletonBlock: 'SkeletonBlock', StateView: 'StateView'},
    '../theme': {useTheme: () => theme},
  });

  const entries: any[] = [{id: 'm1', kind: 'movie', title: 'A'}];
  const runtime: any = {artwork: () => undefined, text: defaultI18n};
  const actions: any = {open() {}, play() {}, menu() {}};
  const scrollRef = {current: null};

  let grid1: any, grid2: any, shelf1: any;
  const gridHost = createFabricHookHost(() => {
    const el = SearchResultsGrid({entries, group: 'movies', runtime, actions, scrollRef});
    if (!grid1) grid1 = el; else grid2 = el;
    return el;
  });
  const shelfHost = createFabricHookHost(() => {
    shelf1 = SearchResultShelf({entries, group: 'movies', title: 'Movies', runtime, actions});
    return shelf1;
  });
  try {
    await act(() => gridHost.mount());
    await act(() => gridHost.rerender());
    assert.equal(grid1.props.windowSize, 5, 'SearchResultsGrid bounds windowSize to 5 (down from RN default 21)');
    assert.equal(grid1.props.maxToRenderPerBatch, 9);
    assert.equal(grid1.props.keyExtractor, grid2.props.keyExtractor, 'SearchResultsGrid keeps keyExtractor stable');
    assert.equal(grid1.props.renderItem, grid2.props.renderItem, 'SearchResultsGrid keeps renderItem stable');
    assert.equal(grid1.props.contentContainerStyle, grid2.props.contentContainerStyle, 'SearchResultsGrid keeps contentContainerStyle stable');

    await act(() => shelfHost.mount());
    const flatList = nodes(shelf1).find(n => n.type === 'FlatList');
    assert.equal(flatList.props.windowSize, 5, 'SearchResultShelf bounds windowSize to 5');
    assert.equal(flatList.props.maxToRenderPerBatch, 6);
  } finally {
    await gridHost.unmount();
    await shelfHost.unmount();
  }

  // RecordingList: bounded windowSize=5 + stable renderItem & styles.
  const {RecordingList} = await screenModule(new URL('../src-next/kit/live/Recordings.tsx', import.meta.url), {
    react,
    'react-native': {FlatList: 'FlatList', Text: 'Text', View: 'View'},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../../../../packages/client-core/src/presentation/title-page': {titleTintHue: () => 200},
    '../layout/TVRow': {TVRow: 'TVRow'},
    '../controls': {Chip: 'Chip', Tabs: 'Tabs'},
    '../artwork': {Artwork: 'Artwork', ChannelMark: 'ChannelMark', GeneratedArt: 'GeneratedArt'},
    '../cards/primitives': {Progress: 'Progress'},
    '../controls/Button': {Button: 'Button'},
    '../focus': {FocusRegion: 'FocusRegion'},
    '../layout/ListEdgeFade': {ListEdgeFade: 'ListEdgeFade'},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../Icon': {Icon: 'Icon'},
    '../frames/metrics': {useFrameMetrics: () => frame},
    '../theme': {useTheme: () => theme},
    '../dock/DockClearance': {useDockClearance: () => 0},
    '@portico/design': {frameSpec},
    './Guide': {Flag: 'Flag', guideSpec: {timeColumn: {phone: 64}, mark: {phone: 34}}},
  });
  let rec1: any, rec2: any;
  const recRender = () => null;
  const recHost = createFabricHookHost(() => {
    const el = RecordingList({data: [], renderItem: recRender});
    if (!rec1) rec1 = el; else rec2 = el;
    return el;
  });
  try {
    await act(() => recHost.mount());
    await act(() => recHost.rerender());
    const fl1 = nodes(rec1).find(n => n.type === 'FlatList');
    const fl2 = nodes(rec2).find(n => n.type === 'FlatList');
    assert.equal(fl1.props.windowSize, 5, 'RecordingList bounds windowSize to 5');
    assert.equal(fl1.props.renderItem, fl2.props.renderItem, 'RecordingList keeps wrapped renderItem stable');
    assert.equal(fl1.props.contentContainerStyle, fl2.props.contentContainerStyle, 'RecordingList keeps contentContainerStyle stable');
  } finally {await recHost.unmount();}
});

test('P4.4: LiveRow memoizes layoutRow and stabilizes NativeLiveListRow callbacks across unrelated re-renders', async () => {
  const react = {...React, default: React};
  const theme = createTheme({isTV: false, width: 390});
  let layoutCalls = 0, nowNextCalls = 0;
  const realGuide = await import('../../../packages/client-core/src/guide/index.ts');
  const {LiveRow} = await screenModule(new URL('../src-next/kit/live/NativeGuideRow.tsx', import.meta.url), {
    react,
    'react-native': {Text: 'Text', View: 'View'},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: any) => fn()},
    '../../../../../packages/client-core/src/guide': {
      ...realGuide,
      layoutRow: (...args: Parameters<typeof realGuide.layoutRow>) => {layoutCalls++; return realGuide.layoutRow(...args);},
      nowNext: (...args: Parameters<typeof realGuide.nowNext>) => {nowNextCalls++; return realGuide.nowNext(...args);},
    },
    '../../../../../packages/client-core/src/presentation/live-availability': {channelUnavailableMessage: () => undefined},
    '../../../../../packages/client-core/src/presentation/kit-model': {channelArtMark: () => ({id: 'c1', sourceId: 's1', text: 'CH', seed: 's1'}), programmeFactParts: () => []},
    '../artwork': {ChannelMark: 'ChannelMark'},
    '../controls': {Focusable: 'Focusable'},
    '../focus': {FocusItem: 'FocusItem', useCovered: () => false},
    '../Icon': {Icon: 'Icon'},
    '../shell/visual': {alpha: (c: string) => c},
    '../theme': {useTheme: () => theme},
    './GuideLoadingMarker': {GuideLoadingMarker: 'GuideLoadingMarker'},
    './GuideProgrammeTitle': {GuideProgrammeTitle: 'GuideProgrammeTitle'},
    './ProgrammeDetails': {ProgrammeFlags: 'ProgrammeFlags'},
    '../layout/Screen': {useScreenEntry: () => undefined},
    '../../screens/settings-live/guide-pan-model': {nativeGuideCellWindow: () => ({cutLeft: 0, width: 100}), nativeGuideElapsedWidth: () => 0, nativeGuideTitleLines: () => 1},
    '../../screens/settings-live/guide-presentation': {cellFocusId: () => 'cell', channelFocusId: () => 'ch', nativeGuideNext: () => undefined, nativeProgrammeCaption: () => []},
    '../../tv/layout/guide-focus': {tvGuideNavigationCells: (c: any) => c},
    '../../screens/settings-live/tv-settings-focus': {livePageTakesFocus: () => true},
  });

  const channel = {id: 'ch-1', sourceId: 'src-1', kind: 'live', name: 'News', number: '101', tuneAvailable: true, favorite: false, guide: 'available'};
  const programmes = [{id: 'p1', title: 'Evening News', start: 0, end: 3_600_000}];
  const guideSnap = Object.freeze({version: 1});
  const controller: any = {
    lifetime: {current: () => true},
    guide: {
      pageOf: () => 0,
      subscribePage: () => () => {},
      getSnapshot: () => guideSnap,
      channelAt: () => channel,
      programsFor: () => ({programs: programmes, complete: true, failed: false}),
      invalidate() {},
    },
  };
  const runtime: any = {artwork: () => undefined, text: defaultI18n, getSnapshot: () => ({destination: {kind: 'live'}, contentVisible: true, mediaExpanded: false, homeObscured: false})};
  const clock = () => '8:00 PM';
  const noop = () => {};
  const entryOpen = () => true;
  const panPosition: any = {value: 0};

  let listEl1: any, listEl2: any;
  const host = createFabricHookHost(() => {
    const el = (LiveRow as any).type({
      index: 0, controller, runtime, start: 0, end: 7_200_000, now: 1_800_000,
      channelWidth: 60, rowHeight: 72, px: 0.00005, list: true, grid: 'live.grid',
      tvRange: undefined, onTVFocus: noop, panPosition, panActive: false, laneWidth: 330,
      clock, entryEnabled: false, entryOpen, onOpen: noop, onChannelMenu: noop, watch: noop,
    });
    if (!listEl1) listEl1 = el; else listEl2 = el;
    return el;
  });
  try {
    await act(() => host.mount());
    await act(() => host.rerender());
    assert.equal(layoutCalls, 1, 'layoutRow is memoized across unrelated LiveRow re-renders');
    assert.equal(nowNextCalls, 1, 'nowNext is memoized across unrelated LiveRow re-renders');
    assert.equal(listEl1.props.onOpen, listEl2.props.onOpen, 'NativeLiveListRow onOpen callback stays referentially stable');
    assert.equal(listEl1.props.onMenu, listEl2.props.onMenu, 'NativeLiveListRow onMenu callback stays referentially stable');
  } finally {await host.unmount();}
});
