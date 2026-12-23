import assert from 'node:assert/strict';
import test from 'node:test';
import {runtimeRig, settle} from './helpers/runtime-rig.ts';

type Rig = ReturnType<typeof runtimeRig>;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function rig(run: (t: Rig) => Promise<void>, options?: Parameters<typeof runtimeRig>[0]) {
  const t = runtimeRig(options);
  try { await run(t); } finally { t.dispose(); }
}
/** The server ended this tab's playback, and the tab has heard. */
async function end(t: Rig, reason: string) {
  const id = t.sessionId();
  t.server.endSession(id, reason as never);
  await (t.runtime as unknown as {stack: {web: {transport: {sessionChanged(id: string): Promise<void>}}}}).stack.web.transport.sessionChanged(id);
  await settle();
}
const expanded = (t: Rig) => t.snapshot().dock.local?.expanded;
const queueId = (t: Rig) => (t.runtime as unknown as {stack: {queue: {header: {id: string}}}}).stack.queue.header.id;
const queueReads = (t: Rig, mark: number) => t.since(mark).filter(sent => sent.method === 'GET' && sent.path.startsWith('/v1/queues/'));

for (const reason of ['replaced', 'terminated', 'paused_timeout']) test(`a film that ended mid-way (${reason}) opens the player once and stays closed when it is closed`, () => rig(async t => {
  await t.play('film-1', 60);
  await end(t, reason);
  assert.equal(t.snapshot().playback.phase, 'error');
  assert.ok(t.fence(), 'the failed playback is still the one the buttons act on');
  assert.equal(expanded(t), true);
  t.runtime.collapse(t.fence());
  assert.equal(expanded(t), false);
  // Every update runs the same policy again; none of them may undo the viewer's choice.
  t.server.publish('playback', {id: 'another-session'});
  await pause(200);
  assert.equal(expanded(t), false);
}));

test('a stream the server keeps refusing can be closed, or tried again from the same place', () => rig(async t => {
  await t.runtime.play('film-1', 60); await settle();
  // The first refusal is recovered without the viewer, with a new session; the second is theirs to answer.
  await t.page().refuse(410); await pause(20);
  await t.page().refuse(410); await pause(20);
  const failed = t.snapshot().playback;
  assert.deepEqual([failed.phase, failed.ended ?? null], ['error', null]);
  assert.equal(expanded(t), true);
  t.runtime.collapse(t.fence());
  await pause(20);
  assert.equal(expanded(t), false);
  assert.equal(t.runtime.canRetryFailure(t.fence()), true);
  await t.runtime.retryFailure(t.fence());
  await settle(); await t.page().open();
  assert.deepEqual([t.snapshot().playback.phase, t.snapshot().playback.itemId, Math.round(t.snapshot().playback.positionSeconds)], ['ready', 'film-1', 60]);
}));

test('an error while the film plays in the dock opens the player by itself', () => rig(async t => {
  await t.play('film-1', 60);
  t.runtime.collapse(t.fence());
  assert.equal(expanded(t), false);
  await end(t, 'replaced');
  assert.equal(expanded(t), true);
}));

test('ending the failed playback clears the player, and another film starts after it', () => rig(async t => {
  await t.play('film-1', 60);
  await end(t, 'replaced');
  await t.runtime.stop(t.fence());
  await settle();
  assert.equal(t.snapshot().fence ?? null, null);
  assert.equal(t.snapshot().dock.local ?? null, null);
  await t.play('film-2', 5);
  assert.deepEqual([t.snapshot().playback.phase, t.snapshot().playback.itemId], ['ready', 'film-2']);
}));

test('Resume is offered when the playback was taken over or ran out, and not when it was ended on purpose', async () => {
  for (const [reason, offered] of [['replaced', true], ['paused_timeout', true], ['restored', true], ['terminated', false]] as const) await rig(async t => {
    await t.play('film-1', 60);
    await end(t, reason);
    assert.equal(t.runtime.canRetryFailure(t.fence()), offered, reason);
  });
});

test('Resume carries on from the same place although the other tab retired this one\'s queue', () => rig(async t => {
  await t.play('film-1', 60);
  const ended = t.sessionId(), queue = queueId(t);
  assert.ok(t.server.queue(queue));
  await end(t, 'replaced');
  await t.server.handle({method: 'DELETE', path: '/v1/queues/' + queue, headers: {}});
  assert.equal(t.server.queue(queue), undefined);
  const mark = t.sent.length;
  await t.runtime.retryFailure(t.fence());
  await settle(); await t.page().open(); await settle();
  assert.equal(t.snapshot().playback.itemId, 'film-1');
  assert.notEqual(t.sessionId(), ended);
  assert.notEqual(t.snapshot().playback.phase, 'error');
  assert.equal(t.snapshot().playback.ended ?? null, null);
  assert.equal(Math.round(t.snapshot().playback.positionSeconds), 60);
  assert.equal(t.since(mark).filter(sent => sent.method === 'POST' && sent.path === '/v1/queues').length, 1);
}));

test('a tab that lost playback reads its queue no more, however often the other tab reports', () => rig(async t => {
  await t.play('film-1', 60);
  t.server.publish('playback', {id: 'another-session'});
  await pause(200);
  assert.ok(queueReads(t, 0).length > 0, 'while it plays, another session\'s news is a reason to look');
  await end(t, 'replaced');
  const mark = t.sent.length;
  for (let report = 0; report < 4; report++) { t.server.publish('playback', {id: 'another-session'}); await pause(130); }
  assert.deepEqual(queueReads(t, mark), []);
}));

test('Close sends the exact last place with the session\'s receipt', () => rig(async t => {
  await t.play('film-1', 60);
  await t.page().at(75_400);
  const id = t.sessionId(), mark = t.sent.length;
  await t.runtime.stop(t.fence());
  await pause(50);
  const stops = t.since(mark).filter(sent => sent.method === 'DELETE' && sent.path.includes(id));
  assert.equal(stops.length, 1);
  assert.deepEqual([stops[0]!.body?.positionMs, stops[0]!.body?.progressToken], [75_400, 'receipt']);
}, {progressToken: 'receipt'}));

test('Close out of reach of the server keeps the exact last place and delivers it on reconnecting', () => rig(async t => {
  await t.play('film-1', 60);
  await t.page().at(168_600);
  const id = t.sessionId();
  t.offline(true);
  await t.runtime.stop(t.fence());
  await pause(50);
  const waiting = [...t.kept.values()].filter(entry => entry.method === 'DELETE' && entry.path.includes(id));
  assert.equal(waiting.length, 1, 'the stop is stored, so it outlives the tab');
  assert.deepEqual([(waiting[0]!.body as {positionMs?: number}).positionMs, (waiting[0]!.body as {progressToken?: string}).progressToken], [168_600, 'receipt']);
  t.offline(false);
  const mark = t.sent.length;
  t.outbox.wake();
  await pause(50);
  const [stop, ...again] = t.since(mark).filter(sent => sent.method === 'DELETE' && sent.path.includes(id));
  assert.deepEqual([stop?.body?.positionMs, stop?.body?.progressToken, again.length], [168_600, 'receipt', 0]);
  assert.ok(Number(stop?.body?.madeAgoMs) >= 0, 'how long ago it was heard goes with it, so it cannot replace a newer place');
  assert.equal([...t.kept.values()].some(entry => entry.path.includes(id)), false);
}, {progressToken: 'receipt'}));
