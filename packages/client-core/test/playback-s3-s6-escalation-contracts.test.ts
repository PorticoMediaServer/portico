import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PlaybackService,
  classifyEngineFailure, isPlaybackTakeover,
  isPrematureEnded,
  type PlaybackApi,
  type PlaybackSession,
} from '../src/index.ts';
import {
  PlaybackApiError,
  type V1Http,
  type V1Request,
  type V1Response,
} from '../src/playback-v1/http.ts';
import {PlaybackSessionController, SessionsClient} from '../src/playback-v1/sessions.ts';
import {ProgressReporter} from '../src/playback-v1/progress.ts';
import {V1ChannelControl} from '../src/playback-v1/channel-control.ts';
import {V1QueuePlayer} from '../src/playback-v1/v1-queue-player.ts';
import {defaultSelection} from '../src/playback-v1/options.ts';
import {qualityLadder} from '../src/playback-v1/quality.ts';
import {parseOptions, parseSession, parseSessionEnd, type Session} from '../src/playback-v1/types.ts';
import {FakePlaybackServer, fakeHttp} from '../src/playback-v1/testing/fake-server.ts';
import {playerFailureCommand} from '../src/player-failure-command.ts';
import type {MediaPlayer, PlayerEvent, PlayerObservation, PlayerSource} from '../src/playback-v1/port.ts';
import {createControllerTransport} from './helpers/v1-controller-transport.ts';

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };

function makeTimers(startNow = 100_000) {
  let now = startNow;
  let seq = 0;
  const jobs = new Map<number, {at: number; fn: () => void}>();
  return {
    now: () => now,
    advanceBy(ms: number) { now += ms; },
    async runTimers(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...jobs.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        jobs.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await settle();
      }
      now = end;
      await settle();
    },
    pending: () => jobs.size,
    timers: {
      now: () => now,
      setTimer: (fn: () => void, ms: number) => { const id = ++seq; jobs.set(id, {at: now + ms, fn}); return id; },
      clearTimer: (id: unknown) => { jobs.delete(id as number); },
    },
  };
}

function makeStubPlayer() {
  let source: PlayerSource | undefined;
  let reading: PlayerObservation = {generation: 0, state: 'idle', positionMs: 0, rate: 1};
  let pauses = 0;
  const listeners = new Set<(e: PlayerEvent) => void>();
  const player: MediaPlayer = {
    load(s) { source = s; reading = {generation: s.generation, state: 'loading', positionMs: 0, rate: 1}; },
    play() {},
    pause() { pauses++; },
    seek() {},
    setRate() {},
    selectSidecarSubtitle() {},
    observe: () => reading,
    onEvent(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    dispose() { listeners.clear(); },
  };
  return {
    player,
    get source() { return source; },
    get pauses() { return pauses; },
    emit(e: PlayerEvent) { reading = e.observation; for (const l of [...listeners]) l(e); },
  };
}

// ── 1. Unified Failure Classifier & Premature-Ended Guard ────────────────

test('classifyEngineFailure maps all canonical codes, audio/manifest flags, HTTP precedence, and 410 stream_replaced', () => {
  const none = {network: false, streamReplaced: false, takenOver: false, gone: false, engine: null};
  assert.deepEqual(classifyEngineFailure({httpStatus: 410, httpCode: 'stream_replaced', engineCode: 'decode_error'}), {...none, streamReplaced: true});
  assert.deepEqual(classifyEngineFailure({httpStatus: 410, detail: 'HTTP 410 stream_replaced'}), {...none, streamReplaced: true});
  assert.deepEqual(classifyEngineFailure({httpStatus: 410, detail: 'HTTP 410'}), {...none, gone: true});
  assert.deepEqual(classifyEngineFailure({httpStatus: 410, httpCode: 'session_ended'}), {...none, gone: true});
  assert.deepEqual(classifyEngineFailure({httpStatus: 503, engineCode: 'decode_error'}), {...none, network: true});
  assert.deepEqual(classifyEngineFailure({httpStatus: 404, engineCode: 'decode_error'}), {...none, gone: true});
  assert.deepEqual(classifyEngineFailure({audioOnlyFailure: true}), {...none, engine: 'audio_decode_error'});
  assert.deepEqual(classifyEngineFailure({manifestError: true}), {...none, engine: 'manifest_incompatible'});
  for (const code of ['decode_error', 'audio_decode_error', 'source_not_supported', 'manifest_incompatible', 'stalled_without_data', 'engine_error'] as const) {
    assert.equal(classifyEngineFailure({engineCode: code}).engine, code);
  }
  assert.equal(classifyEngineFailure({engineCode: 'engine_error', allowGenericEngineCode: false}).engine, null);
  assert.equal(classifyEngineFailure({hasPlayed: false, uncertain: false}).engine, 'source_not_supported');
  assert.equal(classifyEngineFailure({hasPlayed: false, uncertain: false, startupFallbackCode: 'engine_error'}).engine, 'engine_error');
  assert.equal(classifyEngineFailure({hasPlayed: false, uncertain: true}).engine, null);
});

test('a session other playback took over is final, whatever its player reported while the media went away', () => {
  for (const endReason of ['replaced', 'stopped_elsewhere', 'transferred']) {
    assert.ok(isPlaybackTakeover(endReason));
    for (const seen of [{}, {httpStatus: 404}, {httpStatus: 503}, {networkError: true}, {engineCode: 'decode_error'}, {hasPlayed: false, uncertain: false}])
      assert.deepEqual(classifyEngineFailure({...seen, endReason}), {network: false, streamReplaced: false, takenOver: true, gone: true, engine: null}, 'never retried, and never held against the device');
  }
  for (const endReason of ['lease_expired', 'completed', 'terminated', undefined]) assert.equal(isPlaybackTakeover(endReason), false);
  for (const [httpStatus, gone] of [[401, true], [403, true], [404, true], [410, true], [408, false], [416, false], [429, false], [500, false], [503, false]] as const)
    assert.equal(classifyEngineFailure({httpStatus}).gone, gone, String(httpStatus));
});

test('isPrematureEnded catches 0s/near-0s EOF on items > 15s with no meaningful playback, sparing short clips and real finishes', () => {
  assert.equal(isPrematureEnded({positionMs: 0, durationMs: 60_000, hasPlayed: false}), true);
  assert.equal(isPrematureEnded({positionMs: 900, durationMs: 20_000, hasPlayed: false, playedMs: 400}), true);
  assert.equal(isPrematureEnded({positionMs: 0, durationMs: 12_000, hasPlayed: false}), false, 'short clips <= 15s are spared');
  assert.equal(isPrematureEnded({positionMs: 1500, durationMs: 60_000, hasPlayed: false}), false, 'position > 1s is spared');
  assert.equal(isPrematureEnded({positionMs: 0, durationMs: 60_000, hasPlayed: true}), false, 'already played is spared');
  assert.equal(isPrematureEnded({positionMs: 0, durationMs: 60_000, hasPlayed: false, playedMs: 1200}), false);
  assert.equal(isPrematureEnded({positionMs: 0, durationMs: 60_000, hasPlayed: false, pendingSeekMs: 55_000}), false);
});

// ── 2. Generation-Bound Failure Dispatch, Deduplication & Retries ────────

test('PlaybackService.engineFailed drops stale generation and deduplicates burst callbacks', async () => {
  let resolveFailure!: (v: {escalates: boolean; session: PlaybackSession}) => void;
  const reports: Array<{sessionId: string; code: string; generation?: number}> = [];
  const makeSession = (generation: number): PlaybackSession => ({
    id: 's1', generation, streamUrl: `/v1/media/s1/${generation}`, mode: 'direct', duration: 120, resumeSeconds: 0, protocol: 'v1',
  });
  const api: PlaybackApi = {
    createPlayback: async () => makeSession(1),
    stopPlayback: async () => {},
    progressPlayback: async () => {},
    reportPlayerFailure: (sessionId, code, _detail, _pos, generation) => {
      reports.push({sessionId, code, generation});
      return new Promise(resolve => { resolveFailure = resolve; });
    },
  };
  const service = new PlaybackService(api, () => 'req-1', {seekTimeoutMs: 5000});
  try {
    await service.play('movie-1');
    const snap = service.getSnapshot();
    service.ready(snap.intentId);
    service.seekApplied(snap.intentId, snap.pendingSeek!.revision, 0, 'playing');

    // Stale generation 0 is ignored completely.
    service.engineFailed(snap.intentId, 'decode_error', 'stale', 'Cannot play.', 0);
    assert.equal(reports.length, 0);

    // Three burst callbacks for generation 1 fire ONLY ONE PATCH.
    service.engineFailed(snap.intentId, 'decode_error', 'burst-1', 'Cannot play.', 1);
    service.engineFailed(snap.intentId, 'decode_error', 'burst-2', 'Cannot play.', 1);
    service.engineFailed(snap.intentId, 'decode_error', 'burst-3', 'Cannot play.', 1);
    assert.equal(reports.length, 1);
    assert.equal(reports[0]!.generation, 1);

    resolveFailure({escalates: true, session: makeSession(2)});
    await settle();
    assert.equal(service.getSnapshot().session?.generation, 2);

    // Late report for generation 1 after moving to generation 2 is dropped.
    service.engineFailed(service.getSnapshot().intentId, 'decode_error', 'late-gen1', 'Cannot play.', 1);
    assert.equal(reports.length, 1);
  } finally { service.leave(); }
});

test('playerFailureCommand retries transient PATCH errors up to 2 times with [400, 1200] backoff', async () => {
  const waits: number[] = [];
  let attempts = 0;
  const result = await playerFailureCommand(
    {
      current: () => 's1',
      change: async failure => {
        attempts++;
        assert.equal(failure.generation, 1);
        if (attempts === 1) throw new PlaybackApiError(503, 'conversion_capacity', 'same_request');
        if (attempts === 2) throw new TypeError('network down');
        return {id: 's1', presentation: {generation: 2}};
      },
      retain: s => s,
      changed: () => {},
      playback: s => `${s.id}@${s.presentation.generation}`,
      delay: async ms => { waits.push(ms); },
    },
    {sessionId: 's1', code: 'decode_error', detail: 'bad', positionSeconds: 15, generation: 1},
  );
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [400, 1200]);
  assert.deepEqual(result, {escalates: true, session: 's1@2'});
});

test('unchanged generation terminates cleanly without stuck recovering; 60s healthy play resets escalation budget', async () => {
  let now = 1_000;
  let currentGen = 1;
  let mode: 'advance' | 'unchanged' = 'advance';
  const reports: number[] = [];
  const makeSession = (generation: number): PlaybackSession => ({
    id: 's1', generation, streamUrl: `/v1/media/s1/${generation}`, mode: 'hls', duration: 600, resumeSeconds: 0, protocol: 'v1',
  });
  const api: PlaybackApi = {
    createPlayback: async () => makeSession(1),
    stopPlayback: async () => {},
    progressPlayback: async () => {},
    reportPlayerFailure: async (_id, _code, _detail, _pos, gen) => {
      reports.push(gen ?? 0);
      if (mode === 'unchanged') return {escalates: true, session: makeSession(currentGen)};
      currentGen++;
      return {escalates: true, session: makeSession(currentGen)};
    },
  };
  const service = new PlaybackService(api, () => 'req', {now: () => now, seekTimeoutMs: 5000});
  try {
    await service.play('movie-1');
    const s0 = service.getSnapshot();
    service.ready(s0.intentId);
    service.seekApplied(s0.intentId, s0.pendingSeek!.revision, 0, 'playing');

    // Escalate 5 times (budget 5 of 6).
    for (let i = 0; i < 5; i++) {
      const snap = service.getSnapshot();
      service.engineFailed(snap.intentId, 'decode_error', '', 'Failed.', snap.session!.generation);
      await settle();
      const next = service.getSnapshot();
      service.ready(next.intentId);
      if (next.pendingSeek) service.seekApplied(next.intentId, next.pendingSeek.revision, 0, 'playing');
    }
    assert.equal(reports.length, 5);

    // Play healthily for 60 seconds -> resets escalation budget to 0.
    const snapBeforeHealthy = service.getSnapshot();
    service.fact(snapBeforeHealthy.intentId, 2, 'playing');
    now += 61_000;
    service.fact(snapBeforeHealthy.intentId, 63, 'playing');

    // Should now allow 6 more escalations (would have hit cap after 1 without reset).
    for (let i = 0; i < 3; i++) {
      const snap = service.getSnapshot();
      service.engineFailed(snap.intentId, 'decode_error', '', 'Failed.', snap.session!.generation);
      await settle();
      const next = service.getSnapshot();
      assert.notEqual(next.phase, 'error');
      service.ready(next.intentId);
      if (next.pendingSeek) service.seekApplied(next.intentId, next.pendingSeek.revision, 63, 'playing');
    }
    assert.equal(reports.length, 8);

    // Unchanged generation from server -> terminal fail(), never stuck recovering: true.
    mode = 'unchanged';
    const snap = service.getSnapshot();
    service.engineFailed(snap.intentId, 'decode_error', '', 'No other route.', snap.session!.generation);
    await settle();
    assert.equal(service.getSnapshot().phase, 'error');
    assert.equal(service.getSnapshot().recovering, undefined);
  } finally { service.leave(); }
});

test('startup stall timer escalates via stalled_without_data when route is healthy, fails directly when unhealthy', async () => {
  let healthy = true;
  const reports: Array<{code: string; detail: string}> = [];
  const makeSession = (generation: number): PlaybackSession => ({
    id: 's1', generation, streamUrl: `/v1/media/s1/${generation}`, mode: 'direct', duration: 120, resumeSeconds: 0, protocol: 'v1',
  });
  const api: PlaybackApi = {
    createPlayback: async () => makeSession(1),
    stopPlayback: async () => {},
    progressPlayback: async () => {},
    reportPlayerFailure: async (_id, code, detail) => {
      reports.push({code, detail});
      // Flip route unhealthy after the first escalation so the second startup timeout fails directly.
      healthy = false;
      return {escalates: true, session: makeSession(2)};
    },
  };
  const service = new PlaybackService(api, () => 'req', {startupTimeoutMs: 25, routeHealthy: () => healthy});
  try {
    await service.play('movie-1');
    await new Promise(r => setTimeout(r, 40));
    await settle();
    assert.deepEqual(reports, [{code: 'stalled_without_data', detail: 'startup_timeout'}]);
    assert.equal(service.getSnapshot().session?.generation, 2);

    // Route is now unhealthy -> second startup timeout fails directly without escalating.
    await new Promise(r => setTimeout(r, 40));
    await settle();
    assert.equal(reports.length, 1);
    assert.equal(service.getSnapshot().phase, 'error');
  } finally { service.leave(); }
});

test('premature ended at 0s on item > 15s escalates instead of marking finished', async () => {
  const reports: Array<{code: string; detail: string}> = [];
  const makeSession = (generation: number): PlaybackSession => ({
    id: 's1', generation, streamUrl: `/v1/media/s1/${generation}`, mode: 'direct', duration: 3600, resumeSeconds: 0, protocol: 'v1',
  });
  const api: PlaybackApi = {
    createPlayback: async () => makeSession(1),
    stopPlayback: async () => {},
    progressPlayback: async () => {},
    reportPlayerFailure: async (_id, code, detail) => {
      reports.push({code, detail});
      return {escalates: true, session: makeSession(2)};
    },
  };
  const service = new PlaybackService(api, () => 'req', {seekTimeoutMs: 5000});
  try {
    await service.play('movie-1');
    const snap = service.getSnapshot();
    service.ready(snap.intentId);
    // Engine fires ended at 0s with zero playback -> must escalate, NEVER phase: 'ended'.
    service.fact(snap.intentId, 0, 'ended');
    await settle();
    assert.deepEqual(reports, [{code: 'source_not_supported', detail: 'premature_eof'}]);
    assert.notEqual(service.getSnapshot().phase, 'ended');
    assert.equal(service.getSnapshot().session?.generation, 2);
  } finally { service.leave(); }
});

test('Live TV v1 channel escalates engine failure through V1ChannelControl.reportFailure', async () => {
  const patches: unknown[] = [];
  let generation = 1;
  const liveSession = (gen: number) => ({
    id: 'live-1', kind: 'live', state: 'playing',
    presentation: {generation: gen, mode: 'stream', route: gen === 1 ? 'repackaged' : 'converted', url: `/v1/media/live/${gen}/master.m3u8`, startPositionMs: 0},
    live: {oldestAt: new Date(Date.now() - 30_000).toISOString(), liveAt: new Date().toISOString()},
  });
  const http: V1Http = {
    send: async req => {
      if (req.method === 'POST' && req.path === '/v1/playback/sessions') return {status: 201, headers: {}, body: liveSession(1)};
      if (req.method === 'PATCH') {
        patches.push(req.body);
        generation++;
        return {status: 200, headers: {}, body: liveSession(generation)};
      }
      if (req.method === 'DELETE') return {status: 204, headers: {}};
      return {status: 200, headers: {}, body: {reportEveryMs: 10_000, generation}};
    },
  };
  const channels = new V1ChannelControl({http, pollMs: 60_000});
  const api: PlaybackApi = {
    createPlayback: async () => { throw new Error('unused'); },
    stopPlayback: async () => {},
    progressPlayback: async () => {},
  };
  const service = new PlaybackService(api, () => 'req', {channels});
  try {
    await service.playChannel({channelId: 'ch-1', kind: 'live-tv', name: 'News'});
    await settle();
    const before = service.getSnapshot();
    assert.equal(before.session?.protocol, 'v1');
    assert.equal(before.session?.generation, 1);

    service.engineFailed(before.intentId, 'decode_error', 'hevc_fail', 'Channel failed.', 1);
    await settle();
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0], {failure: {code: 'decode_error', detail: 'hevc_fail', generation: 1}});
    assert.equal(service.getSnapshot().session?.generation, 2);
    assert.equal(service.getSnapshot().session?.streamUrl, '/v1/media/live/2/master.m3u8');
    assert.equal(service.getSnapshot().recovering, undefined);
  } finally { service.leave(); }
});

// ── 3. Policy Refusals, Decision D3 & Controller Hardening ───────────────

test('403 account_unavailable on progress stops reporter, pauses player, surfaces reason with zero lease loop', async () => {
  const clock = makeTimers();
  const server = new FakePlaybackServer({now: clock.now, reportEveryMs: 10_000});
  const p = makeStubPlayer();
  let leaseExpiredCalls = 0;
  const endedReasons: Array<{reason: string; code?: string; message?: string}> = [];
  const ctl = new PlaybackSessionController({
    http: fakeHttp(server),
    player: p.player,
    timers: clock.timers,
    onLeaseExpired: () => { leaseExpiredCalls++; },
    onServerEnded: (_s, end) => { endedReasons.push(end); },
  });
  try {
    await ctl.start({itemId: 'movie-1'});
    p.emit({type: 'time', observation: {generation: 1, state: 'playing', positionMs: 5000, rate: 1}});
    server.setAccountUnavailable(true, 'This account is suspended.');
    await clock.runTimers(2500);
    assert.equal(leaseExpiredCalls, 0, 'must never trigger lease-expiry restart loop');
    assert.equal(p.pauses, 1);
    assert.equal(ctl.getSnapshot().phase, 'ended');
    assert.equal(endedReasons.length, 1);
    assert.equal(endedReasons[0]!.reason, 'account_unavailable');
    assert.equal(endedReasons[0]!.message, 'This account is suspended.');
    assert.equal(clock.pending(), 0, 'reporter stopped with no further timers');
  } finally { ctl.dispose(); }
});

test('ProgressReporter.failed() sends exactly one immediate error report and stops periodic repeats', async () => {
  const clock = makeTimers();
  const sent: Array<{state: string; positionMs: number}> = [];
  const reporter = new ProgressReporter({
    everyMs: 10_000,
    ...clock.timers,
    send: async report => { sent.push({state: report.state, positionMs: report.positionMs}); return {reportEveryMs: 10_000, generation: 1}; },
  });
  reporter.setGeneration(1);
  reporter.observe({generation: 1, state: 'playing', positionMs: 12_000, rate: 1}, 'time');
  reporter.failed(1);
  await settle();
  assert.deepEqual(sent, [{state: 'error', positionMs: 12_000}]);
  assert.equal(reporter.snapshot().stopped, true);
  await clock.runTimers(60_000);
  assert.equal(sent.length, 1, 'no periodic error repeats scheduled');
});

test('Decision D3: terminal PlaybackService.fail() immediately stops server session once without duplicating on leave()', async () => {
  const stops: string[] = [];
  const api: PlaybackApi = {
    createPlayback: async () => ({id: 's-d3', generation: 1, streamUrl: '/v1/media/s-d3', mode: 'direct', duration: 120, resumeSeconds: 30, protocol: 'v1'}),
    stopPlayback: async id => { stops.push(id); },
    progressPlayback: async () => {},
  };
  const service = new PlaybackService(api, () => 'req');
  try {
    await service.play('movie-1');
    const snap = service.getSnapshot();
    service.fail(snap.intentId, 'Fatal playback error.');
    await settle();
    assert.deepEqual(stops, ['s-d3'], 'server session released immediately on terminal fail()');
    service.leave();
    await settle();
    assert.deepEqual(stops, ['s-d3'], 'leave() does not double-stop already released session');
  } finally { service.leave(); }
});

test('unheard stop omits positionMs, sticky error clears, reporter survives in-flight start, 404+offline lapses, 404/410 failure does not race onLeaseExpired', async () => {
  // Unheard stop omits positionMs; replan falls back to startPositionMs (600_000), never 0.
  const sentRequests: V1Request[] = [];
  const clock = makeTimers();
  const baseSession = {
    id: 's-p2', kind: 'vod', state: 'playing', itemId: 'movie-1', versionId: 'v1',
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 1, mode: 'stream', url: '/v1/media/grant-s-p2/1/master.m3u8', startPositionMs: 600_000, engine: 'native', route: 'converted', quality: {mode: 'original'}, subtitles: [], decision: {}},
  };
  let patchOutcome: 'fail' | 'ok' | 'stream_replaced' | 'gone' = 'fail';
  let getOutcome: 'ok' | 'offline' | 'gen2' = 'ok';
  const http: V1Http = {
    send: async req => {
      sentRequests.push(req);
      if (req.method === 'POST') return {status: 201, headers: {}, body: baseSession};
      if (req.method === 'PATCH') {
        if (patchOutcome === 'fail') return {status: 422, headers: {}, body: {error: {code: 'bad_choice', retry: false}}};
        if (patchOutcome === 'stream_replaced') return {status: 410, headers: {}, body: {error: {code: 'stream_replaced', retry: false}}};
        if (patchOutcome === 'gone') return {status: 404, headers: {}, body: {error: {code: 'session_not_found', retry: false}}};
        return {status: 200, headers: {}, body: {...baseSession, presentation: {...baseSession.presentation, generation: 2}}};
      }
      if (req.method === 'GET') {
        if (getOutcome === 'offline') throw new TypeError('network down');
        if (getOutcome === 'gen2') return {status: 200, headers: {}, body: {...baseSession, presentation: {...baseSession.presentation, generation: 2}}};
        return {status: 200, headers: {}, body: baseSession};
      }
      if (req.method === 'PUT') return {status: 404, headers: {}, body: {error: {code: 'session_not_found', retry: false}}};
      return {status: 204, headers: {}};
    },
  };
  const p = makeStubPlayer();
  let leaseExpiredAt: number | undefined;
  const ctl = new PlaybackSessionController({
    http, player: p.player, timers: clock.timers,
    onLeaseExpired: (_s, pos) => { leaseExpiredAt = pos; },
  });
  try {
    await ctl.start({itemId: 'movie-1'});
    // Stop immediately without hearing playback -> DELETE omits positionMs!
    await ctl.stop();
    const del = sentRequests.find(r => r.method === 'DELETE');
    assert.ok(del);
    assert.equal(del!.body, undefined, 'unheard stop must omit positionMs');

    // Start again: test (sticky error cleared on next successful change) and (replan carries 600_000, not 0).
    await ctl.start({itemId: 'movie-1'});
    await assert.rejects(() => ctl.setAudio('a2'));
    assert.ok(ctl.getSnapshot().error, 'failed change sets error');
    patchOutcome = 'ok';
    await ctl.setAudio('a3');
    assert.equal(ctl.getSnapshot().error, undefined, 'successful change clears sticky error');
    const lastPatch = sentRequests.filter(r => r.method === 'PATCH').at(-1)!;
    assert.equal((lastPatch.body as {positionMs?: number}).positionMs, 600_000, 'replan falls back to startPositionMs, not 0');

    // Stale failure generation (1 while active is 2) is dropped by controller.change() without sending PATCH.
    const patchCountBeforeStale = sentRequests.filter(r => r.method === 'PATCH').length;
    assert.equal(await ctl.change({failure: {code: 'decode_error', generation: 1}}), undefined);
    assert.equal(sentRequests.filter(r => r.method === 'PATCH').length, patchCountBeforeStale);

    // 410 stream_replaced on change() triggers GET sessionUpdated refresh!
    patchOutcome = 'stream_replaced';
    getOutcome = 'gen2';
    const getsBefore = sentRequests.filter(r => r.method === 'GET').length;
    await ctl.change({audio: {trackId: 'a4'}});
    await settle();
    assert.equal(sentRequests.filter(r => r.method === 'GET').length, getsBefore + 1);

    // Progress 404 followed by network failure on GET triggers onLeaseExpired (at startPositionMs 600_000), NOT silent stopped.
    getOutcome = 'offline';
    p.emit({type: 'time', observation: {generation: 2, state: 'playing', positionMs: 605_000, rate: 1}});
    await clock.runTimers(2500);
    assert.equal(leaseExpiredAt, 605_000, 'network error on GET after progress 404 lapses cleanly instead of silent stopped');
  } finally { ctl.dispose(); }
});

test('old reporter stays alive while a new start() is in flight', async () => {
  const clock = makeTimers();
  let puts = 0;
  let releaseSecondStart!: (r: V1Response) => void;
  let postCount = 0;
  const s1 = {
    id: 's1', kind: 'vod', state: 'playing', itemId: 'm1', versionId: 'v1',
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 1, mode: 'stream', url: '/v1/media/s1/1/master.m3u8', startPositionMs: 0, engine: 'native', route: 'converted', quality: {mode: 'original'}, subtitles: [], decision: {}},
  };
  const http: V1Http = {
    send: async req => {
      if (req.method === 'POST') {
        postCount++;
        if (postCount === 1) return {status: 201, headers: {}, body: s1};
        return new Promise(resolve => { releaseSecondStart = resolve; });
      }
      if (req.method === 'PUT') { puts++; return {status: 200, headers: {}, body: {reportEveryMs: 10_000, generation: 1}}; }
      return {status: 204, headers: {}};
    },
  };
  const p = makeStubPlayer();
  const ctl = new PlaybackSessionController({http, player: p.player, timers: clock.timers});
  try {
    await ctl.start({itemId: 'm1'});
    p.emit({type: 'time', observation: {generation: 1, state: 'playing', positionMs: 2000, rate: 1}});
    const second = ctl.start({itemId: 'm2'});
    await settle();
    // While second start is in flight, old reporter STILL ticks!
    await clock.runTimers(2500);
    assert.equal(puts, 1, 'old reporter stayed alive during in-flight start');
    releaseSecondStart({status: 201, headers: {}, body: {...s1, id: 's2', itemId: 'm2'}});
    await second;
    // After second start succeeds, old reporter is retired (no further PUT for s1 until s2 observes).
    await clock.runTimers(15_000);
    assert.equal(puts, 1);
  } finally { ctl.dispose(); }
});

test('404 on failure PATCH does not race onLeaseExpired in PlaybackService', async () => {
  const clock = makeTimers();
  let leaseExpiredCalls = 0;
  const s1 = {
    id: 's1', kind: 'vod', state: 'playing', itemId: 'm1', versionId: 'v1',
    lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
    presentation: {generation: 1, mode: 'stream', url: '/v1/media/s1/1/master.m3u8', startPositionMs: 0, engine: 'native', route: 'converted', quality: {mode: 'original'}, subtitles: [], decision: {}},
  };
  const http: V1Http = {
    send: async req => {
      if (req.method === 'POST') return {status: 201, headers: {}, body: s1};
      if (req.method === 'PATCH') return {status: 404, headers: {}, body: {error: {code: 'session_not_found', retry: false}}};
      if (req.method === 'GET') return {status: 404, headers: {}, body: {error: {code: 'session_not_found', retry: false}}};
      return {status: 204, headers: {}};
    },
  };
  const p = makeStubPlayer();
  const ctl = new PlaybackSessionController({
    http, player: p.player, timers: clock.timers,
    onLeaseExpired: () => { leaseExpiredCalls++; },
  });
  const api: PlaybackApi = {
    createPlayback: async () => {
      const s = (await ctl.start({itemId: 'm1'}))!;
      return {id: s.id, generation: s.presentation.generation, streamUrl: s.presentation.url, mode: 'hls', duration: 120, resumeSeconds: 0, protocol: 'v1'};
    },
    stopPlayback: async () => {},
    progressPlayback: async () => {},
    reportPlayerFailure: (sessionId, code, detail, positionSeconds, generation) =>
      playerFailureCommand({
        current: () => ctl.getSnapshot().session?.id,
        change: (failure, positionMs) => ctl.change({failure, positionMs}),
        retain: s => s,
        changed: () => {},
        playback: s => ({id: s.id, generation: s.presentation.generation, streamUrl: s.presentation.url, mode: 'hls', duration: 120, resumeSeconds: 0, protocol: 'v1'}),
        delay: async () => {},
      }, {sessionId, code, detail, positionSeconds, generation}),
  };
  const service = new PlaybackService(api, () => 'req');
  try {
    await service.play('m1');
    const snap = service.getSnapshot();
    service.ready(snap.intentId);
    service.engineFailed(snap.intentId, 'decode_error', 'fail', 'Failed.', 1);
    await settle();
    assert.equal(leaseExpiredCalls, 1, 'onLeaseExpired fired cleanly');
    assert.notEqual(service.getSnapshot().phase, 'error', 'engineFailed did not clobber phase with error while onLeaseExpired runs');
  } finally { service.leave(); ctl.dispose(); }
});

// ── 4. Wire-Contract Alignment, Wire Drift & Fake Server Parity ────

test('parseOptions parses preferred.subtitleId, derives atmos from objectAudio, filters unknown subtitle deliveries, and parseSessionEnd parses code', () => {
  const parsed = parseOptions({
    itemId: 'itm_1',
    kind: 'movie',
    versions: [{
      id: 'v1',
      label: '4K',
      durationMs: 7_200_000,
      audio: [
        {id: 'a1', codec: 'eac3', objectAudio: 'atmos', default: true},
        {id: 'a2', codec: 'dts', objectAudio: 'dtsx'},
      ],
      subtitles: [
        {
          id: 's1', format: 'ass', source: 'embedded', language: 'en',
          deliveries: [
            {format: 'ass', url: '/v1/media/subtitles/g1/s1/1/original.ass'},
            {format: 'future_format', url: '/v1/media/subtitles/g1/s1/1/original.ass'},
            {format: 'ass', url: 'https://evil.invalid/sub.ass'},
          ],
        },
      ],
    }],
    preferred: {versionId: 'v1', audioId: 'a1', subtitleId: 's1', quality: {mode: 'original'}},
  });
  assert.equal(parsed.versions[0]!.audio[0]!.atmos, true, 'atmos derived from objectAudio === atmos');
  assert.equal(parsed.versions[0]!.audio[1]!.atmos, false);
  assert.equal(parsed.versions[0]!.subtitles[0]!.deliveries?.length, 1, 'only unknown/invalid delivery entries dropped');
  assert.equal(parsed.preferred?.subtitleId, 's1');
  assert.equal(Object.hasOwn(parsed.preferred!, 'reason'), false, 'nonexistent preferred.reason dropped');
  const sel = defaultSelection(parsed);
  assert.equal(sel.subtitle?.id, 's1', 'defaultSelection uses preferred.subtitleId');

  const end = parseSessionEnd({reason: 'failed', code: 'conversion_unavailable', message: 'Encoder failed'});
  assert.deepEqual(end, {reason: 'failed', code: 'conversion_unavailable', message: 'Encoder failed'});
});

test('V1QueuePlayer sends subtitleOffsetMs (never subtitleOffsetUs or throughputKbps) and updates qualityOverride on recovery', async () => {
  const patches: Record<string, unknown>[] = [];
  const server = new FakePlaybackServer();
  const baseHttp = fakeHttp(server);
  const http: V1Http = {
    send: async req => {
      if (req.method === 'PATCH') patches.push(req.body as Record<string, unknown>);
      return baseHttp.send(req);
    },
  };
  const api = createControllerTransport(http, {timers: {setTimer: () => 0, clearTimer: () => {}}});
  const playback = new PlaybackService(api, () => 'req');
  const queue = new V1QueuePlayer({
    http, api, playback,
    viewer: {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile'},
  });
  try {
    queue.connect();
    await queue.playItem('movie-1');
    await settle();
    await queue.changePlayback({subtitleTrackId: 's4', subtitleOffsetUs: '2500000'});
    assert.equal(patches.length, 1);
    assert.equal(patches[0]!.subtitleOffsetMs, 2500);
    assert.equal('subtitleOffsetUs' in patches[0]!, false);
    assert.equal('throughputKbps' in patches[0]!, false);

    // Simulate server lowering quality during failure recovery via onSessionChanged.
    const currentId = playback.getSnapshot().session!.id;
    const loweredId = qualityLadder.at(-1)!.id;
    await baseHttp.send({method: 'PATCH', path: `/v1/playback/sessions/${currentId}`, body: {quality: {mode: 'fixed', id: loweredId}}});
    const res = await api.reportPlayerFailure!(currentId, 'decode_error', 'too_big', 10, 2);
    assert.equal(res?.escalates, true);
    assert.deepEqual((queue as unknown as {qualityOverride?: unknown}).qualityOverride, {mode: 'fixed', id: loweredId});
  } finally { queue.dispose(); playback.leave(); api.dispose(); }
});

test('FakePlaybackServer enforces strict request shapes, generation-fenced failure PATCHes, 202 preparing lease renewal, and SessionEnd.code', async () => {
  const clock = makeTimers();
  const server = new FakePlaybackServer({now: clock.now, leaseMs: 120_000, prepareRounds: () => 2, maxFailures: 2});

  // Unknown fields rejected on POST, PATCH, PUT, DELETE
  const badPost = await server.handle({method: 'POST', path: '/v1/playback/sessions', headers: {'Idempotency-Key': 'k-bad'}, body: {itemId: 'm1', throughputKbps: 5000}});
  assert.equal(badPost.status, 400);

  // 202 preparing renews lease across slow polls exceeding initial 120s lease.
  const poll1 = await server.handle({method: 'POST', path: '/v1/playback/sessions', headers: {'Idempotency-Key': 'k-prep'}, body: {itemId: 'm1'}});
  assert.equal(poll1.status, 202);
  const prep1 = poll1.body as {id: string; lease: {expiresAt: string}; retryAfterMs: number};
  assert.ok(prep1.id);
  assert.equal(prep1.retryAfterMs, 500);

  clock.advanceBy(80_000);
  const poll2 = await server.handle({method: 'POST', path: '/v1/playback/sessions', headers: {'Idempotency-Key': 'k-prep'}, body: {itemId: 'm1'}});
  assert.equal(poll2.status, 202);
  const prep2 = poll2.body as {id: string; lease: {expiresAt: string}};
  assert.equal(prep2.id, prep1.id);
  assert.ok(Date.parse(prep2.lease.expiresAt) > Date.parse(prep1.lease.expiresAt), '202 poll renewed preparing lease');

  clock.advanceBy(80_000); // Total 160s > 120s initial lease, still alive thanks to renewal!
  const poll3 = await server.handle({method: 'POST', path: '/v1/playback/sessions', headers: {'Idempotency-Key': 'k-prep'}, body: {itemId: 'm1'}});
  assert.equal(poll3.status, 201);
  const s = poll3.body as {id: string; presentation: {generation: number}};
  assert.equal(s.id, prep1.id);

  // Unknown PATCH/PUT/DELETE fields rejected.
  assert.equal((await server.handle({method: 'PATCH', path: `/v1/playback/sessions/${s.id}`, body: {subtitleOffsetUs: '1000'}})).status, 400);
  assert.equal((await server.handle({method: 'PUT', path: `/v1/playback/sessions/${s.id}/progress`, body: {state: 'playing', positionMs: 0, epoch: 'bad'}})).status, 400);
  assert.equal((await server.handle({method: 'DELETE', path: `/v1/playback/sessions/${s.id}`, body: {bogus: true}})).status, 400);

  // Generation-fenced failure PATCHes: stale generation returns unchanged generation; current bumps generation; > maxFailures returns 422 unsupported_media.
  const stale = await server.handle({method: 'PATCH', path: `/v1/playback/sessions/${s.id}`, body: {failure: {code: 'decode_error', generation: 99}}});
  assert.equal(stale.status, 200);
  assert.equal((stale.body as {presentation: {generation: number}}).presentation.generation, 1);

  const f1 = await server.handle({method: 'PATCH', path: `/v1/playback/sessions/${s.id}`, body: {failure: {code: 'decode_error', generation: 1}}});
  assert.equal(f1.status, 200);
  assert.equal((f1.body as {presentation: {generation: number}}).presentation.generation, 2);

  // Old generation 1 grant returns 410 stream_replaced
  const oldGrant = await server.handle({method: 'GET', path: `/v1/media/grant-${s.id}/1/master.m3u8`});
  assert.equal(oldGrant.status, 410);
  assert.equal((oldGrant.body as {error: {code: string}}).error.code, 'stream_replaced');

  const f2 = await server.handle({method: 'PATCH', path: `/v1/playback/sessions/${s.id}`, body: {failure: {code: 'decode_error', generation: 2}}});
  assert.equal(f2.status, 200);
  assert.equal((f2.body as {presentation: {generation: number}}).presentation.generation, 3);

  const f3 = await server.handle({method: 'PATCH', path: `/v1/playback/sessions/${s.id}`, body: {failure: {code: 'decode_error', generation: 3}}});
  assert.equal(f3.status, 422);
  assert.equal((f3.body as {error: {code: string}}).error.code, 'unsupported_media');

  // SessionEnd.code preserved on ended session
  server.endSession(s.id, 'failed', 'conversion_unavailable', 'Converter stopped.');
  const ended = await server.handle({method: 'GET', path: `/v1/playback/sessions/${s.id}`});
  assert.equal(ended.status, 200);
  assert.deepEqual((ended.body as {end: unknown}).end, {reason: 'failed', code: 'conversion_unavailable', message: 'Converter stopped.'});
});

test('escalation budget is spent even when adopt() installs the new generation synchronously before PATCH resolves', async () => {
  let gen = 1;
  const makeSession = (generation: number): PlaybackSession => ({
    id: 's-sync', generation, streamUrl: `/v1/media/s-sync/${generation}`, mode: 'direct', duration: 600, resumeSeconds: 0, protocol: 'v1',
  });
  let service!: PlaybackService;
  const api: PlaybackApi = {
    createPlayback: async () => makeSession(1),
    stopPlayback: async () => {},
    progressPlayback: async () => {},
    reportPlayerFailure: async () => {
      gen++;
      const next = makeSession(gen);
      // Mirror production WebPlayback/NativePlayback: controller.adopt() synchronously calls installPresentation()
      // before the PATCH promise resolves.
      service.installPresentation(next);
      return {escalates: true, session: next};
    },
  };
  service = new PlaybackService(api, () => 'req');
  try {
    await service.play('movie-1');
    for (let i = 0; i < 6; i++) {
      const snap = service.getSnapshot();
      service.engineFailed(snap.intentId, 'decode_error', '', 'Cannot play.', snap.session!.generation);
      await settle();
      assert.equal(service.getSnapshot().session?.generation, i + 2);
      assert.notEqual(service.getSnapshot().phase, 'error');
    }
    // 7th escalation within 60s must hit the cap of 6 and fail terminally instead of looping.
    const beforeCap = service.getSnapshot();
    service.engineFailed(beforeCap.intentId, 'decode_error', '', 'Cannot play.', beforeCap.session!.generation);
    await settle();
    assert.equal(service.getSnapshot().phase, 'error');
    assert.equal(gen, 7);
  } finally { service.leave(); }
});

test('HTTP 401 on progress PUT stays transient so auth.recover() can refresh without ending playback', async () => {
  const clock = makeTimers();
  let calls = 0;
  let refused = 0;
  const reporter = new ProgressReporter({
    everyMs: 10_000,
    ...clock.timers,
    onRefused: () => { refused++; },
    send: async () => {
      calls++;
      if (calls === 1) throw new PlaybackApiError(401, 'unauthorized', 'never');
      return {reportEveryMs: 10_000, generation: 1};
    },
  });
  reporter.setGeneration(1);
  reporter.observe({generation: 1, state: 'playing', positionMs: 4000, rate: 1}, 'state');
  await clock.runTimers(2500);
  await settle();
  assert.equal(calls, 1);
  assert.equal(refused, 0, '401 must NOT trigger permanent refusal');
  assert.equal(reporter.snapshot().stopped, false, 'reporter must stay alive after 401');
  await clock.runTimers(10_500);
  await settle();
  assert.equal(calls, 2, 'subsequent periodic report succeeds after token refresh');
  assert.equal(reporter.snapshot().stopped, false);
  reporter.stop();
});

test('in-flight failed(g) PUT resolving after setGeneration(g+1) does not stop reporter for g+1', async () => {
  const clock = makeTimers();
  let resolveFirst!: (v: {reportEveryMs: number; generation: number}) => void;
  const sent: Array<{state: string; positionMs: number}> = [];
  const reporter = new ProgressReporter({
    everyMs: 10_000,
    ...clock.timers,
    send: report => {
      sent.push({state: report.state, positionMs: report.positionMs});
      if (sent.length === 1) return new Promise(resolve => { resolveFirst = resolve; });
      return Promise.resolve({reportEveryMs: 10_000, generation: 2});
    },
  });
  reporter.setGeneration(1);
  reporter.observe({generation: 1, state: 'playing', positionMs: 5000, rate: 1}, 'time');
  reporter.failed(1);
  // Escalation PATCH wins the race and advances the same reporter to generation 2 before error PUT settles.
  reporter.setGeneration(2);
  resolveFirst({reportEveryMs: 10_000, generation: 1});
  await settle();
  assert.equal(reporter.snapshot().stopped, false, 'stale gen-1 error PUT must NOT stop gen-2 reporter');
  reporter.observe({generation: 2, state: 'playing', positionMs: 6000, rate: 1}, 'state');
  await settle();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], {state: 'playing', positionMs: 6000});
  reporter.stop();
});

test('startup_timeout escalation preserves playing intent across 15s seekTimeoutMs and Replay clears temporary recovery qualityOverride', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const posts: Record<string, unknown>[] = [];
  const server = new FakePlaybackServer({maxFailures: 2});
  const baseHttp = fakeHttp(server);
  const http: V1Http = {
    send: async req => {
      if (req.method === 'POST' && req.path === '/v1/playback/sessions') posts.push(req.body as Record<string, unknown>);
      return baseHttp.send(req);
    },
  };
  const api = createControllerTransport(http, {timers: {setTimer: () => 0, clearTimer: () => {}}});
  // Mirror real production defaults where seekTimeoutMs (15s) < startupTimeoutMs (24s).
  const playback = new PlaybackService(api, () => 'req', {seekTimeoutMs: 15_000, startupTimeoutMs: 24_000});
  const queue = new V1QueuePlayer({
    http, api, playback,
    viewer: {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile'},
  });
  try {
    queue.connect();
    await queue.playItem('movie-1', 0);
    await settle();
    assert.equal(playback.getSnapshot().phase, 'starting');
    assert.equal(playback.getSnapshot().intent, 'playing');

    // Past the 15s seek deadline, a starting session must NOT pause before the 24s startup_timeout.
    t.mock.timers.tick(18_000);
    assert.equal(playback.getSnapshot().phase, 'starting');
    assert.equal(playback.getSnapshot().intent, 'playing', 'initial start must stay playing until startup_timeout');
    assert.equal(playback.getSnapshot().seekError, undefined);

    // At 24s startup_timeout fires and escalates to generation 2 while keeping playing intent.
    t.mock.timers.tick(7_000);
    await settle();
    const afterEscalation = playback.getSnapshot();
    assert.equal(afterEscalation.session?.generation, 2, 'startup_timeout escalated to generation 2');
    assert.equal(afterEscalation.intent, 'playing', 'escalated fallback preserves playing intent');

    // Also verify installPresentation restores playing intent if a prior failedSeek paused a playing start.
    const loweredId = qualityLadder.at(-1)!.id;
    await baseHttp.send({method: 'PATCH', path: `/v1/playback/sessions/${afterEscalation.session!.id}`, body: {quality: {mode: 'fixed', id: loweredId}}});
    playback.ready(afterEscalation.intentId);
    playback.seekFailed(afterEscalation.intentId, playback.getSnapshot().pendingSeek!.revision, 'Seek timed out');
    assert.equal(playback.getSnapshot().intent, 'paused');
    const res = await api.reportPlayerFailure!(afterEscalation.session!.id, 'decode_error', 'fallback', 0, 2);
    assert.equal(res?.escalates, true);
    assert.equal(playback.installPresentation({...res!.session!, duration: 120, resumeSeconds: 0}), true);
    assert.equal(playback.getSnapshot().intent, 'playing', 'installPresentation restores playing intent after automatic failedSeek');
    assert.deepEqual((queue as unknown as {qualityOverride?: unknown}).qualityOverride, {mode: 'fixed', id: loweredId});

    // Finish playback and Replay: Replay must NOT carry the temporary recovery fallback quality cap.
    const snap = playback.getSnapshot();
    playback.ready(snap.intentId);
    assert.equal(playback.seekApplied(snap.intentId, snap.pendingSeek!.revision, 0, 'playing'), true);
    playback.fact(snap.intentId, 120, 'ended');
    await settle();
    assert.equal(playback.getSnapshot().phase, 'ended');

    await queue.playItem('movie-1', 0);
    await settle();
    const replayPost = posts.at(-1)!;
    assert.equal(replayPost.quality, undefined, 'Replay clears temporary startup/recovery fallback quality override');
  } finally { queue.dispose(); playback.leave(); api.dispose(); }
});
