// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import * as React from 'react';
import {FakePlaybackServer} from '../../../packages/client-core/src/playback-v1/testing/fake-server.ts';
import {channelSeconds} from '../../../packages/client-core/src/playback/linear-protocol.ts';
import {channelTint, playbackIdentity} from '../../../packages/client-core/src/presentation/kit-model/index.ts';
import {clockText, durationText} from '../../../packages/client-core/src/presentation/kit-model/text.ts';
import {parseOptions} from '../../../packages/client-core/src/playback-v1/types.ts';
import {subtitleReason} from '../../../packages/client-core/src/subtitles.ts';
import {defaultI18n} from '../../../packages/i18n/src/index.ts';
import * as playerCore from '../../../packages/player-core/src/index.ts';
import {NativePlaybackRuntime} from '../src-next/platform/playback/runtime.ts';
import {createNativePlaybackAdapterReturn} from '../src-next/platform/playback/adapter-return.ts';
import type {NativePlaybackTransport} from '../src-next/platform/playback/NativePlaybackCoordinator.ts';
import {createTVKeyAdapter, type TVKeyEvent} from '../src-next/platform/tv-key-adapter.ts';
import {createTVSeekRepeat} from '../src-next/platform/tv-seek-repeat.ts';
import {touchScrub} from '../src-next/platform/siri-remote.ts';
import * as tvPlayPause from '../src-next/platform/tv-play-pause.ts';
import {createTheme} from '../src-next/kit/theme.ts';
import * as registryModule from '../src-next/kit/focus/registry.ts';
import * as layerStack from '../src-next/kit/focus/layer-stack.ts';
import * as pageModal from '../src-next/kit/focus/tv-page-modal.ts';
import {createDestinationEntryFocus} from '../src-next/kit/focus/destination-entry.ts';
import {NativeWatchControls} from '../src-next/screens/watch/controls.ts';
import * as landingStoreModule from '../src-next/screens/watch/landing-store.ts';
import {nativeWatchTracks} from '../src-next/screens/watch/track-identity.ts';
import {nativeWatchPanelRows} from '../src-next/screens/watch/panel-model.ts';
import {nativeWatchSubtitleTiming} from '../src-next/screens/watch/subtitle-timing.ts';
import * as homeStartMod from '../src-next/screens/home/home-start.ts';
import * as focusModel from '../src-next/shell/tv-focus.ts';
import * as shellModel from '../src-next/shell/model.ts';
import {NativeShellRouteRegistry} from '../src-next/shell/route-registry.ts';
import {act, createFabricHookHost} from './helpers/fabric-hooks.mjs';
import {loadWatchChrome} from './helpers/load-watch-chrome.mjs';
import {screenModule} from './helpers/screen-harness.mjs';
import {stubsFrom} from './helpers/stubs-from.mjs';
import {tvFocusKit} from './helpers/tv-focus-kit.mjs';
import * as tvProfileReturn from '../src-next/shell/tv-profile-return.ts';

const descendants = (node: any): any[] =>
  Array.isArray(node)
    ? node.flatMap(descendants)
    : React.isValidElement(node)
      ? [
          node,
          ...descendants(
            typeof (node as any).props.children === 'function'
              ? (node as any).props.children({focused: false})
              : (node as any).props.children,
          ),
        ]
      : [];

const viewer = {authority: 'local' as const, serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', role: 'member' as const};
const authority = {serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', epoch: '["fam_1",false]', viewerFence: 'vf_1', privacyFence: 'pf_1'};

function createRealPlaybackHarness(itemsById: Record<string, {kind: string; title: string; durationMs: number}> = {
  movie_1: {kind: 'movie', title: 'Test Film', durationMs: 3_600_000},
  book_1: {kind: 'audiobook_file', title: 'Test Audiobook', durationMs: 7_200_000},
}) {
  const backend = new FakePlaybackServer({viewer, deviceId: 'dev_1', reportEveryMs: 1000});
  const factListeners = new Set<(fact: any) => void>();
  const commands: any[] = [];
  const sessionStarts: Array<{path: string; body: any}> = [];
  const createdQueueIds: string[] = [];
  let leases = 0, reqId = 0, factSeq = 0, lastCommandRevision = 0, currentBinding: any = null, currentInstance = '';

  const transport: NativePlaybackTransport = {
    acquire: async () => {
      const id = ++leases;
      currentInstance = `inst_${id}`;
      factSeq = 0;
      return {lease: `lease_${id}`, instanceId: currentInstance};
    },
    command: async cmd => {
      commands.push(cmd);
      if (cmd.binding) currentBinding = cmd.binding;
      if (typeof cmd.commandRevision === 'number') lastCommandRevision = cmd.commandRevision;
    },
    release: async () => {},
    subscribe: listener => {
      factListeners.add(listener);
      return () => {factListeners.delete(listener);};
    },
  };

  const emitFact = (fact: Record<string, unknown>) => {
    const payload = {instanceId: currentInstance, binding: currentBinding, factSequence: ++factSeq, lastCommandRevision, ...fact};
    for (const listener of [...factListeners]) listener(payload);
  };

  const api: any = {
    baseUrl: 'https://server.invalid',
    requestRaw: async (path: string, method = 'GET', opts: {headers?: Record<string, string>; body?: any} = {}) => {
      if (path === '/v1/capabilities') {
        return {status: 200, headers: {}, body: {features: {playback_v1_kinds: 'movie,episode,song,audiobook_file'}}};
      }
      if (method === 'POST' && path === '/v1/playback/sessions') {
        sessionStarts.push({path, body: opts.body});
      }
      const reqBody = method === 'POST' && path === '/v1/queues' && opts.body && typeof opts.body === 'object'
        ? {...opts.body, ...(createdQueueIds.length ? {retainQueueIds: [...createdQueueIds]} : {})}
        : opts.body;
      const res = await backend.handle({method, path, body: reqBody, headers: opts.headers ?? {}} as any);
      if (res.status < 400 && method === 'POST' && path === '/v1/queues' && (res.body as any)?.queue?.id) {
        createdQueueIds.push((res.body as any).queue.id);
      }
      if (res.status < 400 && path.includes('/playback-options') && res.body && typeof res.body === 'object') {
        const body = res.body as any;
        const meta = itemsById[body.itemId];
        if (meta) body.durationMs = meta.durationMs;
        body.markers = [];
      }
      if (res.status < 400 && path.startsWith('/v1/queues') && res.body && typeof res.body === 'object') {
        const patchEntry = (entry: any) => {
          const meta = itemsById[entry?.itemId];
          return meta ? {...entry, kind: meta.kind, title: meta.title, durationMs: meta.durationMs} : entry;
        };
        const body = res.body as any;
        if (body.page?.revision && !body.revision) body.revision = body.page.revision;
        if (Array.isArray(body.window)) body.window = body.window.map(patchEntry);
        if (Array.isArray(body.entries)) body.entries = body.entries.map(patchEntry);
        if (Array.isArray(body.items)) body.items = body.items.map(patchEntry);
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
    api,
    authority: () => authority,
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

  const adapter = createNativePlaybackAdapterReturn(runtime, (() => null) as any, {offline: false, cast: false});
  const waitCommands = async (afterCount: number) => {
    for (let i = 0; i < 30 && commands.length <= afterCount; i++) await new Promise(r => setImmediate(r));
  };
  const tickPositionOnly = (positionSeconds: number) => {
    const intentId = runtime.getSnapshot().playback.intentId;
    (runtime as any).playback.fact(intentId, positionSeconds, 'playing');
  };

  return {runtime, adapter, commands, sessionStarts, emitFact, tickPositionOnly, waitCommands};
}

test('Watch seek, repeat, touch scrub, returnAt, and Live behindLive all read live position across time-only ticks', async () => {
  const {runtime, adapter, emitFact, tickPositionOnly, waitCommands} = createRealPlaybackHarness();
  const detachSurface = runtime.attachSurface({});
  const controls = new NativeWatchControls(true);
  const focusRegistry = registryModule.createFocusRegistry();
  let keyHandler: ((event: TVKeyEvent) => void) | undefined;
  let touchHandler: ((touch: any) => void) | undefined;

  const gesture = () => {
    const value: Record<string, unknown> = {};
    for (const key of ['enabled', 'minDistance', 'runOnJS', 'activeOffsetY', 'failOffsetX', 'onBegin', 'onUpdate', 'onEnd', 'onFinalize']) {
      value[key] = () => value;
    }
    return value;
  };
  const animated = {
    Easing: {linear: (v: number) => v},
    default: {View: 'AnimatedView'},
    cancelAnimation() {},
    runOnJS: (fn: any) => fn,
    useAnimatedStyle: (fn: () => unknown) => fn(),
    useSharedValue: (v: unknown) => React.useRef({value: v}).current,
    withTiming: (v: unknown) => v,
  };
  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
  });
  const {NativeWatchTimeline} = await screenModule(new URL('../src-next/kit/player/WatchTimeline.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {findNodeHandle: () => null, Platform: {OS: 'android', isTV: true}, Text: 'Text', View: 'View'},
    'react-native-gesture-handler': {Gesture: {Pan: gesture}, GestureDetector: ({children}: any) => children},
    'react-native-reanimated': animated,
    '../useMotion': {useMotion: () => ({transforms: false, reduce: true, timing: () => ({duration: 0})})},
    '../../../../../packages/player-core/src': playerCore,
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText},
    '../../../../../packages/i18n/src': {defaultI18n},
    '../../platform/tv-keys': {useTVKeyEvent: (fn: (event: TVKeyEvent) => void) => {keyHandler = fn;}},
    '../../platform/tv-seek-repeat': {createTVSeekRepeat},
    '../../platform/siri-remote': {touchScrub, useSiriRemoteTouch: (enabled: boolean, fn: (touch: any) => void) => {touchHandler = enabled ? fn : undefined;}},
    '../controls': {Focusable: 'Focusable'},
    '../navigation/back': back,
    '../theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    './TrickplayStrip': {NativeScrubPreview: 'ScrubPreview', NativeTrickplayStrip: 'TrickplayStrip', scrubCardCentre: () => 0},
  });

  try {
    const movie: any = {id: 'movie_1', libraryId: 'movies', kind: 'movie', title: 'Test Film', available: true, durationMs: 3_600_000, progressMs: 0, playback: {itemId: 'movie_1', startMs: 0}};
    await runtime.start({entry: movie, target: movie.playback, startIntent: 'start-over'});
    await waitCommands(0);
    emitFact({type: 'ready', position: 0, duration: 3600, paused: false});
    const pending = runtime.getSnapshot().playback.pendingSeek;
    if (pending) emitFact({type: 'seekApplied', seekRevision: pending.revision, position: pending.positionSeconds, paused: false});

    // Advance playback 4 minutes strictly via PlaybackService.updatePosition ticks (structural listeners stay silent).
    const service = (runtime as any).playback;
    tickPositionOnly(10);
    // Build a structural-cached view backed by the real PlaybackService + NativePlaybackRuntime adapter:
    // its cached snapshot refreshes ONLY on PlaybackService structural notifications, while
    // getPositionSeconds() and subscribeTime read the real live service position.
    let cachedStructural = adapter.getSnapshot();
    let structuralPublishes = 0;
    const offStructural = service.subscribeStructural(() => {
      structuralPublishes++;
      cachedStructural = adapter.getSnapshot();
    });
    for (const pos of [60, 120, 180, 240]) {
      tickPositionOnly(pos);
    }
    assert.equal(structuralPublishes, 0, 'steady position ticks keep PlaybackService structural listeners silent');
    assert.equal(cachedStructural.playback.positionSeconds, 10, 'cached structural snapshot stays frozen at 10s');
    assert.equal(adapter.getPositionSeconds?.(), 240, 'live position tracks 240s');

    const fence = cachedStructural.fence!;
    controls.source(fence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
    controls.key(fence);

    const seekCalls: Array<{seconds: number}> = [];
    const previews: Array<number | undefined> = [];
    const onPreview = (v: number | undefined) => {previews.push(v);};
    const onError = (error: unknown) => {throw error;};
    const structuralAdapter = {
      ...adapter,
      getSnapshot: () => cachedStructural,
      seek: async (_f: any, seconds: number) => {seekCalls.push({seconds});},
    };
    const timelineHost = createFabricHookHost(() =>
      NativeWatchTimeline({
        source: cachedStructural,
        controls,
        playback: structuralAdapter,
        compact: false,
        enabled: true,
        tv: true,
        focused: true,
        onPreview,
        reportError: onError,
        skipBackSeconds: 10,
        skipForwardSeconds: 30,
      }),
    );
    await timelineHost.mount();
    try {
      // 1. Single Right press commits seek at livePos + 30 (270), NOT frozen 10 + 30 (40).
      await act(() => {keyHandler!({key: 'right', phase: 'press', repeat: false, source: 'native'});});
      assert.deepEqual(seekCalls, [{seconds: 270}], 'single Right seeks from live 240s -> 270s');

      // 2. Hold/repeat Left starts preview from livePos (240), NOT frozen 10.
      await act(() => {keyHandler!({key: 'left', phase: 'long-begin', repeat: false, source: 'native'});});
      const holdPreview = previews.at(-1)!;
      assert.ok(holdPreview < 240 && holdPreview >= 210, `hold Left starts from live 240s (got ${holdPreview})`);
      await act(() => {keyHandler!({key: 'left', phase: 'long-end', repeat: false, source: 'native'});});
      await act(() => {back.dispatchBack();});

      // 3. Siri Remote touch scrub starts from livePos (240), NOT frozen 10.
      previews.length = 0;
      await act(() => {
        touchHandler!({phase: 'began', x: 0, y: 0});
        touchHandler!({phase: 'changed', x: 0.2, y: 0});
      });
      const touchPreview = previews.at(-1)!;
      assert.ok(touchPreview > 240, `Siri touch scrub starts from live 240s (got ${touchPreview})`);
      await act(() => {touchHandler!({phase: 'ended', x: 0.2, y: 0}); back.dispatchBack();});

      // 4. Property loop: randomized progress ticks with interleaved structural publishes always seek to livePos ± step.
      let seed = 0x557511;
      const rand = () => {seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000;};
      let currentPos = 240;
      for (let i = 0; i < 20; i++) {
        const ticks = 1 + Math.floor(rand() * 5);
        for (let t = 0; t < ticks; t++) {
          currentPos = Math.min(3500, currentPos + 7 + Math.floor(rand() * 25));
          tickPositionOnly(currentPos);
        }
        const goLeft = rand() < 0.5;
        seekCalls.length = 0;
        await act(() => {keyHandler!({key: goLeft ? 'left' : 'right', phase: 'press', repeat: false, source: 'native'});});
        const expected = Math.max(0, Math.min(3600, currentPos + (goLeft ? -10 : 30)));
        assert.equal(seekCalls.at(-1)?.seconds, expected, `run ${i}: seek matches livePos ${currentPos} ${goLeft ? '- 10' : '+ 30'}`);
      }
    } finally {
      offStructural();
      await timelineHost.unmount();
    }

    // 5. WatchChromeView + useWatchChrome: returnAt uses live position (not frozen snapshot) AND Live behindLive updates via subscribeTime.
    const {NativeWatchChrome} = await loadWatchChrome({
      '../../platform/tv-keys': {useTVKeyEvent: () => {}},
      '../../kit/dock/PlayerMorphBridge': {useInitialPlayerPaint: () => undefined, usePublishedPlayerMorph: () => undefined},
      react: {...React, default: React},
      'react-native': {Platform: {OS: 'android', isTV: true}, View: 'View', Text: 'Text', AccessibilityInfo: {announceForAccessibility() {}}, useTVEventHandler: () => {}},
      'react-native-reanimated': animated,
      'react-native-gesture-handler': {Gesture: {Pan: gesture}, GestureDetector: 'GestureDetector'},
      '../../../../../packages/client-core/src/playback/linear-protocol': {channelSeconds},
      './useSkipPromptMotion': {useSkipPromptMotion: (value: unknown) => ({value, interactive: !!value, bodyStyle: {}, positionStyle: {}})},
      '../../pages/touch/player/PlayerPage': {PlayerPage: 'PlayerPage'},
      '../../pages/touch/player/SidewaysPlayerPage': {SidewaysPlayerPage: 'SidewaysPlayerPage'},
      '../../pages/tv/player/PlayerPage': {TVPlayerPage: 'TVPlayerPage'},
      '../../kit/player/TVControlLabel': {TVControlLabel: 'TVControlLabel'},
      '../../pages/tv/player/GroupPillPage': {TVGroupPill: 'GroupPill'},
      './live-guide': {noLiveGuideSubscription: () => () => {}, emptyLiveGuide: (() => {const s = {}; return () => s;})()},
      './live-actions': {noLiveActionsSubscription: () => () => {}, emptyLiveActions: (() => {const s = {}; return () => s;})()},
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
      '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText, durationText},
      '../../../../../packages/i18n/src': {defaultI18n},
      '../../kit/controls': {Button: 'Button', Focusable: 'Focusable'},
      '../../kit/focus': {FocusRegion: 'FocusRegion', FocusWithin: ({children}: any) => children, useFocusRegistry: () => focusRegistry},
      '../../kit/Icon': {Icon: 'Icon'},
      '../../kit/theme': {nativeType: () => ({}), textLines: (n: number) => ({numberOfLines: n}), useTheme: () => createTheme({isTV: true, width: 1920})},
      '../../kit/useMotion': {useMotion: () => ({duration: () => 180, timing: () => ({duration: 0})}), useReducedMotion: () => true},
      './controls': {NativeWatchControls},
      './landing-store': landingStoreModule,
      '../../kit/player/WatchTimeline': {NativeWatchTimeline: 'Timeline'},
      '../../kit/useScreenReader': {useScreenReader: () => false},
      '../../platform/tv-play-pause': tvPlayPause,
    });

    // Advance live position to 600s without changing frozen structural snapshot positionSeconds.
    tickPositionOnly(600);
    assert.equal(cachedStructural.playback.positionSeconds, 10, 'cached snapshot still frozen at 10s');
    assert.equal(adapter.getPositionSeconds?.(), 600);
    let chromeTree: any;
    const chromeHost = createFabricHookHost(() => {
      chromeTree = NativeWatchChrome({
        source: cachedStructural,
        controls,
        playback: structuralAdapter,
        text: {t: defaultI18n.t, locale: 'en-US'},
        quality: 'Original',
        width: 1920,
        height: 1080,
        compact: false,
        skipBackSeconds: 10,
        skipForwardSeconds: 30,
        onMinimize() {},
        onPanel() {},
        reportError(error: unknown) {throw error;},
      });
    });
    await chromeHost.mount();
    try {
      focusRegistry.configure({id: 'watch-seek-region', order: ['watch-seek']});
      focusRegistry.attach({regionId: 'watch-seek-region', childId: 'watch-seek'}, {requestTVFocus() {}});
      await act(() => {focusRegistry.didFocus({regionId: 'watch-seek-region', childId: 'watch-seek'});});
      const tvFrameBefore = descendants(chromeTree).find(n => n.type === 'TVPlayerPage');
      const timeline = descendants(tvFrameBefore.props.scrubber).find(n => n.type === 'Timeline');
      assert.ok(timeline);
      await act(() => {timeline.props.onPreview(630);});
      const tvFrame = descendants(chromeTree).find(n => n.type === 'TVPlayerPage');
      const hintTexts = descendants(tvFrame.props.hints).filter(n => n.type === 'Text').map(n => n.props.children);
      assert.ok(hintTexts.some((txt: any) => typeof txt === 'string' && txt.includes('10:00')), `Return-to hint shows live 10:00 (got ${JSON.stringify(hintTexts)})`);
    } finally {
      await chromeHost.unmount();
    }

    // Live TV channel behindLive updates through subscribeTime buckets without structural publishes.
    const liveFence = playerCore.playbackFence({
      kind: 'channel',
      channelKind: 'live-source',
      channelGeneration: 'cg-1',
      playback: {scope: {serverId: 'srv_1', accountId: 'acc_1', profileId: 'prof_1', controllerId: 'c', controllerEpoch: 'e', commandLaneId: 'l', authority: 'local'}, run: 2},
      sessionId: 'chan-1',
      sourceId: 'src-1',
      channelId: 'ch-1',
      generation: 1,
    });
    const liveControls = new NativeWatchControls(true);
    liveControls.source(liveFence, {expanded: true, autoHide: true, hiddenByPanel: false, paused: false, scrubbing: false, focusHeld: false});
    liveControls.key(liveFence);
    let livePos = 598; // 2 seconds behind live edge 600s -> Go live hidden.
    const timeListeners = new Set<() => void>();
    const liveSource: any = {
      fence: liveFence,
      retired: false,
      dock: {local: {expanded: true}},
      queue: {},
      seekWindow: {startSeconds: 0, endSeconds: 600},
      capabilities: {play: true, pause: true, seek: true},
      playback: {
        intent: 'playing',
        positionSeconds: 598, // frozen structural snapshot!
        duration: 600,
        linear: {name: 'News 1', media: {liveEdgeUs: 600_000_000, windowStartUs: 0, windowEndUs: 600_000_000}},
      },
    };
    const livePlayback: any = {
      getSnapshot: () => liveSource,
      subscribeTime: (listener: () => void) => {timeListeners.add(listener); return () => timeListeners.delete(listener);},
      getPositionSeconds: () => livePos,
      toggle: async () => {},
      seek: async () => {},
      skip: async () => {},
    };
    let liveTree: any;
    const liveHost = createFabricHookHost(() => {
      liveTree = NativeWatchChrome({
        source: liveSource,
        controls: liveControls,
        playback: livePlayback,
        text: {t: defaultI18n.t, locale: 'en-US'},
        quality: 'Original',
        width: 1920,
        height: 1080,
        compact: false,
        skipBackSeconds: 10,
        skipForwardSeconds: 30,
        goLive: () => {},
        onMinimize() {},
        onPanel() {},
        reportError(error: unknown) {throw error;},
      });
    });
    await liveHost.mount();
    try {
      let frame = descendants(liveTree).find(n => n.type === 'TVPlayerPage');
      assert.equal(frame.props.timeAction, undefined, 'at live edge (2s behind): Go live is hidden');
      assert.equal(frame.props.times.behind, undefined, 'at live edge: behind-live text is hidden');

      // Fall 90s behind live via time ticks ONLY (liveSource.playback.positionSeconds stays frozen at 598!).
      await act(() => {
        livePos = 510;
        for (const l of [...timeListeners]) l();
      });
      frame = descendants(liveTree).find(n => n.type === 'TVPlayerPage');
      assert.ok(frame.props.timeAction, '90s behind live: Go live button appears via subscribeTime bucket');
      assert.ok(typeof frame.props.times.behind === 'string' && frame.props.times.behind.length > 0, '90s behind live: behind-live copy renders');
      const seekRegion = descendants(frame.props.scrubber).find(n => n.type === 'FocusRegion');
      assert.equal(seekRegion.props.edges.down, 'watch-live-edge', 'seek down edge targets watch-live-edge');

      // Return to live edge (599s) via time ticks ONLY -> Go live disappears.
      await act(() => {
        livePos = 599;
        for (const l of [...timeListeners]) l();
      });
      frame = descendants(liveTree).find(n => n.type === 'TVPlayerPage');
      assert.equal(frame.props.timeAction, undefined, 'back at live edge: Go live disappears');
      assert.equal(frame.props.times.behind, undefined);
    } finally {
      await liveHost.unmount();
      liveControls.dispose();
    }
  } finally {
    controls.dispose();
    detachSurface();
    runtime.dispose();
  }
});

test('WatchPanelsView 25-row Subtitles list preserves focused row across OK/pending and fresh values identity re-renders', async () => {
  const kit = await tvFocusKit();
  const {engine, React: kitReact, e, focus, Focusable} = kit;
  const theme = createTheme({isTV: true, width: 1920});
  const frames: Array<FrameRequestCallback> = [];
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {frames.push(cb); return frames.length;};
  globalThis.cancelAnimationFrame = () => {};
  const flushRaf = async () => {
    const batch = frames.splice(0);
    for (const fn of batch) fn(0);
    await engine.settle();
  };

  try {
    const ScrollViewStub = kitReact.forwardRef((props: any, ref: any) => {
      kitReact.useImperativeHandle(ref, () => ({scrollTo() {}}));
      return e('View', props, props.children);
    });
    const module = await screenModule(
      new URL('../src-next/pages/shared/player/WatchPanelsPage.tsx', import.meta.url),
      stubsFrom('screens/watch', 'pages/shared/player', {
        react: {...kitReact, default: kitReact},
        'react-native': {...engine.native, ActivityIndicator: 'Loading', ScrollView: ScrollViewStub, Text: 'Text', View: 'View'},
        '../../kit/states': {Quiet: ({children}: any) => children},
        '../../../../../packages/player-core/src': playerCore,
        '../../../../../packages/i18n/src': {defaultI18n},
        '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: String},
        '../../../../../packages/client-core/src/playback-v1/v1-queue-player': {queueVideoKind: () => false},
        '../../../../../packages/client-core/src/subtitles': {subtitleReason},
        '../../kit/overlays': {Dialog: () => null},
        '../../kit/overlays/TVPanelMotion': {useTVPanelInteractive: () => true},
        '../../kit/overlays/OverlayHost': {OverlayLayer: {Provider: ({children}: any) => children}, useOverlayLifecycle() {}},
        '../../kit/overlays/surface': {PanelBackground: 'PanelBackground'},
        '../../shell/model': {sameAuthority: () => false},
        '../../kit/artwork': {Artwork: 'Artwork'},
        '../../kit/controls': {Button: 'Button', Focusable},
        '../../kit/focus': focus,
        '../../kit/Icon': {Icon: 'Icon'},
        '../../kit/theme': {textLines: (count: number) => ({numberOfLines: count}), nativeType: () => ({}), useTheme: () => theme},
        '../../kit/shell/visual': {shellType: () => ({})},
        './track-identity': {nativeWatchTracks},
        './panel-model': {nativeWatchPanelRows},
        './subtitle-timing': {nativeWatchSubtitleTiming},
      }),
    );

    const fence = playerCore.playbackFence({
      kind: 'queue',
      playback: {scope: {serverId: 's', accountId: 'a', profileId: 'p', controllerId: 'c', controllerEpoch: 'e', commandLaneId: 'l', authority: 'local'}, run: 1},
      sessionId: 'session', itemId: 'item', sourceId: 'v1', entryId: 'entry', generation: 1,
    });
    const subtitles = Array.from({length: 24}, (_, i) => ({id: `sub-${i + 1}`, language: 'en', title: `Subtitle ${i + 1}`, ...(i === 0 ? {default: true} : {})}));
    const options = parseOptions({itemId: 'item', versions: [{id: 'v1', audio: [{id: 'aud-1', default: true}], subtitles}], qualities: [{mode: 'original'}]});

    let selectedSubtitleId: string | null = 'sub-1';
    let resolveChange: (() => void) | undefined;
    const changeCalls: Array<string | null> = [];
    const makeSource = () => {
      const session = {
        id: 'session',
        itemId: 'item',
        versionId: 'v1',
        queue: {queueId: 'q1', entryId: 'entry'},
        presentation: {
          generation: 1,
          audioTrackId: 'aud-1',
          subtitle: selectedSubtitleId ? {trackId: selectedSubtitleId, kind: 'text', delivery: 'sidecar'} : undefined,
        },
      };
      return {
        fence, retired: false, dock: {local: {fence, expanded: true}}, queue: {},
        playback: {intentId: 1, positionSeconds: 10, session},
        session,
        options,
        capabilities: {audioTrack: true, subtitleTrack: true},
        effectiveRate: 1, supportedRates: [1],
      };
    };
    let currentSource = makeSource();
    const playbackListeners = new Set<() => void>();
    const playback = {
      getSnapshot: () => currentSource,
      subscribe: (l: () => void) => {playbackListeners.add(l); return () => playbackListeners.delete(l);},
      change: (_f: any, choice: any) => new Promise<void>(resolve => {
        changeCalls.push(choice.subtitleTrackId);
        resolveChange = () => {
          selectedSubtitleId = choice.subtitleTrackId;
          currentSource = makeSource();
          for (const l of [...playbackListeners]) l();
          resolve();
        };
      }),
    };
    const optionsSnapshot = {phase: 'ready', fence, options};
    const optionsController = {getSnapshot: () => optionsSnapshot, subscribe: () => () => {}, load: async () => {}, clear() {}};
    const names = {
      audio: (t: any) => ({primary: t.id}),
      subtitle: (t: any) => ({primary: t.title ?? t.id}),
      quality: () => ({primary: 'Original'}),
      audioFooter: () => [],
      qualityFooter: () => [],
    };
    const registry = focus.createFocusRegistry();
    const context = {
      source: currentSource, fence, state: {fence, panel: 'subtitles', panelOffset: 0},
      panelCurrent: () => true,
      runtime: {text: {locale: 'en-US'}, getSnapshot: () => ({serverName: 'Test', authority}), subscribe: () => () => {}},
      layout: {mode: 'full-window'},
      renderer: {width: 1920, height: 1080, scale: 1},
      closePanel() {}, backPanel() {}, rememberPanel() {}, openPanel() {},
    };

    const renderPanels = () => e(
      focus.FocusProvider,
      {registry},
      e(module.WatchPanelsPage, {
        context: {...context, source: currentSource},
        options: optionsController,
        playback,
        names,
        copy: {sessionLead: 'This session', sessionDefaults: '', audioContinues: ''},
        reportError: (err: unknown) => {throw err;},
        renderError: () => null,
      }),
    );

    await engine.render(renderPanels());
    // Flush rAF x2 so all 25 rows (Off + 24 subtitles) mount.
    await flushRaf();
    await flushRaf();

    const mountedChoiceCount = () => {
      let count = 0;
      for (const id of ['subtitle-off', ...subtitles.map(s => s.id)]) {
        if (registry.child({regionId: 'watch-panel', childId: `watch-choice-${id}`})) count++;
      }
      return count;
    };
    assert.equal(mountedChoiceCount(), 25, 'all 25 subtitle rows mounted after 2 rAF flushes');

    // Focus row 0 then press Down x15 to navigate to row 15 (watch-choice-sub-15).
    const row15HostBefore = registry.child({regionId: 'watch-panel', childId: 'watch-choice-sub-15'});
    assert.ok(row15HostBefore, 'row 15 is mounted');
    await engine.focus('watch-choice-subtitle-off');
    await engine.press('down', {repeat: 15});
    assert.equal(engine.focused, 'watch-choice-sub-15', 'Down x15 reaches row 15');
    assert.equal(registry.capture()?.childId, 'watch-choice-sub-15');

    // Press OK on row 15 -> triggers setPending(true) parent re-render with fresh `values` array identity!
    await engine.press('select');
    assert.deepEqual(changeCalls, ['sub-15']);
    assert.equal(engine.focused, 'watch-choice-sub-15', 'engine focus stays on row 15 during pending re-render');
    assert.equal(registry.capture()?.childId, 'watch-choice-sub-15', 'focused row id stays put during pending re-render');
    assert.equal(registry.child({regionId: 'watch-panel', childId: 'watch-choice-sub-15'}), row15HostBefore, 'row 15 never unmounted on pending re-render');
    assert.ok(mountedChoiceCount() >= 16, 'mounted count never shrinks below focusedIndex + 1');

    // Resolve track switch + parent re-render with fresh `values` identity and same ids.
    resolveChange?.();
    await engine.settle();
    await engine.render(renderPanels());
    assert.equal(engine.focused, 'watch-choice-sub-15', 'engine focus stays on row 15 after selection resolves');
    assert.equal(registry.capture()?.childId, 'watch-choice-sub-15', 'focused row id stays put after selection resolves');
    assert.equal(registry.child({regionId: 'watch-panel', childId: 'watch-choice-sub-15'}), row15HostBefore, 'row 15 never unmounted on structural publish');
    assert.equal(mountedChoiceCount(), 25);

    // Randomized interleavings of Down/Up, parent re-renders with fresh values identity, and rAF flushes.
    let seed = 0x557522;
    const nextInt = (max: number) => {seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max;};
    let logicalIndex = 15;
    const allIds = ['subtitle-off', ...subtitles.map(s => s.id)];
    for (let step = 0; step < 30; step++) {
      const action = nextInt(4);
      if (action === 0) {
        logicalIndex = Math.min(allIds.length - 1, logicalIndex + 1);
        await engine.focus(`watch-choice-${allIds[logicalIndex]}`);
      } else if (action === 1) {
        logicalIndex = Math.max(0, logicalIndex - 1);
        await engine.focus(`watch-choice-${allIds[logicalIndex]}`);
      } else if (action === 2) {
        currentSource = makeSource();
        await engine.render(renderPanels());
      } else {
        await flushRaf();
      }
      const expectedId = `watch-choice-${allIds[logicalIndex]}`;
      assert.equal(engine.focused, expectedId, `step ${step}: engine focus stayed on ${expectedId}`);
      assert.equal(registry.capture()?.childId, expectedId, `step ${step}: registry focus stayed on ${expectedId}`);
      assert.ok(mountedChoiceCount() >= logicalIndex + 1, `step ${step}: mounted count >= ${logicalIndex + 1}`);
    }
    await engine.unmount();
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }
});

test('TVShell renders parked lite Home with active=false before parking during Watch, then resumes active=true on close', async () => {
  const registry = registryModule.createFocusRegistry();
  const back = await screenModule(new URL('../src-next/kit/navigation/back.ts', import.meta.url), {
    react: {...React, default: React},
    'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}},
  });
  const {TVShell} = await screenModule(new URL('../src-next/shell/TVShell.tsx', import.meta.url), {
    react: {...React, default: React},
    'react-native': {Platform: {OS: 'kepler', isTV: true}, View: 'View', useWindowDimensions: () => ({width: 1920, height: 1080})},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, useAnimatedStyle: (fn: () => unknown) => fn(), useSharedValue: (v: number) => React.useRef({value: v}).current, withTiming: (v: number) => v},
    '@portico/design': {layout: {gutter: {tv: 200}}},
    '../kit/theme': {useTheme: () => createTheme({isTV: true, width: 1920})},
    '../kit/useMotion': {useMotion: () => ({lite: true, transforms: false, timing: () => ({duration: 0})})},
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

  let snapshot: any = {
    authority,
    destination: {kind: 'home'},
    libraries: [],
    hasLiveTV: false,
    profile: {id: 'prof_1', name: 'Owner'},
    account: {actions: []},
    selectionActive: false,
    contentVisible: true,
    homeVisible: true,
    homeObscured: false,
    mediaExpanded: false,
    unreadNotifications: false,
  };
  const runtime: any = {
    home: {subscribe: () => () => {}, getSnapshot: () => ({document: {rows: [], spotlight: []}, phase: 'ready'})},
    navigation: {subscribe: () => () => {}, getSnapshot: () => ({route: {kind: 'shell', destination: {kind: 'home'}}, revision: 1, authority}), presentationStack: () => [{occurrence: '1', route: {kind: 'shell', destination: {kind: 'home'}}}]},
    getSnapshot: () => snapshot,
    onDestination() {},
    scrollToTop() {},
    registerScrollToTop: () => () => {},
    renderRoutes: (opts: any) => opts?.rail ?? null,
    renderSelection: () => null,
    renderDestination: () => null,
  };

  let tree: any;
  const host = createFabricHookHost(() => {tree = TVShell({runtime, snapshot});});
  await act(async () => {await host.mount();});
  try {
    const baseCovered = () => descendants(tree).find(n => n.props?.testID === 'native-shell-base');
    const homeNode = () => descendants(baseCovered()).find(n => n.type === 'HomeScreen');

    assert.equal(homeNode().props.active, true, 'HomeScreen starts active=true');
    const activeBaseElement = baseCovered().props.children;

    // Watch opens (mediaExpanded false -> true): FIRST render must deliver active=false to HomeScreen before parking!
    snapshot = {...snapshot, mediaExpanded: true};
    await act(async () => {await host.rerender();});
    const inactiveBaseElement = baseCovered().props.children;
    assert.notEqual(inactiveBaseElement, activeBaseElement, 'first mediaExpanded render computes fresh basePage with active=false');
    assert.equal(homeNode().props.active, false, 'HomeScreen receives active=false before parking');

    // Subsequent shell re-renders during playback reuse the exact committed inactive element (parked!).
    snapshot = {...snapshot, unreadNotifications: true};
    await act(async () => {await host.rerender();});
    assert.equal(baseCovered().props.children, inactiveBaseElement, 'subsequent Watch renders reuse parked active=false element');
    assert.equal(homeNode().props.active, false, 'parked element remains active=false');

    // Watch closes (mediaExpanded true -> false): unparks and restores active=true.
    snapshot = {...snapshot, mediaExpanded: false};
    await act(async () => {await host.rerender();});
    assert.notEqual(baseCovered().props.children, inactiveBaseElement, 'closing Watch unparks basePage');
    assert.equal(homeNode().props.active, true, 'HomeScreen resumes active=true after Watch closes');
  } finally {
    await host.unmount();
  }
});

test('useDestinationEntryFocus lands on target entity after late region enable and late entityAddress resolution', async () => {
  const registry = registryModule.createFocusRegistry();
  const {useDestinationEntryFocus} = await screenModule(new URL('../src-next/kit/focus/useDestinationEntryFocus.ts', import.meta.url), {
    react: {...React, default: React},
    './FocusRegion': {useFocusRegistry: () => registry},
    './destination-entry': {createDestinationEntryFocus},
  });

  const regionId = 'library.grid';
  const railAddr = {regionId: 'tv.rail', childId: 'library'};
  registry.configure({id: 'tv.rail', order: ['library'], entry: 'library', enabled: true});
  registry.attach(railAddr, {requestTVFocus() {registry.didFocus(railAddr);}});
  registry.didFocus(railAddr);

  let requestedCount = 0;
  let hostFocusCalls = 0;
  const slotAddr = {regionId, childId: 'slot-0'};
  const slotHost = {
    requestTVFocus() {
      hostFocusCalls++;
      registry.didFocus(slotAddr);
    },
  };

  // Start with region disabled and host ALREADY attached, but entityId not yet bound.
  registry.configure({id: regionId, order: ['slot-0'], entry: 'slot-0', enabled: false});
  registry.attach(slotAddr, slotHost, undefined, undefined, undefined);

  const activation = {visible: true, intent: 'enter' as const, revision: 1};
  const targetAddress: any = {regionId, childId: 'slot-0', entityId: 'movie-42'};
  const driver = createFabricHookHost(() => {
    useDestinationEntryFocus(activation, targetAddress, () => {requestedCount++;});
  });

  await act(async () => {await driver.mount();});
  try {
    // Gap 1: region disabled + entityId not yet attached -> no premature request.
    assert.equal(requestedCount, 0);
    assert.equal(hostFocusCalls, 0);

    // Simulate key press during gap (focus stays on rail until destination resolves, not lost).
    assert.equal(registry.capture()?.regionId, 'tv.rail');

    // Microtask 1: enable the target region while entityId is still absent -> still waits for entity.
    await act(async () => {
      await Promise.resolve();
      registry.configure({id: regionId, order: ['slot-0'], entry: 'slot-0', enabled: true});
    });
    assert.equal(requestedCount, 0, 'does not claim slot before entityId resolves');

    // Microtask 2: resolve entityAddress on the same slot host (no unrelated parent re-render!).
    await act(async () => {
      await Promise.resolve();
      registry.attach(slotAddr, slotHost, undefined, undefined, 'movie-42');
    });
    assert.equal(requestedCount, 1, 'lands on requested entity exactly once after late hydration');
    assert.equal(hostFocusCalls, 1);
    assert.equal(registry.capture()?.regionId, regionId);
    assert.equal(registry.capture()?.childId, 'slot-0');
    assert.equal(registry.capture()?.entityId, 'movie-42');

    // Also test late region enable when entityId was ALREADY attached before region became enabled.
    const region2 = 'title.actions';
    const playAddr = {regionId: region2, childId: 'play'};
    let playFocusCalls = 0;
    let playRequested = 0;
    registry.configure({id: region2, order: ['play'], entry: 'play', enabled: false});
    registry.attach(playAddr, {requestTVFocus() {playFocusCalls++; registry.didFocus(playAddr);}});
    const driver2 = createFabricHookHost(() => {
      useDestinationEntryFocus({visible: true, intent: 'enter', revision: 2}, playAddr, () => {playRequested++;});
    });
    await act(async () => {await driver2.mount();});
    try {
      assert.equal(playRequested, 0, 'waits while target region is disabled even if host is attached');
      await act(async () => {
        await Promise.resolve();
        registry.configure({id: region2, order: ['play'], entry: 'play', enabled: true});
      });
      assert.equal(playRequested, 1, 're-asks and focuses immediately when region enables without unrelated parent re-render');
      assert.equal(playFocusCalls, 1);
    } finally {
      await driver2.unmount();
    }
  } finally {
    await driver.unmount();
  }
});

test('every route module self-registration is guarded so lazyRoute never throws native_route_already_registered', async () => {
  const shellDir = new URL('../src-next/shell/', import.meta.url);
  const routeFiles = readdirSync(shellDir).filter(name => name.endsWith('.tsx') || name.endsWith('.ts'));

  // 1. Static guard invariant: every top-level registerRoute / registerDestination outside route-registry.ts
  //    and register-routes.ts must be guarded with hasRoute / hasDestination.
  for (const file of routeFiles) {
    if (file === 'route-registry.ts' || file === 'register-routes.ts') continue;
    const src = readFileSync(new URL(file, shellDir), 'utf8');
    for (const [index, line] of src.split('\n').entries()) {
      if (line.includes('nativeShellRoutes.registerRoute(')) {
        assert.match(line, /hasRoute\?\.\(/, `${file}:${index + 1} registerRoute must be guarded with hasRoute?.()`);
      }
      if (line.includes('nativeShellRoutes.registerDestination(')) {
        assert.match(line, /hasDestination\?\.\(/, `${file}:${index + 1} registerDestination must be guarded with hasDestination?.()`);
      }
    }
  }

  // 2. Runtime invariant: after registerNativeRoutes(isTV, reg) populates the registry first (as happens under
  //    Metro inlineRequires), evaluating a lazy route module's top-level registration against that same registry
  //    never throws native_route_already_registered.
  for (const isTV of [false, true]) {
    const reg = new NativeShellRouteRegistry();
    const factory = () => ({render: () => null});
    const {registerNativeRoutes} = await screenModule(new URL('../src-next/shell/register-routes.ts', import.meta.url), {
      react: {default: {}},
      './route-registry': {nativeShellRoutes: reg},
      './library-route': {createNativeHandheldLibraryModule: factory},
      './library-overview-route': {createNativeLibraryOverviewModule: factory},
      './search-route': {createNativeSearchModule: factory},
      './settings-route': {createNativeSettingsRenderer: factory, createNativeServerDashboardRenderer: factory, createNativeTVServerSettingsRenderer: factory, createNativeEqualizerSettingsRenderer: factory},
      './live-route': {createNativeLiveRenderer: factory},
      './saved-route': {createNativeSavedModule: factory},
      './saved-destination-route': {createNativeTVSavedRenderer: factory},
      './account-route': {createAccountRoute: factory},
      './collections-route': {createNativeCollectionRenderer: factory},
      './music-route': {createNativeTVMusicRenderer: factory},
      './audiobooks-route': {createNativeBookRenderer: factory},
      './people-route': {createNativePersonRenderer: factory},
      './library-settings-route': {createNativeLibrarySettingsRenderer: factory},
      './licences-route': {createNativeLicencesRenderer: factory},
      './customize-route': {createNativeHomeCustomizeRenderer: factory},
      './see-all-route': {createNativeHomeSeeAllRenderer: factory},
      './together-route': {createNativeTogetherRenderer: factory},
      './downloads-route': {createNativeDownloadsModule: factory},
      './pins-route': {createNativeHandheldPinsModule: factory},
      './read-route': {createNativeReadModule: factory},
      './read-destinations': {createNativeReadBookRenderer: factory, createNativeReadSeriesRenderer: factory, createNativeReadPeriodicalRenderer: factory},
      './reading-settings-route': {createNativeReadingSettingsRenderer: factory},
      './notifications-route': {createNativeNotificationsRenderer: factory},
      './notification-destinations': {createNativeRecordingsRenderer: factory, createNativeServerFeedbackRenderer: factory},
      '../screens/watch': {
        createNativeWatchBindings: () => ({}),
        registerNativeWatch: (_b: unknown, target: NativeShellRouteRegistry) => {
          target.registerRoute('title', factory);
          target.registerRoute('channel', factory);
          target.registerWatch(factory);
          return () => {};
        },
      },
    });
    registerNativeRoutes(isTV, reg);

    // Evaluate ALL 14 guarded route modules AFTER registerNativeRoutes populated `reg`!
    const lazyModuleFiles = [
      'collections-route.tsx',
      'library-route.tsx',
      'library-overview-route.tsx',
      'live-route.tsx',
      'people-route.tsx',
      'music-route.tsx',
      'audiobooks-route.tsx',
      'licences-route.tsx',
      'see-all-route.tsx',
      'together-route.tsx',
      'customize-route.tsx',
      'notifications-route.tsx',
      'notification-destinations.tsx',
      'search-route.tsx',
    ];
    const proxyNamespace = () => new Proxy({__esModule: true, default: () => null}, {
      get: (target, prop) => (prop in target ? (target as any)[prop] : () => null),
    });
    const importRe = /(?:^|\n)\s*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    for (const file of lazyModuleFiles) {
      const url = new URL(`../src-next/shell/${file}`, import.meta.url);
      const src = readFileSync(url, 'utf8');
      const mocks: Record<string, unknown> = {
        react: {...React, default: React},
        'react-native': {Platform: {OS: isTV ? 'android' : 'ios', isTV}, View: 'View', Text: 'Text', AppState: {addEventListener: () => ({remove() {}})}, useWindowDimensions: () => ({width: 1920, height: 1080})},
        './route-registry': {nativeShellRoutes: reg},
      };
      for (const match of src.matchAll(importRe)) {
        const spec = match[1]!;
        if (!(spec in mocks)) mocks[spec] = proxyNamespace();
      }
      await assert.doesNotReject(
        () => screenModule(url, mocks),
        `isTV=${isTV}: evaluating ${file} after registerNativeRoutes must not throw native_route_already_registered`,
      );
    }
  }
});

test('parked audio and video restore at live position after time-only progress ticks across Resume video / Resume audio', async () => {
  const {runtime, commands, sessionStarts, emitFact, tickPositionOnly, waitCommands} = createRealPlaybackHarness();
  const detachSurface = runtime.attachSurface({});
  try {
    const movie: any = {id: 'movie_1', libraryId: 'movies', kind: 'movie', title: 'Test Film', available: true, durationMs: 3_600_000, progressMs: 0, playback: {itemId: 'movie_1', startMs: 0}};
    const book: any = {id: 'book_1', libraryId: 'books', kind: 'audiobook_file', title: 'Test Audiobook', available: true, durationMs: 7_200_000, progressMs: 0, playback: {itemId: 'book_1', startMs: 0}};

    // 1. Start movie at 0 -> ready.
    await runtime.start({entry: movie, target: movie.playback, startIntent: 'start-over'});
    await waitCommands(0);
    emitFact({type: 'ready', position: 0, duration: 3600, paused: false});
    const moviePending = runtime.getSnapshot().playback.pendingSeek;
    if (moviePending) emitFact({type: 'seekApplied', seekRevision: moviePending.revision, position: moviePending.positionSeconds, paused: false});

    // 2. Start audiobook -> parks movie as resumeVideo.
    const beforeBook = commands.length;
    await runtime.start({entry: book, target: book.playback, startIntent: 'start-over'});
    await waitCommands(beforeBook);
    emitFact({type: 'ready', position: 0, duration: 7200, paused: false});
    const bookPending = runtime.getSnapshot().playback.pendingSeek;
    if (bookPending) emitFact({type: 'seekApplied', seekRevision: bookPending.revision, position: bookPending.positionSeconds, paused: false});
    const parkedMovieFence = runtime.dock.getSnapshot().resumeVideo?.fence;
    assert.ok(parkedMovieFence, 'movie is parked as resumeVideo');

    // 3. Listen to audiobook for 20 minutes purely via position ticks (no structural publish; dock stays stale at 0).
    tickPositionOnly(10);
    tickPositionOnly(600);
    tickPositionOnly(1200);
    assert.equal(runtime.getPositionSeconds(), 1200);
    assert.equal(runtime.dock.getSnapshot().local?.positionSeconds, 0, 'dock local position is stale before refreshDockPosition');

    // 4. Tap Resume video -> parks audiobook at live 1200s (NOT stale 0s) and restores movie paused.
    const beforeResumeVideo = commands.length;
    const restoredMovieFence = await runtime.restoreBookmark(parkedMovieFence, false);
    assert.ok(restoredMovieFence, 'movie restored from bookmark');
    await waitCommands(beforeResumeVideo);
    assert.equal(runtime.dock.getSnapshot().parkedAudio?.positionSeconds, 1200, 'dock parks audiobook with live 1200s position');

    // Drive restored movie to ready, then advance movie via time ticks to 1800s (30 min).
    emitFact({type: 'ready', position: 0, duration: 3600, paused: true});
    const movieRestorePending = runtime.getSnapshot().playback.pendingSeek;
    if (movieRestorePending) emitFact({type: 'seekApplied', seekRevision: movieRestorePending.revision, position: movieRestorePending.positionSeconds, paused: true});
    tickPositionOnly(1800);
    assert.equal(runtime.getPositionSeconds(), 1800);

    // 5. Resume audio -> parks movie at live 1800s and restores audiobook at live 1200s!
    const parkedAudioFence = runtime.dock.getSnapshot().parkedAudio!.fence;
    const startsBeforeAudio = sessionStarts.length;
    const restoredAudioFence = await runtime.restoreBookmark(parkedAudioFence, false);
    assert.ok(restoredAudioFence, 'audiobook restored from bookmark');
    assert.equal(runtime.dock.getSnapshot().resumeVideo?.positionSeconds, 1800, 'dock parks movie with live 1800s position');
    const audioRestore = sessionStarts.at(-1);
    assert.ok(sessionStarts.length > startsBeforeAudio && audioRestore, 'audiobook restore session created');
    assert.equal(audioRestore.body.startPositionMs, 1_200_000, 'audiobook restores at live 1200s (1,200,000 ms), not stale 0s');

    // Drive restored audiobook to ready at 1200s, advance via time ticks to 1500s, then Resume video -> video restores at 1800s!
    emitFact({type: 'ready', position: 1200, duration: 7200, paused: true});
    const audioRestorePending = runtime.getSnapshot().playback.pendingSeek;
    if (audioRestorePending) emitFact({type: 'seekApplied', seekRevision: audioRestorePending.revision, position: audioRestorePending.positionSeconds, paused: true});
    tickPositionOnly(1500);

    const parkedVideoFence = runtime.dock.getSnapshot().resumeVideo!.fence;
    const startsBeforeVideo2 = sessionStarts.length;
    const restoredMovieFence2 = await runtime.restoreBookmark(parkedVideoFence, false);
    assert.ok(restoredMovieFence2, 'movie restored second time');
    const videoRestore = sessionStarts.at(-1);
    assert.ok(sessionStarts.length > startsBeforeVideo2 && videoRestore, 'video restore session created');
    assert.equal(videoRestore.body.startPositionMs, 1_800_000, 'movie restores at live 1800s (1,800,000 ms), not stale 0s');

    // Drive restored movie to ready, then close video -> implicitly restores parked audiobook at live 1500s!
    emitFact({type: 'ready', position: 1800, duration: 3600, paused: true});
    const movieRestorePending2 = runtime.getSnapshot().playback.pendingSeek;
    if (movieRestorePending2) emitFact({type: 'seekApplied', seekRevision: movieRestorePending2.revision, position: movieRestorePending2.positionSeconds, paused: true});

    // Snapshot the active local movie into bookmarks at 1800s (as happens before an aborted/failed handoff),
    // then advance live playback via time-only ticks to 2400s while the bookmark stays stale at 1800s.
    // Restoring the current local fence must use the refreshed live dock position (2400s), not the stale bookmark (1800s).
    (runtime as any).rememberCurrent();
    tickPositionOnly(2400);
    assert.equal(runtime.getPositionSeconds(), 2400);
    const activeLocalFence = runtime.dock.getSnapshot().local!.fence;
    const startsBeforeLocalRestore = sessionStarts.length;
    const restoredLocalFence = await runtime.restoreBookmark(activeLocalFence, false);
    assert.ok(restoredLocalFence, 'current local playback restored from live dock position');
    const localRestore = sessionStarts.at(-1);
    assert.ok(sessionStarts.length > startsBeforeLocalRestore && localRestore, 'local restore session created');
    assert.equal(localRestore.body.startPositionMs, 2_400_000, 'restoring active local playback uses fresh live 2400s dock position, not stale 1800s bookmark');

    emitFact({type: 'ready', position: 2400, duration: 3600, paused: true});
    const localRestorePending = runtime.getSnapshot().playback.pendingSeek;
    if (localRestorePending) emitFact({type: 'seekApplied', seekRevision: localRestorePending.revision, position: localRestorePending.positionSeconds, paused: true});

    // Advance via time-only ticks to 2700s (dock local stays at 2400s), remember exact live 2700s into
    // bookmarks, then leave playback so this.fence() no longer matches. Restoring that left local fence
    // must prefer the newer saved bookmark (2700s) rather than regressing to the stale 2400s dock value.
    tickPositionOnly(2700);
    assert.equal(runtime.dock.getSnapshot().local?.positionSeconds, 2400, 'dock local position stays stale at 2400s during time-only ticks');
    const leftLocalFence = runtime.dock.getSnapshot().local!.fence;
    (runtime as any).rememberCurrent();
    (runtime as any).playback.leave();
    const startsBeforeLeftRestore = sessionStarts.length;
    const restoredLeftLocalFence = await runtime.restoreBookmark(leftLocalFence, false);
    assert.ok(restoredLeftLocalFence, 'left local playback restored from saved bookmark');
    const leftLocalRestore = sessionStarts.at(-1);
    assert.ok(sessionStarts.length > startsBeforeLeftRestore && leftLocalRestore, 'left local restore session created');
    assert.equal(leftLocalRestore.body.startPositionMs, 2_700_000, 'restoring local playback after fence left uses saved 2700s bookmark, not stale 2400s dock position');

    emitFact({type: 'ready', position: 2700, duration: 3600, paused: true});
    const leftRestorePending = runtime.getSnapshot().playback.pendingSeek;
    if (leftRestorePending) emitFact({type: 'seekApplied', seekRevision: leftRestorePending.revision, position: leftRestorePending.positionSeconds, paused: true});
    const startsBeforeStop = sessionStarts.length;
    await runtime.stop(restoredLeftLocalFence);
    const implicitAudioRestore = sessionStarts.at(-1);
    assert.ok(sessionStarts.length > startsBeforeStop && implicitAudioRestore, 'closing video implicitly restores parked audiobook');
    assert.equal(implicitAudioRestore.body.startPositionMs, 1_500_000, 'implicit restore after stop uses live 1500s position');
  } finally {
    detachSurface();
    runtime.dispose();
  }
});
