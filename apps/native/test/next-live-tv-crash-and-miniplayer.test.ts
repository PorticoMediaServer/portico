// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {PlaybackService} from '../../../packages/client-core/src/playback-service.ts';
import {V1ChannelControl} from '../../../packages/client-core/src/playback-v1/channel-control.ts';
import {PlaybackDock, playbackFence, sameFence, type ChannelPlaybackFence, type QueueScope} from '../../../packages/player-core/src/index.ts';
import {NativePlaybackCoordinator, type NativePlaybackTransport} from '../src-next/platform/playback/NativePlaybackCoordinator.ts';
import {NativePlaybackRuntime} from '../src-next/platform/playback/runtime.ts';
import * as dockModel from '../src-next/kit/dock/model.ts';
import {currentMorphFence} from '../src-next/kit/dock/morph-fence.ts';
import {playerPostureCrossFadeMs} from '../src-next/platform/layout/player-presentation.ts';
import {captureListeningOpening, expandedListeningOccupant, localListeningOccupant} from '../src-next/shell/listening-presentation.ts';
import {authorityKey, sameAuthority} from '../src-next/shell/model.ts';
import {nativeShellBackTransition, tvStartingFullScreen} from '../src-next/shell/playback.ts';
import * as watchSlotLayout from '../src-next/shell/watch-slot-layout.ts';
import {focusTestID} from '../src-next/kit/focus/registry.ts';
import {tvFocusIds} from '../src-next/shell/tv-focus.ts';
import * as signalPath from '../src-next/screens/destinations/music/signal-path-model.ts';
import {nativeEqualizer} from '../src-next/platform/playback/equalizer.ts';
import {useListeningSong} from '../src-next/shell/use-listening-song.ts';
import {listeningNoticeKey} from '../../../packages/client-core/src/audio-effects.ts';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {listeningCoverFixture, screenModule} from './helpers/screen-harness.mjs';

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 15));

function channelRuntimeHarness(sessionFactory: () => Record<string, unknown>) {
  const viewer = {authority: 'local' as const, serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', role: 'owner'};
  const runtimeAuthority = {serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', epoch: 'ep_1', viewerFence: 'vf_1'};
  const commands: Record<string, unknown>[] = [];
  let factListener: ((fact: any) => void) | undefined;
  let reqId = 0;
  const transport: NativePlaybackTransport = {
    acquire: async () => ({lease: 'lease_1', instanceId: 'inst_1'}),
    command: async cmd => {commands.push(cmd);},
    release: async () => {},
    subscribe: listener => {factListener = listener; return () => {if (factListener === listener) factListener = undefined;};},
  };
  const guideChannel = {
    id: 'chn_1',
    kind: 'live',
    name: 'Harbour News',
    number: '4.1',
    group: 'News',
    favorite: false,
    hidden: false,
    canRecord: false,
    logo: '/v1/images/logo',
  };
  const api: any = {
    baseUrl: 'https://server.invalid',
    getOutboxSession: () => undefined,
    requestRaw: async (path: string, method = 'GET') => {
      if (method === 'POST' && path.includes('/playback/sessions')) return {status: 201, headers: {}, body: sessionFactory()};
      if (method === 'DELETE' && path.includes('/playback/sessions/')) return {status: 204, headers: {}, body: undefined};
      if (method === 'PUT' && path.includes('/progress')) return {status: 200, headers: {}, body: {accepted: true}};
      if (path.includes('/playback/capabilities')) return {status: 200, headers: {}, body: {features: {playback_v1_channels: 'enabled'}}};
      if (path.includes('/live/channels')) return {status: 200, headers: {}, body: {items: [guideChannel]}};
      if (path.includes('/live/guide')) return {status: 200, headers: {}, body: {items: [{channel: guideChannel, programmes: []}]}};
      return {status: 200, headers: {}, body: {}};
    },
    request: async (path: string, method = 'GET') => (await api.requestRaw(path, method)).body,
    mediaUrl: (p: string) => `https://server.invalid${p}`,
    getRouteConnection: () => undefined,
    getRouteSnapshot: () => ({phase: 'ready'}),
    getCertificateSessionEpoch: () => 0,
    recoverRoute: async () => {},
    subscribeRoute: () => () => {},
  };
  const runtime = new NativePlaybackRuntime({
    isTV: false,
    api,
    authority: () => runtimeAuthority,
    session: () => ({accessToken: 'a', installationId: 'dev_1', expiresAt: '2099-01-01T00:00:00Z', sessionFamilyId: 'fam_1', tokenGeneration: '1', authorizationHorizon: '2099-01-02T00:00:00Z', viewer}),
    subscribeAuthority: () => () => {},
    events: {on: () => () => {}, onResync: () => () => {}, subscribe: () => () => {}, prime: async () => {}} as any,
    settings: () => ({engine: 'native', videoRate: 1, audiobookRate: 1, skips: {intro: 'off', recap: 'off', credits: 'off'}, subtitles: {size: 'medium', background: 'translucent', color: 'white', position: 'bottom', font: 'default', keepStyling: true, useSystemCaptionStyle: false}, autoPictureInPicture: false}),
    subscribeSettings: () => () => {},
    requestId: () => `req_${++reqId}`,
    transport,
    engines: {initial: 'native', transport: () => transport, choose: () => 'native'},
    engineFeatures: () => ({airPlayVideo: false, subtitleRendering: 'native'} as any),
    capabilitiesReady: async () => {},
    disposeCapabilities: () => {},
  });
  return {
    runtime,
    commands,
    emitFact: (fact: Record<string, unknown>) => factListener?.(fact),
  };
}

test('UX-32 crash: negative or overflowing Live TV progress facts while collapsed never throw invalid_player_state', async () => {
  const originMs = Date.parse('2026-12-02T19:15:00Z');
  const h = channelRuntimeHarness(() => ({
    id: 'live_1',
    kind: 'live',
    state: 'playing',
    itemId: '',
    versionId: '',
    channel: {id: 'chn_1'},
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 0, mode: 'live', url: '/v1/live/streams/grant/index.m3u8', startPositionMs: 0, engine: 'hls', route: 'repackaged', container: 'mpegts_hls', quality: {}, subtitles: [], decision: {}},
    live: {oldestAt: new Date(originMs).toISOString(), liveAt: new Date(originMs + 60_000).toISOString()},
  }));
  const detach = h.runtime.attachSurface({});
  try {
    const controller = new AbortController();
    await h.runtime.startChannel({
      sourceId: 'server',
      channelId: 'chn_1',
      timezone: 'America/Toronto',
      lifetime: {signal: controller.signal, isCurrent: () => true},
    });
    await flush();

    const fence = h.runtime.getSnapshot().fence;
    assert.equal(fence?.kind, 'channel');
    // Collapse Live TV to the mini-player (exact user repro flow).
    await h.runtime.onTransition(h.runtime.dock.collapse(fence));
    await flush();
    assert.equal(h.runtime.getSnapshot().dock.local?.expanded, false);

    const lastCmd = h.commands.at(-1)! as any;
    assert.ok(lastCmd?.binding, 'native command must be issued');
    assert.equal(lastCmd.timelineOriginMs, originMs, 'dated live HLS carries its positive timelineOriginMs');

    let seq = 0;
    const sendProgress = (position: number) => h.emitFact({
      type: 'progress',
      instanceId: 'inst_1',
      binding: lastCmd.binding,
      factSequence: ++seq,
      lastCommandRevision: lastCmd.commandRevision,
      position,
      paused: false,
    });

    // Previously threw uncaught Error: invalid_player_state from PlaybackDock.checked!
    assert.doesNotThrow(() => sendProgress(-3.25));
    assert.equal(h.runtime.getSnapshot().dock.local?.positionSeconds, 0);

    // Normal positive progress continues working after the negative fact.
    assert.doesNotThrow(() => sendProgress(18.5));
    assert.equal(h.runtime.getSnapshot().dock.local?.positionSeconds, 18.5);

    // Un-offset Unix timestamp (> 1e9) and NaN must never crash or corrupt the dock.
    assert.doesNotThrow(() => sendProgress(1_796_253_558));
    assert.equal(h.runtime.getSnapshot().dock.local?.positionSeconds, 18.5);
    assert.doesNotThrow(() => sendProgress(Number.NaN));
    assert.equal(h.runtime.getSnapshot().dock.local?.positionSeconds, 18.5);
  } finally {
    detach();
    h.runtime.dispose();
  }
});

test('UX-32 playback start: NativePlaybackCoordinator sends timelineOriginMs=null for media-clock and zero-origin channels', async () => {
  const runCase = async (name: string, sessionBody: Record<string, unknown>, expectedOrigin: number | null) => {
    let n = 0;
    const channelControl = new V1ChannelControl({
      key: () => `key-${++n}`,
      pollMs: 60_000,
      serverNow: () => Date.parse('2026-12-02T19:20:00Z'),
      http: {
        send: async req => req.method === 'POST' ? {status: 201, headers: {}, body: sessionBody} : {status: 204, headers: {}, body: undefined},
      },
    });
    const service = new PlaybackService(
      {createPlayback: async () => {throw new Error('unexpected');}, stopPlayback: async () => {}, progressPlayback: async () => {}},
      () => 'req',
      {channels: channelControl},
    );
    const commands: Record<string, unknown>[] = [];
    const transport: NativePlaybackTransport = {
      acquire: async () => ({lease: 'lease_1', instanceId: 'inst_1'}),
      command: async cmd => {commands.push(cmd);},
      release: async () => {},
      subscribe: () => () => {},
    };
    const coordinator = new NativePlaybackCoordinator(
      service,
      transport,
      () => 'owner',
      s => s.session ? `https://server.invalid${s.session.streamUrl}` : '',
      () => {},
    );
    coordinator.start();
    try {
      await service.playChannel({
        kind: sessionBody.kind === 'live' ? 'live-source' : 'library-channel',
        sourceId: 'server',
        channelId: 'chn_1',
        generation: '1',
        name: 'Test Channel',
      });
      await flush();
      assert.ok(commands.length >= 1, `${name}: native command must be dispatched`);
      assert.equal(commands.at(-1)!.timelineOriginMs, expectedOrigin, name);
    } finally {
      coordinator.stop();
      service.leave();
    }
  };

  const startIso = '2026-12-02T19:00:00Z';
  const endIso = '2026-12-02T20:00:00Z';
  // 1. Library Channel (clock='media', originMs=startsAtMs): must send timelineOriginMs=null so AVPlayer seeks by media time.
  await runCase('Library Channel (media clock)', {
    id: 'ses_lib', kind: 'vod', state: 'playing', itemId: 'itm_1', versionId: 'ver_1',
    channel: {id: 'chn_1', startsAt: startIso, endsAt: endIso},
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 1, mode: 'hls', url: '/v1/media/hls/index.m3u8', startPositionMs: 600_000, engine: 'native', route: 'repackaged', quality: {}, subtitles: [], decision: {}},
  }, null);

  // 2. Direct live stream with no live window (clock='media', originMs=0): must send timelineOriginMs=null, never 0.
  await runCase('Direct live stream (originMs=0)', {
    id: 'live_direct', kind: 'live', state: 'playing', itemId: '', versionId: '',
    channel: {id: 'chn_1'},
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 0, mode: 'live', url: '/v1/live/streams/grant', startPositionMs: 0, engine: 'copy', route: 'original', quality: {}, subtitles: [], decision: {}},
  }, null);

  // 3. Direct live stream with live window (clock='media', originMs>0): still media-clock, must send timelineOriginMs=null.
  await runCase('Direct live stream (originMs>0)', {
    id: 'live_direct_win', kind: 'live', state: 'playing', itemId: '', versionId: '',
    channel: {id: 'chn_1'},
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 0, mode: 'live', url: '/v1/live/streams/grant', startPositionMs: 0, engine: 'copy', route: 'original', quality: {}, subtitles: [], decision: {}},
    live: {oldestAt: startIso, liveAt: endIso},
  }, null);

  // 4. Live HLS stream without live window (clock='dates', originMs=0): must send timelineOriginMs=null so native doesn't reject 0.
  await runCase('Live HLS without window (originMs=0)', {
    id: 'live_hls_nowin', kind: 'live', state: 'playing', itemId: '', versionId: '',
    channel: {id: 'chn_1'},
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 0, mode: 'live', url: '/v1/live/streams/grant/index.m3u8', startPositionMs: 0, engine: 'hls', route: 'repackaged', quality: {}, subtitles: [], decision: {}},
  }, null);

  // 5. Live HLS stream WITH live window (clock='dates', originMs>0): sends positive timelineOriginMs.
  await runCase('Live HLS with window (originMs>0)', {
    id: 'live_hls_win', kind: 'live', state: 'playing', itemId: '', versionId: '',
    channel: {id: 'chn_1'},
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 0, mode: 'live', url: '/v1/live/streams/grant/index.m3u8', startPositionMs: 0, engine: 'hls', route: 'repackaged', quality: {}, subtitles: [], decision: {}},
    live: {oldestAt: startIso, liveAt: endIso},
  }, Date.parse(startIso));
});

test('UX-32 mini-player: dockBarFrame/dockVideoArtEstimate match MediaBar geometry and PlayerMorph clamps spring overshoot', async () => {
  // Phone dock bar accounts for 1 pt border on MediaBar and safeBottom > 34 (matching phoneBarHeight + 8).
  assert.deepEqual(dockModel.dockBarFrame('phone', undefined, 34), {left: 8, right: 8, bottom: 92});
  assert.deepEqual(dockModel.dockBarFrame('phone', undefined, 42), {left: 8, right: 8, bottom: 100});
  const est = dockModel.dockVideoArtEstimate('phone', {width: 402, height: 874}, 34);
  assert.deepEqual(est, {x: 16, y: 728.5, width: 80, height: 45});

  // Verify PlayerMorph clamps non-dragging spring overshoot so the collapsed video
  // never drops below dockFrame.y or shrinks below 80x45.
  const scope: QueueScope = {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane'};
  const liveFence: ChannelPlaybackFence = playbackFence({kind: 'channel', playback: {scope, run: 1}, sessionId: 'live_1', generation: 1, channelKind: 'live-source', sourceId: 'server', channelId: 'chn_1', channelGeneration: '1'});
  const fullFrame = {x: 0, y: 62, width: 402, height: 226.125};
  const dockFrame = {x: 16, y: 728.5, width: 80, height: 45};

  let latestStyleFn: (() => any) | undefined;
  const makeCell = (initialValue: any) => ({value: initialValue});
  const {PlayerMorph} = await screenModule(new URL('../src-next/kit/dock/PlayerMorph.tsx', import.meta.url), {
    react: React,
    'react-native': {Platform: {OS: 'ios'}, View: 'View', StyleSheet: {create: (s: any) => s}},
    'react-native-gesture-handler': {Gesture: {Pan: () => ({enabled() {return this;}, activeOffsetY() {return this;}, failOffsetX() {return this;}, onBegin() {return this;}, onUpdate() {return this;}, onEnd() {return this;}, onFinalize() {return this;}})}},
    'react-native-reanimated': {
      default: {View: 'Animated.View'},
      cancelAnimation() {},
      runOnJS: (fn: any) => fn,
      runOnUI: (fn: any) => fn,
      useAnimatedReaction() {},
      useAnimatedStyle: (fn: () => any) => {latestStyleFn = fn; return fn();},
      useSharedValue: (v: any) => {const r = React.useRef<any>(null); if (!r.current) r.current = makeCell(v); return r.current;},
      withSpring: (to: any) => to,
      withTiming: (to: any) => to,
    },
    '../../../../../packages/player-core/src/index': {sameFence},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => ({colors: {shadow: '#000', dim: '#000'}, layers: {player: 30}})},
    '../useMotion': {useMotion: () => ({reduce: false, transforms: true, timing: () => ({duration: 200}), spring: () => ({damping: 24, stiffness: 200, mass: 1})})},
    '../../platform/layout/player-presentation': {playerPostureCrossFadeMs},
    './morph-fence': {currentMorphFence},
    './model': dockModel,
    './visual': {alpha: (c: string) => c, dockStyles: {fill: {position: 'absolute', inset: 0}, expand: {}}},
  });

  const controller: any = {
    progress: makeCell(1.12), // Simulated downward spring overshoot past 1.0
    velocity: makeCell(0.5),
    dragging: makeCell(false),
    releaseVelocity: makeCell(0),
    presentationGoal: makeCell(1),
    dockX: makeCell(0),
    dockFade: makeCell(1),
    dockTravelFade: makeCell(1),
    dockMotionHosted: true,
    request() {},
  };
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = PlayerMorph({controller, fence: liveFence, docked: true, fullFrame, dockFrame, children: () => React.createElement('Surface')});
  });
  try {
    await act(() => host.mount());
    assert.ok(tree && latestStyleFn);
    const style = latestStyleFn!();
    const ty = style.transform.find((t: any) => 'translateY' in t).translateY;
    const scaleEntry = style.transform.find((t: any) => 'scale' in t || 'scaleY' in t);
    const sy = scaleEntry.scale ?? scaleEntry.scaleY;
    // Frame starts at dockFrame (because mounted docked=true): overshoot p=1.12 must clamp to p=1,
    // yielding translateY=0 and uniform scale=1 (never pushed below dockFrame.y!).
    assert.equal(ty, 0, 'overshoot must not push collapsed video below dockFrame.y');
    assert.equal(sy, 1, 'overshoot must not shrink collapsed video below dockFrame.height');
  } finally {
    await act(() => {host.unmount();});
  }
});

test('UX-32 mini-player: host onLayout re-measures dock slot without dropping it against stale hostLayout state', async () => {
  const scope: QueueScope = {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane'};
  const authority = {serverId: 'server', accountId: 'account', profileId: 'profile', epoch: 'epoch', viewerFence: 'viewer'};
  const liveFence: ChannelPlaybackFence = playbackFence({kind: 'channel', playback: {scope, run: 1}, sessionId: 'live_1', generation: 1, channelKind: 'live-source', sourceId: 'server', channelId: 'chn_1', channelGeneration: '1'});
  const dock = new PlaybackDock(scope);
  dock.start({kind: 'live', fence: liveFence, queue: null, positionSeconds: 10, playing: true, expanded: true});

  const nodes = (node: any): any[] => {
    if (Array.isArray(node)) return node.flatMap(nodes);
    return React.isValidElement<any>(node) ? [node, ...nodes(node.props.children)] : [];
  };

  let snapshot: any = {retired: false, authority, fence: liveFence, dock: dock.getSnapshot(), playback: {phase: 'ready', duration: 0}, subject: {kind: 'channel', id: 'chn_1', channelName: 'News', live: true}, capabilities: {play: true, pause: true, stop: true, seek: false, previous: false, next: false, cast: false}};
  const listeners = new Set<() => void>();
  const adapter: any = {
    dock,
    getSnapshot: () => snapshot,
    subscribe: (l: () => void) => {listeners.add(l); return () => {listeners.delete(l);};},
    Surface: (props: any) => React.createElement('Surface', props),
    onTransition: async () => {},
  };
  const morph: any = {progress: {value: 0}, velocity: {value: 0}, dragging: {value: false}, dockX: {value: 0}, dockFade: {value: 1}, dockTravelFade: {value: 1}, gesture: {}};
  const {NativePlaybackLayer} = await screenModule(new URL('../src-next/shell/NativePlaybackLayer.tsx', import.meta.url), {
    react: React,
    'react-native': {Platform: {OS: 'ios'}, View: 'View', useWindowDimensions: () => ({width: 402, height: 874})},
    'react-native-gesture-handler': {GestureDetector: ({children}: any) => children},
    'react-native-reanimated': {default: {View: 'Animated.View'}, useAnimatedStyle: (fn: () => any) => fn()},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 62, right: 0, bottom: 34, left: 0})},
    '../../../../packages/player-core/src': {sameFence},
    '../kit/theme': {useTheme: () => ({isTV: false, platform: 'phone', colors: {shadow: '#000', dim: '#000'}, layers: {player: 30}})},
    '../kit/focus': {focusTestID},
    './tv-focus': {tvFocusIds},
    '../kit/dock': {DockHost: 'DockHost', PlayerMorph: 'PlayerMorph', bindNativeDock: () => async () => true, usePlayerMorph: () => morph},
    '../kit/dock/model': dockModel,
    '../kit/dock/StartingDock': {StartingDock: 'StartingDock'},
    '../kit/dock/InitialPicturePresentation': {InitialPicturePresentation: 'InitialPicturePresentation'},
    '../kit/dock/initial-picture-model': {initialPictureKey: () => 'k'},
    '../kit/dock/ListeningCoverBridge': {...listeningCoverFixture, useListeningCoverPublication() {}},
    '../kit/dock/PlayerMorphBridge': {usePlayerMorphPublication() {}},
    '../platform/tv-keys': {useTVKeyEvent() {}},
    '../platform/tv-play-pause': {tvPlayPauseTogglesPlayback: () => false},
    '../platform/tv-play-pause-owner': {useTVPlayPauseOwner: () => () => false},
    './StartTimedOut': {StartTimedOut: 'StartTimedOut'},
    '../kit/player/ListeningSurface': {ListeningPageBackground: 'B', ListeningPagePreview: 'P'},
    '../pages/touch/player/AudioPlayerPage': {AudioPlayerPage: 'A'},
    '../pages/tv/player/ListeningRoute': {TVListeningRoute: 'T'},
    '../kit/player/NowPlayingLyrics': {NowPlayingLyrics: 'L'},
    '../screens/destinations/music/signal-path-model': signalPath,
    '../kit/player/ListeningNotice': {NativeListeningNotice: 'N'},
    '../kit/player/PlayOnSheets': {NativePlayOnSheets: 'S'},
    './use-listening-song': {useListeningSong},
    '../screens/destinations/music/signal-facts': {nativeMusicSignal: () => undefined},
    './listening-presentation': {captureListeningOpening, expandedListeningOccupant, localListeningOccupant},
    '../platform/playback/equalizer': {nativeEqualizer},
    '../../../../packages/client-core/src/audio-effects': {listeningNoticeKey},
    '../../../../packages/client-core/src/presentation/kit-model': {playbackIdentity: () => ({id: 'chn_1', kind: 'channel', title: 'News', subtitle: []})},
    './model': {authorityKey, sameAuthority},
    './playback': {dockSuppressedForRoute: () => false, nativeShellBackTransition, tvStartingFullScreen},
    './watch-slot-layout': watchSlotLayout,
    './TVStartFailure': {TVStartFailure: 'TF'},
    './TouchPlaybackPreparation': {TouchPlaybackPreparation: 'TP'},
    './TouchStartFailure': {TouchStartFailure: 'TS'},
    './TVPlaybackPreparation': {TVPlaybackPreparation: 'TVP'},
    '../kit/navigation/back': {registerBack: () => () => {}},
  });

  const callbacks: ((x: number, y: number) => void)[] = [];
  const hostNode = {measureInWindow: (cb: (x: number, y: number) => void) => callbacks.push(cb)};
  const runtime: any = {text: {t: (k: string) => k}, artwork: () => undefined, ambient: () => undefined, reportError() {}, skipBackSeconds: 10, skipForwardSeconds: 30};
  let tree: any;
  const host = createFabricHookHost(() => {
    tree = NativePlaybackLayer({adapter, runtime, authority});
  });
  try {
    await act(() => host.mount());
    const rootView = nodes(tree).find(n => n.props?.testID === 'native-persistent-playback');
    rootView.props.ref.current = hostNode;

    // Collapse to mini-player.
    dock.collapse(liveFence);
    snapshot = {...snapshot, dock: dock.getSnapshot()};
    await act(async () => {for (const l of listeners) l(); await host.rerender();});

    // Deliver initial slot measurement, then fire host onLayout (simulating inset/layout shift).
    const dockHost = nodes(tree).find(n => n.type === 'DockHost');
    dockHost.props.onVideoSlot({x: 16, y: 728.5, width: 80, height: 45});
    await act(async () => {callbacks.shift()!(0, 0); await host.rerender();});
    assert.deepEqual(nodes(tree).find(n => n.type === 'PlayerMorph').props.dockFrame, {x: 16, y: 728.5, width: 80, height: 45});

    // Trigger host onLayout with a shifted origin (-20) and updated height (854):
    // previously hostLayoutNow.current !== hostLayout dropped this re-measurement!
    await act(() => {rootView.props.onLayout({nativeEvent: {layout: {width: 402, height: 854}}});});
    assert.equal(callbacks.length, 1, 'host onLayout must trigger a re-measurement of the current dock slot');
    await act(async () => {callbacks.shift()!(0, -20); await host.rerender();});
    assert.deepEqual(nodes(tree).find(n => n.type === 'PlayerMorph').props.dockFrame, {x: 16, y: 748.5, width: 80, height: 45});
  } finally {
    await act(() => host.unmount());
  }
});
