// @fabric-react
import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {createFabricHookHost, act} from './helpers/fabric-hooks.mjs';
import {hooks, screenModule, listeningCoverFixture} from './helpers/screen-harness.mjs';
import {dockFence} from './helpers/dock-fence.ts';
import {freezeOverlayPaint} from '../src-next/kit/overlays/overlay-paint-model.ts';
import * as dockModel from '../src-next/kit/dock/model.ts';
import * as chapters from '../src-next/screens/destinations/music/audiobook-controls.ts';
import {GestureCommitScope} from '../src-next/kit/controls/gesture-commit.ts';
import {durationText} from '../../../packages/client-core/src/presentation/kit-model/text.ts';
import {defaultI18n as realI18n} from '../../../packages/i18n/src/index.ts';
import {FakePlaybackServer} from '../../../packages/client-core/src/playback-v1/testing/fake-server.ts';
import {NativePlaybackRuntime} from '../src-next/platform/playback/runtime.ts';
import type {NativePlaybackTransport} from '../src-next/platform/playback/NativePlaybackCoordinator.ts';

const nodes = (value: any): any[] => Array.isArray(value) ? value.flatMap(nodes) : value?.props ? [value, ...nodes(value.props.children)] : [];

function mediaBarMocks(platform: 'phone' | 'web' = 'phone') {
  const react: any = {...React, default: React};
  const theme = {isTV: false, form: platform === 'web' ? 'expanded' : 'phone', platform, layers: {player: 10},
    colors: {ink: '#071018', raisedBright: '#132230', shadow: '#000', dim: '#000', text: '#edf5fa', textSecondary: '#aaa', textTertiary: '#888', accentStrong: '#5cb3e2', record: '#e5484d'}};
  const chain: any = {};
  for (const m of ['enabled', 'minDistance', 'activeOffsetX', 'activeOffsetY', 'failOffsetX', 'failOffsetY', 'onBegin', 'onUpdate', 'onEnd', 'onFinalize']) chain[m] = () => chain;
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
  return {
    react,
    'react-native': {ActivityIndicator: 'ActivityIndicator', Image: 'Image', Text: 'Text', View: 'View'},
    'react-native-gesture-handler': {Gesture: {Pan: () => chain, Race: (...g: any[]) => g[0]}, GestureDetector: 'GestureDetector'},
    'react-native-reanimated': animated,
    '../../../../../packages/i18n/src/index': {defaultI18n: realI18n},
    '../../../../../packages/client-core/src/presentation/kit-model/text': {clockText: (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`},
    '../artwork': {Artwork: 'Artwork'},
    '../controls': {Button: 'Button', Focusable: 'Focusable'},
    '../overlays': {Popover: 'Popover'},
    '../Icon': {Icon: 'Icon'},
    '../theme': {useTheme: () => theme},
    '../useMotion': {useMotion: () => ({reduce: false, transforms: true, effects: {shadows: true}, timing: () => ({duration: 120}), spring: () => ({})})},
    './ListeningCoverBridge': {ListeningCoverLocalPaint: 'ListeningCoverLocalPaint', useListeningCoverSlot: () => ({measure() {}})},
    '../../platform/native-blur': {BlurView: 'BlurView'},
    '../../platform/haptics': {selectionHaptic: async () => false},
    './DockHandover': {DockHandover: 'DockHandover', DockPaintRow: 'DockPaintRow'},
    './model': dockModel,
    './visual': {alpha: (c: string) => c, DockFacts: 'DockFacts', dockStyles: {line: {}, fill: {}, text: {}, phone: {}, expanded: {}, expandedMid: {}, expandedScrub: {}, expandedBody: {}, expandedSquareArt: {}, expandedCard: {}, art: {}, videoArt: {}, transports: {}, phoneButton: {}, close: {}, body: {}, expand: {}, center: {}}, dockType: () => ({})},
  };
}

test('BUG-041: frozen DockHandover row strips progressSource functions without crashing MediaBarProgressLine or MediaBarExpandedScrubber', async () => {
  const {MediaBar} = await screenModule(new URL('../src-next/kit/dock/MediaBar.tsx', import.meta.url), mediaBarMocks('phone'));
  const livePosition = 46;
  const listeners = new Set<() => void>();
  const progressSource = {
    subscribe: (listener: () => void) => {listeners.add(listener); return () => {listeners.delete(listener);};},
    getPositionSeconds: () => livePosition,
  };
  const occupant: any = {
    mode: 'audiobook',
    playback: {kind: 'audiobook', fence: dockFence('book-1'), positionSeconds: 30, playing: true, expanded: false, queue: null},
    presentation: {
      fence: dockFence('book-1'),
      identity: {id: 'book-1', kind: 'audiobook', title: 'The Martian (Unabridged)', subtitle: [{id: 'author', text: 'Andy Weir', role: 'identity'}]},
      durationSeconds: 60,
      skipBackSeconds: 15,
      capabilities: {play: false, pause: true, stop: true, seek: true, previous: true, next: true, cast: false},
    },
  };
  let barTree: any;
  const barHost = createFabricHookHost(() => {
    barTree = MediaBar({occupant, onAction() {}, progressSource});
    return barTree;
  });
  let liveLeafHost: Awaited<ReturnType<typeof createFabricHookHost>> | undefined;
  let frozenLeafHost: Awaited<ReturnType<typeof createFabricHookHost>> | undefined;
  try {
    await act(() => barHost.mount());
    const handover = nodes(barTree).find(n => n.type === 'DockHandover');
    assert.ok(handover, 'MediaBar renders DockHandover');
    const row = handover.props.row;
    const allowedTypes = handover.props.allowedTypes;

    // 1. Live MediaBarProgressLine reads live progressSource.
    let liveLeafTree: any;
    const liveLine = row.props.line;
    liveLeafHost = createFabricHookHost(() => {
      liveLeafTree = liveLine.type(liveLine.props);
      return liveLeafTree;
    });
    await act(() => liveLeafHost!.mount());
    assert.equal(listeners.size, 1, 'live progress line subscribes to progressSource');
    const liveFill = nodes(liveLeafTree).find(n => Array.isArray(n.props?.style?.transform));
    assert.ok(Math.abs(liveFill.props.style.transform[0].scaleX - 46 / 60) < 1e-6);

    // 2. Freeze row via real freezeOverlayPaint (exact DockHandover handover path).
    const frozenRow = freezeOverlayPaint(row, allowedTypes);
    assert.ok(frozenRow, 'freezeOverlayPaint accepts DockPaintRow with MediaBarProgressLine');
    const frozenLine = frozenRow.props.line as any;
    assert.ok(frozenLine, 'frozen row retains MediaBarProgressLine');
    assert.equal(typeof frozenLine.props.progressSource?.subscribe, 'undefined', 'freezeOverlayPaint strips subscribe');
    assert.equal(typeof frozenLine.props.progressSource?.getPositionSeconds, 'undefined', 'freezeOverlayPaint strips getPositionSeconds');

    // 3. Mounting the frozen MediaBarProgressLine must NOT throw and must NOT subscribe to live progressSource.
    let frozenLeafTree: any;
    frozenLeafHost = createFabricHookHost(() => {
      frozenLeafTree = frozenLine.type(frozenLine.props);
      return frozenLeafTree;
    });
    await act(() => frozenLeafHost!.mount());
    assert.equal(listeners.size, 1, 'frozen retiring row does not subscribe to live progressSource');
    const frozenFill = nodes(frozenLeafTree).find(n => Array.isArray(n.props?.style?.transform));
    assert.ok(Math.abs(frozenFill.props.style.transform[0].scaleX - 30 / 60) < 1e-6, 'frozen line falls back to static occupant progress');
  } finally {
    if (frozenLeafHost) await act(() => frozenLeafHost!.unmount());
    if (liveLeafHost) await act(() => liveLeafHost!.unmount());
    await act(() => barHost.unmount());
  }

  // 4. Expanded web scrubber also survives stripped progressSource / seekFraction cleanly.
  const {MediaBar: WebMediaBar} = await screenModule(new URL('../src-next/kit/dock/MediaBar.tsx', import.meta.url), mediaBarMocks('web'));
  let webTree: any;
  const webHost = createFabricHookHost(() => {
    webTree = WebMediaBar({occupant, onAction() {}, progressSource});
    return webTree;
  });
  let scrubberHost: Awaited<ReturnType<typeof createFabricHookHost>> | undefined;
  try {
    await act(() => webHost.mount());
    const handover = nodes(webTree).find(n => n.type === 'DockHandover');
    const scrubber = nodes(handover.props.row.props.controls).find(n => typeof n.type === 'function' && n.props?.bounds);
    assert.ok(scrubber, 'expanded web MediaBar renders MediaBarExpandedScrubber');
    const strippedProps = {...scrubber.props, progressSource: Object.create(null), seekFraction: undefined, lifetime: undefined, run: undefined};
    let scrubberTree: any;
    scrubberHost = createFabricHookHost(() => {
      scrubberTree = scrubber.type(strippedProps);
      return scrubberTree;
    });
    await act(() => scrubberHost!.mount());
    const texts = nodes(scrubberTree).filter(n => n.type === 'Text').map(n => n.props.children);
    assert.deepEqual(texts, ['0:30', '0:30'], 'stripped expanded scrubber falls back to static occupant position');
  } finally {
    if (scrubberHost) await act(() => scrubberHost!.unmount());
    await act(() => webHost.unmount());
  }
});

test('BUG-041: resuming an audiobook from BookPage (entry.kind === "book") starts immediately as audiobook and never flips from video', async () => {
  const viewer = {serverId: 'srv_1', authority: 'local' as const, accountId: 'acc_1', profileId: 'pro_1'};
  const authority = {serverId: 'srv_1', accountId: 'acc_1', profileId: 'pro_1', epoch: 1, viewerFence: 'v1'};
  const backend = new FakePlaybackServer({
    items: {
      book_martian: {
        kind: 'audiobook',
        durationMs: 60_000,
        versions: [{id: 'v1', durationMs: 60_000, audio: [{id: 'a1', codec: 'aac', channels: 2, default: true}], video: [], subtitles: []}],
      } as any,
    },
  });
  let reqId = 0, leases = 0;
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
      if (method === 'GET' && path === '/v1/items/book_martian') {
        return {status: 200, headers: {}, body: {id: 'book_martian', kind: 'audiobook', title: 'The Martian (Unabridged)', libraryId: 'lib_books', durationMs: 60_000, images: {}, versions: [{id: 'v1', durationMs: 60_000, parts: [{durationMs: 60_000}]}]}};
      }
      if (method === 'POST' && path === '/v1/queues') {
        const created = await backend.handle({method: 'POST', path: '/v1/queues', headers: opts.headers ?? {}, body: {segments: [{source: {items: {ids: ['book_martian']}}}]}} as any);
        const q = (created.body as any)?.queue;
        const entryId = (created.body as any)?.window?.[0]?.entryId ?? `${q.id}_e0`;
        return {
          status: 201, headers: {},
          body: {
            queue: {id: q.id, revision: String(q.revision ?? '1'), total: 1, medium: 'audio', current: {entryId, position: 0}, repeat: 'off', shuffle: false},
            window: [{entryId, position: 0, itemId: 'book_martian', kind: 'audiobook', title: 'The Martian (Unabridged)', available: true, durationMs: 60_000}],
          },
        };
      }
      const res = await backend.handle({method, path, body: opts.body, headers: opts.headers ?? {}} as any);
      if (path.includes('/playback-options') && res.body && typeof res.body === 'object') {
        return {status: res.status, headers: res.headers ?? {}, body: {...(res.body as any), kind: 'audiobook'}};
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
    isTV: false,
    api,
    authority: () => authority,
    session: () => ({accessToken: 'a', installationId: 'dev_1', expiresAt: '2099-01-01T00:00:00Z', sessionFamilyId: 'fam_1', tokenGeneration: '1', authorizationHorizon: '2099-01-02T00:00:00Z', viewer}),
    subscribeAuthority: () => () => {},
    events: {on: () => () => {}, onResync: () => () => {}, subscribe: () => () => {}, prime: async () => {}} as any,
    settings: () => ({engine: 'native', videoRate: 1, audiobookRate: 1.25, skips: {intro: 'off', recap: 'off', credits: 'off'}, subtitles: {size: 'medium', background: 'translucent', color: 'white', position: 'bottom', font: 'default', keepStyling: true, useSystemCaptionStyle: false}, autoPictureInPicture: false}),
    subscribeSettings: () => () => {},
    requestId: () => `req_${++reqId}`,
    transport,
    engines: {initial: 'native', transport: () => transport, choose: () => 'native'},
    engineFeatures: () => ({airPlayVideo: false, subtitleRendering: 'native'} as any),
    capabilitiesReady: async () => {},
    disposeCapabilities: () => {},
  });
  const detach = runtime.attachSurface({});
  const observedDockKinds: string[] = [];
  const observedSubjectKinds: string[] = [];
  const off = runtime.subscribe(() => {
    const s = runtime.getSnapshot();
    if (s.dock.local) observedDockKinds.push(s.dock.local.kind);
    if (s.subject) observedSubjectKinds.push(s.subject.kind);
  });
  try {
    // Matches NativeAudiobookController.resume(): entry.kind === 'book' and entry.id === target.itemId.
    const bookEntry: any = {id: 'book_martian', libraryId: 'lib_books', kind: 'book', title: 'The Martian (Unabridged)', author: 'Andy Weir', duration: 60};
    await runtime.start({entry: bookEntry, target: {itemId: 'book_martian', startSeconds: 46}});
    const snap = runtime.getSnapshot();
    assert.equal(snap.dock.local?.kind, 'audiobook');
    assert.equal(snap.dock.local?.expanded, false);
    assert.equal(snap.subject?.kind, 'audiobook');
    assert.ok(observedDockKinds.length > 0, 'dock local snapshots were published');
    assert.ok(observedDockKinds.every(kind => kind === 'audiobook'), `dock kind must never transiently be video: ${JSON.stringify(observedDockKinds)}`);
    assert.ok(observedSubjectKinds.every(kind => kind === 'audiobook'), `subject kind must never transiently be video: ${JSON.stringify(observedSubjectKinds)}`);
  } finally {
    off();
    detach();
    runtime.dispose();
  }
});

async function audioPlayerFixture(options: {
  width?: number;
  positionSeconds?: number;
  chapterStatus?: 'available' | 'none' | 'unavailable';
  chapterList?: readonly {id: string; index: number; title: string; startSeconds: number; endSeconds: number}[];
  totalCount?: number;
  wholeBook?: any;
} = {}) {
  const {width = 390, positionSeconds = 14, chapterStatus = 'none', chapterList = [], totalCount = chapterList.length, wholeBook = null} = options;
  const ui = hooks();
  const react: any = {...ui.react, useId: () => 'player', useLayoutEffect: () => {}, createContext: (value: unknown) => ({value, Provider: 'Provider'}),
    isValidElement: (value: any) => !!value?.props, cloneElement: (value: any, patch: any) => ({...value, props: {...value.props, ...patch}})};
  react.default = react;
  const theme = {isTV: false, form: width < 700 ? 'phone' : 'expanded', platform: width < 700 ? 'phone' : 'tablet', layers: {player: 10},
    colors: {ink: '#071018', text: '#edf5fa', textSecondary: '#aaa', textTertiary: '#888', accent: '#409fd4', accentStrong: '#5cb3e2'}};
  const gesture: any = {};
  for (const name of ['enabled', 'minDistance', 'onBegin', 'onUpdate', 'onEnd', 'onFinalize']) gesture[name] = () => gesture;
  const snapshot: any = {
    phase: 'current',
    rate: {selected: 1, effective: 1, supported: [0.5, 1, 1.5, 2]},
    preferences: {phase: 'ready', values: null, audiobook: {skipBackMs: 15_000, skipForwardMs: 30_000, resumeRewindMs: 0}},
    chapters: {
      phase: 'ready',
      pagination: {cursor: null, canPrevious: false},
      data: {
        scope: {serverId: 'server', itemId: 'book', libraryId: 'books', viewerFence: 'viewer', sessionId: 'session', sourceId: 'source', generation: 1},
        revision: '1', status: chapterStatus, reason: null, totalCount, duration: 60, nextCursor: '', chapters: chapterList,
      },
    },
  };
  const reader: any = {current: () => true, getSnapshot: () => snapshot, readChapters: async () => {}, readNextChapterPage: async () => {}, readPreviousChapterPage: async () => {}};
  const playerBindings = {
    react, 'react-native': {BackHandler: {addEventListener: () => ({remove() {}})}, ScrollView: 'ScrollView', StyleSheet: {absoluteFill: {position: 'absolute'}}, Text: 'Text', View: 'View'},
    'react-native-gesture-handler': {Gesture: {Pan: () => gesture}, GestureDetector: 'GestureDetector'},
    'react-native-reanimated': {default: {View: 'AnimatedView'}, runOnJS: (fn: any) => fn, useAnimatedStyle: (fn: any) => fn(), useSharedValue: (value: any) => ui.react.useRef({value}).current},
    '../../../platform/playback/equalizer': {nativeEqualizer: {subscribe: () => () => {}, getSnapshot: () => ({supported: false})}},
    '../../../platform/overlay-keys': {registerOverlayKeys: () => () => {}}, '../../shared/player/EqualizerPage': {EqualizerPage: 'Equalizer'},
    '../../../kit/player/SignalPath': {SignalLine: 'Signal', SignalSheet: 'SignalSheet', TVSignalSheet: 'SignalSheet'},
    '../../../../../../packages/i18n/src': {defaultI18n: {t: (key: string, values?: any) =>
      key === 'player.clockOf' || key === 'player.chapterTotal' ? realI18n.t(key, values) : key}},
    '../../../../../../packages/client-core/src/presentation/kit-model/text': {durationText, clockText: (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`},
    '../../../kit/artwork': {StandardBackdrop: 'StandardBackdrop', AmbientArt: 'AmbientArt', Artwork: 'Artwork'},
    '../../../kit/controls': {Button: 'Button', Focusable: 'Focusable'},
    '../../../kit/controls/gesture-commit': {GestureCommitScope},
    '../../../kit/Icon': {Icon: 'Icon'},
    '../../../kit/theme': {useTheme: () => theme},
    '../../../kit/dock/ListeningCoverBridge': listeningCoverFixture,
    '../../../kit/dock/model': {commandAllowed: () => true, dockCommand: (_occupant: unknown, type: string) => ({type}),
      playbackPosition: (occupant: any) => occupant.playback.positionSeconds, seekBounds: () => ({start: 0, end: 60}),
      seekTo: (_occupant: unknown, seconds: number) => ({type: 'seek', seconds})},
    '../../../kit/frames': {AudioPlayerFrame: 'AudioPlayerFrame'},
    './useNowPlayingQueue': {nowPlayingSource: () => undefined, nowPlayingQueueWindow: (view: any) => view.window, nowPlayingQueueEntry: () => ({available: true, segmentId: 'segment'})},
    '../../../kit/player/ListeningSongActions': {ListeningSongActions: 'SongActions', ListeningFavoritePaint: 'FavoritePaint', listeningSongFavorite: () => undefined},
    '../../../kit/player/TVMusicFocus': {MusicFocusRegion: 'MusicFocusRegion', TVMusicFocus: 'TVMusicFocus'},
    '../../../kit/overlays': {BottomSheet: 'BottomSheet', Menu: 'Menu'},
    '../../../screens/destinations/music/use-audiobook-read': {useAudiobookRead: () => ({reader, snapshot})},
    '../../../screens/destinations/music/audiobook-controls': chapters,
    '../../../kit/overlays/SurfacePaintHost': {RetainedOverlay: 'RetainedOverlay'},
    '../../../kit/dock/PlayerMorphBridge': {usePublishedPlayerMorph: () => undefined},
    '../../../kit/overlays/OverlayPaintContext': {useOverlayPaintMode: () => ({visible: true, interactive: true})},
    '../../../kit/player/NowPlayingLyrics': {NowPlayingLyrics: 'LyricsPublisher'},
    '../../../kit/player/ListeningPanePaint': {ListeningQueuePaint: 'QueuePaint', ListeningLyricsPaint: 'LyricsPaint'},
  };
  const playerHook = await screenModule(new URL('../src-next/pages/shared/player/useTouchAudioPlayer.ts', import.meta.url), playerBindings);
  const {AudioPlayerPage} = await screenModule(new URL('../src-next/pages/touch/player/AudioPlayerPage.tsx', import.meta.url), {
    ...playerBindings,
    '../../shared/player/useTouchAudioPlayer': playerHook,
    '../../../kit/player/NowPlayingQueue': {NowPlayingQueue: 'QueuePublisher'},
    '../../../kit/player/queue': {AudioPanel: 'AudioPanel', ChapterList: 'ChapterList', ChapterTicks: 'ChapterTicks'},
    '../../../kit/player/ListeningSurface': {ListeningCover: 'ListeningCover', ListeningNoticeLine: 'NoticeLine', ListeningPageBackground: 'ListeningPageBackground', ListeningPanel: 'ListeningPanel', ListeningSurface: 'ListeningSurface'},
    '../../../kit/player/listening-presentation': {equalizerCopy: () => ({}), retainedListeningParts: [], omittedListeningParts: []},
  });
  const fence = {kind: 'queue', sessionId: 'session', generation: 1, sourceId: 'source', itemId: 'book'};
  const props: any = {
    occupant: {
      mode: 'audiobook',
      playback: {fence, positionSeconds, playing: true},
      presentation: {identity: {title: 'The Martian (Unabridged)', subtitle: [{id: 'author', text: 'Andy Weir'}]}, durationSeconds: 60, artwork: {}, skipBackSeconds: 15,
        capabilities: {seek: true, play: true, pause: true, previous: true, next: true, stop: true}},
    },
    width, height: 844, onAction() {}, onClose() {}, reportError(error: unknown) {throw error;},
    audiobook: {read: () => reader, setRate() {}, setSleepTimer: async () => {}, ...(wholeBook ? {bookChapters: () => wholeBook, playBookChapter: async () => {}} : {})},
  };
  let tree = ui.render(() => AudioPlayerPage(props));
  const frame = () => nodes(tree).find(n => n.type === 'AudioPlayerFrame').props;
  const openChapters = () => {frame().chapters?.onPress(); tree = ui.render(() => AudioPlayerPage(props));};
  const readChapterList = () => nodes(tree).find(n => n.type === 'ChapterList')?.props;
  return {frame: frame(), openChapters, chapterList: readChapterList};
}

test('BUG-026: audiobook with no chapters (status none / totalCount 0) never renders "of 0" or "Chapters 0" on phone or tablet', async () => {
  const phone = await audioPlayerFixture({width: 390, chapterStatus: 'none', totalCount: 0, chapterList: []});
  assert.deepEqual(phone.frame.chapter, {label: '', of: ''});
  assert.equal(phone.frame.chapters.value, undefined);
  phone.openChapters();
  assert.equal(phone.chapterList().status, 'player.opt.noChapters');

  const tablet = await audioPlayerFixture({width: 1180, chapterStatus: 'none', totalCount: 0, chapterList: []});
  assert.deepEqual(tablet.frame.chapter, {label: '', of: ''});
  assert.equal(tablet.frame.chapters.value, undefined);
  assert.equal(tablet.chapterList().status, 'player.opt.noChapters');

  const unavailable = await audioPlayerFixture({width: 390, chapterStatus: 'unavailable', totalCount: 0, chapterList: []});
  assert.deepEqual(unavailable.frame.chapter, {label: '', of: ''});
  assert.equal(unavailable.frame.chapters.value, undefined);
  unavailable.openChapters();
  assert.equal(unavailable.chapterList().status, 'player.opt.unavailable');

  const emptyWholeBook = await audioPlayerFixture({width: 390, wholeBook: {bookId: 'book', itemId: 'book', phase: 'ready', chapters: [], current: -1}});
  assert.deepEqual(emptyWholeBook.frame.chapter, {label: '', of: ''});
  assert.equal(emptyWholeBook.frame.chapters.value, undefined);
});

test('BUG-026: single-chapter audiobook shows accurate chapter label, "of 1" / clockOf, and "1" on Chapters tile; dangling "of N" is suppressed when no chapter matches position', async () => {
  const oneChapter = [{id: 'src:1', index: 1, title: 'Chapter 1', startSeconds: 0, endSeconds: 60}];
  const phone = await audioPlayerFixture({width: 390, positionSeconds: 14, chapterStatus: 'available', totalCount: 1, chapterList: oneChapter});
  assert.deepEqual(phone.frame.chapter, {label: 'Chapter 1', of: 'of 1'});
  assert.equal(phone.frame.chapters.value, '1');

  const tablet = await audioPlayerFixture({width: 1180, positionSeconds: 14, chapterStatus: 'available', totalCount: 1, chapterList: oneChapter});
  assert.equal(tablet.frame.chapter.label, 'Chapter 1');
  assert.equal(tablet.frame.chapter.of, '0:14 of 1:00');

  const beforeFirst = await audioPlayerFixture({width: 390, positionSeconds: 2, chapterStatus: 'available', totalCount: 3,
    chapterList: [{id: 'src:1', index: 1, title: 'Chapter 1', startSeconds: 10, endSeconds: 60}]});
  assert.deepEqual(beforeFirst.frame.chapter, {label: '', of: ''}, 'never show dangling "of 3" without a chapter label');
  assert.equal(beforeFirst.frame.chapters.value, '3');
});

test('BUG-026: AudioPlayerFrame hides orphan chapter list icon on phone when chapter label and total are empty', async () => {
  const ui = hooks();
  const react: any = {...ui.react, createContext: (value: unknown) => ({value, Provider: 'Provider'})};
  react.default = react;
  const theme = {
    isTV: false, form: 'phone', platform: 'phone', column: 'phone',
    colors: {ink: '#071018', raised: '#132230', text: '#edf5fa', textSecondary: '#aaa', textTertiary: '#888', accent: '#409fd4', accentStrong: '#5cb3e2'},
    space: {hairline: 1, tight: 4, xs: 8, sm: 12, md: 16, lg: 24, xl: 32, controlGap: 8, metaGap: 8},
    radii: {artwork: 14}, baseRadii: {control: 10}, targets: {touch: 44},
    spec: {button: {disabledOpacity: 0.4, height: {sm: {phone: 36}}}},
    type: {
      audioTitle: {fontSize: 22, lineHeight: 28}, audioByline: {fontSize: 15, lineHeight: 20},
      rowLabel: {fontSize: 14, lineHeight: 20, fontFamily: 'sans'}, groupLabel: {fontFamily: 'sans-bold'},
      pageTitle: {fontFamily: 'sans-bold'}, rowHelp: {fontSize: 12, lineHeight: 16},
      label: {fontSize: 12, lineHeight: 16}, playerTime: {fontSize: 12, lineHeight: 16},
      accountEyebrow: {fontSize: 13}, badge: {fontSize: 11},
    },
  };
  const {AudioPlayerFrame} = await screenModule(new URL('../src-next/kit/frames/AudioPlayerFrame.tsx', import.meta.url), {
    react,
    'react-native': {ScrollView: 'ScrollView', StyleSheet: {absoluteFill: {}}, Text: 'Text', View: 'View', useWindowDimensions: () => ({width: 390, height: 844})},
    'react-native-safe-area-context': {useSafeAreaInsets: () => ({top: 44, bottom: 34, left: 0, right: 0})},
    '@portico/design': await import('../../../packages/design/src/index.ts'),
    '../../../../../packages/i18n/src': {defaultI18n: realI18n},
    '../controls/Button': {Button: 'Button'},
    '../controls/Focusable': {Focusable: 'Focusable'},
    '../Icon': {Icon: 'Icon'},
    '../states/SkeletonBlock': {SkeletonBlock: 'SkeletonBlock'},
    '../shell/visual': {alpha: (c: string) => c},
    '../theme': {useTheme: () => theme},
    '../focus': {FocusRegion: 'FocusRegion', StartFocusScope: ({children}: any) => children},
    './metrics': {useFrameMetrics: () => ({form: 'phone', width: 390, gutter: 20, rightGutter: 20, bottomClear: 0})},
    '../player/parts': {PlayerControl: 'PlayerControl'},
    '../player/queue': {AudioChoiceRow: 'AudioChoiceRow'},
    './parts': {ArtBox: 'ArtBox'},
  });
  const baseProps: any = {
    close: {icon: 'i-down', label: 'Minimize', onPress() {}},
    icon: 'i-book',
    title: 'The Martian (Unabridged)',
    byline: ['Andy Weir'],
    scrubber: React.createElement('View', {}),
    times: {position: '0:14', end: '-0:45'},
    transport: [
      {icon: 'i-prev', label: 'Prev', onPress() {}},
      {icon: 'i-rew', label: 'Back', skip: 15, onPress() {}},
      {icon: 'i-pause', label: 'Pause', onPress() {}},
      {icon: 'i-ffw', label: 'Fwd', skip: 30, onPress() {}},
      {icon: 'i-next', label: 'Next', onPress() {}},
    ],
    speed: {label: 'Speed', value: '1×', onPress() {}},
    sleep: {icon: 'i-moon', label: 'Sleep timer', onPress() {}},
    chapters: {icon: 'i-list', label: 'Chapters', onPress() {}},
  };
  const expand = (node: any): any => {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expand(node.type(node.props));
    if (node.props?.children !== undefined) return {...node, props: {...node.props, children: expand(node.props.children)}};
    return node;
  };
  const emptyTree = expand(ui.render(() => AudioPlayerFrame({...baseProps, chapter: {label: '', of: ''}})));
  // The only 'i-list' icon should be the bottom Chapters tile, NOT an orphan icon in ChapterLine.
  const emptyListIcons = nodes(emptyTree).filter(n => n.type === 'Icon' && n.props.name === 'i-list');
  assert.equal(emptyListIcons.length, 1, 'empty ChapterLine omits orphan i-list icon');

  const populatedTree = expand(ui.render(() => AudioPlayerFrame({...baseProps, chapter: {label: 'Chapter 1', of: 'of 1'}})));
  const populatedListIcons = nodes(populatedTree).filter(n => n.type === 'Icon' && n.props.name === 'i-list');
  assert.equal(populatedListIcons.length, 2, 'populated ChapterLine shows its i-list icon beside the chapter title');
});
