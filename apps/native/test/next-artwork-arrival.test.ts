import test from 'node:test';
import assert from 'node:assert/strict';
import {ADMISSION_HOLD_MS, createArtworkArrivals} from '../src-next/platform/artwork-arrival.ts';

function fixture(holdMs = ADMISSION_HOLD_MS) {
  let now = 0, id = 0;
  const tasks = new Map<number, {at: number; run: () => void}>();
  const queue = createArtworkArrivals({now: () => now, set: (run, ms) => {const key = ++id; tasks.set(key, {at: now + ms, run}); return key;}, clear: key => {tasks.delete(key as number);}}, holdMs);
  const advance = (ms: number) => {const end = now + ms; for (;;) {const next = [...tasks.entries()].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; now = next[1].at; tasks.delete(next[0]); next[1].run();} now = end;};
  return {queue, advance, time: () => now, pending: () => tasks.size};
}

test('contiguous ready frontier drains immediately in reading order with 0 ms stagger and bounded HOL bypass', () => {
  const f = fixture(), seen: [number, number][] = [];
  const first = f.queue.register(0), second = f.queue.register(1), third = f.queue.register(2);
  third.ready(() => seen.push([2, f.time()]));
  second.ready(() => seen.push([1, f.time()]));
  // Before ADMISSION_HOLD_MS, ready successors briefly wait for card #0 so reading order holds on fast decodes.
  f.advance(40);
  assert.deepEqual([...seen], []);
  // When card #0 finishes within the hold window, the entire contiguous ready frontier drains immediately (0 ms, no 40 ms/card dribble).
  first.ready(() => seen.push([0, f.time()]));
  assert.deepEqual(seen, [[0, 40], [1, 40], [2, 40]]);
  assert.equal(f.pending(), 0);
});

test('a slow head-of-line card never blocks decoded successors past ADMISSION_HOLD_MS (80 ms)', () => {
  const f = fixture(), seen: [number, number][] = [];
  const slow = f.queue.register(0), second = f.queue.register(1), third = f.queue.register(2);
  third.ready(() => seen.push([2, f.time()]));
  second.ready(() => seen.push([1, f.time()]));
  f.advance(ADMISSION_HOLD_MS - 1);
  assert.deepEqual([...seen], []);
  f.advance(1);
  assert.deepEqual(seen, [[1, ADMISSION_HOLD_MS], [2, ADMISSION_HOLD_MS]]);
  assert.equal(f.pending(), 0);
  // When the slow card finishes later, it reveals immediately without waiting again.
  f.advance(50);
  slow.ready(() => seen.push([0, f.time()]));
  assert.deepEqual(seen, [[1, 80], [2, 80], [0, 130]]);
});

test('failed/offscreen predecessors release the queue immediately and retired blocked callbacks never run', () => {
  const f = fixture(), seen: number[] = [], first = f.queue.register(0), second = f.queue.register(1);
  second.ready(() => seen.push(1));
  first.retire();
  assert.deepEqual(seen, [1]);
  // A blocked slot that retires before being admitted never fires after holdMs elapses.
  const blocker = f.queue.register(0), blocked = f.queue.register(1);
  blocked.ready(() => seen.push(2));
  blocked.retire();
  f.advance(100);
  blocker.retire();
  assert.deepEqual(seen, [1]);
  assert.equal(f.pending(), 0);
});

test('a reflow changes pending ordering without re-registering or revealing twice', () => {
  const f = fixture(), seen: number[] = [], first = f.queue.register(0), second = f.queue.register(1);
  second.ready(() => seen.push(1));
  second.move(-1);
  assert.deepEqual(seen, [1]);
  first.ready(() => seen.push(0));
  assert.deepEqual(seen, [1, 0]);
  second.ready(() => seen.push(2));
  f.advance(100);
  assert.deepEqual(seen, [1, 0]);
});
