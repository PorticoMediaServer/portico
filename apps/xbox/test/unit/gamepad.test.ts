import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createXboxGamepadReader, DEFAULT_STICK, guardTyping, installXboxGamepad, isControllerKeyEvent, stickDirection, xboxGamepadButtons, type PadLike, type StickState} from '../../src/gamepad.ts';
import type {RemoteKey} from '../../../tv-web/src/input/keymap.ts';

const A = 0, B = 1, X = 2, Y = 3, LB = 4, RB = 5, LT = 6, RT = 7, VIEW = 8, MENU = 9, UP = 12, DOWN = 13, LEFT = 14, RIGHT = 15;

/** A standard-mapping controller: 17 buttons, two sticks. Triggers report an analogue value. */
const pad = (pressed: number[] = [], axes: number[] = [0, 0, 0, 0], index = 0, connected = true): PadLike => ({
  index, connected, axes,
  buttons: Array.from({length: 17}, (_, button) => ({pressed: pressed.includes(button), value: pressed.includes(button) ? 1 : 0})),
});

function reader(options = {}) {
  const calls: string[] = [];
  const read = createXboxGamepadReader({
    down: (key: RemoteKey, repeat?: boolean) => calls.push(`down:${key}${repeat ? ':repeat' : ''}`),
    up: (key: RemoteKey) => calls.push(`up:${key}`),
  }, options);
  return {read, calls};
}

/** Presses and releases each button in turn, one frame apart. */
function tapEach(buttons: number[]): string[] {
  const {read, calls} = reader();
  let now = 0;
  for (const button of buttons) {
    read.read([pad([button])], now += 16);
    read.read([pad([])], now += 16);
  }
  return calls;
}

test('the face buttons, bumpers, triggers, View and Menu are the remote\'s keys', () => {
  assert.deepEqual(tapEach([A, B, X, Y, LB, RB, LT, RT, VIEW, MENU]), [
    'down:select', 'up:select', 'down:back', 'up:back', 'down:options', 'up:options', 'down:info', 'up:info',
    'down:previous', 'up:previous', 'down:next', 'up:next', 'down:rewind', 'up:rewind', 'down:fastForward', 'up:fastForward',
    'down:options', 'up:options', 'down:playPause', 'up:playPause',
  ]);
  assert.ok(Object.isFrozen(xboxGamepadButtons));
});

test('the D-pad is the arrows', () => {
  assert.deepEqual(tapEach([UP, DOWN, LEFT, RIGHT]), ['down:up', 'up:up', 'down:down', 'up:down', 'down:left', 'up:left', 'down:right', 'up:right']);
});

test('a trigger counts once pulled past half way, as an analogue value', () => {
  const {read, calls} = reader();
  const trigger = (value: number) => ({...pad(), buttons: pad().buttons.map((button, index) => (index === RT ? {pressed: false, value} : button))});
  read.read([trigger(0.3)], 0);
  assert.deepEqual(calls, []);
  read.read([trigger(0.8)], 16);
  read.read([trigger(0)], 32);
  assert.deepEqual(calls, ['down:fastForward', 'up:fastForward']);
});

test('the left stick rests inside its dead zone and presses a direction only well along one axis', () => {
  const state: StickState = {axis: undefined, sign: 1};
  assert.equal(stickDirection(0.2, 0.1, state), undefined, 'drift inside the dead zone');
  assert.equal(stickDirection(0.5, 0.1, state), undefined, 'past the dead zone, short of the press point');
  assert.equal(stickDirection(0.7, 0.2, state), 'right');
  assert.equal(stickDirection(-0.1, -0.9, {axis: undefined, sign: 1}), 'up', 'up is negative y');
  assert.equal(stickDirection(0, 0.9, {axis: undefined, sign: 1}), 'down');
  assert.equal(stickDirection(-0.9, 0, {axis: undefined, sign: 1}), 'left');
  assert.equal(stickDirection(Number.NaN, 0, {axis: undefined, sign: 1}), undefined, 'a bad reading is the stick at rest');
});

test('a pressed direction holds until the stick comes most of the way back: no flicker near the press point or a diagonal', () => {
  const state: StickState = {axis: undefined, sign: 1};
  assert.equal(stickDirection(0.65, 0, state), 'right');
  assert.equal(stickDirection(0.5, 0, state), 'right', 'dipping below the press point keeps it');
  assert.equal(stickDirection(0.45, 0.55, state), 'right', 'drifting to a diagonal does not switch to down');
  assert.equal(stickDirection(0.3, 0.7, state), 'down', 'once well past the let-go point it follows the stick');
  assert.equal(stickDirection(0.1, 0.1, state), undefined, 'back to rest lets go');
  assert.equal(state.axis, undefined);
  assert.equal(DEFAULT_STICK.release < DEFAULT_STICK.engage, true);
});

test('the stick moves focus once and repeats while held, after a pause, as the D-pad does', () => {
  const {read, calls} = reader({repeatDelayMs: 400, repeatIntervalMs: 100});
  for (let at = 0; at <= 600; at += 50) read.read([pad([], [0.8, 0.3, 0, 0])], at);
  read.read([pad([], [0, 0, 0, 0])], 650);
  assert.deepEqual(calls, ['down:right', 'down:right:repeat', 'down:right:repeat', 'down:right:repeat', 'up:right']);
});

test('the right stick and the stick buttons do nothing', () => {
  const {read, calls} = reader();
  read.read([pad([10, 11], [0, 0, 0.9, -0.9])], 0);
  read.read([pad([])], 16);
  assert.deepEqual(calls, []);
});

test('the first controller in use is the remote, and the others wait until it is idle', () => {
  const {read, calls} = reader();
  read.read([pad([], undefined, 0), pad([A], undefined, 1)], 0);
  assert.equal(read.activeIndex, 1);
  read.read([pad([B], undefined, 0), pad([A], undefined, 1)], 16);
  assert.deepEqual(calls, ['down:select'], 'the second controller\'s B is ignored while the first holds A');
  read.read([pad([B], undefined, 0), pad([], undefined, 1)], 32);
  assert.deepEqual(calls, ['down:select', 'up:select'], 'the first controller\'s release is read first');
  read.read([pad([B], undefined, 0), pad([], undefined, 1)], 48);
  assert.deepEqual(calls, ['down:select', 'up:select', 'down:back'], 'once it is idle, the other controller takes over');
  assert.equal(read.activeIndex, 0);
});

test('a stick resting off centre, short of pressing a direction, never keeps its controller the remote', () => {
  const drift = [0.4, -0.3, 0, 0];
  const {read, calls} = reader();
  read.read([pad([], drift, 0), pad([A], undefined, 1)], 0);
  assert.equal(read.activeIndex, 1, 'a drifting stick is not a controller in use');
  read.read([pad([], drift, 0), pad([], undefined, 1)], 16);
  read.read([pad([B], drift, 0), pad([], undefined, 1)], 32);
  read.read([pad([], drift, 0), pad([], undefined, 1)], 48);
  read.read([pad([], drift, 0), pad([RIGHT], undefined, 1)], 64);
  assert.deepEqual(calls, ['down:select', 'up:select', 'down:back', 'up:back', 'down:right'],
    'the controller that pressed B and went back to its drift hands over to the other at once');
  assert.equal(read.activeIndex, 1);
});

test('a controller that goes away lets go of what it held; one that is not connected is never read', () => {
  const {read, calls} = reader();
  read.read([pad([A, RIGHT])], 0);
  read.read([null], 16);
  assert.deepEqual(calls.sort(), ['down:right', 'down:select', 'up:right', 'up:select']);
  assert.equal(read.holding, 0);
  assert.equal(read.activeIndex, undefined);
  calls.length = 0;
  read.read([pad([A], undefined, 0, false)], 32);
  assert.deepEqual(calls, []);
});

test('release lets go of everything', () => {
  const {read, calls} = reader();
  read.read([pad([LT], [0, -0.9, 0, 0])], 0);
  assert.equal(read.holding, 2);
  read.release();
  assert.equal(read.holding, 0);
  assert.deepEqual(calls.sort(), ['down:rewind', 'down:up', 'up:rewind', 'up:up']);
});

test('after a release, buttons still held are not pressed again until every controller is idle', () => {
  const {read, calls} = reader();
  read.read([pad([A])], 0);
  read.release();
  read.read([pad([A])], 16);
  read.read([pad([], [0.9, 0, 0, 0]), pad([B], undefined, 1)], 32);
  assert.deepEqual(calls, ['down:select', 'up:select'], 'held through the release: nothing is pressed twice');
  read.read([pad([], [0.5, 0, 0, 0])], 48);
  read.read([pad([A])], 64);
  assert.deepEqual(calls, ['down:select', 'up:select', 'down:select'], 'once idle, the next press counts');
});

type Browser = {pads: PadLike[]; window: EventTarget; document: EventTarget & {visibilityState: string}; frame(): void};

/** Runs `body` with a stand-in browser: listed controllers, a window, a document, animation frames. */
function withBrowser(body: (browser: Browser) => void): void {
  const names = ['navigator', 'window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;
  const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  let frames: Array<() => void> = [];
  const browser: Browser = {
    pads: [], window: new EventTarget(), document: Object.assign(new EventTarget(), {visibilityState: 'visible'}),
    frame() { const due = frames; frames = []; for (const run of due) run(); },
  };
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
  define('navigator', {getGamepads: () => browser.pads});
  define('window', browser.window);
  define('document', browser.document);
  define('requestAnimationFrame', (run: () => void) => frames.push(run));
  define('cancelAnimationFrame', () => { frames = []; });
  try {
    body(browser);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

test('held buttons are let go when the Guide takes focus or the page is hidden, and not pressed again while held', () => {
  withBrowser(browser => {
    const sent: string[] = [];
    const stop = installXboxGamepad((key, phase) => sent.push(`${phase}:${key}`), {}, {field: () => undefined, stopTyping() {}});
    browser.pads = [pad([UP])];
    browser.frame();
    assert.deepEqual(sent, ['down:up']);
    browser.document.dispatchEvent(new Event('blur'));
    assert.deepEqual(sent, ['down:up'], 'only the window\'s own blur counts');
    browser.window.dispatchEvent(new Event('blur'));
    assert.deepEqual(sent, ['down:up', 'up:up'], 'the Guide opening lets go');
    browser.frame();
    assert.deepEqual(sent, ['down:up', 'up:up'], 'still held on return: not pressed again');
    browser.pads = [pad([])];
    browser.frame();
    browser.pads = [pad([A])];
    browser.frame();
    assert.deepEqual(sent.slice(2), ['down:select']);
    browser.document.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(sent.slice(2), ['down:select'], 'still visible: nothing changes');
    browser.document.visibilityState = 'hidden';
    browser.document.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(sent.slice(2), ['down:select', 'up:select'], 'hidden lets go');
    stop();
    browser.pads = [pad([])];
    browser.frame();
    browser.pads = [pad([B])];
    browser.frame();
    browser.window.dispatchEvent(new Event('blur'));
    assert.deepEqual(sent.slice(2), ['down:select', 'up:select'], 'once stopped, nothing is read or let go');
  });
});

function typing(field: object | undefined) {
  const sent: string[] = [];
  const stopped: object[] = [];
  const state = {field};
  const sink = guardTyping((key, phase) => sent.push(`${phase}:${key}`), {field: () => state.field as EventTarget | undefined, stopTyping: target => stopped.push(target)});
  return {sink, sent, stopped, state};
}

test('outside a text field every key goes to the remote', () => {
  const {sink, sent, stopped} = typing(undefined);
  sink.down('select');
  sink.up('select');
  sink.down('back');
  sink.up('back');
  assert.deepEqual(sent, ['down:select', 'up:select', 'down:back', 'up:back']);
  assert.deepEqual(stopped, []);
});

test('while typing, B ends typing and nothing reaches the remote; A and the D-pad are the on-screen keyboard\'s', () => {
  const field = {name: 'username'};
  const {sink, sent, stopped} = typing(field);
  for (const key of ['select', 'left', 'down', 'options', 'playPause'] as const) {
    sink.down(key);
    sink.up(key);
  }
  assert.deepEqual(stopped, []);
  sink.down('back');
  sink.down('back', true);
  sink.up('back');
  assert.deepEqual(stopped, [field], 'B ends typing once, however long it is held');
  assert.deepEqual(sent, []);
});

test('a key pressed while typing stays out of the remote until released, even after typing ends', () => {
  const {sink, sent, state} = typing({});
  sink.down('back');
  state.field = undefined;
  sink.down('back', true);
  sink.up('back');
  assert.deepEqual(sent, [], 'the B that ended typing does not also go back');
  sink.down('back');
  sink.up('back');
  assert.deepEqual(sent, ['down:back', 'up:back'], 'the next B goes back');
});

test('a key pressed before typing began is released to the remote', () => {
  const {sink, sent, state} = typing(undefined);
  sink.down('select');
  state.field = {};
  sink.up('select');
  assert.deepEqual(sent, ['down:select', 'up:select'], 'OK on the field\'s button still completes its press');
});

test('the controller arriving as key events is recognised', () => {
  assert.equal(isControllerKeyEvent({keyCode: 195, key: 'Unidentified'}), true);
  assert.equal(isControllerKeyEvent({keyCode: 218}), true);
  assert.equal(isControllerKeyEvent({keyCode: 0, key: 'GamepadB'}), true);
  assert.equal(isControllerKeyEvent({keyCode: 13, key: 'Enter'}), false);
  assert.equal(isControllerKeyEvent({keyCode: 219, key: '['}), false);
});
