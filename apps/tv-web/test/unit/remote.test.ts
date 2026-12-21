import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRemote, LONG_PRESS_MS, type RemoteEvent, type RemoteHost, type TransportKey} from '../../src/input/remote.ts';
import type {Direction} from '../../src/input/keymap.ts';

type Calls = {
  moves: Direction[]; events: RemoteEvent[]; presses: string[]; backs: number; exits: number; options: number; transports: TransportKey[];
};

/** A remote over a host that records what it was asked, with timers run by hand. */
function harness(options: {backTaken?: boolean; videoTakes?: boolean; longPress?: boolean} = {}) {
  const calls: Calls = {moves: [], events: [], presses: [], backs: 0, exits: 0, options: 0, transports: []};
  const timers = new Map<number, () => void>();
  let next = 1;
  const element = {};
  let focused: object | undefined = element;
  const host: RemoteHost = {
    move: direction => {calls.moves.push(direction); return true;},
    focused: () => (focused ? {element: focused, handlers: {
      press: () => calls.presses.push('press'),
      pressIn: () => calls.presses.push('pressIn'),
      pressOut: () => calls.presses.push('pressOut'),
      longPress: () => {calls.presses.push('longPress'); return options.longPress === true;},
    }} : undefined),
    stillFocused: candidate => candidate === focused,
    back: () => {calls.backs++; return options.backTaken === true;},
    exit: () => {calls.exits++;},
    options: () => {calls.options++;},
    transport: key => {calls.transports.push(key); return options.videoTakes === true;},
    emit: event => {calls.events.push(event);},
    setTimeout: run => {const id = next++; timers.set(id, run); return id;},
    clearTimeout: id => {timers.delete(id as number);},
  };
  const remote = createRemote(host);
  return {
    remote, calls,
    elapse: () => {for (const [id, run] of [...timers]) {timers.delete(id); run();}},
    moveFocus: () => {focused = {};},
  };
}

test('an arrow moves focus and is reported down and up', () => {
  const {remote, calls} = harness();
  assert.equal(remote.down('right'), true);
  assert.equal(remote.up('right'), true);
  assert.deepEqual(calls.moves, ['right']);
  assert.deepEqual(calls.events, [{eventType: 'right', eventKeyAction: 0}, {eventType: 'right', eventKeyAction: 1}]);
});

test('OK presses the focused control on release', () => {
  const {remote, calls} = harness();
  remote.down('select');
  assert.deepEqual(calls.presses, ['pressIn']);
  remote.up('select');
  assert.deepEqual(calls.presses, ['pressIn', 'pressOut', 'press']);
  assert.deepEqual(calls.events, [{eventType: 'select'}]);
});

test('a held OK is the control\'s long press, not a press', () => {
  const {remote, calls, elapse} = harness({longPress: true});
  remote.down('select');
  remote.down('select', true);
  elapse();
  remote.up('select');
  assert.deepEqual(calls.presses, ['pressIn', 'longPress', 'pressOut']);
  assert.deepEqual(calls.events, [{eventType: 'longSelect', eventKeyAction: 0}, {eventType: 'longSelect', eventKeyAction: 1}]);
  assert.equal(LONG_PRESS_MS, 500);
});

test('a held OK on a control with no long press still presses it, and reports no hold', () => {
  const {remote, calls, elapse} = harness({longPress: false});
  remote.down('select');
  elapse();
  remote.up('select');
  assert.deepEqual(calls.presses, ['pressIn', 'longPress', 'pressOut', 'press']);
  assert.deepEqual(calls.events, [{eventType: 'select'}], 'no longSelect down without its up');
});

test('a held OK gives no long press to a control that lost focus while it was held', () => {
  const {remote, calls, elapse, moveFocus} = harness({longPress: true});
  remote.down('select');
  moveFocus();
  elapse();
  remote.up('select');
  assert.deepEqual(calls.presses, ['pressIn', 'pressOut']);
  assert.deepEqual(calls.events, [{eventType: 'select'}]);
});

test('forgetting held keys lets a pressed-in control back out', () => {
  const {remote, calls} = harness();
  remote.down('select');
  remote.reset();
  assert.deepEqual(calls.presses, ['pressIn', 'pressOut']);
  assert.equal(remote.up('select'), false, 'the release that follows is nobody\'s');
  assert.deepEqual(calls.presses, ['pressIn', 'pressOut']);
});

test('OK is not delivered to a control that lost focus while held', () => {
  const {remote, calls, moveFocus} = harness();
  remote.down('select');
  moveFocus();
  remote.up('select');
  assert.deepEqual(calls.presses, ['pressIn', 'pressOut']);
});

test('Back runs the Back ladder, and closes the app only when no screen takes it', () => {
  const taken = harness({backTaken: true});
  taken.remote.down('back');
  taken.remote.up('back');
  assert.equal(taken.calls.backs, 1);
  assert.equal(taken.calls.exits, 0);
  assert.deepEqual(taken.calls.events, [{eventType: 'menu'}]);

  const untaken = harness({backTaken: false});
  untaken.remote.down('back');
  untaken.remote.up('back');
  assert.equal(untaken.calls.exits, 1);
});

test('a held Back is reported as a long press and closes nothing', () => {
  const {remote, calls, elapse} = harness();
  remote.down('back');
  elapse();
  remote.up('back');
  assert.equal(calls.backs, 0);
  assert.equal(calls.exits, 0);
  assert.deepEqual(calls.events.map(event => event.eventType), ['longMenu', 'longMenu']);
});

test('the options key opens the focused control\'s menu', () => {
  const {remote, calls} = harness();
  remote.down('options');
  remote.up('options');
  assert.equal(calls.options, 1);
  assert.equal(calls.backs, 0);
});

test('media keys go to the playing video first; a held play does not toggle twice', () => {
  const {remote, calls} = harness({videoTakes: true});
  remote.down('playPause');
  remote.down('playPause', true);
  remote.up('playPause');
  assert.deepEqual(calls.transports, ['playPause']);
  assert.deepEqual(calls.events, []);
});

test('fast-forward held with no video taking it is reported like an arrow', () => {
  const {remote, calls} = harness({videoTakes: false});
  remote.down('fastForward');
  remote.down('fastForward', true);
  remote.up('fastForward');
  assert.deepEqual(calls.events, [
    {eventType: 'fastForward', eventKeyAction: 0}, {eventType: 'fastForward', eventKeyAction: 0}, {eventType: 'fastForward', eventKeyAction: 1},
  ]);
});

test('reset forgets held keys: a release after it does nothing', () => {
  const {remote, calls} = harness();
  remote.down('back');
  remote.reset();
  assert.equal(remote.up('back'), false);
  assert.equal(calls.exits, 0);
});

test('keys the remote does not use are left to the page', () => {
  const {remote} = harness();
  assert.equal(remote.down('red'), false);
  assert.equal(remote.up('red'), false);
});
