import assert from 'node:assert/strict';
import test from 'node:test';
import type {V1Http, V1Request, V1Response} from '../src/playback-v1/http.ts';
import type {MediaPlayer, PlayerEvent, PlayerObservation, PlayerSource} from '../src/playback-v1/port.ts';
import {PlaybackSessionController} from '../src/playback-v1/sessions.ts';

const settle = async () => { for (let n = 0; n < 20; n++) await new Promise(setImmediate); };
const json = (status: number, body?: unknown): V1Response => ({status, headers: {}, ...(body === undefined ? {} : {body})});
const session = (id: string, presentation: Record<string, unknown> = {}) => ({id, kind: 'vod', state: 'playing', itemId: 'itm_film', versionId: 'med_film',
  lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 1000},
  presentation: {generation: 1, mode: 'direct', url: `/v1/media/${id}/original`, startPositionMs: 0, engine: 'native', route: 'original', quality: {mode: 'original'}, subtitles: [], decision: {}, ...presentation}});

/** A player that counts what it was told, with or without a way to let go of its media. */
function player(unloads: boolean) {
  const listeners = new Set<(event: PlayerEvent) => void>(), loads: PlayerSource[] = [], told = {pause: 0, unload: 0};
  let reading: PlayerObservation = {generation: 0, state: 'idle', positionMs: 0, rate: 1};
  const port: MediaPlayer = {load(source) { loads.push(source); reading = {generation: source.generation, state: 'playing', positionMs: source.startPositionMs, rate: 1}; },
    play() {}, pause() { told.pause++; }, seek() {}, setRate() {}, selectSidecarSubtitle() {}, observe: () => reading,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); }, dispose() {}, ...(unloads ? {unload() { told.unload++; }} : {})};
  return {port, loads, told, at(positionMs: number) { reading = {...reading, positionMs}; for (const l of listeners) l({type: 'time', observation: reading}); }};
}
function clock() {
  let now = 1_000_000;
  return {timers: {now: () => now, setTimer: () => 0, clearTimer: () => {}}, pass(ms: number) { now += ms; }};
}

test('a player whose playback was taken over lets go of its media, so it cannot keep asking for a dead address', async () => {
  for (const [reason, letsGo] of [['replaced', true], ['stopped_elsewhere', true], ['terminated', true], ['completed', false]] as const) {
    for (const unloads of [true, false]) {
      const screen = player(unloads), {timers} = clock(), ended: string[] = [];
      let reads = 0;
      const http: V1Http = {async send(request) {
        if (request.method === 'POST') return json(201, session('pbs_1'));
        if (request.method === 'GET') { reads++; return json(200, {...session('pbs_1'), state: 'ended', end: {reason}}); }
        return json(204);
      }};
      const controller = new PlaybackSessionController({http, player: screen.port, timers, onServerEnded: (_session, end) => ended.push(end.reason)});
      await controller.start({itemId: 'itm_film'}, {state: 'playing'});
      const before = {...screen.told};
      await controller.sessionUpdated('pbs_1');
      await settle();
      assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().ended?.reason], ['ended', reason]);
      assert.deepEqual(ended, [reason], 'the app is told once, with the reason');
      assert.deepEqual([screen.told.unload - before.unload, screen.told.pause - before.pause], letsGo && unloads ? [1, 0] : [0, 1], `${reason}, unload ${unloads}`);
      const read = reads;
      await controller.sessionUpdated('pbs_1');
      assert.equal(reads - read <= 1, true, 'an ended session is not asked about over and over');
      assert.equal(screen.loads.length, 1, 'nothing is loaded again');
      controller.dispose();
    }
  }
});

/** A server that forgets every session: each report is refused, and so is the read that follows. */
function forgetful(presentation: Record<string, unknown> = {}) {
  const starts: V1Request[] = [];
  const http: V1Http = {async send(request) {
    if (request.method === 'POST') { starts.push(request); return json(201, session('pbs_' + starts.length, presentation)); }
    return request.method === 'DELETE' ? json(204) : json(404, {error: {code: 'not_found', retry: false}});
  }};
  return {http, starts};
}

test('a title the server keeps losing starts again three times and then ends', async () => {
  const {http, starts} = forgetful(), screen = player(true), time = clock();
  const controller = new PlaybackSessionController({http, player: screen.port, timers: time.timers});
  await controller.start({itemId: 'itm_film'}, {state: 'playing'});
  for (let n = 0; n < 10; n++) {
    screen.at(5_000 + n);
    time.pass(20_000);
    await controller.flush();
    await settle();
  }
  assert.equal(starts.length, 4, 'the start and three more');
  assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().ended?.reason], ['ended', 'lease_expired']);
  assert.equal(screen.told.unload, 1);
  controller.dispose();
});

test('a title that plays on between losses is always started again', async () => {
  const {http, starts} = forgetful(), screen = player(true), time = clock();
  const controller = new PlaybackSessionController({http, player: screen.port, timers: time.timers});
  await controller.start({itemId: 'itm_film'}, {state: 'playing'});
  for (let n = 0; n < 6; n++) {
    screen.at(n * 600_000 + 1);
    time.pass(600_000);
    screen.at((n + 1) * 600_000);
    await controller.flush();
    await settle();
  }
  assert.equal(starts.length, 7);
  assert.equal(controller.getSnapshot().phase, 'active');
  controller.dispose();
});

test('a repackaged title that starts again keeps the version, sound and subtitles it was playing', async () => {
  for (const route of ['original', 'repackaged', 'converted']) {
    const {http, starts} = forgetful({route, ...(route === 'original' ? {} : {mode: 'stream', container: 'fmp4_hls'}), audioTrackId: '3', subtitle: {trackId: '5', kind: 'text', delivery: 'sidecar'}});
    const screen = player(true), time = clock();
    const controller = new PlaybackSessionController({http, player: screen.port, timers: time.timers});
    await controller.start({itemId: 'itm_film'}, {state: 'playing', audio: {trackId: '1'}});
    screen.at(42_000);
    time.pass(20_000);
    await controller.flush();
    await settle();
    assert.deepEqual(starts[1]!.body, {itemId: 'itm_film', state: 'playing', versionId: 'med_film', audio: {trackId: '3'}, subtitles: {trackId: '5'}, startPositionMs: 42_000}, route);
    controller.dispose();
  }
});
