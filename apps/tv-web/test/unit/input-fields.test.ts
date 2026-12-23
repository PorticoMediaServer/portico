import assert from 'node:assert/strict';
import {after, beforeEach, test} from 'node:test';
import {installDom} from './dom.ts';
import type {RemoteKey} from '../../src/input/keymap.ts';

const window = installDom();
after(() => window.close());
const {createFieldGate, STOP_TYPING_EVENT} = await import('../../src/input/fields.ts');
const {installKeyboardInput, installPointerFocus} = await import('../../src/input/keyboard.ts');
const {mergeKeymaps, standardKeymap, xboxKeymap} = await import('../../src/input/keymap.ts');

/** A remote that records what reaches it, and a gate in front of it over the document's focus. */
function gated() {
  const heard: string[] = [];
  const remote = {
    down: (key: RemoteKey) => { heard.push(`down ${key}`); return true; },
    up: (key: RemoteKey) => { heard.push(`up ${key}`); return true; },
    reset: () => { heard.push('reset'); },
  };
  return {heard, gate: createFieldGate(remote, () => document.activeElement)};
}

/** A text field being typed in, holding `value` with the caret at `caret`. */
function typing(value = 'abcd', caret = 2): HTMLInputElement {
  const field = document.createElement('input');
  document.body.appendChild(field);
  field.value = value;
  field.focus();
  field.setSelectionRange(caret, caret);
  return field;
}
const heardBy = (field: Element, type: string) => {
  const events: Event[] = [];
  field.addEventListener(type, event => events.push(event));
  return events;
};
/** A control that takes focus, as the shared field's own button does once typing ends. */
function control(id = 'control'): HTMLElement {
  const element = document.createElement('div');
  element.setAttribute('tabindex', '0');
  element.id = id;
  document.body.appendChild(element);
  return element;
}
/** Ends typing when `type` reaches the field, as the app does: the field blurs, and its button takes focus. */
function closesOn(field: HTMLInputElement, type: string, when: (event: Event) => boolean = () => true): void {
  const button = control('field-button');
  field.addEventListener(type, event => { if (when(event)) { field.blur(); button.focus(); } });
}

beforeEach(() => { document.body.innerHTML = ''; });

test('a controller\'s Left and Right move the caret in a field being typed in, and never leave it', () => {
  const {heard, gate} = gated();
  const field = typing();
  gate.remote.down('left'); gate.remote.up('left');
  assert.equal(field.selectionStart, 1);
  gate.remote.down('right'); gate.remote.down('right', true); gate.remote.up('right');
  assert.equal(field.selectionStart, 3);
  assert.deepEqual(heard, []);
});

test('a controller\'s OK submits the field as Enter, once while held', () => {
  const {heard, gate} = gated();
  const field = typing();
  const enters = heardBy(field, 'keydown');
  gate.remote.down('select'); gate.remote.down('select', true); gate.remote.up('select');
  assert.deepEqual(enters.map(event => (event as KeyboardEvent).key), ['Enter']);
  assert.deepEqual(heard, []);
});

test('Back, Up and Down from a controller or a platform key end typing instead of leaving the screen', () => {
  for (const key of ['back', 'up', 'down'] as const) {
    const {heard, gate} = gated();
    const field = typing();
    const stops = heardBy(field, STOP_TYPING_EVENT);
    closesOn(field, STOP_TYPING_EVENT);
    gate.remote.down(key); gate.remote.down(key, true); gate.remote.up(key);
    assert.equal(stops.length, 1, key);
    assert.notEqual(document.activeElement, field, key);
    assert.deepEqual(heard, [], `${key}: its repeats and release stay the field's once it closed`);
    gate.remote.down(key); gate.remote.up(key);
    assert.deepEqual(heard, [`down ${key}`, `up ${key}`], `${key}: the next press is the remote's`);
  }
});

test('a field that closes when it submits keeps the rest of OK\'s press', () => {
  const {heard, gate} = gated();
  const field = typing();
  closesOn(field, 'keydown', event => (event as KeyboardEvent).key === 'Enter');
  gate.remote.down('select'); gate.remote.down('select', true); gate.remote.up('select');
  assert.notEqual(document.activeElement, field);
  assert.deepEqual(heard, [], 'the button that took focus is not pressed by the same OK');
});

test('forgetting held keys forgets the field\'s too', () => {
  const {heard, gate} = gated();
  const field = typing();
  closesOn(field, STOP_TYPING_EVENT);
  gate.remote.down('back');
  gate.reset();
  gate.remote.down('back'); gate.remote.up('back');
  assert.deepEqual(heard, ['reset', 'down back', 'up back']);
});

test('a read-only field is an ordinary control: Left goes to the remote', () => {
  const {heard, gate} = gated();
  const field = typing();
  field.readOnly = true;
  gate.remote.down('left'); gate.remote.up('left');
  assert.deepEqual(heard, ['down left', 'up left']);
});

test('a key pressed on a control is released to the remote even if a field took focus meanwhile', () => {
  const {heard, gate} = gated();
  control().focus();
  gate.remote.down('select');
  typing();
  gate.remote.up('select');
  assert.deepEqual(heard, ['down select', 'up select']);
});

/** Key events on the document, read through LG's, Samsung's and Xbox's keymaps over the standard one. */
function keyboard() {
  const {heard, gate} = gated();
  const stop = installKeyboardInput(mergeKeymaps(standardKeymap, xboxKeymap), gate);
  after(stop);
  const press = (target: Element, init: KeyboardEventInit & {keyCode?: number}) => {
    const down = new KeyboardEvent('keydown', {bubbles: true, cancelable: true, ...init});
    target.dispatchEvent(down);
    target.dispatchEvent(new KeyboardEvent('keyup', {bubbles: true, cancelable: true, ...init}));
    return down;
  };
  return {heard, press, stop};
}

test('an arrow named without a code is left to the field to move its caret', () => {
  const {heard, press, stop} = keyboard();
  const field = typing();
  const event = press(field, {key: 'ArrowLeft'});
  assert.equal(event.defaultPrevented, false, 'the browser moves the caret');
  assert.deepEqual(heard, []);
  stop();
});

test('the Xbox controller\'s Left and Right codes move the caret themselves', () => {
  const {heard, press, stop} = keyboard();
  const field = typing();
  for (const keyCode of [205, 214]) assert.equal(press(field, {keyCode}).defaultPrevented, true);
  assert.equal(field.selectionStart, 0);
  for (const keyCode of [206, 213]) press(field, {keyCode});
  assert.equal(field.selectionStart, 2);
  assert.deepEqual(heard, []);
  stop();
});

test('the Xbox controller\'s A (195) submits a field; Enter is left to it', () => {
  const {heard, press, stop} = keyboard();
  const field = typing();
  const keys = heardBy(field, 'keydown');
  assert.equal(press(field, {keyCode: 195}).defaultPrevented, true);
  assert.deepEqual(keys.map(event => (event as KeyboardEvent).key), ['Enter'], 'the field hears Enter, never the controller\'s code');
  assert.equal(press(field, {key: 'Enter', keyCode: 13}).defaultPrevented, false);
  assert.deepEqual(heard, []);
  stop();
});

test('Enter left to a field that closes on it: its release is not the remote\'s', () => {
  const {heard, stop} = keyboard();
  const field = typing();
  closesOn(field, 'keydown', event => (event as KeyboardEvent).key === 'Enter');
  const init = {key: 'Enter', keyCode: 13, bubbles: true, cancelable: true};
  const down = new KeyboardEvent('keydown', init);
  field.dispatchEvent(down);
  assert.equal(down.defaultPrevented, false, 'the field submits on Enter itself');
  const button = document.activeElement!;
  const repeat = new KeyboardEvent('keydown', {...init, repeat: true}), release = new KeyboardEvent('keyup', init);
  button.dispatchEvent(repeat);
  button.dispatchEvent(release);
  assert.equal(repeat.defaultPrevented && release.defaultPrevented, true, 'the button never hears the rest of the press');
  assert.deepEqual(heard, []);
  stop();
});

test('the pointer focuses a control again once the buttons moved focus off it', () => {
  const focused: Element[] = [];
  let works = false;
  const stop = installPointerFocus(element => { if (!works) return false; element.focus(); focused.push(element); return true; });
  const first = control('first'), second = control('second');
  const hover = (element: Element) => element.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));

  hover(first);
  works = true;
  hover(first);
  assert.deepEqual(focused, [first], 'a control that failed to take focus is tried again');
  second.focus();
  hover(first);
  assert.deepEqual(focused, [first, first], 'after the buttons moved focus, the pointer takes it back');
  hover(document.body);
  first.blur();
  hover(first);
  assert.deepEqual(focused, [first, first, first], 'after resting on no control, the pointer focuses again');
  stop();
});
