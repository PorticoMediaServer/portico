import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PlaybackService} from '@core/index.ts';
import type {PlayerEvent, PlayerObservation, PlayerSource} from '@core/playback-v1/port.ts';
import {WebPlayback, type PlaybackMediaPort} from '../src/platform/playback/web-playback.ts';
import {setSleepTimer, clearSleepTimer, speedChoices, setSpeed, type ListeningRuntimeHost} from '../src/platform/playback/runtime-listening.ts';
import type {WebPlayerNotice} from '../src/platform/playback/web-media-player.ts';
import {AUDIOBOOK_SPEED_STEPS, playbackFence, queueScope} from '../../packages/player-core/src/index.ts';

function fakePort() {
  const events = new Set<(e: PlayerEvent) => void>();
  const notices = new Set<(n: WebPlayerNotice) => void>();
  let loadedGen = 0;
  let buffered = true;
  let suspendCount = 0;
  let resumeCount = 0;
  const port: PlaybackMediaPort & {
    setBuffered(v: boolean): void;
    emitNotice(n: WebPlayerNotice): void;
    emitEvent(e: PlayerEvent): void;
    counts(): {suspend: number; resume: number};
  } = {
    load(source: PlayerSource) { loadedGen = source.generation; },
    play() {},
    pause() {},
    seek() {},
    setRate() {},
    selectSidecarSubtitle() {},
    observe(): PlayerObservation { return {generation: loadedGen, state: 'playing', positionMs: 12_000, rate: 1}; },
    onEvent(fn) { events.add(fn); return () => events.delete(fn); },
    onNotice(fn) { notices.add(fn); return () => notices.delete(fn); },
    get loaded() { return loadedGen; },
    get settling() { return false; },
    hasBufferedMedia() { return buffered; },
    unload() { loadedGen = 0; },
    suspend() { suspendCount++; },
    resume() { resumeCount++; },
    dispose() { events.clear(); notices.clear(); },
    setBuffered(v: boolean) { buffered = v; },
    emitNotice(n: WebPlayerNotice) { for (const fn of [...notices]) fn(n); },
    emitEvent(e: PlayerEvent) { for (const fn of [...events]) fn(e); },
    counts() { return {suspend: suspendCount, resume: resumeCount}; },
  };
  return port;
}

const sampleSession = {
  id: 'sess-1', kind: 'vod', role: 'local', itemId: 'item-1', versionId: 'ver-1',
  presentation: {generation: 1, mode: 'direct', media: {url: '/v1/media/item-1'}, decision: {}, subtitles: []},
  timeline: {positionMs: 0, state: 'playing'},
  lease: {heartbeatIntervalMs: 30_000, expiresAt: new Date(Date.now() + 60_000).toISOString()},
};

test('P2-13: WebPlayback rides out transient same-origin route blips on buffered media, but suspends on origin change or starvation', async () => {
  let route: {phase: string; origin?: string | null} = {phase: 'ready', origin: 'https://a.example'};
  const routeListeners = new Set<() => void>();
  const port = fakePort();
  const web = new WebPlayback({
    http: {send: async () => ({status: 200, json: sampleSession, headers: new Headers()})} as never,
    mediaUrl: path => path,
    getRouteSnapshot: () => route,
    subscribeRoute: fn => { routeListeners.add(fn); return () => routeListeners.delete(fn); },
    createPlayer: () => port,
  });
  const service = new PlaybackService(web.transport, {startupTimeoutMs: 5000, seekTimeoutMs: 5000});
  web.bind(service);
  web.mount({} as never);
  const adopted = web.transport.adopt(sampleSession as never, 120);
  await service.adoptQueueSession('item-1', adopted, service.getSnapshot().intentId);
  assert.equal(port.loaded, 1);
  const notifyRoute = () => { for (const fn of [...routeListeners]) fn(); };

  // Transient blip while buffered: does NOT suspend.
  route = {phase: 'probing', origin: 'https://a.example'};
  notifyRoute();
  assert.deepEqual(port.counts(), {suspend: 0, resume: 0});

  // Same origin comes back ready: seamless, zero suspend/resume teardowns.
  route = {phase: 'ready', origin: 'https://a.example'};
  notifyRoute();
  assert.deepEqual(port.counts(), {suspend: 0, resume: 0});

  // Second blip where server actually switches origin: suspends and resumes cleanly on new origin.
  route = {phase: 'probing', origin: 'https://a.example'};
  notifyRoute();
  assert.deepEqual(port.counts(), {suspend: 0, resume: 0});
  route = {phase: 'ready', origin: 'https://b.example'};
  notifyRoute();
  assert.deepEqual(port.counts(), {suspend: 1, resume: 1});

  // Third blip where buffer starves while verifying: suspends immediately, then resumes when ready.
  route = {phase: 'offline', origin: 'https://b.example'};
  notifyRoute();
  assert.deepEqual(port.counts(), {suspend: 1, resume: 1});
  port.emitNotice({type: 'starved', active: true});
  assert.deepEqual(port.counts(), {suspend: 2, resume: 1});
  route = {phase: 'ready', origin: 'https://b.example'};
  notifyRoute();
  assert.deepEqual(port.counts(), {suspend: 2, resume: 2});

  web.dispose();
  service.leave();
});

test('P2-14: audiobook speed choices expose 0.1x steps and sleep timer fades volume before pausing and restores it', async () => {
  let now = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, {at: number; fn: () => void}>();
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = target;
  };
  let volume = 0.8;
  const volumeHistory: number[] = [];
  let pausedCount = 0;
  let lastRate = 1;
  const scope = queueScope({serverId: 'srv', authority: 'local', accountId: 'acc', profileId: 'prof', controllerId: 'c1', controllerEpoch: 'e1', commandLaneId: 'l1'});
  const fence = playbackFence({kind: 'queue', playback: {scope, run: 1}, itemId: 'book-1', sourceId: 'src-1', sessionId: 's1', generation: 1, entryId: 'e1'});
  const stack: any = {
    subject: {kind: 'audiobook', item: {id: 'book-1', kind: 'audiobook_file', title: 'Book', durationSeconds: 3600}},
    queue: {listening: {getSnapshot: () => ({timer: null}), clearTimer() {}}},
    service: {pause() { pausedCount++; }, setPlaybackRate(r: number) { lastRate = r; }},
    web: {setRate(r: number) { lastRate = r; }},
  };
  const choices = new Map<string, number>();
  const host: ListeningRuntimeHost = {
    stack: () => stack,
    source: () => ({} as never),
    env: () => ({timers: {now: () => now}} as never),
    dock: () => ({} as never),
    choices: () => ({set: (_k: string, _p: unknown, v: number) => choices.set('speed', v)} as never),
    life: () => new AbortController(),
    group: () => undefined,
    snapshot: () => ({fence} as never),
    current: () => true,
    matches: () => true,
    require: () => stack,
    offered: () => stack,
    playbackRun: () => 1,
    subscribe: () => () => {},
    queueList: () => undefined,
    seek: async () => {},
    retainMediaStart: () => () => {},
    setTimer: (fn, ms) => { const id = nextTimerId++; timers.set(id, {at: now + ms, fn}); return id; },
    clearTimer: id => { timers.delete(id as number); },
    volume: () => volume,
    setVolume: v => { volume = v; volumeHistory.push(v); },
    sync: () => {},
  };

  assert.deepEqual(speedChoices(host, fence), AUDIOBOOK_SPEED_STEPS);
  setSpeed(host, fence, 1.1);
  assert.equal(lastRate, 1.1);
  setSpeed(host, fence, 1.25);
  assert.equal(lastRate, 1.25);

  await setSleepTimer(host, fence, 15);
  // Before the last 10 seconds, volume is untouched.
  advance(15 * 60_000 - 11_000);
  assert.equal(volume, 0.8);
  assert.equal(pausedCount, 0);

  // During the final 10 seconds, volume steps downward smoothly.
  advance(6_000);
  assert.ok(volume < 0.8 && volume > 0, `expected faded volume, got ${volume}`);
  assert.equal(pausedCount, 0);

  // At 15 minutes, playback pauses and original volume is restored.
  advance(5_000);
  assert.equal(pausedCount, 1);
  assert.equal(volume, 0.8);

  // Cancelling mid-fade also restores original volume.
  await setSleepTimer(host, fence, 15);
  advance(15 * 60_000 - 4_000);
  assert.ok(volume < 0.8);
  clearSleepTimer(host, stack);
  assert.equal(volume, 0.8);
  assert.ok(volumeHistory.length > 5);
});

test('P1-10: web capability profile honestly reports embeddedAudioTracks: false', () => {
  const source = readFileSync(new URL('../src/platform/playback/client-profile.ts', import.meta.url), 'utf8');
  assert.match(source, /embeddedAudioTracks:\s*false/);
});
