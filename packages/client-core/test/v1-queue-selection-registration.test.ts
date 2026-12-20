import test from 'node:test';
import assert from 'node:assert/strict';
import {QueueSelectionRegistrations, retireQueuedSelectionRegistration} from '../src/playback-v1/selection-registration.ts';
import {createControllerTransport} from './helpers/v1-controller-transport.ts';
import {FakePlaybackServer, fakeHttp} from '../src/playback-v1/testing/fake-server.ts';
import type {Session} from '../src/playback-v1/types.ts';

// Identity and generation deliberately stay unchanged across registrations.
const session = {id: 'occurrence', presentation: {generation: 7}} as Session;
function fixture() {
  const registrations = new QueueSelectionRegistrations();
  let present = false, forgotten = 0;
  const receipt = () => registrations.capture(session.id, () => !present, () => {forgotten++; registrations.changed(session.id); return true;});
  return {registrations, receipt, register: () => {present = true; registrations.changed(session.id);}, get forgotten() {return forgotten;}};
}

test('known absence is exact: same-id registration and an absent/registered/absent cycle retire the original receipt', async () => {
  const f = fixture(), original = f.receipt(); let stops = 0;
  f.register();
  assert.equal(original.current(), false);
  assert.equal(await retireQueuedSelectionRegistration(session, original, () => {stops++; return true;}, () => true), false);
  assert.equal(stops, 0); assert.equal(f.forgotten, 0);
  const ledger = new QueueSelectionRegistrations();
  const receipt = ledger.capture(session.id, () => true, () => true);
  ledger.changed(session.id); ledger.changed(session.id);
  assert.equal(receipt.current(), false, 'an identical id/generation cannot revive a receipt');
});

test('only explicit true retirement under unchanged registration and ownership forgets the original', async () => {
  for (const result of [false, undefined, 'throw', true] as const) {
    const f = fixture(), receipt = f.receipt();
    const retire = async () => {if (result === 'throw') throw new Error('principal refused'); return result as boolean;};
    assert.equal(await retireQueuedSelectionRegistration(session, receipt, retire, () => true), result === true);
    assert.equal(f.forgotten, result === true ? 1 : 0);
  }
  const f = fixture();
  assert.equal(await retireQueuedSelectionRegistration(session, f.receipt(), undefined, () => true), false);
  assert.equal(await retireQueuedSelectionRegistration(session, undefined, () => true, () => true), false);
  assert.equal(f.forgotten, 0);
});

test('a delayed original-principal answer cannot forget re-registration or later accepted ownership', async () => {
  for (const replacement of ['registration', 'ownership'] as const) {
    const f = fixture(), receipt = f.receipt(); let owned = false, finish!: (retired: boolean) => void;
    const pending = retireQueuedSelectionRegistration(session, receipt, (_session, safe) => {
      assert.equal(safe(), true); return new Promise<boolean>(resolve => {finish = resolve;});
    }, () => !owned);
    if (replacement === 'registration') f.register(); else owned = true;
    finish(true);
    assert.equal(await pending, false); assert.equal(f.forgotten, 0);
  }
});

test('receipt eviction closes old ownership without id ABA revival', () => {
  const ledger = new QueueSelectionRegistrations();
  const original = ledger.capture(session.id, () => true, () => true);
  for (let i = 0; i < 129; i++) ledger.changed(`other-${i}`);
  ledger.capture(session.id, () => true, () => true);
  assert.equal(original.current(), false);
});


test('controller transport receipt belongs to the returned adoption, never a later registration of the same object', async () => {
  const api = createControllerTransport(fakeHttp(new FakePlaybackServer()), {timers: {setTimer: () => 0, clearTimer: () => {}}});
  try {
    const {session, playback} = await api.start({itemId: 'movie'}, {state: 'playing'}, 'registration-source-000000');
    const first = api.selectionRegistration!(session.id, playback)!;
    assert.equal(first.current(), true);
    assert.equal(api.selectionRegistration!(session.id), undefined, 'id possession cannot acquire an existing registration');
    const next = api.adopt(session, 120), second = api.selectionRegistration!(session.id, next)!;
    assert.equal(first.current(), false); assert.equal(second.current(), true);
    assert.equal(first.forget(() => true), false); assert.equal(second.current(), true);
    api.forget(session.id);
  } finally { api.dispose(); }
});

function preparationTimers() {
  const jobs = new Map<number, () => void>(); let id = 0;
  return {
    timers: {setTimer: (fn: () => void) => {jobs.set(++id, fn); return id;}, clearTimer: (timer: unknown) => {jobs.delete(timer as number);}},
    fire: () => {const job = jobs.entries().next().value; assert.ok(job, 'a real preparation wait is installed'); jobs.delete(job[0]); job[1]();},
    pending: () => jobs.size
  };
}
const settleBridge = async () => {for (let i = 0; i < 16; i++) await Promise.resolve();};

test('a controller start forwards every real preparation notice before it adopts or registers anything', async () => {
  let starts = 0;
  const server = new FakePlaybackServer({prepareRounds: () => {starts++; return 2;}});
  const clock = preparationTimers();
  const api = createControllerTransport(fakeHttp(server), {timers: clock.timers});
  try {
    const waits: number[] = [], notices: unknown[] = [];
    let resolved = false;
    const started = api.start({itemId: 'movie'}, {state: 'playing'}, 'registration-source-000001', undefined, undefined,
      {onPreparing: (wait, notice) => {waits.push(wait); notices.push(notice);}}).then(value => {resolved = true; return value;});
    await settleBridge();
    assert.equal(resolved, false, 'a 202 preparing response does not resolve start yet');
    assert.deepEqual(waits, [500]);
    assert.equal(api.controller.getSnapshot().session, undefined);
    clock.fire(); await settleBridge();
    assert.equal(resolved, false, 'the same original start is still preparing');
    assert.deepEqual(waits, [500, 500]);
    assert.equal(api.controller.getSnapshot().session, undefined);
    for (const notice of notices) {assert.deepEqual(notice, {messageId: 'player.preparing.slowStart', retryAfterMs: 500}); assert.ok(Object.isFrozen(notice));}
    clock.fire();
    const adopted = await started;
    assert.equal(starts, 1, 'every 202 asked for the same original start');
    assert.equal(server.session(adopted.session.id)?.itemId, 'movie', 'the final response names a real created session');
    assert.equal(api.selectionRegistration!(adopted.session.id, adopted.playback)!.current(), true);
  } finally { api.dispose(); }
});

test('controller callback retirement stops preparation polling and cleans up the preparing session', async () => {
  let starts = 0;
  const server = new FakePlaybackServer({prepareRounds: () => {starts++; return 3;}});
  const clock = preparationTimers();
  const base = fakeHttp(server);
  let posts = 0, deletes = 0;
  const api = createControllerTransport({send: request => {if (request.method === 'POST') posts++; if (request.method === 'DELETE') deletes++; return base.send(request);}}, {timers: clock.timers});
  try {
    const caller = new AbortController(); let notices = 0;
    await assert.rejects(api.start({itemId: 'movie'}, {state: 'playing'}, 'registration-source-000002', undefined, caller.signal,
      {onPreparing: () => {notices++; caller.abort();}}), {name: 'AbortError'});
    assert.equal(notices, 1); assert.equal(posts, 1, 'a retired callback sends no further POST'); assert.equal(starts, 1); assert.equal(clock.pending(), 0);
    assert.equal(deletes, 1, 'an abandoned 202 preparing session is stopped on the server');
  } finally { api.dispose(); }
});
