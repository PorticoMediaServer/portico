import test from 'node:test';
import assert from 'node:assert/strict';
import {settleWatchFocus, WATCH_FOCUS_RETRY_MS} from '../src-next/kit/player/watch-focus.ts';

// A TV that refuses a focus request says nothing, so a player that opens a panel or raises its controls asks until focus
// has arrived. Otherwise nothing is focused and every key goes nowhere.
function run(t: any, over: Partial<{landed: () => boolean; live: () => boolean}> = {}) {
  t.mock.timers.enable({apis: ['setTimeout']});
  let asks = 0;
  const cancel = settleWatchFocus({ask: () => {asks++;}, landed: () => false, live: () => true, ...over});
  return {asks: () => asks, cancel, wait: (milliseconds: number) => {for (let at = 0; at < milliseconds; at += 10) t.mock.timers.tick(10);}};
}
const whole = WATCH_FOCUS_RETRY_MS.reduce((sum, wait) => sum + wait, 0);

test('a refused request is made again until focus arrives', t => {
  let arrived = false; const f = run(t, {landed: () => arrived});
  assert.equal(f.asks(), 1);
  f.wait(WATCH_FOCUS_RETRY_MS[0]); assert.equal(f.asks(), 2);
  arrived = true; f.wait(whole);
  assert.equal(f.asks(), 2, 'focus is there: it is never pulled back');
});
test('the asks end: a control that never takes focus is not asked for for ever', t => {
  const f = run(t); f.wait(whole * 4);
  assert.equal(f.asks(), WATCH_FOCUS_RETRY_MS.length + 1);
});
test('a panel that closed, or a newer ask, stops the old one', t => {
  let open = true; const closed = run(t, {live: () => open});
  open = false; closed.wait(whole); assert.equal(closed.asks(), 1);
  t.mock.timers.reset();
  const replaced = run(t); replaced.cancel(); replaced.wait(whole); assert.equal(replaced.asks(), 1);
});
