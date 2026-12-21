import assert from 'node:assert/strict';
import {test} from 'node:test';
import {HEAP_CHECK_MS, heapWatch, subscribeLifecycle, subscribeMemoryPressure, type HeapReading, type LifecycleDocument} from '../../src/lifecycle.ts';

function fakeDocument() {
  const target = new EventTarget();
  const document = Object.assign(target, {visibilityState: 'visible' as DocumentVisibilityState});
  return document as unknown as LifecycleDocument & EventTarget & {visibilityState: DocumentVisibilityState};
}

test('page visibility is foreground and background', () => {
  const document = fakeDocument();
  const states: string[] = [];
  const stop = subscribeLifecycle(state => states.push(state), document, {});
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  stop();
  document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(states, ['background', 'active']);
});

test('a relaunch brings the running app to the front and makes it active', () => {
  const document = fakeDocument();
  const states: string[] = [];
  let activated = 0;
  subscribeLifecycle(state => states.push(state), document, {PalmSystem: {activate: () => { activated++; }}});
  document.dispatchEvent(new Event('webOSRelaunch'));
  assert.equal(activated, 1);
  assert.deepEqual(states, ['active']);
});

test('a relaunch without the runtime, or with one that refuses, is still active', () => {
  const document = fakeDocument();
  const states: string[] = [];
  subscribeLifecycle(state => states.push(state), document, {PalmSystem: {activate: () => { throw new Error('no'); }}});
  document.dispatchEvent(new Event('webOSRelaunch'));
  subscribeLifecycle(state => states.push(state), fakeDocument(), {});
  assert.deepEqual(states, ['active']);
});

const reading = (share: number): HeapReading => ({usedJSHeapSize: share * 1000, jsHeapSizeLimit: 1000});

test('a nearly full heap warns once, and again only after it has emptied', () => {
  const watch = heapWatch();
  assert.deepEqual([0.5, 0.84, 0.9, 0.95, 0.8, 0.71, 0.6, 0.86, 0.9].map(share => watch(reading(share))),
    [false, false, true, false, false, false, false, true, false]);
});

test('an unreadable heap never warns', () => {
  const watch = heapWatch();
  assert.equal(watch(undefined), false);
  assert.equal(watch({usedJSHeapSize: 900, jsHeapSizeLimit: 0}), false);
  assert.equal(watch({usedJSHeapSize: Number.NaN, jsHeapSizeLimit: 1000}), false);
});

test('the heap is checked on a timer while the app is in front', () => {
  let tick: (() => void) | undefined;
  let interval = 0;
  let cleared = false;
  let share = 0.9;
  let visible = false;
  let warnings = 0;
  const stop = subscribeMemoryPressure(() => { warnings++; }, {
    read: () => reading(share),
    visible: () => visible,
    setInterval: (run, ms) => { tick = run; interval = ms; return 7; },
    clearInterval: handle => { cleared = handle === 7; },
  });
  assert.equal(interval, HEAP_CHECK_MS);
  tick!();
  assert.equal(warnings, 0, 'not while in the background');
  visible = true;
  tick!();
  tick!();
  assert.equal(warnings, 1);
  share = 0.5;
  tick!();
  share = 0.9;
  tick!();
  assert.equal(warnings, 2);
  stop();
  assert.ok(cleared);
});

test('a browser that cannot say how full its heap is gets no timer', () => {
  let started = false;
  const stop = subscribeMemoryPressure(() => {}, {read: () => undefined, setInterval: () => { started = true; return 0; }});
  stop();
  assert.equal(started, false);
});
