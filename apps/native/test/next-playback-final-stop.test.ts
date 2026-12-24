import test from 'node:test';
import assert from 'node:assert/strict';
import {HttpLocalApi, type LocalSession} from '../../../packages/client-core/src/http.ts';
import type {OutboxEntry} from '../../../packages/client-core/src/outbox.ts';
import {localV1Http} from '../../../packages/client-core/src/playback-v1/local-http.ts';
import {FakePlaybackServer} from '../../../packages/client-core/src/playback-v1/testing/fake-server.ts';
import {NativePlayback} from '../src-next/platform/playback/native-playback.ts';

const settle = async () => {for (let i = 0; i < 30; i++) await new Promise(done => setImmediate(done));};
const viewer = {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile'} as const;

/** The playback path over the app's own server client and its stored writes, playing one film whose session has a receipt. */
async function playing(seconds: number) {
  const server = new FakePlaybackServer(), sent: {method: string; path: string; body?: any}[] = [], kept = new Map<string, OutboxEntry>();
  let online = true;
  const api = new HttpLocalApi('https://server.test', 'token', async (input, init) => {
    const url = new URL(String(input)), path = url.pathname + url.search, method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({method, path, body});
    if (!online) throw new TypeError('Failed to fetch');
    const answer = await server.handle({method, path, headers: Object.fromEntries(new Headers(init?.headers).entries()), body});
    if (answer.status === 204) return new Response(null, {status: 204});
    const held = answer.body as {presentation?: object} | undefined;
    return Response.json(held?.presentation ? {...held, progressToken: 'receipt'} : held ?? null, {status: answer.status, headers: answer.headers});
  });
  api.setOutboxSession({accessToken: 'token', expiresAt: '2099-01-01T00:00:00Z', authorizationHorizon: '2099-01-02T00:00:00Z', tokenGeneration: '1',
    sessionFamilyId: 'family', viewer: {...viewer, role: 'member'}} as LocalSession);
  const outbox = api.configureOutbox({list: async () => [...kept.values()], put: async entry => {kept.set(entry.id, structuredClone(entry));}, delete: async id => {kept.delete(id);}});
  const path = new NativePlayback({http: localV1Http(api)});
  const {session, playback} = await path.transport.start({itemId: 'film'}, {state: 'playing'}, 'final-stop-start-00001', 180);
  let snapshot: object = {intentId: 1, phase: 'ready', intent: 'playing', session: playback, duration: 180}, changed = () => {};
  const service: any = {getSnapshot: () => snapshot, subscribe: (listener: () => void) => {changed = listener; return () => {changed = () => {};};}, installPresentation() {}};
  path.bind(service);
  path.engineFact({type: 'progress', binding: {sessionId: session.id, generation: session.presentation.generation}, position: seconds, paused: false} as never);
  assert.equal(path.controller.getSnapshot().observation?.positionMs, seconds * 1000);
  const stops = (mark = 0) => sent.slice(mark).filter(request => request.method === 'DELETE' && request.path.includes(session.id));
  return {path, id: session.id, leave() {snapshot = {intentId: 2, phase: 'idle', intent: 'paused', duration: 0}; changed();}, kept, outbox, sent, stops, offline(on: boolean) {online = !on;}, close() {path.dispose(); outbox.dispose();}};
}
const place = (body: any) => [body?.positionMs, body?.progressToken];

test('a stop sent after the queue let go of the session carries the last place and its receipt', async () => {
  const t = await playing(75.4);
  try {
    t.path.transport.forget(t.id);
    assert.equal(t.path.controller.getSnapshot().session, undefined, 'the player lets go at once');
    assert.equal(t.path.session(t.id), undefined);
    await settle(); // The cleanup that sends the stop waits for storage first.
    await t.path.transport.stopPlayback(t.id);
    assert.deepEqual(t.stops().map(stop => place(stop.body)), [[75_400, 'receipt']]);
  } finally {t.close();}
});

test('a stop out of reach of the server is stored with the last place and delivered on reconnecting', async () => {
  const t = await playing(168.6);
  try {
    t.offline(true);
    t.path.transport.forget(t.id);
    await t.path.transport.stopPlayback(t.id);
    const waiting = [...t.kept.values()].filter(entry => entry.method === 'DELETE' && entry.path.includes(t.id));
    assert.deepEqual(waiting.map(entry => place(entry.body)), [[168_600, 'receipt']], 'the stop is stored, so it outlives the app');
    t.offline(false);
    const mark = t.sent.length;
    t.outbox.wake();
    await settle();
    assert.deepEqual(t.stops(mark).map(stop => place(stop.body)), [[168_600, 'receipt']]);
    assert.ok(Number(t.stops(mark)[0]!.body.madeAgoMs) >= 0, 'how long ago it was heard goes with it, so it cannot replace a newer place');
    assert.equal([...t.kept.values()].some(entry => entry.path.includes(t.id)), false);
  } finally {t.close();}
});

for (const left of [false, true]) test(`closing the playback path keeps the last place for the stop that follows${left ? ' when the title was left just before' : ''}`, async () => {
  const t = await playing(42);
  try {
    if (left) t.leave();
    t.path.dispose();
    assert.equal(t.path.controller.getSnapshot().session, undefined);
    await t.path.transport.stopPlayback(t.id);
    assert.deepEqual(t.stops().map(stop => place(stop.body)), [[42_000, 'receipt']]);
  } finally {t.close();}
});

test('a session the server moved past is owed no stop', async () => {
  const t = await playing(30);
  try {
    t.path.transport.retire(t.id);
    assert.equal(t.path.controller.getSnapshot().session, undefined);
    await t.path.transport.stopPlayback(t.id);
    assert.deepEqual(t.stops(), []);
  } finally {t.close();}
});
