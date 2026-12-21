import assert from 'node:assert/strict';
import {test} from 'node:test';

// The stand-in drives animations from the browser's frame clock: frames are run by hand here.
const frames: ((at: number) => void)[] = [];
(globalThis as {requestAnimationFrame?: unknown}).requestAnimationFrame = (run: (at: number) => void) => frames.push(run);
const frame = (at: number) => {for (const run of frames.splice(0)) run(at);};
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const {makeMutable, cancelAnimation} = await import('../../src/shims/reanimated/values.ts');
const {withDelay, withSequence, withTiming} = await import('../../src/shims/reanimated/animations.ts');

test('withTiming runs over its duration and reports that it finished', async () => {
  const value = makeMutable(0);
  const finished: (boolean | undefined)[] = [];
  const start = performance.now();
  value.value = withTiming(100, {duration: 200, easing: (t: number) => t}, done => finished.push(done));
  frame(start + 100);
  assert.ok(Math.abs(value.value - 50) < 2, `halfway: ${value.value}`);
  frame(start + 250);
  assert.equal(value.value, 100);
  await settle();
  assert.deepEqual(finished, [true]);
});

test('a new value stops the running animation, which hears that it did not finish', async () => {
  const value = makeMutable(0);
  const finished: (boolean | undefined)[] = [];
  const start = performance.now();
  value.value = withTiming(100, {duration: 200}, done => finished.push(done));
  frame(start + 50);
  value.value = 7;
  assert.equal(value.value, 7);
  await settle();
  assert.deepEqual(finished, [false]);
  cancelAnimation(value);
});

test('values that cannot be interpolated jump to the end', () => {
  const value = makeMutable<string>('a');
  value.value = withTiming('b', {duration: 300});
  frame(performance.now() + 1);
  assert.equal(value.value, 'b');
});

test('withDelay waits, and withSequence runs its parts in turn', () => {
  const value = makeMutable(0);
  const start = performance.now();
  value.value = withDelay(100, withTiming(10, {duration: 100, easing: (t: number) => t}));
  frame(start + 50);
  assert.equal(value.value, 0);
  // The inner animation begins at the first frame after the delay and runs its own 100 ms.
  frame(start + 150);
  frame(start + 300);
  assert.equal(value.value, 10);

  const sequence = makeMutable(0);
  const begun = performance.now();
  sequence.value = withSequence(withTiming(5, {duration: 0}), withTiming(9, {duration: 0}));
  for (let at = 1; at < 6 && sequence.value !== 9; at++) frame(begun + at * 16);
  assert.equal(sequence.value, 9);
});
