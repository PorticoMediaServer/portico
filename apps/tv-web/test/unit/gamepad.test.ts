import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createGamepadReader} from '../../src/input/gamepad.ts';
import type {RemoteKey} from '../../src/input/keymap.ts';

const pad = (pressed: number[] = [], axes: number[] = [0, 0]) => ({
  index: 0, connected: true, axes,
  buttons: Array.from({length: 17}, (_, index) => ({pressed: pressed.includes(index), value: pressed.includes(index) ? 1 : 0})),
});

function reader(options = {}) {
  const calls: string[] = [];
  const read = createGamepadReader({
    down: (key: RemoteKey, repeat?: boolean) => calls.push(`down:${key}${repeat ? ':repeat' : ''}`),
    up: (key: RemoteKey) => calls.push(`up:${key}`),
  }, options);
  return {read, calls};
}

test('A is OK and B is Back, each reported once down and once up', () => {
  const {read, calls} = reader();
  read.read([pad([0])], 0);
  read.read([pad([0])], 16);
  read.read([pad([])], 32);
  read.read([pad([1])], 48);
  read.read([pad([])], 64);
  assert.deepEqual(calls, ['down:select', 'up:select', 'down:back', 'up:back']);
});

test('the D-pad and the left stick are arrows', () => {
  const {read, calls} = reader();
  read.read([pad([12])], 0);
  read.read([pad([])], 16);
  read.read([pad([], [0.9, 0.1])], 32);
  read.read([pad([], [0.2, 0.1])], 48);
  read.read([pad([], [0.1, -0.8])], 64);
  assert.deepEqual(calls, ['down:up', 'up:up', 'down:right', 'up:right', 'down:up']);
});

test('a held arrow repeats after a pause, a held button does not', () => {
  const {read, calls} = reader({repeatDelayMs: 400, repeatIntervalMs: 100});
  for (let at = 0; at <= 600; at += 50) read.read([pad([13, 0])], at);
  assert.deepEqual(calls.filter(call => call.startsWith('down:select')), ['down:select']);
  assert.deepEqual(calls.filter(call => call.startsWith('down:down')), ['down:down', 'down:down:repeat', 'down:down:repeat', 'down:down:repeat']);
});

test('a disconnected controller is released, and release lets go of everything', () => {
  const {read, calls} = reader();
  read.read([pad([0, 14])], 0);
  assert.equal(read.holding, 2);
  read.release();
  assert.equal(read.holding, 0);
  assert.deepEqual(calls.sort(), ['down:left', 'down:select', 'up:left', 'up:select']);
  calls.length = 0;
  read.read([{...pad([0]), connected: false}], 16);
  assert.deepEqual(calls, []);
});
