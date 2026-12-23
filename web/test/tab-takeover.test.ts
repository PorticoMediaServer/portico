import assert from 'node:assert/strict';
import test from 'node:test';
import {PlaybackService} from '@core/playback-service.ts';
import type {V1Http, V1Request} from '@core/playback-v1/http.ts';
import {FakePlaybackServer, fakeHttp} from '@core/playback-v1/testing/fake-server.ts';
import {V1QueuePlayer} from '@core/playback-v1/v1-queue-player.ts';
import {OwnStarts} from '../src/platform/playback/own-starts.ts';
import {WebPlayback} from '../src/platform/playback/web-playback.ts';
import {pageRig, settle} from './helpers/player-ports.ts';

/** One tab's whole playback path. `replacing` runs while its start or queue move is on its way to the server. */
function tab() {
  const server = new FakePlaybackServer(), inner = fakeHttp(server), own = pageRig(() => 'http://server.test');
  let replacing: ((request: V1Request) => void | Promise<void>) | undefined, refuse = false;
  const http: V1Http = {send: async request => {
    if (request.method === 'POST' && /advance$|\/playback\/sessions$/.test(request.path)) {
      await replacing?.(request);
      if (refuse) return {status: 409, headers: {}, body: {error: {code: 'stream_limit', message: 'Busy', retry: false}}};
    }
    // The stand-in server spells the queue move with a colon, wants the queue's revision and wraps the queue in its
    // answer; the real one does none of these. Every title is a file the page plays itself.
    const move = request.path.endsWith('/advance');
    const answer = await inner.send(!move ? request : {...request, path: request.path.replace('/advance', ':advance'), headers: {...request.headers, 'If-Match': queue.getSnapshot().view!.queue.revision}});
    const body = answer.body as {queue?: unknown; id?: string; presentation?: object} | undefined;
    if (move && body?.queue) return {...answer, body: body.queue};
    if (request.path.includes('/entries')) return {...answer, body: {...body, revision: String((((await inner.send({method: 'GET', path: request.path.split('/entries')[0]!})).body as {revision: string}).revision))}};
    return body?.presentation ? {...answer, body: {...body, presentation: {...body.presentation, mode: 'direct', url: `/v1/media/${body.id}`}}} : answer;
  }};
  const ownStarts: OwnStarts = new OwnStarts(() => [web.controller.getSnapshot().session?.id, service.getSnapshot().session?.id]);
  const watched: V1Http = {send: request => ownStarts.watch(request, http.send(request))};
  const web = new WebPlayback({http: watched, ownStarts, mediaUrl: path => 'http://server.test' + path, timers: {setTimer: () => 0, clearTimer: () => {}}, createPlayer: () => own.player});
  const service = new PlaybackService(web.transport, () => 'req');
  const queue = new V1QueuePlayer({http: watched, api: web.transport, playback: service, viewer: {serverId: 'server', authority: 'local', accountId: 'account', profileId: 'profile'}});
  const offs = [web.bind(service, queue), queue.connect(), web.mount({} as never)];
  return {server, own, web, service, queue,
    next: () => { const {id, revision} = queue.getSnapshot().view!.queue; return queue.next(id, revision); },
    /** The server ends the held session because this device started another, and says so. */
    async replaced(id = service.getSnapshot().session!.id) { server.endSession(id, 'replaced'); await web.transport.sessionChanged(id); },
    during: (run: typeof replacing) => { replacing = run; }, refuse: (on: boolean) => { refuse = on; },
    dispose() { for (const off of offs) off(); queue.dispose(); web.dispose(); service.leave(); }};
}

test('a video another tab took over says so, and Resume takes it back where it was', async () => {
  const t = tab();
  try {
    await t.queue.playSegments([{source: {items: {ids: ['film-1', 'film-2', 'film-3']}}}]);
    await settle(); await t.own.open(); await t.own.at(61_000); (t.own.player as {tick?(): void}).tick?.(); await settle();
    const first = t.service.getSnapshot().session!.id;
    await t.replaced();
    await settle();
    assert.deepEqual([t.service.getSnapshot().phase, t.service.getSnapshot().ended?.reason], ['error', 'replaced']);
    await t.service.retry();
    await settle();
    const back = t.service.getSnapshot();
    assert.notEqual(back.session?.id, first);
    assert.deepEqual([back.ended, back.error, back.intent], [undefined, undefined, 'playing']);
    assert.equal(back.pendingSeek?.positionSeconds ?? back.session?.resumeSeconds, 61, 'it goes on where this tab had it');
  } finally { t.dispose(); }
});

test('a takeover first noticed as refused media says so, also after the title was already restarted once', async () => {
  const t = tab();
  try {
    await t.queue.playSegments([{source: {items: {ids: ['film-1', 'film-2', 'film-3']}}}]);
    await settle();
    const first = t.service.getSnapshot().session!.id;
    // The media address ran out while the session lived on: the title starts again by itself.
    await t.own.refuse(410); await settle();
    const second = t.service.getSnapshot();
    assert.notEqual(second.session?.id, first, 'the title was restarted once');
    assert.equal(second.ended, undefined);
    // The server ends the new session and refuses its media, and no notice of the ending arrives.
    t.server.endSession(second.session!.id, 'replaced');
    await t.own.refuse(410); await settle();
    const over = t.service.getSnapshot();
    assert.deepEqual([over.phase, over.ended?.reason], ['error', 'replaced']);
  } finally { t.dispose(); }
});

test('media refused for a session the server still has fails as an unavailable stream after its one restart', async () => {
  const t = tab();
  try {
    await t.queue.playSegments([{source: {items: {ids: ['film-1', 'film-2', 'film-3']}}}]);
    await settle();
    await t.own.refuse(410); await settle();
    const second = t.service.getSnapshot().session!.id;
    await t.own.refuse(410); await settle();
    const over = t.service.getSnapshot();
    assert.deepEqual([over.phase, over.error, over.ended, over.session?.id], ['error', 'stream_gone', undefined, second]);
  } finally { t.dispose(); }
});

test('the queue moving on is not a takeover, even when the notice overtakes its answer', async () => {
  const t = tab();
  try {
    await t.queue.playSegments([{source: {items: {ids: ['film-1', 'film-2', 'film-3']}}}]);
    await settle(); await t.own.open(); await t.own.at(5_000);
    const first = t.service.getSnapshot().session!.id, seen: unknown[] = [];
    const off = t.service.subscribe(() => { const ended = t.service.getSnapshot().ended; if (ended) seen.push(ended); });
    t.during(() => t.replaced(first));
    await t.next();
    t.during(undefined);
    await t.web.transport.sessionChanged(first);
    await settle();
    off();
    assert.deepEqual(seen, []);
    assert.notEqual(t.service.getSnapshot().session?.id, first);
    await t.replaced();
    assert.equal(t.service.getSnapshot().ended?.reason, 'replaced', 'a later takeover of the next title is still told');
  } finally { t.dispose(); }
});

test('a takeover that arrives while this tab\'s own move is refused is told once the move has failed', async () => {
  const t = tab();
  try {
    await t.queue.playSegments([{source: {items: {ids: ['film-1', 'film-2', 'film-3']}}}]);
    await settle(); await t.own.open(); await t.own.at(5_000);
    const first = t.service.getSnapshot().session!.id;
    t.refuse(true);
    t.during(async () => { await t.replaced(first); assert.equal(t.service.getSnapshot().ended, undefined, 'nothing is said before the outcome is known'); });
    await t.next().catch(() => {});
    await settle();
    assert.equal(t.service.getSnapshot().ended?.reason, 'replaced');
  } finally { t.dispose(); }
});

test('only commands that start a session on this device count as its own start', async () => {
  for (const [method, path, own] of [
    ['POST', '/v1/playback/sessions', true], ['POST', '/v1/queues/q1/advance', true], ['POST', '/v1/queues/q1:commit-next', true],
    ['GET', '/v1/playback/sessions', false], ['PATCH', '/v1/playback/sessions/held', false], ['POST', '/v1/queues', false], ['POST', '/v1/playback/sessions/held/progress', false],
  ] as const) {
    const starts = new OwnStarts(() => ['held']), answered = {status: 200, headers: {}};
    let answer!: (response: typeof answered) => void;
    const done = starts.watch({method, path}, new Promise(resolve => { answer = resolve; }));
    assert.equal(starts.replacing('held', () => {}), own, `${method} ${path}`);
    answer(answered);
    assert.equal(await done, answered, 'the answer is passed on as it is');
    assert.equal(starts.replacing('held', () => {}), own, `${method} ${path} after its answer`);
  }
});
