import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {defaultI18n} from '@i18n';
import hlsPackage from 'hls.js/package.json' with {type: 'json'};
import {queueScope, playbackFence, sameFence, type QueuePlaybackFence} from '../../packages/player-core/src/index.ts';
import {hlsEngineVersion} from '../src/platform/playback/client-profile.ts';
import {watchEpisodeEndCard} from '../src/screens/watch/end-card.ts';
import {CONVERTED_SCRUB_DEBOUNCE_MS, createConvertedScrubCoalescer, isConvertedStream} from '../src/screens/watch/model.ts';
import {PlayerEndCard} from '../src/kit/player/EndCard.tsx';
import {componentModule} from './helpers/component-harness.mjs';
import {all, createRenderer, tree} from './helpers/interaction-harness.mjs';

const css = {default: new Proxy({}, {get: (_target, key) => String(key)})};
const scope = queueScope({serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile', controllerId: 'controller', controllerEpoch: 'epoch', commandLaneId: 'lane'});
const fence: QueuePlaybackFence = playbackFence({kind: 'queue', playback: {scope, run: 1}, sessionId: 'session', itemId: 'ep-1', sourceId: 'source', entryId: 'entry-1', generation: 1});

test('Wave 4 Web P2-12: hlsEngineVersion reports real bundled hls.js version rather than browser UA version', async () => {
  assert.equal(hlsEngineVersion, hlsPackage.version);
  assert.match(hlsEngineVersion, /^\d+\.\d+\.\d+/);
  assert.notEqual(hlsEngineVersion, '157.0.0.0');
  const hls = await import('hls.js');
  assert.equal(hlsEngineVersion, hls.default.version);
});

test('Wave 4 Web P1-3: episode natural EOF renders Post-Play / Up Next end card both with and without a next episode', async () => {
  let playedNext = 0;
  let wentBack = 0;
  const withNext = watchEpisodeEndCard({
    title: 'I Accidentally Vaporize My Pre-Algebra Teacher',
    backTitle: 'Percy Jackson and the Olympians',
    upNext: {
      title: 'I Become Supreme Lord of the Bathroom',
      facts: ['S1 E2', '43 min'],
      stillUrl: '/v1/images/still-e2',
      play: () => { playedNext++; },
    },
    back: () => { wentBack++; },
  });
  const htmlWithNext = renderToStaticMarkup(createElement(PlayerEndCard, {
    card: withNext, canReplay: true, onReplay() {}, reportError(e) { throw e; }, artwork: () => undefined,
  }));
  assert.match(htmlWithNext, /Finished/);
  assert.match(htmlWithNext, /Up next/);
  assert.match(htmlWithNext, /I Become Supreme Lord of the Bathroom/);
  assert.match(htmlWithNext, /Play now/);
  assert.match(htmlWithNext, /Back to Percy Jackson and the Olympians/);
  assert.match(htmlWithNext, /Replay/);
  await withNext.upNext!.play();
  await withNext.back();
  assert.equal(playedNext, 1);
  assert.equal(wentBack, 1);

  const withoutNext = watchEpisodeEndCard({
    title: 'I Become Supreme Lord of the Bathroom',
    backTitle: 'Percy Jackson and the Olympians',
    back() {},
  });
  const htmlWithoutNext = renderToStaticMarkup(createElement(PlayerEndCard, {
    card: withoutNext, canReplay: true, onReplay() {}, reportError(e) { throw e; }, artwork: () => undefined,
  }));
  assert.match(htmlWithoutNext, /Finished/);
  assert.match(htmlWithoutNext, /Replay/);
  assert.match(htmlWithoutNext, /Back to Percy Jackson and the Olympians/);
  assert.doesNotMatch(htmlWithoutNext, /Play now/);

  // Verify WatchScreen admits the episode end card even when queueView.next.available is true (e.g. autoplay off).
  const oldWindow = globalThis.window;
  const h = createRenderer();
  globalThis.window = {
    innerWidth: 1440, innerHeight: 810,
    addEventListener() {}, removeEventListener() {},
  } as unknown as Window & typeof globalThis;
  try {
    const watchMod = await componentModule(new URL('../src/screens/watch/WatchScreen.tsx', import.meta.url), {
      react: h.react, '@i18n': {defaultI18n},
      '../../../../packages/player-core/src/index.ts': {sameFence},
      '../../kit/Icon': {Icon: 'Icon'}, '../../kit/artwork': {Artwork: 'Artwork'}, '../../kit/controls': {Button: 'Button'},
      '../../kit/frames': {PlayerChromeFrame: 'PlayerChromeFrame'}, '../../kit/player': {PlayerControl: 'PlayerControl', PlayerPill: 'PlayerPill', PlayerTitle: 'PlayerTitle', PlayerVolume: 'PlayerVolume'},
      '../../kit/overlays': {Menu: 'Menu', PanelPresence: 'PanelPresence', useLeavingPresence: (v: unknown) => ({shown: v, leaving: false})},
      '../../kit/states': {KeyboardShortcuts: 'KeyboardShortcuts'}, '../../kit/media': {LossNotice: 'LossNotice', SeekLine: 'SeekLine'},
      './ChaptersDrawer': {WatchChaptersDrawer: 'WatchChaptersDrawer'},
      './model': await import('../src/screens/watch/model.ts'),
      './screen-state': await import('../src/screens/watch/screen-state.ts'),
      './video-controls-focus': await import('../src/screens/watch/video-controls-focus.ts'),
      '../../kit/overlays/shared': {useReducedMotion: () => false}, './watch.module.css': css,
      '../../kit/states/PlaybackWaiting': {PlaybackWaiting: 'PlaybackWaiting', playbackWaiting: () => ({})},
      '../../shell/playback-model': {fenceKey: () => 'k'},
      '../../kit/states/PlaybackFailure': {PlaybackFailure: 'PlaybackFailure'},
      './ScrubPreview': {ScrubPreview: 'ScrubPreview'}, './preview': {watchPreviewFrame: () => null},
      '../../kit/theme': {useCoarsePointer: () => false}, './picture': {WatchPictureInput: class { cancel() {} }},
      './queue-neighbours': {watchQueueNeighbours: () => ({})}, './dock-panel-opening': {WatchDockPanelOpening: class {}},
      '../../kit/player/EndCard': {PlayerEndCard: 'PlayerEndCard'}, '../../kit/player/PlayerLive': {PlayerLive: 'PlayerLive'},
      '../../kit/player/LivePage': {LivePage: 'LivePage'}, './prompt-focus': {WatchPromptFocus: {Provider: 'Provider'}},
      './buffered-ranges': {bufferedSegments: () => []},
    });
    const snap: any = {
      authority: {...scope, epoch: 1, viewerFence: 'vf'}, sequence: 1, disposed: false, fence, nativeVideoSurfaceActive: false,
      playback: {playbackRun: 1, intentId: 'i1', phase: 'ended', intent: 'paused'},
      dock: {local: {kind: 'video', fence, expanded: true}},
      presentations: [], queueView: {next: {available: true, entryId: 'entry-2'}}, session: undefined, options: undefined, offers: undefined,
      presentation: {
        fence, subject: {kind: 'video', item: {id: 'ep-1', kind: 'episode', title: 'I Accidentally Vaporize My Pre-Algebra Teacher', show: {id: 'show-1', title: 'Percy Jackson and the Olympians'}}},
        kind: 'video', durationSeconds: 2241.875, positionSeconds: 2241.875, playing: false, expanded: true, finished: true,
        controls: ['replay', 'next'], volume: 1, muted: false, rate: 1, policy: null,
      },
    };
    const binding: any = {
      runtime: {getSnapshot: () => snap, bufferedRanges: () => [], speedChoices: () => [1], canStepFrame: () => false},
      artwork: {foreground: () => undefined}, environment: defaultI18n, skips: {back: 10, forward: 30},
      reportError(e: unknown) { throw e; },
    };
    const rendered = tree(h.render(() => watchMod.WatchScreen({
      binding, snapshot: snap, expanded: true, onCollapse() {}, surfaceSlotRef: {current: null},
      surfaces: {available: [], render: () => null, end: withNext},
    })));
    const frames = all(rendered, 'PlayerChromeFrame');
    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.props.card?.type, 'PlayerEndCard', 'WatchScreen displays the episode Up Next / Finished end card on natural EOF');
    assert.equal(frames[0]!.props.card.props.card.upNext.title, 'I Become Supreme Lord of the Bathroom');
    h.dispose();
  } finally {
    globalThis.window = oldWindow;
  }
});

test('Wave 4 Web P1-5: converted-stream scrub coalescer debounces rapid timeline clicks into one trailing seek while direct streams seek immediately', () => {
  assert.equal(isConvertedStream({playback: {session: {converting: true}}} as any), true);
  assert.equal(isConvertedStream({playback: {}, session: {presentation: {route: 'converted'}}} as any), true);
  assert.equal(isConvertedStream({playback: {session: {converting: false}}, session: {presentation: {route: 'repackaged'}}} as any), false);

  const dispatched: number[] = [];
  let nextId = 1;
  const scheduled = new Map<number, {fn: () => void; ms: number}>();
  const coalescer = createConvertedScrubCoalescer<number>(
    seconds => dispatched.push(seconds),
    CONVERTED_SCRUB_DEBOUNCE_MS,
    {
      setTimer: (fn, ms) => { const id = nextId++; scheduled.set(id, {fn, ms}); return id; },
      clearTimer: id => { scheduled.delete(id as number); },
    },
  );

  // 6 rapid consecutive scrub clicks on a converted stream coalesce into 1 trailing seek.
  for (const seconds of [120, 240, 360, 480, 600, 720]) {
    coalescer.schedule(seconds, true);
  }
  assert.deepEqual(dispatched, [], 'nothing dispatched before trailing debounce elapses');
  assert.equal(scheduled.size, 1, 'only one pending trailing timer remains');
  const [[onlyId, only]] = [...scheduled.entries()];
  assert.equal(only!.ms, CONVERTED_SCRUB_DEBOUNCE_MS);
  scheduled.delete(onlyId);
  only!.fn();
  assert.deepEqual(dispatched, [720], 'only the final scrub target is dispatched');

  // Direct / repackaged streams dispatch immediately with no timer delay.
  coalescer.schedule(90, false);
  assert.deepEqual(dispatched, [720, 90]);
  assert.equal(scheduled.size, 0);

  // Cancel drops a pending converted scrub cleanly.
  coalescer.schedule(500, true);
  coalescer.cancel();
  assert.equal(scheduled.size, 0);
  assert.deepEqual(dispatched, [720, 90]);
});
