import test from 'node:test';
import assert from 'node:assert/strict';
import {QueryObserver} from '@tanstack/query-core';
import {FreshnessHub, dependsOn} from '../src/freshness-hub.ts';
import {createViewerQueries} from '../src/query/viewer-queries.ts';
import {PlaybackService, type PlaybackApi, type PlaybackSession} from '../src/playback-service.ts';
import {artworkRenditionFor} from '../src/artwork/renditions.ts';

test('Wave B P0-2: ViewerQueries.setPaused pauses background SSE revalidation while covered and resumes cleanly', async () => {
  let now = 0, nextId = 1;
  const timers = new Map<number, {at: number; fn: () => void}>();
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (let spins = 0; spins < 1000; spins++) {
      let due: [number, {at: number; fn: () => void}] | undefined;
      for (const entry of timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
      if (!due) break;
      timers.delete(due[0]); now = due[1].at; due[1].fn();
      await flush();
    }
    now = end;
    await flush();
  };
  const hub = new FreshnessHub({
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, {at: now + Math.max(0, ms), fn}); return id; },
    clearTimer: id => { timers.delete(id as number); },
    now: () => now,
    random: () => 0,
    contentEveryMs: 0,
    settleMs: 0,
  });
  hub.setActive(true);
  let reads = 0;
  let keptReads = 0;
  const queries = createViewerQueries({
    scope: {serverId: 'srv-1', viewerId: 'viewer-1'},
    hub,
    api: {
      async request<T>() {
        reads++;
        return {reads} as T;
      },
    },
  });
  try {
    const dep = dependsOn.progress('lib-1');
    const observer = new QueryObserver(queries.client, {
      queryKey: ['title', 'movie-1'],
      queryFn: () => queries.api.request('/v1/items/movie-1'),
      meta: {dependencies: [dep]},
    });
    const unsub = observer.subscribe(() => {});
    const kept = queries.keepCurrent({
      dependencies: [dep],
      revalidate: async () => {keptReads++;},
    });
    kept.setOpen(true);
    await advance(500);
    const initialReads = reads;
    assert.equal(initialReads, 1);

    queries.setPaused(true);
    hub.note(dep);
    await advance(5_000);
    assert.equal(reads, initialReads, 'paused ViewerQueries ignores SSE invalidations while covered by Watch');
    assert.equal(keptReads, 0, 'paused ViewerQueries keeps keepCurrent documents closed while covered');

    queries.setPaused(false);
    await advance(5_000);
    assert.equal(reads, initialReads + 1, 'unpausing resumes and refreshes stale active queries once');
    assert.equal(keptReads, 1, 'unpausing restores open state on keepCurrent documents');
    unsub();
    kept.dispose();
  } finally {
    queries.dispose();
    hub.dispose();
  }
});

test('Wave B P0-6: PlaybackService splits high-frequency position ticks from structural notifications', async () => {
  const session: PlaybackSession = {
    id: 'sess-1',
    streamUrl: 'https://portico.test/v1/stream/sess-1',
    protocol: 'v1',
    mode: 'direct',
    generation: 1,
    duration: 3600,
    resumeSeconds: 10,
  };
  const api: PlaybackApi = {
    createPlayback: async () => session,
    progressPlayback: async () => {},
    stopPlayback: async () => {},
  };
  const service = new PlaybackService(api, () => 'req-1', {deferRecovery: true});
  let structuralCalls = 0;
  let timeCalls = 0;
  service.subscribeStructural(() => {structuralCalls++;});
  service.subscribeTime(() => {timeCalls++;});

  await service.play('item-1');
  const started = service.getSnapshot();
  service.ready(started.intentId);
  if (started.pendingSeek) {
    service.seekApplied(started.intentId, started.pendingSeek.revision, 10, 'playing');
  }
  structuralCalls = 0;
  timeCalls = 0;

  service.fact(started.intentId, 11.5, 'playing');
  service.fact(started.intentId, 12.0, 'playing');
  service.fact(started.intentId, 12.5, 'playing');
  assert.equal(structuralCalls, 0, 'steady position ticks do not wake structural subscribers');
  assert.equal(timeCalls, 3, 'steady position ticks still reach time subscribers');
  assert.equal(service.getPositionSeconds(), 12.5);

  service.pause();
  assert.equal(structuralCalls, 1, 'structural state transitions wake structural subscribers');
  service.leave();
});

test('Wave C P1-5: artworkRenditionFor parses slot descriptors in a single pass', () => {
  const url = '/v1/items/abc/art/poster?v=42&sd=500x750.12000.0123456789abcdef&ld=1200x1800.48000.fedcba9876543210';
  const small = artworkRenditionFor(url, {width: 200, height: 300, dpr: 2});
  assert.equal(small.slot, 'small');
  assert.equal(small.width, 500);
  assert.equal(small.url, '/v1/items/abc/art/poster?r=0123456789abcdef&size=small&v=42');

  const large = artworkRenditionFor(url, {width: 600, height: 900, dpr: 2});
  assert.equal(large.slot, 'large');
  assert.equal(large.width, 1200);
  assert.equal(large.url, '/v1/items/abc/art/poster?r=fedcba9876543210&size=large&v=42');
});
