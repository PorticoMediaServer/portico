import test from 'node:test';
import assert from 'node:assert/strict';
import {PlaybackService, effectivePosition, type PlaybackApi, type PlaybackSession} from '../src/index.ts';
import {V1ChannelControl, type ChannelView} from '../src/playback-v1/channel-control.ts';
import {EventsClient, type RawStreamEvent} from '../src/playback-v1/events.ts';
import type {V1Http} from '../src/playback-v1/http.ts';
import {ProgressReporter, type ProgressReport} from '../src/playback-v1/progress.ts';
import {PlaybackSessionController} from '../src/playback-v1/sessions.ts';
import type {MediaPlayer, PlayerEvent, PlayerObservation} from '../src/playback-v1/port.ts';
import {FakePlaybackServer, fakeHttp} from '../src/playback-v1/testing/fake-server.ts';
import {V1QueuePlayer} from '../src/playback-v1/v1-queue-player.ts';
import type {NativeListeningV1Control, NativeListeningV1Event} from '../src/playback/native-listening.ts';
import {serverEventsFrom, serverTopicEvents} from '../src/server-events.ts';
import {createControllerTransport} from './helpers/v1-controller-transport.ts';

const settle = async () => {for (let i = 0; i < 12; i++) await new Promise(setImmediate);};
const viewer = {serverId: 'server', authority: 'local' as const, accountId: 'account', profileId: 'profile'};
const reading = (patch: Partial<PlayerObservation>): PlayerObservation => ({generation: 1, state: 'playing', positionMs: 0, rate: 1, ...patch});
const quiet = {setTimer: () => 0, clearTimer: () => {}};

// ── Played time ────────────────────────────────────────────────────

test('a reporter that has stopped counts no more played time, and its successor goes on from what it counted', async () => {
  let now = 0;
  const first = new ProgressReporter({send: async () => ({}), now: () => now, ...quiet});
  first.setGeneration(1); first.observe(reading({}));
  now = 60_000; first.stop();
  now = 90_000;
  assert.equal(first.snapshot().playClockMs, 60_000);
  const sent: ProgressReport[] = [];
  const second = new ProgressReporter({send: async report => {sent.push(report); return {};}, now: () => now, ...quiet, playClockMs: first.snapshot().playClockMs});
  second.setGeneration(2); second.observe(reading({generation: 2}));
  now = 100_000; await second.flush();
  assert.equal(sent[0]!.playClockMs, 70_000);
  second.stop();
});

test('a session planned again after a player failure keeps its played time; a new session starts at zero', async () => {
  let now = 1_000_000, source = {generation: 0};
  const clocks: [string, number][] = [];
  let emit!: (event: PlayerEvent) => void;
  const player: MediaPlayer = {load(s) {source = s;}, play() {}, pause() {}, seek() {}, setRate() {}, selectSidecarSubtitle() {}, dispose() {},
    observe: () => reading({generation: source.generation}), onEvent(fn) {emit = fn; return () => {};}};
  const server = new FakePlaybackServer({maxFailures: 3}), base = fakeHttp(server);
  const http: V1Http = {send: async request => {
    if (request.method === 'PUT') clocks.push([request.path.split('/')[4]!, (request.body as ProgressReport).playClockMs]);
    return base.send(request);
  }};
  const controller = new PlaybackSessionController({http, player, timers: {now: () => now, ...quiet}, reporter: {}});
  try {
    await controller.start({itemId: 'film'}, {state: 'playing'}); await settle();
    emit({type: 'time', observation: reading({generation: source.generation})});
    now += 40_000;
    // The engine's error ends this reporter; the server answers with another way of playing the same session.
    emit({type: 'error', code: 'decode_error', observation: reading({generation: source.generation, state: 'error'})} as PlayerEvent);
    await settle();
    await controller.playerFailed('decode_error'); await settle();
    assert.equal(source.generation, 2);
    emit({type: 'time', observation: reading({generation: 2})});
    now += 5_000; await controller.flush();
    assert.equal(clocks.at(-1)![1], 45_000);
    const session = clocks.at(-1)![0];
    await controller.stop(); await controller.start({itemId: 'other'}, {state: 'playing'}); await settle();
    emit({type: 'time', observation: reading({generation: source.generation})});
    now += 1_000; await controller.flush();
    assert.notEqual(clocks.at(-1)![0], session); assert.equal(clocks.at(-1)![1], 1_000);
  } finally {controller.dispose();}
});

// ── A recovery that never comes ────────────────────────────────────

test('a recovery whose new stream never comes ends in an error, although the failed session was being converted', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const session: PlaybackSession = {id: 'one', generation: 1, streamUrl: '/one', mode: 'hls', duration: 100, resumeSeconds: 0, protocol: 'v1', converting: true};
  const api: PlaybackApi = {createPlayback: async () => session, stopPlayback: async () => {}, progressPlayback: async () => {}, reportPlayerFailure: async () => ({escalates: false, handled: true})};
  const service = new PlaybackService(api, () => 'device', {startupTimeoutMs: 1_000});
  try {
    await service.play('film');
    const {intentId} = service.getSnapshot();
    service.ready(intentId);
    service.engineFailed(intentId, 'decode_error', '', 'The stream stopped.', 1);
    await Promise.resolve(); for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(service.getSnapshot().recovering, true);
    t.mock.timers.tick(999); assert.equal(service.getSnapshot().phase, 'ready');
    t.mock.timers.tick(1); assert.equal(service.getSnapshot().phase, 'error'); assert.equal(service.getSnapshot().recovering, undefined);
  } finally {service.leave();}
});

// ── Channels ───────────────────────────────────────────────────────

const programme = (startsAt: number, endsAt: number, id: string) => ({id, kind: 'vod', state: 'playing', itemId: 'itm_1', versionId: 'ver_1',
  channel: {id: 'chn_lib', startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString()}, lease: {expiresAt: '2099-01-01T00:00:00Z', reportEveryMs: 10_000},
  presentation: {generation: 1, mode: 'direct', url: '/v1/media/file', startPositionMs: 0, engine: 'native', route: 'direct', quality: {}, subtitles: [], decision: {}}});
const reference = {kind: 'library-channel' as const, sourceId: 'server', channelId: 'chn_lib', generation: '1', name: 'Harbour', logoUrl: ''};
const start = Date.parse('2026-11-12T20:00:00Z'), half = 30 * 60_000;

/** A Library Channel at the end of its programme; `next` answers each start after the first. */
async function atProgrammeEnd(t: any, next: (attempt: number) => {status: number; body?: unknown; headers?: Record<string, string>} | Error) {
  t.mock.timers.enable({apis: ['setTimeout']});
  let clock = start + half - 1_000, starts = 0;
  const errors: [string, boolean][] = [], views: ChannelView[] = [];
  const control = new V1ChannelControl({pollMs: 60_000, serverNow: () => clock, http: {send: async request => {
    if (request.method !== 'POST') return {status: 204, headers: {}};
    if (++starts === 1) return {status: 201, headers: {}, body: programme(start, start + half, 'ses_1')};
    const answer = next(starts - 1); if (answer instanceof Error) throw answer;
    return {headers: {}, ...answer};
  }}});
  await control.open(reference, {state: view => views.push(view), error: (message, terminal) => errors.push([message, terminal])});
  await control.observe((half - 1_000) / 1000);
  const pass = async (ms: number) => {for (let left = ms; left > 0; left -= 500) {clock += Math.min(500, left); t.mock.timers.tick(Math.min(500, left)); await settle();}};
  await pass(500);
  return {control, errors, views, pass, starts: () => starts - 1};
}

test('a channel that cannot reach the server at a programme change keeps trying, a little later each time, and goes on', async t => {
  const f = await atProgrammeEnd(t, attempt => attempt < 4 ? attempt === 1 ? new TypeError('Failed to fetch') : {status: 503, body: {error: {code: 'unavailable', message: 'Busy.', retry: 'same_request'}}} : {status: 201, body: programme(start + half, start + 2 * half, 'ses_2')});
  try {
    assert.equal(f.starts(), 1);
    await f.pass(10_000);
    assert.equal(f.starts(), 4, 'after one, two and four seconds');
    assert.ok(f.errors.length > 0 && f.errors.every(([, terminal]) => !terminal), 'the channel never ended');
    assert.equal(f.views.at(-1)?.playbackId, 'ses_2');
  } finally {f.control.close();}
});

test('a refusal at a programme change still ends the channel, and so does a failed first start', async t => {
  const f = await atProgrammeEnd(t, () => ({status: 403, body: {error: {code: 'feature_restricted', message: 'Live TV is off.', retry: 'never'}}}));
  try {await f.pass(60_000); assert.equal(f.starts(), 1); assert.equal(f.errors.at(-1)?.[1], true);} finally {f.control.close();}
  const errors: boolean[] = [];
  const first = new V1ChannelControl({http: {send: async () => ({status: 503, headers: {}, body: {error: {code: 'unavailable', retry: 'same_request'}}})}});
  await first.open(reference, {state() {}, error: (_message, terminal) => errors.push(terminal)});
  assert.deepEqual(errors, [true]);
});

test('Play again while the channel waits to try again tries at once', async t => {
  const f = await atProgrammeEnd(t, attempt => attempt === 1 ? {status: 503, headers: {'Retry-After': '50'}, body: {error: {code: 'unavailable', retry: 'same_request', retryAfterMs: 50_000}}} : {status: 201, body: programme(start + half, start + 2 * half, 'ses_2')});
  try {await f.pass(5_000); assert.equal(f.starts(), 1); f.control.retry(); await settle(); assert.equal(f.starts(), 2); assert.equal(f.views.at(-1)?.playbackId, 'ses_2');}
  finally {f.control.close();}
});

test('a replaced channel stream that cannot be read again is said, not swallowed', async () => {
  const errors: [string, boolean][] = [];
  const control = new V1ChannelControl({pollMs: 60_000, serverNow: () => start, http: {send: async request => {
    if (request.method === 'POST') return {status: 201, headers: {}, body: programme(start, start + half, 'ses_1')};
    if (request.method === 'PATCH') return {status: 410, headers: {}, body: {error: {code: 'stream_replaced', retry: 'never'}}};
    if (request.method === 'GET') return {status: 503, headers: {}, body: {error: {code: 'unavailable', message: 'The server is busy.', retry: 'same_request'}}};
    return {status: 204, headers: {}};
  }}});
  await control.open(reference, {state() {}, error: (message, terminal) => errors.push([message, terminal])});
  try {
    assert.deepEqual(await control.reportFailure('ses_1', 'decode_error', ''), {escalates: false, handled: true});
    await settle(); assert.deepEqual(errors, [['The server is busy.', false]]);
  } finally {control.close();}
});

// ── Hints from the feed ────────────────────────────────────────────

/** A queue player on the fake server, hearing the server's own frames through the one event client. */
function onFakeServer(options: {native?: NativeListeningV1Control} = {}) {
  const server = new FakePlaybackServer(), base = fakeHttp(server), reads: string[] = [];
  const http: V1Http = {send: request => {reads.push(`${request.method} ${request.path.split('?')[0]}`); return base.send(request);}};
  const events = new EventsClient({openStream: (cursor, event, signal) => server.openStream(cursor, event, signal)});
  const api = createControllerTransport(http, {timers: quiet});
  const playback = new PlaybackService(api, () => 'req');
  const player = new V1QueuePlayer({http, api, playback, viewer, events, ...(options.native ? {native: options.native, nativeFor: () => true} : {})});
  events.start(); player.connect();
  return {server, http: base, events, api, playback, player, reads, dispose() {player.dispose(); playback.leave(); api.dispose(); events.stop();}};
}
const feed = (topic: string, id: string, eventId: string): RawStreamEvent => ({id: eventId, event: 'change', data: JSON.stringify({topic, op: 'updated', id})});

test('the fake server speaks only the topics the real feed has', async () => {
  const server = new FakePlaybackServer(), http = fakeHttp(server), topics = new Set<string>(), types: string[] = [], life = new AbortController();
  void server.openStream(undefined, frame => {
    if (frame.event === 'change') topics.add((JSON.parse(frame.data) as {topic: string}).topic);
    types.push(...serverEventsFrom(frame).map(event => event.type));
  }, life.signal).catch(() => {});
  await http.send({method: 'POST', path: '/v1/playback/sessions', headers: {'Idempotency-Key': 'k'}, body: {itemId: 'film'}}); await settle();
  life.abort();
  assert.ok(topics.size > 0);
  for (const topic of topics) assert.ok(Object.hasOwn(serverTopicEvents, topic), `${topic} is not a topic the server sends`);
  assert.ok(!types.includes('stream.unknown'));
});

test('another device\'s playback makes the queue check its header, and read its window only when it moved', async () => {
  const f = onFakeServer();
  try {
    await f.player.playItem('film'); await new Promise(resolve => setTimeout(resolve, 150)); await settle();
    f.reads.length = 0;
    f.events.deliver(serverEventsFrom(feed('playback', f.playback.getSnapshot().session!.id, 'own-1'))[0]!);
    await new Promise(resolve => setTimeout(resolve, 130));
    assert.deepEqual(f.reads, [], 'its own session is not news about the queue');
    for (let i = 0; i < 5; i++) f.events.deliver(serverEventsFrom(feed('playback', 'pbs_other', 'other-' + i))[0]!);
    await new Promise(resolve => setTimeout(resolve, 130)); await settle();
    assert.equal(f.reads.length, 1, 'one header read for all five');
    assert.match(f.reads[0]!, /^GET \/v1\/queues\/[^/]+$/);
  } finally {f.dispose();}
});

test('a gapless successor that starts after the viewer has moved on is ended, not left holding a stream', async () => {
  const stopped: string[] = [];
  const f = onFakeServer();
  try {
    await f.player.playItem('film'); await settle();
    const stop = f.api.stopPlayback.bind(f.api);
    f.api.stopPlayback = async (id: string) => {stopped.push(id); return stop(id).catch(() => {});};
    let commit!: (value: unknown) => void;
    const internals = f.player as unknown as {client: {commitNext: unknown}; prepared: unknown; audioReadyToken: string; generation: number; listening: {mayTransition: unknown}};
    internals.client.commitNext = () => new Promise(resolve => {commit = resolve;});
    internals.prepared = {token: 'edge', queueId: 'queue', itemId: 'song2', expiresAtMs: Date.now() + 60_000, durationSeconds: 8};
    internals.audioReadyToken = 'edge'; internals.listening.mayTransition = () => true;
    f.playback.getSnapshot = (get => () => ({...get(), audioEffects: {...get().audioEffects, prepared: {token: 'edge'} as never}}))(f.playback.getSnapshot.bind(f.playback));
    const committing = f.player.commitAudio('edge'); await settle();
    internals.generation++;
    commit({queue: {}, session: {id: 'successor'}}); await committing;
    assert.deepEqual(stopped, ['successor']);
  } finally {f.dispose();}
});

// ── The native owner ───────────────────────────────────────────────

test('a native owner repeating itself keeps the objects on screen; its position still moves', async () => {
  let sink: ((event: NativeListeningV1Event) => void) | undefined;
  const native = {action: async () => {}, advance: async () => {}, refresh: async () => {}, deadlines: async () => {}, detach: async () => {}, adopt: async () => {}} as unknown as NativeListeningV1Control;
  const service = new PlaybackService({createPlayback: async () => {throw new Error('unused');}, stopPlayback: async () => {}, progressPlayback: async () => {}}, () => 'id');
  const event = (sequence: number, positionSeconds: number, patch: object = {}) => structuredClone({owner: 'native', sequence, intent: 'playing', rate: 1, positionSeconds, observed: true, ready: true, seeking: false, ended: false,
    error: null, terminal: false, route: 'speaker', deadlines: {sleepAtMs: null, passoutAtMs: null}, commandRevision: 1, binding: null, session: {id: 's', itemId: 'song'}, durationSeconds: 200, queue: null, lastSeq: sequence, ...patch}) as unknown as NativeListeningV1Event;
  const session = (): PlaybackSession => ({id: 's', generation: 1, streamUrl: '/s', mode: 'direct', duration: 200, resumeSeconds: 0, protocol: 'v1'});
  sink = value => service.applyNativeQueueEvent(value, session());
  await service.adoptNativeQueueSession('song', service.getSnapshot().intentId, native, async () => sink!(event(1, 1)));
  const before = service.getSnapshot();
  sink(event(2, 2)); sink(event(3, 3));
  const after = service.getSnapshot();
  assert.equal(after.positionSeconds, 3);
  for (const field of ['nativeListening', 'session', 'audioEffects', 'listeningDeadlines'] as const) assert.equal(after[field], before[field], field);
  sink(event(3, 9)); assert.equal(service.getSnapshot().positionSeconds, 3, 'an event already taken is not taken again');
  sink(event(4, 4, {intent: 'paused', commandRevision: 2}));
  assert.notEqual(service.getSnapshot().nativeListening, before.nativeListening); assert.equal(service.getSnapshot().nativeListening?.commandRevision, 2);
  assert.equal(service.getSnapshot().session, before.session);
  service.leave();
});

test('the effective position is where a seek is going until it lands', () => {
  assert.equal(effectivePosition({positionSeconds: 10}), 10);
  assert.equal(effectivePosition({positionSeconds: 10, pendingSeek: {revision: 1, positionSeconds: 70}}), 70);
  assert.equal(effectivePosition({positionSeconds: 10, pendingSeek: {revision: 1, positionSeconds: 0}}), 0);
});
