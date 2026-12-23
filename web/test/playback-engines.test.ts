import assert from 'node:assert/strict';
import test from 'node:test';
import {CANONICAL_FAILURE_CODES} from '@core/failure-classifier.ts';
import type {PlaybackSnapshot} from '@core/index.ts';
import {PlaybackService} from '@core/playback-service.ts';
import type {V1Http, V1Request} from '@core/playback-v1/http.ts';
import {EngineSwitch} from '../src/platform/playback/engine-switch.ts';
import {WebPlayback, type RenderEngine} from '../src/platform/playback/web-playback.ts';
import {film, mpvRig, pageRig, settle, type Rig} from './helpers/player-ports.ts';

// ── What every player promises the playback path ─────────────────────────

const rigs: readonly [string, (origin: () => string) => Rig][] = [['the page\'s own player', pageRig], ['mpv', mpvRig]];
for (const [name, make] of rigs) {
  test(`${name}: opens where it is told to, at the chosen speed, and says so`, async () => {
    const rig = make(() => 'http://server.test');
    rig.player.setRate(1.5);
    rig.player.load(film());
    assert.deepEqual([rig.player.observe().generation, rig.player.observe().state, rig.player.observe().positionMs], [3, 'loading', 90_000]);
    await rig.open();
    assert.deepEqual(rig.opened(), [{url: 'http://server.test/v1/media/g/original', startMs: 90_000}]);
    assert.deepEqual([rig.player.loaded, rig.player.settling, rig.player.observe().state, rig.player.observe().positionMs], [3, false, 'playing', 90_000]);
    assert.equal(rig.rate(), 1.5);
    rig.player.dispose();
  });

  test(`${name}: its own pause and play are not reported as the viewer's, and an outside pause is`, async () => {
    const rig = make(() => 'http://server.test');
    rig.player.load(film());
    await rig.open();
    rig.player.pause(); await rig.land();
    rig.player.play(); await rig.land();
    assert.deepEqual(rig.notices.filter(notice => notice.type === 'unsolicited'), []);
    await rig.pauseOutside();
    assert.deepEqual(rig.notices.filter(notice => notice.type === 'unsolicited'), [{type: 'unsolicited', state: 'paused'}]);
    rig.player.dispose();
  });

  test(`${name}: a seek is announced once it has landed, at the place asked for`, async () => {
    const rig = make(() => 'http://server.test');
    rig.player.load(film());
    await rig.open();
    rig.events.length = 0;
    rig.player.seek(600_000);
    assert.ok(!rig.events.some(event => event.type === 'seeked'));
    await rig.land();
    const seeked = rig.events.filter(event => event.type === 'seeked');
    assert.deepEqual(seeked.map(event => event.observation.positionMs), [600_000]);
    rig.player.dispose();
  });

  test(`${name}: a stream that is gone, one the server cannot give now, and one it cannot play are told apart`, async () => {
    for (const [status, code] of [[404, 'stream_gone'], [410, 'stream_gone'], [206, 'source_not_supported']] as const) {
      const rig = make(() => 'http://server.test');
      rig.player.load(film());
      await rig.refuse(status);
      const errors = rig.events.flatMap(event => event.type === 'error' ? [event.code] : []);
      assert.deepEqual(errors, [code], String(status));
      assert.ok(['stream_gone', 'network_error'].includes(code) || CANONICAL_FAILURE_CODES.has(code as never), 'the server knows this failure');
      assert.equal(rig.player.observe().positionMs, 90_000, 'the place is kept for whatever plays next');
      rig.player.dispose();
    }
  });

  test(`${name}: after its route went away it opens again where it was, at the new address`, async () => {
    let origin = 'http://server.test';
    const rig = make(() => origin);
    rig.player.load(film());
    await rig.open();
    await rig.at(120_000);
    rig.player.suspend();
    origin = 'http://other.test';
    rig.player.resume();
    await rig.open();
    assert.deepEqual(rig.opened().at(-1), {url: 'http://other.test/v1/media/g/original', startMs: 120_000});
    assert.equal(rig.player.observe().state, 'playing');
    rig.player.dispose();
  });

  test(`${name}: the end is one ended reading, and nothing is heard once it is let go`, async () => {
    const rig = make(() => 'http://server.test');
    rig.player.load(film());
    await rig.open();
    await rig.finish();
    assert.equal(rig.events.filter(event => event.type === 'state' && event.observation.state === 'ended').length, 1);
    rig.player.unload();
    rig.events.length = 0;
    assert.equal(rig.player.loaded, 0);
    await rig.at(1000);
    assert.deepEqual(rig.events, []);
    rig.player.dispose();
  });
}

test('the player that takes over is given the speed and volume the viewer chose', async () => {
  const own = pageRig(() => ''), mpv = mpvRig(() => '');
  const player = new EngineSwitch(own.player, mpv.player);
  player.load(film());
  await own.open();
  player.setRate(1.25);
  player.setVolume(.4);
  assert.equal(player.ownWindow, false);
  player.load(film({generation: 4, engine: 'mpv'}));
  await mpv.open();
  assert.equal(player.ownWindow, true);
  assert.deepEqual(mpv.calls.filter(([action]) => action === 'rate' || action === 'volume'), [['rate', 1.25], ['volume', 40]]);
  player.setFullscreen(true);
  assert.equal(player.fullscreen, true);
  assert.deepEqual(mpv.calls.at(-1), ['fullscreen', 1]);
  player.dispose();
});

// ── The whole path: service, session, switch and player ─

const session = (generation: number, over: Record<string, unknown> = {}) => ({
  id: 's1', kind: 'vod', state: 'playing', itemId: 'film-1', versionId: 'v1',
  lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
  presentation: {generation, mode: 'direct', url: `/v1/media/s1/${generation}`, startPositionMs: 0, engine: 'mpv', route: 'original', quality: {mode: 'original'}, subtitles: [], decision: {}},
  ...over,
});
function path(options: {createRender?: ConstructorParameters<typeof WebPlayback>[0]['createRender']} = {}) {
  const requests: V1Request[] = [], mpv = mpvRig(() => 'http://server.test'), own = pageRig(() => 'http://server.test');
  let current = session(1), route = {phase: 'ready', origin: 'http://server.test'};
  const routes = new Set<() => void>();
  const http: V1Http = {send: async request => {
    requests.push(request);
    if (request.method === 'POST' && request.path === '/v1/playback/sessions') return {status: 201, headers: {}, body: current};
    if (request.method === 'GET' && request.path === '/v1/playback/sessions/s1') return {status: 200, headers: {}, body: current};
    if (request.method === 'GET' && request.path.includes('/playback-options')) return {status: 200, headers: {}, body: {itemId: 'film-1', kind: 'movie', versions: [{id: 'v1', durationMs: 7_200_000, parts: [], video: [], audio: [], subtitles: []}], chapters: [], markers: [], qualities: []}};
    if (request.method === 'DELETE') return {status: 204, headers: {}};
    return {status: 200, headers: {}, body: {reportEveryMs: 10_000, generation: current.presentation.generation}};
  }};
  const web = new WebPlayback({
    http, mediaUrl: path => 'http://server.test' + path, timers: {setTimer: () => 0, clearTimer: () => {}},
    createPlayer: () => own.player, secondEngine: () => mpv.player, createRender: options.createRender,
    getRouteSnapshot: () => route, subscribeRoute: listener => { routes.add(listener); return () => { routes.delete(listener); }; },
  });
  const service = new PlaybackService(web.transport, () => 'req-1');
  const offs = [web.bind(service), web.mount({} as never)];
  return {
    requests, mpv, own, web, service,
    serve: (next: ReturnType<typeof session>) => { current = next; },
    route: (next: typeof route) => { route = next; for (const listener of [...routes]) listener(); },
    dispose() { for (const off of offs) off(); web.dispose(); service.leave(); },
  };
}
const failures = (requests: readonly V1Request[]) => requests.filter(request => request.method === 'PATCH' && !!(request.body as {failure?: unknown} | undefined)?.failure);

test('closing mpv\'s window pauses the title: the speed set on every update never reaches the server as a failure', async () => {
  const h = path();
  // The player runtime sets the speed whenever the service publishes anything.
  const off = h.service.subscribe(() => h.web.setRate(1.25));
  try {
    await h.service.play('film-1');
    await settle();
    await h.mpv.open();
    await h.mpv.at(60_000);
    assert.equal(h.service.getSnapshot().phase, 'ready');
    const rates = () => h.mpv.calls.filter(([action]) => action === 'rate').length;
    const before = rates();
    await h.mpv.at(60_500); await h.mpv.at(61_000);
    assert.equal(rates(), before, 'an unchanged speed is not sent again');
    await h.mpv.close();
    await settle();
    assert.deepEqual([h.service.getSnapshot().phase, h.service.getSnapshot().intent], ['ready', 'paused']);
    assert.deepEqual(failures(h.requests), []);
    h.service.resume();
    await settle();
    assert.deepEqual(h.mpv.opened().at(-1), {url: 'http://server.test/v1/media/s1/1', startMs: 61_000}, 'Play opens it where it was');
    // Closed again, and the first the app hears of it is a command it sends.
    await h.mpv.open();
    h.mpv.closeUnseen();
    h.web.setRate(1.5);
    h.service.pause();
    await settle();
    assert.equal(h.service.getSnapshot().phase, 'ready');
    assert.deepEqual(failures(h.requests), []);
  } finally { off(); h.dispose(); }
});

test('a title mpv cannot open fails to the server, which can plan it another way, instead of looking paused', async () => {
  const h = path();
  try {
    await h.service.play('film-1');
    await settle();
    await h.mpv.refuse(206);
    await settle();
    assert.equal(failures(h.requests).length, 1);
    assert.equal((failures(h.requests)[0]!.body as {failure: {code: string}}).failure.code, 'source_not_supported');
  } finally { h.dispose(); }
});

test('a notice about this device\'s own session changes nothing unless someone else changed it', async () => {
  const h = path();
  try {
    await h.service.play('film-1');
    await settle();
    await h.mpv.open();
    const loads = () => h.mpv.opened().length, before = loads();
    await h.web.transport.sessionChanged('s1');
    await h.web.transport.sessionChanged('another');
    await settle();
    assert.equal(loads(), before, 'its own pause or play loads nothing again');
    for (const reason of ['completed', 'replaced']) {
      h.serve(session(1, {state: 'ended', end: {reason}}));
      await h.web.transport.sessionChanged('s1');
      await settle();
      assert.equal(h.service.getSnapshot().ended, undefined, `${reason} is this device's own doing`);
      assert.equal(h.web.controller.getSnapshot().phase, 'active');
    }
    h.serve(session(2));
    await h.web.transport.sessionChanged('s1');
    await settle();
    assert.equal(h.service.getSnapshot().session?.generation, 2, 'a newer presentation is taken up');
    h.serve(session(2, {state: 'ended', end: {reason: 'terminated', message: 'Bedtime'}}));
    await h.web.transport.sessionChanged('s1');
    await settle();
    assert.equal(h.service.getSnapshot().ended?.reason, 'terminated', 'an owner\'s stop ends it');
  } finally { h.dispose(); }
});

// ── Music engine ─────────────────────────────────────────────────────────

const music = (id: string, positionSeconds: number, rendering = true) => ({
  phase: 'ready', intent: 'playing', intentId: 1, itemId: id, positionSeconds, rate: 1, volume: 1, muted: false,
  session: {id, generation: 1, streamUrl: `/v1/media/${id}`, mode: 'direct', resumeSeconds: 0, duration: 200},
  audioEffects: {rendering, rate: 1, waiting: false},
}) as unknown as PlaybackSnapshot;

test('a music engine whose code cannot be loaded hands the song to the page\'s own player, once', () => {
  let unavailable = () => {};
  const steps: string[] = [];
  const render: RenderEngine = {apply: () => {}, dispose: () => { steps.push('disposed'); }, transportPosition: () => 0};
  const h = path({createRender: (_service, _video, failed) => { unavailable = failed; return render; }});
  let now = music('song-1', 0);
  Object.assign(h.service, {
    getSnapshot: () => now,
    listeningFallback: () => { steps.push('told'); },
    fallbackAudioRender: () => { steps.push('fallback'); now = music('song-1', 0, false); h.web.apply(now); return true; },
  });
  h.web.apply(now);
  assert.equal(h.web.slot.usesExternalVolume, false);
  unavailable();
  assert.deepEqual(steps, ['told', 'fallback', 'disposed'], 'the engine is let go and the element is no longer held');
  unavailable();
  assert.equal(steps.length, 3);
  h.dispose();
});

test('a song never starts at the place the one before it was left when its route went away', () => {
  const positions: [string, number][] = [];
  const h = path({createRender: () => ({apply: snapshot => { positions.push([snapshot.itemId!, snapshot.positionSeconds]); }, dispose: () => {}, transportPosition: () => 97})});
  let now = music('song-1', 10);
  Object.assign(h.service, {getSnapshot: () => now});
  h.web.apply(now);
  h.route({phase: 'probing', origin: 'http://server.test'});
  now = music('song-2', 0);
  h.route({phase: 'ready', origin: 'http://server.test'});
  assert.deepEqual(positions, [['song-1', 10], ['song-2', 0]]);
  h.route({phase: 'probing', origin: 'http://server.test'});
  h.route({phase: 'ready', origin: 'http://server.test'});
  assert.deepEqual(positions.at(-1), ['song-2', 97], 'the same song carries on where its engine was');
  h.dispose();
});
