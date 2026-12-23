import test from 'node:test';
import assert from 'node:assert/strict';
import {HttpLocalApi} from '../src/http.ts';
import type {LocalSession} from '../src/index.ts';
import type {OutboxEntry} from '../src/outbox.ts';
import {outboxBody, maxEditAgeMs} from '../src/outbox-routes.ts';
import {localV1Http} from '../src/playback-v1/local-http.ts';
import {createControllerTransport} from './helpers/v1-controller-transport.ts';
import {PlaybackSessionController, SessionsClient} from '../src/playback-v1/sessions.ts';
import type {MediaPlayer, PlayerEvent} from '../src/playback-v1/port.ts';
import {parseSession} from '../src/playback-v1/types.ts';

const viewer = {accessToken: 'token', expiresAt: '2099-01-01T00:00:00Z', authorizationHorizon: '2099-01-02T00:00:00Z',
  tokenGeneration: '1', sessionFamilyId: 'family', viewer: {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile', role: 'member'}} as LocalSession;
const session = {id: 'pbs_play', kind: 'vod', state: 'playing', itemId: 'itm_film', versionId: 'med_film', progressToken: 'receipt-for-this-play',
  lease: {reportEveryMs: 10_000}, presentation: {generation: 1, mode: 'stream', url: '/v1/media/play/master.m3u8', startPositionMs: 0,
    engine: 'native', route: 'converted', quality: {mode: 'original'}, subtitles: [], decision: {}}};
const settle = async () => {for (let n = 0; n < 20; n++) await new Promise(setImmediate);};

// An old offline stop must keep its observation age, so it cannot overwrite a newer device.
// The same receipt must survive app restart, since the server may already have forgotten the session.
for (const owner of ['controller', 'controller transport'] as const) test(`${owner} keeps the final receipt, position and played time through outbox restart`, async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const timers = {now: () => now, setTimer: () => 0, clearTimer: () => {}};
  const kept = new Map<string, OutboxEntry>();
  const store = {list: async () => [...kept.values()], put: async (entry: OutboxEntry) => {kept.set(entry.id, structuredClone(entry));},
    delete: async (id: string) => {kept.delete(id);}};
  const sent: unknown[] = [];
  let online = false, finishReport: ((response: Response) => void) | undefined;
  const api = new HttpLocalApi('https://server.test', 'token', async (_input, init) => {
    if (init?.method === 'POST') return Response.json(session, {status: 201});
    if (init?.method === 'PUT') return new Promise(resolve => {finishReport = resolve;});
    assert.equal(init?.method, 'DELETE');
    sent.push(JSON.parse(init!.body as string));
    if (!online) throw new TypeError('offline');
    return new Response(null, {status: 204});
  });
  api.setOutboxSession(viewer);
  let outbox = api.configureOutbox(store);
  const http = localV1Http(api);
  let controller: PlaybackSessionController | undefined, transport: ReturnType<typeof createControllerTransport> | undefined;
  try {
    let stopping: Promise<void>;
    if (owner === 'controller') {
      let event: ((e: PlayerEvent) => void) | undefined;
      const player: MediaPlayer = {load() {}, play() {}, pause() {}, seek() {}, setRate() {}, selectSidecarSubtitle() {}, dispose() {},
        observe: () => ({generation: 1, state: 'playing', positionMs: 600_000, rate: 1}), onEvent(fn) {event = fn; return () => {event = undefined;};}};
      controller = new PlaybackSessionController({http, player, timers});
      assert.equal((await controller.start({itemId: 'itm_film'}))?.progressToken, session.progressToken);
      event!({type: 'time', observation: player.observe()});
      now += 3000;
      stopping = controller.stop();
      // Its final heartbeat is slow; that wait belongs to the final observation's age too.
      now += 2000;
      finishReport!(Response.json({error: {code: 'busy'}}, {status: 503}));
    } else {
      transport = createControllerTransport(http, {timers, now: () => now});
      // Queue commit and session reads share this parser and adoption path.
      transport.adopt(parseSession({...session, kind: 'audio'}), 7_200);
      await transport.progressPlayback(session.id, {generation: 1, sequence: 1, positionSeconds: 600, state: 'playing'});
      now += 3000;
      stopping = transport.stopPlayback(session.id);
      now += 2000;
      finishReport!(Response.json({error: {code: 'busy'}}, {status: 503}));
    }
    await stopping;
    const age = 5000;
    const final = {progressToken: session.progressToken, positionMs: 600_000, madeAgoMs: age, playClockMs: 3000};
    assert.deepEqual(sent, [final]);
    assert.equal(kept.size, 1);
    assert.deepEqual([...kept.values()][0]!.body, final, 'the durable body retains the original receipt and observation');
    outbox.dispose();
    controller?.dispose();
    transport?.dispose();
    now += 180_000; // Beyond the server's session lease, then restart the app's outbox.
    online = true;
    outbox = api.configureOutbox(store);
    await settle();
    assert.deepEqual(sent, [final, {...final, madeAgoMs: age + 180_000}]);
    assert.equal(kept.size, 0, '204 acknowledges the final observation even after the session is gone');
  } finally {controller?.dispose(); transport?.dispose(); outbox.dispose();}
});

test('outbox replay ages only receipt-bearing stops, without changing or repeatedly aging their stored body', () => {
  const body = {progressToken: 'original-play', positionMs: 630_000, madeAgoMs: 500, playClockMs: 30_000};
  const entry = {method: 'DELETE', path: '/v1/playback/sessions/pbs_play', createdAt: 1000, body};
  assert.deepEqual(outboxBody(entry, 2000), {...body, madeAgoMs: 1500});
  assert.deepEqual(outboxBody(entry, 4000), {...body, madeAgoMs: 3500});
  assert.equal(body.madeAgoMs, 500);
  assert.deepEqual(outboxBody(entry, 500), body, 'a clock moving backward cannot make an observation newer');
  assert.deepEqual(outboxBody(entry, maxEditAgeMs * 2), {...body, madeAgoMs: maxEditAgeMs});
  const legacy = {positionMs: 630_000};
  assert.deepEqual(outboxBody({...entry, body: legacy}, 4000), legacy);
});

test('stops without a receipt keep the immediate legacy and Live TV request shape', async () => {
  const sent: unknown[] = [];
  const client = new SessionsClient({send: async request => {sent.push(request.body); return {status: 204, headers: {}};}});
  await client.stop('pbs_legacy', 1234.5);
  await client.stop('pbs_live');
  assert.deepEqual(sent, [{positionMs: 1235}, undefined]);
  assert.equal(parseSession({...session, progressToken: undefined}).progressToken, undefined);
});

test('ProgressReporter coalesces and dispatches ended/paused reports arriving while a periodic PUT is in flight', async () => {
  let now = 5_000;
  let nextTimer = 1;
  const timersMap = new Map<number, {at: number; fn: () => void}>();
  const timers = {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { const id = nextTimer++; timersMap.set(id, {at: now + ms, fn}); return id; },
    clearTimer: (id: unknown) => { timersMap.delete(id as number); },
  };
  const fireTimers = () => {
    for (const [id, t] of [...timersMap]) if (t.at <= now) { timersMap.delete(id); t.fn(); }
  };

  // Case 1: ended arrives while periodic playing PUT is in flight -> confirmEnded() waits for follow-up ended PUT.
  const puts: {state: string; positionMs: number; playClockMs: number}[] = [];
  let releaseFirstPut!: () => void;
  let currentObs = {generation: 1, state: 'playing' as const, positionMs: 120_000, rate: 1};
  let emit!: (e: PlayerEvent) => void;
  const player: MediaPlayer = {
    load() {}, play() {}, pause() {}, seek() {}, setRate() {}, selectSidecarSubtitle() {}, dispose() {},
    observe: () => currentObs,
    onEvent(fn) { emit = fn; return () => {}; },
  };
  const http = {
    send: async (req: {method: string; path: string; body?: unknown}) => {
      if (req.method === 'POST') return {status: 201, headers: {}, body: session};
      if (req.method === 'PUT') {
        const body = req.body as {state: string; positionMs: number; playClockMs: number};
        puts.push(body);
        if (puts.length === 1) await new Promise<void>(resolve => { releaseFirstPut = resolve; });
        return {status: 200, headers: {}, body: {state: body.state, generation: 1, lease: {reportEveryMs: 10_000}}};
      }
      return {status: 204, headers: {}};
    },
  };
  const controller = new PlaybackSessionController({http, player, timers});
  try {
    await controller.start({itemId: 'itm_film'});
    emit({type: 'time', observation: currentObs});
    now += 10_000;
    fireTimers(); // Starts periodic PUT #1 (playing @ 120_000).
    await settle();
    assert.equal(puts.length, 1);
    assert.equal(puts[0]!.state, 'playing');

    // While PUT #1 is still in flight, playback finishes at 180_000 and confirmEnded() is called.
    currentObs = {generation: 1, state: 'ended' as never, positionMs: 180_000, rate: 1};
    emit({type: 'ended', observation: currentObs});
    let confirmed = false;
    const confirming = controller.confirmEnded().then(() => { confirmed = true; });
    await settle();
    assert.equal(confirmed, false, 'confirmEnded waits for coalesced ended PUT after in-flight PUT settles');

    // Resolve PUT #1 -> follow-up PUT #2 with state='ended', positionMs=180_000 must fire automatically!
    releaseFirstPut();
    await confirming;
    assert.equal(confirmed, true);
    assert.equal(puts.length, 2);
    assert.equal(puts[1]!.state, 'ended');
    assert.equal(puts[1]!.positionMs, 180_000);
  } finally {
    controller.dispose();
  }
});

test('detachForStop preserves progressToken, positionMs, madeAgoMs, and playClockMs for stopPlayback()', async () => {
  let now = 20_000;
  const timers = {now: () => now, setTimer: () => 0, clearTimer: () => {}};
  let releaseFlush!: () => void;
  let emit!: (e: PlayerEvent) => void;
  const obs = {generation: 1, state: 'playing' as const, positionMs: 420_000, rate: 1};
  const player: MediaPlayer = {
    load() {}, play() {}, pause() {}, seek() {}, setRate() {}, selectSidecarSubtitle() {}, dispose() {},
    observe: () => obs,
    onEvent(fn) { emit = fn; return () => {}; },
  };
  const http = {
    send: async (req: {method: string}) => {
      if (req.method === 'POST') return {status: 201, headers: {}, body: session};
      if (req.method === 'PUT') {
        await new Promise<void>(resolve => { releaseFlush = resolve; });
        return {status: 503, headers: {}, body: {error: {code: 'offline'}}};
      }
      return {status: 204, headers: {}};
    },
  };
  const controller = new PlaybackSessionController({http, player, timers});
  try {
    await controller.start({itemId: 'itm_film'});
    emit({type: 'time', observation: obs});
    now += 4000;
    const captured = controller.detachForStop();
    assert.ok(captured, 'detachForStop captures active session receipt before stopPlayback runs');
    assert.equal(controller.getSnapshot().phase, 'idle', 'controller detaches immediately for clean UI release');
    now += 1500;
    releaseFlush();
    await captured!.finalFlush;
    const payload = captured!.finalPayload(0);
    assert.equal(typeof payload, 'object');
    assert.deepEqual(payload, {
      progressToken: session.progressToken,
      positionMs: 420_000,
      madeAgoMs: 5500,
      playClockMs: 4000,
    });
  } finally {
    controller.dispose();
  }
});

test('BUG-067: completed seek immediately reports updated position without waiting for periodic heartbeat', async () => {
  let now = 5_000;
  const timers = {
    now: () => now,
    setTimer: () => 1,
    clearTimer: () => {},
  };
  const puts: {state: string; positionMs: number}[] = [];
  let obs = {generation: 1, state: 'playing' as const, positionMs: 38_000, rate: 1};
  let emit!: (e: PlayerEvent) => void;
  const player: MediaPlayer = {
    load() {}, play() {}, pause() {}, seek() {}, setRate() {}, selectSidecarSubtitle() {}, dispose() {},
    observe: () => obs,
    onEvent(fn) { emit = fn; return () => {}; },
  };
  const http = {
    send: async (req: {method: string; body?: unknown}) => {
      if (req.method === 'POST') return {status: 201, headers: {}, body: session};
      if (req.method === 'PUT') {
        const body = req.body as {state: string; positionMs: number};
        puts.push({state: body.state, positionMs: body.positionMs});
        return {status: 200, headers: {}, body: {state: body.state, generation: 1, lease: {reportEveryMs: 10_000}}};
      }
      return {status: 204, headers: {}};
    },
  };
  const controller = new PlaybackSessionController({http, player, timers});
  try {
    await controller.start({itemId: 'itm_film'});
    emit({type: 'time', observation: obs});
    await settle();
    assert.equal(puts.length, 0, 'periodic time tick waits for timer');
    obs = {generation: 1, state: 'playing' as const, positionMs: 138_000, rate: 1};
    emit({type: 'seeked', observation: obs});
    await settle();
    assert.deepEqual(puts, [{state: 'playing', positionMs: 138_000}], 'completed seek reports immediately');
  } finally {
    controller.dispose();
  }
});

/** A server that never answers, as on a network that has gone without the device noticing. */
function unanswered(t: {mock: typeof test.mock}) {
  let now = 2_000_000, online = false;
  t.mock.method(Date, 'now', () => now);
  const due = new Map<number, {at: number; run: () => void}>();
  let timer = 0;
  const timers = {now: () => now, setTimer: (run: () => void, ms: number) => {due.set(++timer, {at: now + ms, run}); return timer;}, clearTimer: (id: unknown) => {due.delete(id as number);}};
  const pass = async (ms: number) => {
    now += ms;
    for (const [id, each] of [...due]) if (each.at <= now) {due.delete(id); each.run();}
    await settle();
  };
  const kept = new Map<string, OutboxEntry>(), stops: unknown[] = [];
  const store = {list: async () => [...kept.values()], put: async (entry: OutboxEntry) => {kept.set(entry.id, structuredClone(entry));}, delete: async (id: string) => {kept.delete(id);}};
  const api = new HttpLocalApi('https://server.test', 'token', async (_input, init) => {
    if (init?.method === 'POST') return Response.json(session, {status: 201});
    if (init?.method === 'DELETE' && online) {stops.push(JSON.parse(init.body as string)); return new Response(null, {status: 204});}
    return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), {once: true}));
  });
  api.setOutboxSession(viewer);
  return {api, timers, pass, kept, stops, connect: () => {let outbox = api.configureOutbox(store); return {restart() {outbox.dispose(); online = true; outbox = api.configureOutbox(store);}, dispose() {outbox.dispose();}};}};
}

test('a player closed while the network gives no answer still keeps its last position for the reconnect', async t => {
  const net = unanswered(t), outbox = net.connect();
  let emit!: (e: PlayerEvent) => void;
  const player: MediaPlayer = {load() {}, play() {}, pause() {}, seek() {}, setRate() {}, selectSidecarSubtitle() {}, dispose() {},
    observe: () => ({generation: 1, state: 'playing', positionMs: 754_000, rate: 1}), onEvent(fn) {emit = fn; return () => {};}};
  const controller = new PlaybackSessionController({http: localV1Http(net.api), player, timers: net.timers});
  const closing = new AbortController();
  try {
    await controller.start({itemId: 'itm_film'});
    emit({type: 'time', observation: player.observe()});
    const captured = controller.detachForStop()!;
    const stopping = captured.finalFlush.then(() => new SessionsClient(localV1Http(net.api)).stop(captured.sessionId, captured.finalPayload(), closing.signal));
    stopping.catch(() => {});
    await settle();
    assert.equal(net.kept.size, 0, 'the last progress report goes first');
    await net.pass(1000);
    assert.equal(net.kept.size, 1, 'and holds the stop up for a second at most');
    const final = {progressToken: session.progressToken, positionMs: 754_000, madeAgoMs: 1000, playClockMs: 0};
    assert.deepEqual([...net.kept.values()][0]!.body, final);
    // The page or the app goes away: whoever waited for the stop gives up on it.
    closing.abort();
    await assert.rejects(stopping, {name: 'AbortError'});
    assert.equal(net.kept.size, 1, 'giving up the wait does not take the stop back');
    await net.pass(60_000);
    outbox.restart();
    await settle();
    assert.deepEqual(net.stops, [{...final, madeAgoMs: 61_000}]);
    assert.equal(net.kept.size, 0);
  } finally {controller.dispose(); outbox.dispose();}
});

test('a stop whose caller has already given up is still kept, and one without a receipt still ends with its caller', async t => {
  const net = unanswered(t), outbox = net.connect();
  try {
    const client = new SessionsClient(localV1Http(net.api)), gone = AbortSignal.abort();
    await assert.rejects(client.stop('pbs_play', {progressToken: 'receipt-for-this-play', positionMs: 9_000, madeAgoMs: 0, playClockMs: 0}, gone), {name: 'AbortError'});
    await settle();
    assert.equal(net.kept.size, 1);
    await assert.rejects(client.stop('pbs_live', undefined, gone));
    await settle();
    assert.equal(net.kept.size, 1);
  } finally {outbox.dispose();}
});
