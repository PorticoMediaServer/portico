import test from 'node:test';
import assert from 'node:assert/strict';
import {PlaybackService} from '../src/index.ts';
import {EventsClient} from '../src/playback-v1/events.ts';
import type {V1Http, V1Request} from '../src/playback-v1/http.ts';
import {FakePlaybackServer, fakeHttp} from '../src/playback-v1/testing/fake-server.ts';
import {V1QueuePlayer} from '../src/playback-v1/v1-queue-player.ts';
import {createControllerTransport} from './helpers/v1-controller-transport.ts';

const settle = async () => {for (let i = 0; i < 12; i++) await new Promise(setImmediate);};
const viewer = {serverId: 'server', authority: 'local' as const, accountId: 'account', profileId: 'profile'};

/** A device keeps one video queue: a film started in another tab of the same browser retires the queue played here. */
function tab() {
  const server = new FakePlaybackServer(), base = fakeHttp(server), sent: V1Request[] = [];
  let refuse = false;
  const http: V1Http = {send: async request => {
    sent.push(request);
    if (refuse && request.method === 'POST' && request.path === '/v1/queues') throw new TypeError('Failed to fetch');
    return base.send(request);
  }};
  const events = new EventsClient({openStream: server.openStream});
  const api = createControllerTransport(http, {timers: {setTimer: () => 0, clearTimer: () => {}}});
  const playback = new PlaybackService(api, () => 'req');
  const player = new V1QueuePlayer({http, api, playback, viewer, events});
  events.start(); player.connect();
  const header = () => (player as unknown as {header: {id: string}}).header;
  return {
    server, playback, player, sent, header, refuseQueues(on: boolean) { refuse = on; },
    titles: () => (player as unknown as {window: {itemId: string}[]}).window.map(entry => entry.itemId),
    current: () => playback.getSnapshot().session?.itemId ?? playback.getSnapshot().itemId,
    /** The other tab starts its own film, and this one's playback fails. */
    async lose(positionSeconds: number) {
      await base.send({method: 'POST', path: '/v1/queues', headers: {'Idempotency-Key': 'other-tab'}, body: {source: {items: {ids: ['another-film']}}}});
      const {intentId} = playback.getSnapshot();
      playback.ready(intentId); playback.seek(positionSeconds);
      playback.fail(intentId, 'stream_gone');
      await settle();
    },
    created: (from: number) => sent.slice(from).filter(request => request.method === 'POST' && request.path === '/v1/queues').map(request => request.body as Record<string, any>),
    dispose() { player.dispose(); playback.leave(); api.dispose(); events.stop(); },
  };
}
async function over(run: (t: ReturnType<typeof tab>) => Promise<void>) {
  const t = tab();
  try { await run(t); } finally { t.dispose(); }
}

test('trying again after the queue was retired makes it again, on the entry that was playing', () => over(async t => {
  await t.player.playSegments([{source: {items: {ids: ['one', 'two', 'three']}}, anchor: {itemId: 'two'}}]); await settle();
  assert.equal(t.current(), 'two');
  const lost = t.header().id, mark = t.sent.length;
  await t.lose(42);
  assert.equal(t.server.queue(lost), undefined);
  await t.player.check(); await settle();
  assert.equal(t.current(), 'two');
  assert.notEqual(t.header().id, lost);
  assert.equal(t.created(mark).length, 1);
  const start = t.sent.slice(mark).filter(request => request.method === 'POST' && request.path === '/v1/playback/sessions').at(-1)!;
  assert.equal((start.body as {startPositionMs?: number}).startPositionMs, 42_000);
  assert.deepEqual(t.titles(), ['one', 'two', 'three'], 'what came before and after it is still there');
}));

test('a title added to the queue later is tried again alone, never replaced by the queue\'s first title', () => over(async t => {
  await t.player.playEntries([{itemId: 'one'}, {itemId: 'two'}] as never); await settle();
  // The queue was made from two titles; what plays is one that its source does not name.
  (t.player as unknown as {played: unknown}).played = {queueId: t.header().id, input: [{source: {items: {ids: ['elsewhere']}}}]};
  await t.lose(10);
  const mark = t.sent.length;
  await t.player.check(); await settle();
  assert.equal(t.created(mark).length, 2, 'the source is tried, and does not hold the title');
  assert.equal(t.current(), 'one');
}));

test('trying again while the server is out of reach keeps the failure and says why', () => over(async t => {
  await t.player.playItem('film'); await settle();
  await t.lose(30);
  t.refuseQueues(true);
  await t.player.check(); await settle();
  assert.equal(t.playback.getSnapshot().phase, 'error');
  assert.ok(t.playback.getSnapshot().error);
  t.refuseQueues(false);
  await t.player.check(); await settle();
  assert.equal(t.current(), 'film');
  assert.notEqual(t.playback.getSnapshot().phase, 'error');
}));

test('a queue the server no longer has is asked about once', () => over(async t => {
  await t.player.playItem('film'); await settle();
  await t.server.handle({method: 'DELETE', path: '/v1/queues/' + t.header().id, headers: {}});
  const mark = t.sent.length;
  for (let report = 0; report < 4; report++) { t.server.publish('playback', {id: 'another-session'}); await new Promise(resolve => setTimeout(resolve, 130)); }
  assert.equal(t.sent.slice(mark).filter(request => request.method === 'GET' && request.path.startsWith('/v1/queues/')).length, 1);
}));
