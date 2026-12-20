import test from 'node:test';
import assert from 'node:assert/strict';
import {PlaybackService} from '@core/playback-service.ts';
import type {V1Http, V1Request} from '@core/playback-v1/http.ts';
import type {PlayerEvent, PlayerObservation, PlayerSource} from '@core/playback-v1/port.ts';
import {WebPlayback} from '../src/platform/playback/web-playback.ts';

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };

function fakePort() {
  let source: PlayerSource | undefined;
  let reading: PlayerObservation = {generation: 0, state: 'idle', positionMs: 0, rate: 1};
  const listeners = new Set<(e: PlayerEvent) => void>();
  return {
    settling: false,
    audioProcessing: undefined,
    load(s: PlayerSource) { source = s; reading = {generation: s.generation, state: 'loading', positionMs: s.startPositionMs, rate: 1}; },
    play() {}, pause() {}, seek() {}, setRate() {}, selectSidecarSubtitle() {},
    observe: () => reading,
    onEvent(fn: (e: PlayerEvent) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onNotice: () => () => {},
    dispose() { listeners.clear(); },
    attach() {}, hold() {}, unload() {}, setVolume() {}, setMuted() {},
    setPictureInPicture() {}, setReceiver() {},
    emitEvent(e: PlayerEvent) { reading = e.observation; for (const l of [...listeners]) l(e); },
    get source() { return source; },
  };
}

const sessionPayload = (generation: number) => ({
  id: 's-web-1', kind: 'vod', state: 'playing', itemId: 'movie-1', versionId: 'v1',
  lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
  presentation: {
    generation, mode: 'stream', url: `/v1/media/grant-s-web-1/${generation}/master.m3u8`,
    startPositionMs: 0, engine: 'native', route: 'converted', quality: {mode: 'original'},
    subtitles: [], decision: {},
  },
});

test('PR-S3 WebPlayback: HTTP 410 stream_replaced refreshes active session instead of emitting decode_error', async () => {
  let serverGen = 1;
  const requests: V1Request[] = [];
  const http: V1Http = {
    send: async req => {
      requests.push(req);
      if (req.method === 'POST' && req.path === '/v1/playback/sessions') return {status: 201, headers: {}, body: sessionPayload(1)};
      if (req.method === 'GET' && req.path === '/v1/playback/sessions/s-web-1') return {status: 200, headers: {}, body: sessionPayload(serverGen)};
      if (req.method === 'GET' && req.path.includes('/playback-options')) return {status: 200, headers: {}, body: {itemId: 'movie-1', kind: 'movie', versions: [{id: 'v1', durationMs: 120_000, parts: [], video: [], audio: [], subtitles: []}], chapters: [], markers: [], qualities: []}};
      if (req.method === 'DELETE') return {status: 204, headers: {}};
      return {status: 200, headers: {}, body: {reportEveryMs: 10_000, generation: serverGen}};
    },
  };
  const port = fakePort();
  const web = new WebPlayback({
    http,
    mediaUrl: path => path,
    timers: {setTimer: () => 0, clearTimer: () => {}},
    createPlayer: () => port as never,
  });
  const service = new PlaybackService(web.transport, () => 'req-1');
  const unbind = web.bind(service);
  web.mount({} as never);
  try {
    await service.play('movie-1');
    await settle();
    assert.equal(service.getSnapshot().session?.generation, 1);

    // Server moved to generation 2; old media fetch returns HTTP 410 stream_replaced.
    serverGen = 2;
    port.emitEvent({type: 'error', code: 'stream_gone', detail: 'HTTP 410 stream_replaced', observation: {generation: 1, state: 'error', positionMs: 0, rate: 1}});
    await settle();

    assert.equal(requests.filter(r => r.method === 'PATCH').length, 0, '410 stream_replaced must NOT send failure PATCH');
    assert.equal(requests.filter(r => r.method === 'GET' && r.path === '/v1/playback/sessions/s-web-1').length, 1, 'refreshed active session via GET');
    assert.equal(service.getSnapshot().session?.generation, 2, 'adopted newer generation seamlessly');
    assert.notEqual(service.getSnapshot().phase, 'error');
  } finally {
    unbind();
    service.leave();
    web.dispose();
  }
});

test('PR-S3 review P1-5: HTTP 410 stream_replaced falls back to error instead of hanging if session refresh fails offline', async () => {
  const http: V1Http = {
    send: async req => {
      if (req.method === 'POST' && req.path === '/v1/playback/sessions') return {status: 201, headers: {}, body: sessionPayload(1)};
      if (req.method === 'GET' && req.path === '/v1/playback/sessions/s-web-1') throw new Error('offline');
      if (req.method === 'GET' && req.path.includes('/playback-options')) return {status: 200, headers: {}, body: {itemId: 'movie-1', kind: 'movie', versions: [{id: 'v1', durationMs: 120_000, parts: [], video: [], audio: [], subtitles: []}], chapters: [], markers: [], qualities: []}};
      if (req.method === 'DELETE') return {status: 204, headers: {}};
      return {status: 200, headers: {}, body: {reportEveryMs: 10_000, generation: 1}};
    },
  };
  const port = fakePort();
  const web = new WebPlayback({
    http,
    mediaUrl: path => path,
    timers: {setTimer: () => 0, clearTimer: () => {}},
    createPlayer: () => port as never,
  });
  const service = new PlaybackService(web.transport, () => 'req-1');
  const unbind = web.bind(service);
  web.mount({} as never);
  try {
    await service.play('movie-1');
    await settle();
    port.emitEvent({type: 'error', code: 'stream_gone', detail: 'HTTP 410 stream_replaced', observation: {generation: 1, state: 'error', positionMs: 0, rate: 1}});
    await settle();
    assert.equal(service.getSnapshot().phase, 'error', 'offline refresh failure must surface error, never stall silently');
  } finally {
    unbind();
    service.leave();
    web.dispose();
  }
});

test('PR-S3 WebPlayback: premature ended at 0s escalates with generation instead of marking finished', async () => {
  const patches: unknown[] = [];
  const http: V1Http = {
    send: async req => {
      if (req.method === 'POST' && req.path === '/v1/playback/sessions') return {status: 201, headers: {}, body: sessionPayload(1)};
      if (req.method === 'PATCH' && req.path === '/v1/playback/sessions/s-web-1') {
        patches.push(req.body);
        return {status: 200, headers: {}, body: sessionPayload(2)};
      }
      if (req.method === 'GET' && req.path.includes('/playback-options')) return {status: 200, headers: {}, body: {itemId: 'movie-1', kind: 'movie', versions: [{id: 'v1', durationMs: 3_600_000, parts: [], video: [], audio: [], subtitles: []}], chapters: [], markers: [], qualities: []}};
      if (req.method === 'DELETE') return {status: 204, headers: {}};
      return {status: 200, headers: {}, body: {reportEveryMs: 10_000, generation: 1}};
    },
  };
  const port = fakePort();
  const web = new WebPlayback({
    http,
    mediaUrl: path => path,
    timers: {setTimer: () => 0, clearTimer: () => {}},
    createPlayer: () => port as never,
  });
  const service = new PlaybackService(web.transport, () => 'req-1');
  const unbind = web.bind(service);
  web.mount({} as never);
  try {
    await service.play('movie-1');
    await settle();
    assert.equal(service.getSnapshot().duration, 3600);

    // Media element fires premature ended at 0s with zero playback.
    port.emitEvent({type: 'state', observation: {generation: 1, state: 'ended', positionMs: 0, rate: 1}});
    await settle();

    assert.equal(patches.length, 1);
    assert.deepEqual((patches[0] as {failure?: unknown}).failure, {code: 'source_not_supported', detail: 'premature_eof', generation: 1});
    assert.notEqual(service.getSnapshot().phase, 'ended');
    assert.equal(service.getSnapshot().session?.generation, 2);
  } finally {
    unbind();
    service.leave();
    web.dispose();
  }
});

test('PR-S3 review P1-5: HTTP 410 stream_replaced falls back to error instead of hanging if session refresh returns unchanged generation', async () => {
  const http: V1Http = {
    send: async req => {
      if (req.method === 'POST' && req.path === '/v1/playback/sessions') return {status: 201, headers: {}, body: sessionPayload(1)};
      if (req.method === 'GET' && req.path === '/v1/playback/sessions/s-web-1') return {status: 200, headers: {}, body: sessionPayload(1)};
      if (req.method === 'GET' && req.path.includes('/playback-options')) return {status: 200, headers: {}, body: {itemId: 'movie-1', kind: 'movie', versions: [{id: 'v1', durationMs: 120_000, parts: [], video: [], audio: [], subtitles: []}], chapters: [], markers: [], qualities: []}};
      if (req.method === 'DELETE') return {status: 204, headers: {}};
      return {status: 200, headers: {}, body: {reportEveryMs: 10_000, generation: 1}};
    },
  };
  const port = fakePort();
  const web = new WebPlayback({
    http,
    mediaUrl: path => path,
    timers: {setTimer: () => 0, clearTimer: () => {}},
    createPlayer: () => port as never,
  });
  const service = new PlaybackService(web.transport, () => 'req-1');
  const unbind = web.bind(service);
  web.mount({} as never);
  try {
    await service.play('movie-1');
    await settle();
    port.emitEvent({type: 'error', code: 'stream_gone', detail: 'HTTP 410 stream_replaced', observation: {generation: 1, state: 'error', positionMs: 0, rate: 1}});
    await settle();
    assert.equal(service.getSnapshot().phase, 'error', 'unchanged generation refresh must surface error, never stall silently');
  } finally {
    unbind();
    service.leave();
    web.dispose();
  }
});
